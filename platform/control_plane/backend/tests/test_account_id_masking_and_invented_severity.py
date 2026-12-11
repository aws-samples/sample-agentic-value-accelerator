"""Three account-id leaks and one invented verdict, pinned.

What these tests hold in place:

  1. THE HOLE IN `mask_arn`. It stripped the ARN's account SEGMENT and nothing else, so an
     account id sitting in the resource NAME rode straight through. AWS bakes one into
     generated names routinely - SageMaker default buckets, CDK/CloudFormation asset
     buckets, several generated role names - so this is a common shape, not an edge case.
     Two measured examples, both of which published a real 12-digit id:

       arn:aws:s3:::sagemaker-us-east-1-<account>   an S3 ARN has an EMPTY account segment,
                                                    so there was nothing to strip
       AmazonSageMakerProvisioning-<account>        a bare name, returned verbatim by the
                                                    non-ARN early return

     The fix went INTO `mask_arn` rather than into each of its ~90 call sites, three of
     which had already grown their own second pass. `test_the_tail_reduction_is_unchanged`
     pins the behaviour every one of those callers depends on.

  2. THE ORDER, which only works one way. `mask_arn_in_text` must run BEFORE
     `mask_account_id`: masking ids first turned an ARN's account segment into asterisks,
     the ARN pattern stopped matching, and `assumed-role/<role>/<session>` survived into
     the output. `_ARN`'s account segment was widened to `[^:]*` so the inverse is merely
     redundant instead of a leak - and so that S3-style ARNs match at all. Both directions
     are pinned, because the widening is the backstop and the order is still the rule.

  3. A PARTIAL MASK DEFEATS THE REPO'S OWN SCANNER. `govern_guardduty_ai_service` published
     `<first 4>****<last 4>`, keeping 8 of 12 digits. `scripts/scan-staged-secrets.sh`
     matches a 12-digit RUN, so a partially masked id slips past the gate that exists to
     catch it. A mask that defeats the detector is worse than no mask: it buys false
     confidence. `test_the_old_partial_mask_would_not_have_tripped_the_scanner` states that
     in one assertion so nobody reintroduces the shape as an improvement.

  4. AN INVENTED SEVERITY. The same service read `f.get("Severity", 0)` and mapped the
     default to the label "LOW" - a fabricated verdict in the reassuring direction. An
     unlabelled finding is UNMEASURED: None, excluded from `by_severity`, counted in
     `severity_unknown`, so `sum(by_severity) + severity_unknown == total` holds exactly.
     Matches the precedent in `govern_security_hub_ai_service`, where a finding with no
     `Severity.Label` counts toward the total but not toward `critical_high`.

     HONEST CAVEAT, measured against the botocore guardduty model: `Severity` IS a required
     member of the `Finding` shape, so a model-conformant GuardDuty response cannot omit it
     and Stubber will not let a fixture try. The defect is still real - a default makes an
     absent member indistinguishable from a measured 0.0, and GuardDuty does not assign
     0.0 - but the case has to be driven through a plain fake client, which is what
     `test_a_finding_with_no_severity_is_unknown_not_low` does and says. `Confidence` is
     NOT required, so the identical fabrication there (a default of 50) is reachable from a
     conformant response and is pinned through Stubber.

  5. A LOG IS NOT EXEMPT. `core/aws_paging` and `govern_security_hub_ai_service._guarded`
     interpolated the raw botocore message into `logger.warning`. A denied call quotes the
     caller's own assumed-role ARN and the resource ARN, and aws_paging is the shared
     paging path nearly every Govern read goes through.

  6. A SECOND COPY OF THE RULE, WHICH ESCAPED IT. `govern_data_source_probes` carried its
     own masking pair, and the account half was `\\b\\d{12}\\b` rather than the canonical
     digit lookarounds. `\\b` does not fire between `_` and a digit - `_` is a word
     character - so `AppTag_<account>` walked through the sanitiser that exists to stop it,
     into a VIEWER-visible probe error. That module feeds 63 ProbeSpec rows and two other
     services, so the copy is now deleted and `sanitize_error` delegates; the tests below
     pin both the shape that escaped and the absence of any local regex to diverge again.

Account ids here are always 123456789012 - never a real one, in any assertion, fixture or
docstring. The "leaky" fixtures below are the SHAPE of the leak, not its value.
"""

import logging
import re

import boto3
import pytest
from botocore.stub import Stubber

from core.aws_paging import paginate_bounded
from core.security_utils import (
    mask_account_id,
    mask_arn,
    mask_arn_in_text,
    mask_aws_error,
    mask_identity,
    sanitize_error_message,
    sanitize_finding_title,
)

ACCOUNT = "123456789012"
REGION = "us-east-1"

# The exact detector `scripts/scan-staged-secrets.sh` uses for an account id, copied so
# these tests assert against the real gate rather than a paraphrase of it.
SCANNER_ACCOUNT_ID = re.compile(r"(^|[^0-9A-Za-z_./-])[0-9]{12}([^0-9A-Za-z_./-]|$)")

# Any 12-digit run at all, with digit lookarounds so a longer number is not a false hit.
# Stricter than the scanner: it is the assertion "nothing shaped like an account id
# survives", independent of what punctuation happens to sit next to it.
ANY_TWELVE_DIGIT_RUN = re.compile(r"(?<!\d)\d{12}(?!\d)")

# Every shape measured leaking, plus the two the fix was written for.
LEAKY_SHAPES = [
    # S3 ARNs have an empty account segment, so mask_arn had nothing to strip.
    f"arn:aws:s3:::sagemaker-{REGION}-{ACCOUNT}",
    f"arn:aws:s3:::cdk-hnb659fds-assets-{ACCOUNT}-{REGION}",
    # A bare resource name: the non-ARN early return handed it back verbatim.
    f"AmazonSageMakerProvisioning-{ACCOUNT}",
    f"bedrock-invocation-logs-{ACCOUNT}-{REGION}",
    # The account id in BOTH the segment and the name.
    f"arn:aws:iam::{ACCOUNT}:role/AmazonSageMakerProvisioning-{ACCOUNT}",
    # A trailing token too short for mask_identity's random-suffix rule to fire.
    f"sagemaker-{REGION}-{ACCOUNT}-x",
    # The id adjacent to an underscore, which is why the canonical pattern uses digit
    # lookarounds rather than \b.
    f"AppTag_{ACCOUNT}-x",
]

# The botocore message shape for a denied call: the caller's ARN, the account id and the
# resource ARN, all in one string.
DENIED_MESSAGE = (
    f"An error occurred (AccessDeniedException) when calling the ListModels operation: "
    f"User: arn:aws:sts::{ACCOUNT}:assumed-role/ava-backend-task/6b21aa is not authorized "
    f"to perform: sagemaker:ListModels on resource: "
    f"arn:aws:s3:::sagemaker-{REGION}-{ACCOUNT}/models"
)


def _assert_no_account_id(out, subject):
    """One helper, because "no 12-digit run survives" is the whole point every time."""
    text = out or ""
    assert ACCOUNT not in text, f"{subject}: account id survived verbatim in {text!r}"
    assert not ANY_TWELVE_DIGIT_RUN.search(text), (
        f"{subject}: a 12-digit run survived in {text!r}"
    )
    assert not SCANNER_ACCOUNT_ID.search(text), (
        f"{subject}: output would trip the repo's own secret scanner: {text!r}"
    )


# ───────────────── 1. The hole: an account id in the resource NAME ─────────────────


@pytest.mark.parametrize("leaky", LEAKY_SHAPES)
def test_mask_arn_masks_an_account_id_embedded_in_the_resource_name(leaky):
    """THE LEAK, both halves: the empty-account-segment ARN and the bare resource name."""
    _assert_no_account_id(mask_arn(leaky), f"mask_arn({leaky!r})")


def test_the_s3_arn_that_published_a_real_account_id():
    """Named on its own because it is the shape that actually shipped.

    `arn:aws:s3:::<name>` has NO account segment, so the old implementation reduced it to
    the bucket name and returned an account id it had done nothing about.
    """
    out = mask_arn(f"arn:aws:s3:::sagemaker-{REGION}-{ACCOUNT}")
    _assert_no_account_id(out, "S3 ARN with an empty account segment")
    # Masking preserves the governance signal: you can still tell WHICH bucket.
    assert out.startswith(f"sagemaker-{REGION}-")
    # Length-preserving, so a downstream truncation offset does not move.
    assert "************" in out


def test_mask_arn_masks_a_bare_resource_name_that_is_not_an_arn():
    """The non-ARN early return used to be an unconditional passthrough."""
    out = mask_arn(f"AmazonSageMakerProvisioning-{ACCOUNT}")
    _assert_no_account_id(out, "bare resource name")
    assert out.startswith("AmazonSageMakerProvisioning-")


def test_the_tail_reduction_is_unchanged():
    """The regression guard for ~90 call sites: the second pass must not change the tail.

    Every caller of `mask_arn` depends on getting the resource identifier back. If the
    account-id pass had been written as a prefix strip or a truncation instead, these
    would move.
    """
    assert mask_arn(f"arn:aws:bedrock:{REGION}:{ACCOUNT}:evaluation-job/my-job-id") == "my-job-id"
    assert mask_arn(f"arn:aws:iam::{ACCOUNT}:role/AvaBackendRole") == "AvaBackendRole"
    assert mask_arn(f"arn:aws:states:{REGION}:{ACCOUNT}:stateMachine:ava-deploy") == "ava-deploy"
    # A plain identifier with no account id in it still passes through untouched.
    assert mask_arn("my-plain-resource-id") == "my-plain-resource-id"
    # Falsy input is returned as-is, which several callers rely on for their `or` fallback.
    assert mask_arn(None) is None
    assert mask_arn("") == ""


def test_mask_account_id_is_idempotent_so_the_callers_that_already_double_mask_are_safe():
    """Three call sites compose `mask_account_id(mask_arn(x))`. They must stay correct."""
    once = mask_arn(f"arn:aws:s3:::sagemaker-{REGION}-{ACCOUNT}")
    assert mask_account_id(once) == once


@pytest.mark.parametrize("leaky", LEAKY_SHAPES)
def test_mask_identity_masks_an_embedded_account_id_too(leaky):
    """`mask_identity` had the same hole, and its random-suffix rule did not close it.

    `<name>-<account>` happened to be caught (the id reads as a random token), but
    `<name>-<account>-x` was not - the trailing token is one character, so the rule
    declines - and in `<role>-<account>-<session>` only the session was masked.
    """
    _assert_no_account_id(mask_identity(leaky), f"mask_identity({leaky!r})")


def test_mask_identity_still_masks_a_random_session_suffix():
    """The account-id pass runs LAST so it cannot disarm the random-token test.

    The test is `any(c.isdigit())`. Masking first would turn a 12-digit session suffix
    into asterisks, the test would stop firing, and the suffix would be published as if it
    were a role name.
    """
    assert mask_identity(f"arn:aws:sts::{ACCOUNT}:assumed-role/ava-role/session-9f3c21a") == (
        "session-****"
    )
    assert mask_identity("plain-username") == "plain-username"


# ───────────────── 2. The order, and the backstop that defuses the inverse ─────────────────


def test_arn_then_account_id_removes_the_role_path_and_the_role_name():
    """The documented order. `mask_aws_error` is the composition, so it is tested as one.

    What must go is the ARN itself, the account id, the `assumed-role` path and the ROLE
    NAME. What deliberately stays is the resource TAIL - here the opaque session token -
    because that is `mask_arn`'s whole contract: reduce to a correlatable identifier rather
    than redact to nothing. Asserting the tail away would be asserting against the design.
    """
    out = mask_aws_error(DENIED_MESSAGE)
    _assert_no_account_id(out, "mask_aws_error")
    assert "arn:aws" not in out, "a full ARN survived the masking"
    assert "assumed-role" not in out, "the role path survived the masking"
    assert "ava-backend-task" not in out, "the role name survived the masking"
    # Reduced to the tail, in the marker form, not passed through.
    assert "[ARN:6b21aa]" in out
    # The diagnostics an operator needs are untouched.
    assert "AccessDeniedException" in out
    assert "sagemaker:ListModels" in out


def test_the_inverse_order_no_longer_leaks_the_role_name():
    """The backstop. This composition is WRONG and must still not leak.

    Two live sites compose it this way (`govern_agentcore_service`, `govern_evals_service`).
    With `_ARN`'s account segment pinned to `\\d{12}`, masking the id first turned the
    segment into asterisks, the ARN stopped matching, and the whole
    `assumed-role/<role>/<session>` string survived. `[^:]*` makes the inverse merely
    redundant - it now produces the same reduction as the correct order.
    """
    inverse = mask_arn_in_text(mask_account_id(DENIED_MESSAGE))
    _assert_no_account_id(inverse, "inverse composition")
    assert "arn:aws" not in inverse
    assert "assumed-role" not in inverse
    assert "ava-backend-task" not in inverse
    # Identical to the correct order, which is the point: the inverse is now redundant.
    assert inverse == mask_aws_error(DENIED_MESSAGE)


def test_an_s3_arn_in_free_text_is_reduced_not_merely_digit_masked():
    """`\\d{12}` never matched an S3 ARN, so one in an error message survived whole."""
    out = mask_arn_in_text(f"denied on resource: arn:aws:s3:::sagemaker-{REGION}-{ACCOUNT}/x")
    assert "arn:aws:s3" not in out, "the S3 ARN survived mask_arn_in_text"
    _assert_no_account_id(out, "S3 ARN in free text")


@pytest.mark.parametrize(
    "fn",
    [mask_account_id, mask_arn, mask_identity, mask_aws_error,
     sanitize_error_message, sanitize_finding_title],
    ids=lambda f: f.__name__,
)
def test_no_twelve_digit_run_survives_any_masking_helper(fn):
    """The assertion whose absence let the leak ship, applied to every public helper."""
    for leaky in LEAKY_SHAPES + [DENIED_MESSAGE]:
        _assert_no_account_id(fn(leaky), f"{fn.__name__}({leaky[:40]!r}...)")


# ───────────────── 3. The partial mask that defeated the scanner ─────────────────


def test_the_old_partial_mask_would_not_have_tripped_the_scanner():
    """Why `<first 4>****<last 4>` is forbidden rather than merely weak.

    Pinned so nobody reintroduces it as a readability improvement. 8 of the 12 digits
    survive, which is enough to identify an account, AND the repo's own gate goes quiet -
    its detector needs a 12-digit RUN. A mask that silences the detector is worse than no
    mask, because the next reviewer sees a green scan.
    """
    partial = f"{ACCOUNT[:4]}****{ACCOUNT[-4:]}"

    # 8 of 12 digits survive.
    assert sum(c.isdigit() for c in partial) == 8
    # And the gate cannot see it.
    assert not SCANNER_ACCOUNT_ID.search(partial), (
        "if this ever matches, the scanner has been widened and this test is obsolete"
    )

    # The canonical helper leaves no digit at all, which is what makes the gate meaningful.
    canonical = mask_account_id(ACCOUNT)
    assert not any(c.isdigit() for c in canonical)
    assert len(canonical) == len(ACCOUNT), "mask_account_id must stay length-preserving"


# ───────────────── 4. GuardDuty: no invented severity, no partial mask ─────────────────


def _gd_client():
    return boto3.client(
        "guardduty",
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(client):
    from services.govern_guardduty_ai_service import GovernGuardDutyAIService

    svc = GovernGuardDutyAIService(region=REGION)
    svc._client = lambda: client
    return svc


def _gd_finding(severity=5.0, confidence=None, bucket=None, finding_id="f-1"):
    """One model-conformant GuardDuty finding on a SageMaker-flavoured bucket.

    Every member required by the botocore `Finding` shape is present, so Stubber validates
    the fixture rather than silently accepting a shape AWS would never send.
    """
    finding = {
        "AccountId": ACCOUNT,
        "Arn": f"arn:aws:guardduty:{REGION}:{ACCOUNT}:detector/d-1/finding/{finding_id}",
        "CreatedAt": "2026-10-20T00:00:00.000Z",
        "Id": finding_id,
        "Region": REGION,
        "SchemaVersion": "2.0",
        "Severity": severity,
        "Type": "Exfiltration:S3/ObjectRead.Unusual",
        "UpdatedAt": "2026-10-21T00:00:00.000Z",
        "Title": "Unusual Bedrock model invocation volume",
        "Description": "An unusual volume of SageMaker reads was observed.",
        "Resource": {
            "ResourceType": "S3Bucket",
            "S3BucketDetails": [{"Name": bucket or f"sagemaker-{REGION}-{ACCOUNT}"}],
        },
        "Service": {"ServiceName": "sagemaker", "Archived": False},
    }
    if confidence is not None:
        finding["Confidence"] = confidence
    return finding


def _stub_one_finding(client, finding):
    s = Stubber(client)
    s.add_response("list_detectors", {"DetectorIds": ["d-1"]})
    s.add_response("list_findings", {"FindingIds": [finding["Id"]]})
    s.add_response("get_findings", {"Findings": [finding]})
    return s


def test_the_account_id_is_fully_masked_not_partially():
    """THE LEAK. `account_id` published 8 of 12 digits as `<first 4>****<last 4>`."""
    client = _gd_client()
    with _stub_one_finding(client, _gd_finding()):
        result = _service(client)._fetch_findings(limit=10)

    assert result.live is True
    assert result.findings, "expected the AI-related finding to be reported"
    _assert_no_account_id(result.findings[0].account_id, "GuardDutyAIFinding.account_id")


def test_a_bucket_name_embedding_the_account_id_is_masked_in_resource_id():
    """The same hole on a second field: `resource_id` is a bare S3 bucket NAME.

    `mask_arn` would not have helped here even before the fix - a bucket name is not an
    ARN - which is exactly why the second pass had to cover the non-ARN path too.
    """
    client = _gd_client()
    with _stub_one_finding(client, _gd_finding()):
        result = _service(client)._fetch_findings(limit=10)

    rid = result.findings[0].resource_id
    _assert_no_account_id(rid, "GuardDutyAIFinding.resource_id")
    # Still identifies WHICH bucket.
    assert rid.startswith(f"sagemaker-{REGION}-")


def test_no_twelve_digit_run_reaches_the_response_anywhere():
    """The whole-response sweep. Any field, not just the two that were known to leak."""
    client = _gd_client()
    with _stub_one_finding(client, _gd_finding()):
        result = _service(client)._fetch_findings(limit=10)

    _assert_no_account_id(result.model_dump_json(), "the serialised response")


def test_a_measured_zero_severity_is_still_low():
    """A measured zero must survive. Only an ABSENT member is unmeasured."""
    from services.govern_guardduty_ai_service import _map_severity

    assert _map_severity(0.0) == "LOW"
    assert _map_severity(0) == "LOW"
    assert _map_severity(1.0) == "MEDIUM"
    assert _map_severity(4.0) == "HIGH"
    assert _map_severity(7.0) == "CRITICAL"
    # And the absence is None, never a band.
    assert _map_severity(None) is None


def test_a_finding_with_no_severity_is_unknown_not_low():
    """THE INVENTED VERDICT. `f.get("Severity", 0)` reported an unlabelled finding as LOW.

    Driven through a plain fake rather than Stubber ON PURPOSE: `Severity` is a REQUIRED
    member of the botocore `Finding` shape, so `Stubber.add_response` rejects a fixture
    that omits it. That makes this the defensive half of the defect - a conformant
    GuardDuty response cannot reach it - and it is still wrong to default, because a
    default makes an absent member indistinguishable from a measured 0.0 and GuardDuty does
    not assign 0.0. The model-conformant half of the identical fabrication is `Confidence`,
    which IS optional and is pinned through Stubber below.
    """
    finding = _gd_finding()
    del finding["Severity"]

    class _Fake:
        def list_detectors(self):
            return {"DetectorIds": ["d-1"]}

        def list_findings(self, **kwargs):
            return {"FindingIds": ["f-1"]}

        def get_findings(self, **kwargs):
            return {"Findings": [finding]}

    result = _service(_Fake())._fetch_findings(limit=10)

    assert result.live is True
    assert result.total == 1, "an unlabelled finding is still a finding"
    assert result.findings[0].severity is None, "an absent severity is None, never 'LOW'"
    # Excluded from the breakdown rather than bucketed into it: `by_severity` carries only
    # bands GuardDuty itself assigned.
    assert result.by_severity == []
    assert result.severity_unknown == 1
    # And the gap is stated, not left to be inferred from the arithmetic.
    assert "no GuardDuty severity" in (result.note or "")


def test_the_severity_buckets_partition_the_total():
    """Three buckets, never two: sum(by_severity) + severity_unknown == total."""
    unlabelled = _gd_finding(finding_id="f-2")
    del unlabelled["Severity"]
    findings = [_gd_finding(severity=8.0, finding_id="f-1"), unlabelled,
                _gd_finding(severity=5.0, finding_id="f-3")]

    class _Fake:
        def list_detectors(self):
            return {"DetectorIds": ["d-1"]}

        def list_findings(self, **kwargs):
            return {"FindingIds": [f["Id"] for f in findings]}

        def get_findings(self, **kwargs):
            return {"Findings": findings}

    result = _service(_Fake())._fetch_findings(limit=10)

    assert result.total == 3
    assert sum(c.count for c in result.by_severity) + result.severity_unknown == result.total
    assert {c.severity: c.count for c in result.by_severity} == {"CRITICAL": 1, "HIGH": 1}
    assert result.severity_unknown == 1


def test_a_missing_confidence_is_none_not_fifty():
    """The model-conformant half of the same fabrication: `Confidence` is not required.

    The frontend already renders a non-number confidence as "not measured" and says so in
    a comment - the backend was the half that invented a value.
    """
    client = _gd_client()
    with _stub_one_finding(client, _gd_finding(confidence=None)):
        result = _service(client)._fetch_findings(limit=10)

    assert result.findings[0].confidence is None


def test_a_measured_zero_confidence_survives_as_zero():
    """A measured 0 is a measurement. `or None` here would have erased it."""
    client = _gd_client()
    with _stub_one_finding(client, _gd_finding(confidence=0)):
        result = _service(client)._fetch_findings(limit=10)

    assert result.findings[0].confidence == 0


# ───────────── 5. The probe layer's local copy, and the shape that escaped it ─────────────
#
# `govern_data_source_probes.sanitize_error` had the ORDER right - ARNs then account ids -
# and the account PATTERN wrong: `\b\d{12}\b`. `\b` is a word-boundary assertion and `_` is
# a word character, so there is no boundary between `AppTag_` and the digit that follows
# it, and the id survived into a field rendered on the Govern landing page. The canonical
# `_ACCOUNT_ID` uses `(?<!\d)...(?!\d)` instead, which asserts on DIGITS and therefore
# fires next to an underscore while still declining inside a longer number.


def _probe_sanitize(message, **kwargs):
    from services import govern_data_source_probes as probes

    return probes.sanitize_error(message, **kwargs)


def test_the_underscore_shape_that_escaped_the_probe_layers_own_rule():
    """THE LEAK, named for the shape measured live: `AppTag_<account>`.

    AWS tag keys and generated resource names concatenate the account id onto a prefix with
    an underscore, so this is a routine shape rather than a contrivance - and it is the one
    `\\b` cannot see.
    """
    _assert_no_account_id(_probe_sanitize(f"AppTag_{ACCOUNT}"), "AppTag_<account>")
    # The same id one character further from the boundary, to show the old pattern was
    # not simply broken everywhere: this one it DID catch, which is why the gap was quiet.
    _assert_no_account_id(_probe_sanitize(f"AppTag {ACCOUNT}"), "AppTag <account>")
    # And embedded mid-message, which is how it actually arrived.
    _assert_no_account_id(
        _probe_sanitize(f"Tag AppTag_{ACCOUNT} on resource is not permitted"),
        "AppTag_<account> mid-message",
    )


def test_the_old_probe_pattern_is_what_let_it_through():
    """States the defect rather than asserting around it, so the fix cannot be undone blind.

    If this ever fails, `\\b\\d{12}\\b` has started matching next to an underscore and the
    whole explanation above is wrong.
    """
    old = re.compile(r"\b\d{12}\b")
    assert not old.search(f"AppTag_{ACCOUNT}"), "the premise of the fix no longer holds"
    # The canonical pattern does see it. Imported, not re-declared, so this tests the gate
    # and not a copy of it.
    from core.security_utils import _ACCOUNT_ID

    assert _ACCOUNT_ID.search(f"AppTag_{ACCOUNT}")
    # Both agree that a 12-digit run inside a longer number is NOT an account id.
    assert not _ACCOUNT_ID.search(f"9{ACCOUNT}9")


@pytest.mark.parametrize("leaky", LEAKY_SHAPES)
def test_the_probe_sanitiser_leaks_none_of_the_known_shapes(leaky):
    _assert_no_account_id(_probe_sanitize(leaky), f"probes.sanitize_error({leaky!r})")


def test_the_probe_sanitiser_masks_a_denied_botocore_message():
    out = _probe_sanitize(DENIED_MESSAGE)
    _assert_no_account_id(out, "probes.sanitize_error(DENIED_MESSAGE)")
    assert "arn:aws" not in out, "a full ARN survived the probe sanitiser"
    assert "assumed-role" not in out
    # The diagnosis an operator needs to act on a red tile is intact.
    assert "AccessDeniedException" in out


def test_the_probe_sanitiser_has_no_masking_regexes_of_its_own():
    """The anti-divergence assertion: there must be exactly one copy of the pattern.

    A second copy is how the leak happened - the local pair was written once and then the
    canonical one was corrected without it. Naming the deleted attributes here means
    re-introducing a local pattern fails a test rather than passing review.
    """
    from services import govern_data_source_probes as probes

    assert not hasattr(probes, "_ACCOUNT_RE"), (
        "a local account-id pattern is back; delegate to core.security_utils instead"
    )
    assert not hasattr(probes, "_ARN_RE"), (
        "a local ARN pattern is back; delegate to core.security_utils instead"
    )


def test_the_probe_sanitiser_keeps_its_own_two_responsibilities():
    """Delegating the masking must not drop why this wrapper exists at all.

    It collapses whitespace (a probe error renders into a single-line tile) and truncates
    to a CALLER-chosen limit - 240 here, 120 from `govern_agentcore_service`. Neither is
    offered by `sanitize_error_message`, which fixes 100 chars and rewrites `/`-paths.
    """
    assert _probe_sanitize("line one\n  line\ttwo") == "line one line two"
    assert len(_probe_sanitize("x" * 400)) == 240
    assert len(_probe_sanitize("x" * 400, limit=120)) == 120
    # Falsy input is a string, not None: `_classify_exception` interpolates the result.
    assert _probe_sanitize("") == ""
    assert _probe_sanitize(None) == ""


def test_the_not_enabled_demotion_still_fires_on_the_masked_message():
    """The one behaviour the marker change could have broken, pinned.

    `_classify_exception` matches `_NOT_ENABLED_HINTS` against the SANITISED text, so
    changing `<account>` to asterisks and `<arn>` to `[ARN:<tail>]` could in principle have
    stopped a hint matching. Firewall Manager is the live case: it reports a missing
    administrator designation as AccessDeniedException "No default admin could be found for
    account <account> ...", which must demote to not_enabled (an enablement step) rather
    than send an operator to fix an IAM policy that is not broken. The account id sits
    inside the matched sentence, which is what makes this worth an assertion.
    """
    from botocore.exceptions import ClientError as _ClientError

    from services import govern_data_source_probes as probes

    exc = _ClientError(
        {
            "Error": {
                "Code": "AccessDeniedException",
                "Message": (
                    f"No default admin could be found for account {ACCOUNT} in "
                    f"Region {REGION}"
                ),
            }
        },
        "ListPolicies",
    )
    status, code, message, remediation = probes._classify_exception(exc)

    assert status == probes.STATUS_NOT_ENABLED
    assert code == "AccessDeniedException"
    assert remediation == "enable-service"
    _assert_no_account_id(message, "FMS not-enabled message")
    # The sentence an operator reads is still the real one.
    assert "No default admin" in message


def test_cost_explorer_resource_granularity_opt_in_is_not_reported_as_an_iam_gap():
    """The second live instance of "an enablement gap wearing a denial's error code".

    Measured on the demo account 2026-11-18: ce:GetCostAndUsageWithResources raises
    AccessDeniedException whose message says resource-level granularity is an OPT-IN,
    settable only from the payer account's Cost Explorer settings page. Classified as
    access_denied with a `grant-iam` remediation, it sent an operator to add a `ce:`
    permission that was already granted -- the sibling `cost-explorer` probe is connected
    on the very same credentials, so the IAM theory is refutable from the same sweep.

    It is also unfixable by any API: there is no `ce` operation that sets this, it takes
    up to 48h to apply, and it locks for 48h after saving. A wrong remediation here costs
    the one lead time that cannot be compressed, which is why this is worth pinning rather
    than leaving to the hint list's general shape.

    The assertion deliberately does NOT include the live message's AWS-side grammatical
    error ("You can be enable this feature"); anchoring on a typo would make the gate
    depend on AWS never fixing it.
    """
    from botocore.exceptions import ClientError as _ClientError

    from services import govern_data_source_probes as probes

    exc = _ClientError(
        {
            "Error": {
                "Code": "AccessDeniedException",
                "Message": (
                    "Resource-level data granularity is an opt-in only feature. You can "
                    "be enable this feature from the PAYER account's Cost Explorer "
                    "Settings page."
                ),
            }
        },
        "GetCostAndUsageWithResources",
    )
    status, code, message, remediation = probes._classify_exception(exc)

    assert status == probes.STATUS_NOT_ENABLED, (
        "an opt-in gap must not read as access_denied: the remediation an operator acts "
        "on is the whole value of the distinction"
    )
    assert code == "AccessDeniedException"
    assert remediation == "enable-service", (
        "remediation must be enable-service, NOT grant-iam -- no IAM change can enable "
        "resource-level granularity"
    )
    # The operator still reads the real sentence, including where to go.
    assert "opt-in only feature" in message
    assert "Cost Explorer" in message

    # ── THE SAME MESSAGE WITH AWS'S GRAMMAR CORRECTED ──
    #
    # Without this, the docstring above is a claim the test does not check. Found by
    # mutation: replacing the hint with the typo string ("you can be enable this feature")
    # left this test GREEN, because the fixture message contains the typo verbatim. So the
    # gate proved the classification worked and proved nothing about WHAT it was anchored
    # on -- precisely the distinction the comment in the source claims to care about.
    #
    # AWS fixing its own grammar is a silent upstream change with no deploy on our side,
    # so the failure it would cause is one nobody would be looking for.
    corrected = _ClientError(
        {
            "Error": {
                "Code": "AccessDeniedException",
                "Message": (
                    "Resource-level data granularity is an opt-in only feature. You can "
                    "enable this feature from the PAYER account's Cost Explorer "
                    "Settings page."
                ),
            }
        },
        "GetCostAndUsageWithResources",
    )
    status2, _code2, _msg2, remediation2 = probes._classify_exception(corrected)
    assert status2 == probes.STATUS_NOT_ENABLED, (
        "classification must survive AWS correcting its own typo -- the hint has to be "
        "anchored on stable wording, not on 'You can be enable'"
    )
    assert remediation2 == "enable-service"


def test_security_lake_service_denial_is_enable_service_and_iam_denials_are_not():
    """A service-level `AccessDeniedException` must not send an operator to fix IAM.

    Measured live on the demo account 2026-11-21: `securitylake:ListDataLakes` raises
    `AccessDeniedException` "The request failed because your account is not authorized to
    perform this operation." Security Lake refuses because the account is not the
    organization's DELEGATED ADMINISTRATOR, which is an Organizations enablement step.

    **PROOF THAT IT IS NOT IAM, which is what licenses the demotion:** the same call run as
    an `AdministratorAccess` principal returns the IDENTICAL error with the IDENTICAL
    message. An Admin principal cannot be missing an IAM action. The old `grant-iam` hint
    was worse than no hint -- the template already declares the action (on a role nothing
    deploys), so an operator could "verify the grant exists", change nothing, and then
    suspect the policy rather than the hint.

    WHAT THE SECOND HALF PROVES, AND WHAT IT DOES NOT. The IAM cases below prove the
    demotion is not over-broad against every real denial shape available: `is not
    authorized to perform: <action>` with and without a trailing resource clause, and
    EC2's `UnauthorizedOperation` "You are not authorized to perform this operation."
    Demoting any of those would hide a genuine missing grant behind an enablement hint,
    which is the one outcome worse than the `grant-iam` bug this test fixes.

    **A SURVIVING MUTATION, RECORDED ON PURPOSE.** Shortening the hint to "is not
    authorized to perform this operation" -- dropping "your account" -- leaves this test
    GREEN. An earlier version of this docstring claimed "your account" was the whole
    discriminator and that the shorter form would match IAM messages; **that was wrong and
    the mutation caught it.** Real IAM messages say either "... is not authorized to
    perform: securitylake:ListDataLakes" (colon, then the action) or "You **are** not
    authorized ..." -- neither contains the substring "is not authorized to perform this
    operation". So the two anchors are empirically equivalent here.

    The longer anchor is kept because it can only ever be narrower, not because a test
    distinguishes it. Separating them would need a fixture message of the shape "<some
    singular subject> is not authorized to perform this operation", and **no AWS service
    is known to emit that** -- inventing one would be a gate that proves nothing about
    reality, the failure mode this repo already has a worked example of. If such a message
    is ever observed, add it here and the mutation becomes killable.
    """
    from botocore.exceptions import ClientError as _ClientError

    from services import govern_data_source_probes as probes

    # ── The service-level denial: demote ──
    exc = _ClientError(
        {
            "Error": {
                "Code": "AccessDeniedException",
                "Message": (
                    "The request failed because your account is not authorized to "
                    "perform this operation."
                ),
            }
        },
        "ListDataLakes",
    )
    status, code, message, remediation = probes._classify_exception(exc)

    assert status == probes.STATUS_NOT_ENABLED, (
        "a delegated-administrator gap must not read as access_denied: no IAM change can "
        "fix it, and the remediation an operator acts on is the whole value here"
    )
    assert code == "AccessDeniedException"
    assert remediation == "enable-service", (
        "remediation must be enable-service, NOT grant-iam -- an AdministratorAccess "
        "principal gets this same denial, so IAM is provably not the cause"
    )
    # The operator still reads the real sentence rather than a summary of it.
    assert "your account is not authorized" in message

    # ── IAM-shaped denials: must STAY access_denied / grant-iam ──
    #
    # Three real shapes. The resource clause is optional in AWS's message, and EC2 uses a
    # different error code AND a different subject ("You are" rather than "User: ... is"),
    # so all three are distinct opportunities for an over-broad hint to misfire.
    iam_shaped = (
        (
            "AccessDeniedException",
            "User: arn:aws:sts::123456789012:assumed-role/task/abc is not authorized to "
            "perform: securitylake:ListDataLakes on resource: "
            "arn:aws:securitylake:us-east-1:123456789012:data-lake/default",
        ),
        (
            "AccessDeniedException",
            "User: arn:aws:iam::123456789012:user/bob is not authorized to perform: "
            "fms:ListPolicies",
        ),
        # EC2. `UnauthorizedOperation` is in DENIAL_CODES, and this is the literal
        # message: a real IAM gap whose wording is closest to the service-level one.
        ("UnauthorizedOperation", "You are not authorized to perform this operation."),
    )
    for err_code, raw in iam_shaped:
        iam_exc = _ClientError(
            {"Error": {"Code": err_code, "Message": raw}},
            "Op",
        )
        iam_status, _c, iam_message, iam_remediation = probes._classify_exception(iam_exc)
        assert iam_status == probes.STATUS_ACCESS_DENIED, (
            f"a real IAM denial must stay access_denied, got {iam_status} for {raw[:60]!r} "
            "-- demoting it would hide a genuine missing grant behind an enablement hint"
        )
        assert iam_remediation == "grant-iam", (
            f"a real IAM denial must keep grant-iam, got {iam_remediation!r}"
        )
        # Masking still applies, and must not itself introduce the hint's anchor text.
        assert "123456789012" not in iam_message, "the account id must be masked"
        assert "your account" not in iam_message, (
            "if masking ever rewrote an ARN to the words 'your account', the hint above "
            "would start matching IAM denials -- assert it does not"
        )


def test_a_fully_labelled_scan_carries_no_unknown_caveat():
    """A reader cannot tell a reflexive caveat from a real one, so it must not appear."""
    client = _gd_client()
    with _stub_one_finding(client, _gd_finding(severity=8.0, confidence=90)):
        result = _service(client)._fetch_findings(limit=10)

    assert result.severity_unknown == 0
    assert result.note is None
    assert [(c.severity, c.count) for c in result.by_severity] == [("CRITICAL", 1)]


# ───────────────── 5. A log is not exempt ─────────────────


def test_a_failed_paged_read_logs_a_masked_error(caplog):
    """`core/aws_paging` is the shared path nearly every Govern read goes through.

    Its own docstring promises the raw text "stays on `error` for logging, where masking is
    applied at the point of use". This is that point, and it was interpolating the
    exception bare.
    """
    sm = boto3.client(
        "sagemaker", region_name=REGION,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )
    s = Stubber(sm)
    s.add_client_error(
        "list_models",
        service_error_code="AccessDeniedException",
        service_message=(
            f"User: arn:aws:sts::{ACCOUNT}:assumed-role/ava-backend-task/6b21aa is not "
            f"authorized to perform: sagemaker:ListModels"
        ),
        http_status_code=403,
    )
    s.activate()

    with caplog.at_level(logging.WARNING, logger="core.aws_paging"):
        result = paginate_bounded(sm, "list_models", "Models")

    assert result.failed is True
    logged = "\n".join(r.getMessage() for r in caplog.records)
    assert logged, "expected the failure to be logged at all"
    _assert_no_account_id(logged, "core.aws_paging log line")
    assert "assumed-role" not in logged
    assert "ava-backend-task" not in logged
    # Still names the grant, which is the entire reason the line exists.
    assert "AccessDeniedException" in logged
    assert "sagemaker:ListModels" in logged


def test_a_failed_manual_paged_read_logs_a_masked_error_too(caplog):
    """The second branch. `paginate_bounded_manual` had the identical bare interpolation.

    Fixing only the paginator branch would have left every non-paginable operation - the
    reason that function exists - still publishing the caller's ARN to the log.
    """
    from core.aws_paging import paginate_bounded_manual

    glue = boto3.client(
        "glue", region_name=REGION,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )
    s = Stubber(glue)
    s.add_client_error(
        "list_data_quality_rulesets",
        service_error_code="AccessDeniedException",
        service_message=(
            f"User: arn:aws:sts::{ACCOUNT}:assumed-role/ava-backend-task/6b21aa is not "
            f"authorized to perform: glue:ListDataQualityRulesets"
        ),
        http_status_code=400,
    )
    s.activate()

    with caplog.at_level(logging.WARNING, logger="core.aws_paging"):
        result = paginate_bounded_manual(
            glue, "list_data_quality_rulesets", "Rulesets", MaxResults=1000,
        )

    assert result.failed is True
    logged = "\n".join(r.getMessage() for r in caplog.records)
    assert logged, "expected the failure to be logged at all"
    _assert_no_account_id(logged, "paginate_bounded_manual log line")
    assert "assumed-role" not in logged
    assert "ava-backend-task" not in logged
    assert "AccessDeniedException" in logged


def test_the_security_hub_inventory_guard_logs_a_masked_error(caplog):
    """`_guarded` wraps client construction, where a credential fault quotes the ARN."""
    from services.govern_security_hub_ai_service import GovernSecurityHubAIService

    def _raise():
        raise RuntimeError(DENIED_MESSAGE)

    with caplog.at_level(logging.WARNING, logger="services.govern_security_hub_ai_service"):
        read = GovernSecurityHubAIService._guarded("AI inventory", _raise)

    assert read.failed is True
    logged = "\n".join(r.getMessage() for r in caplog.records)
    assert logged, "expected the failure to be logged at all"
    _assert_no_account_id(logged, "security hub _guarded log line")
    assert "assumed-role" not in logged
    assert "ava-backend-task" not in logged
