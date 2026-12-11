"""Automated Reasoning: policies EXISTING is not guardrails USING them.

The defect class this file pins is the one eight auto-detection probes in
`govern_compliance_service` were just fixed for: deriving coverage from a resource
existing. `bedrock:ListAutomatedReasoningPolicies` answers "does a policy exist"; only
`bedrock:GetGuardrail` answers "does anything enforce it", because `ListGuardrails`
summaries carry no `automatedReasoningPolicy` member. Measured on the reference account
2026-10-23: 1 policy exists, 0 of 7 guardrails reference it. An existence probe would
have reported that account as covered.

The second defect pinned here is the three-bucket one from `core/guardrail_coverage`: a
`GetGuardrail` that was refused must be UNMEASURED - out of both numerator and
denominator - and must stay distinguishable from a guardrail that was read and found to
have nothing attached. One is a finding about the customer's account, the other is a
finding about AVA's permissions, and collapsing them means AVA invents the first.

These tests drive REAL botocore clients through `Stubber`, like
test_govern_agentcore_posture_envelope.py and test_govern_scp_truncation.py, because the
behaviour under test rests on how botocore reports a denial and on whether a response
field is even present - both of which a hand-written fake client would get to decide for
itself. Stubber also validates fixtures against the response shape, so a fixture missing
a required member fails the TEST with ParamValidationError; that reads like a code bug and
is not one. See `_guardrail_detail` for the nine members GetGuardrail requires.

Never a real account id: 123456789012 throughout.
"""

from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

from services import govern_automated_reasoning_service as mod
from services.govern_automated_reasoning_service import GovernAutomatedReasoningService

NOW = datetime(2026, 10, 23, tzinfo=timezone.utc)

ACCOUNT = "123456789012"
# `[a-z0-9]{12}`, enforced by botocore against the ARN pattern on both the inventory
# summary and the attached-policies list member.
POLICY_ID = "abc123def456"
POLICY_ARN = f"arn:aws:bedrock:us-east-1:{ACCOUNT}:automated-reasoning-policy/{POLICY_ID}"


def _client():
    return boto3.client(
        "bedrock",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _service(client):
    svc = GovernAutomatedReasoningService(region="us-east-1")
    svc._bedrock_client = lambda: client
    return svc


def _policy_summary(policy_id=POLICY_ID, name="ar-policy-1"):
    """`policyArn`, `name`, `version`, `policyId`, `createdAt`, `updatedAt` are required."""
    return {
        "policyArn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:automated-reasoning-policy/{policy_id}",
        "name": name,
        "version": "DRAFT",
        "policyId": policy_id,
        "createdAt": NOW,
        "updatedAt": NOW,
    }


def _guardrail_summary(gid="gr1abc", name="gr-1", version="DRAFT"):
    """`id`, `arn`, `status`, `name`, `version`, `createdAt`, `updatedAt` are required.

    `name` is pattern `[0-9a-zA-Z-_]+` (no dots) and `id` is `[a-z0-9]+`.
    """
    return {
        "id": gid,
        "arn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{gid}",
        "status": "READY",
        "name": name,
        "version": version,
        "createdAt": NOW,
        "updatedAt": NOW,
    }


def _guardrail_detail(gid="gr1abc", name="gr-1", version="DRAFT", ar_policies=None, threshold=None):
    """GetGuardrail requires nine members even though this check reads one optional one.

    `automatedReasoningPolicy` is OMITTED unless `ar_policies` is given - which is exactly
    what the live account returns for an unattached guardrail: the key is absent, not
    present-and-empty. The list member has min 1 / max 2, so an empty list is not a legal
    fixture and `attached=False` has to be expressed by absence.
    """
    out = {
        "name": name,
        "guardrailId": gid,
        "guardrailArn": f"arn:aws:bedrock:us-east-1:{ACCOUNT}:guardrail/{gid}",
        "version": version,
        "status": "READY",
        "createdAt": NOW,
        "updatedAt": NOW,
        "blockedInputMessaging": "blocked",
        "blockedOutputsMessaging": "blocked",
    }
    if ar_policies:
        ar = {"policies": list(ar_policies)}
        if threshold is not None:
            ar["confidenceThreshold"] = threshold
        out["automatedReasoningPolicy"] = ar
    return out


def _assert_invariants(r):
    """The three-bucket arithmetic, checked on every response this file produces.

    Asserted here rather than once per test so no case can quietly publish buckets that
    do not sum. When nothing answered the buckets are None, which is the other half of the
    contract: `0` is reserved for measured-and-zero.
    """
    if r.guardrails_measured is None:
        assert r.guardrails_protected is None
        assert r.guardrails_unprotected is None
        assert r.coverage_pct is None
        return
    assert r.guardrails_total is not None
    assert r.guardrails_measured + (r.guardrails_unmeasured or 0) == r.guardrails_total
    if r.guardrails_measured == 0 and r.guardrails_total == 0:
        # An account with NO guardrails. All four buckets are genuinely measured values
        # over an empty set, so 0 is correct here and None would be wrong - this is the
        # one place a zero `protected` is a measurement rather than a missing one. There
        # is still no percentage, because 0/0 is not 0.
        assert r.guardrails_protected == 0
        assert r.guardrails_unprotected == 0
        assert r.guardrails_unmeasured == 0
        assert r.coverage_pct is None
    elif r.guardrails_measured == 0:
        # Guardrails EXIST and none answered: protected/unprotected are unknown, NOT zero.
        assert r.guardrails_protected is None
        assert r.guardrails_unprotected is None
        assert r.coverage_pct is None
    else:
        assert r.guardrails_protected + r.guardrails_unprotected == r.guardrails_measured
        assert r.coverage_pct is not None
    assert min(
        v for v in (
            r.guardrails_total, r.guardrails_measured,
            r.guardrails_protected, r.guardrails_unprotected, r.guardrails_unmeasured,
        ) if v is not None
    ) >= 0


# ───────────────────────── the headline finding ─────────────────────────


def test_policies_exist_but_no_guardrail_attaches_one_is_not_a_pass():
    """The live reference-account shape, and the whole reason this surface exists.

    1 policy exists; every guardrail is readable and references none. Attachment must
    report a measured 0, the verdict must not pass, and the note must say out loud that
    existence is not enforcement."""
    stub = Stubber(c := _client())
    stub.add_response(
        "list_automated_reasoning_policies",
        {"automatedReasoningPolicySummaries": [_policy_summary()]},
    )
    stub.add_response("list_guardrails", {"guardrails": [
        _guardrail_summary("gr1abc", "gr-1"), _guardrail_summary("gr2abc", "gr-2"),
    ]})
    stub.add_response("get_guardrail", _guardrail_detail("gr1abc", "gr-1"))
    stub.add_response("get_guardrail", _guardrail_detail("gr2abc", "gr-2"))

    with stub:
        r = _service(c)._fetch_coverage()

    _assert_invariants(r)
    # Fact 1: the inventory is live and non-empty.
    assert r.policy_inventory_live is True
    assert r.policies_total == 1
    # Fact 2: measured, and measured to be zero.
    assert r.attachment_live is True
    assert (r.guardrails_total, r.guardrails_measured) == (2, 2)
    assert r.guardrails_protected == 0
    assert r.guardrails_unprotected == 2
    assert r.guardrails_unmeasured == 0
    assert r.coverage_pct == 0.0
    # The shared ladder in core/guardrail_coverage, not a local one.
    assert r.verdict == "every-measured-agent-unprotected"
    assert r.outcome == "fail"
    assert r.live is True
    assert r.sources_measured == 2 and r.sources_total == 2
    # Singular agreement on BOTH the noun and the verb. The first version of this string
    # shipped to the live endpoint as "1 Automated Reasoning policy exist in this account",
    # which is the headline of a customer-facing finding.
    assert "1 Automated Reasoning policy exists but no measured guardrail references it" in r.note
    assert "nothing in this region enforces it." in r.note
    assert "1 Automated Reasoning policy exists in this account and region" in r.evidence
    # And the policy row says it is attached to nothing - measured, because attachment was.
    assert r.policies[0].attached_guardrail_count == 0


def test_an_attached_policy_is_counted_against_the_policy_it_is_attached_to():
    """The positive arm. Also pins the inventory<->attachment join, which has to tolerate
    a version-qualified attached ARN against an unqualified inventory ARN."""
    stub = Stubber(c := _client())
    stub.add_response(
        "list_automated_reasoning_policies",
        {"automatedReasoningPolicySummaries": [_policy_summary()]},
    )
    stub.add_response("list_guardrails", {"guardrails": [
        _guardrail_summary("gr1abc", "gr-1"), _guardrail_summary("gr2abc", "gr-2"),
    ]})
    # One attaches the base ARN, the other the SAME policy at version 3. A raw string join
    # would miss the second and report the policy as used once.
    stub.add_response(
        "get_guardrail",
        _guardrail_detail("gr1abc", "gr-1", ar_policies=[POLICY_ARN], threshold=0.75),
    )
    stub.add_response(
        "get_guardrail",
        _guardrail_detail("gr2abc", "gr-2", ar_policies=[f"{POLICY_ARN}:3"]),
    )

    with stub:
        r = _service(c)._fetch_coverage()

    _assert_invariants(r)
    assert r.guardrails_protected == 2
    assert r.guardrails_unprotected == 0
    assert r.coverage_pct == 100.0
    assert r.verdict == "fully-covered"
    assert r.outcome == "pass"
    assert r.policies[0].attached_guardrail_count == 2
    assert r.attachments[0].confidence_threshold == 0.75
    # Threshold is optional in the API, so None on an ATTACHED guardrail means "service
    # default", not "unmeasured". Both arms present in one response, on purpose.
    assert r.attachments[1].attached is True
    assert r.attachments[1].confidence_threshold is None


# ───────────── the unmeasured bucket: a refused read is not a zero ─────────────


def test_an_unreadable_getguardrail_is_unmeasured_not_unattached():
    """Three guardrails: one readable+unattached, one readable+attached, one refused.

    The refused one must not land in `unprotected`. If it did, AVA would report a
    coverage shortfall it never observed - and the number would move when a permission
    changed, with nothing on the response to say why."""
    stub = Stubber(c := _client())
    stub.add_response(
        "list_automated_reasoning_policies",
        {"automatedReasoningPolicySummaries": [_policy_summary()]},
    )
    stub.add_response("list_guardrails", {"guardrails": [
        _guardrail_summary("gr1abc", "gr-1"),
        _guardrail_summary("gr2abc", "gr-2"),
        _guardrail_summary("gr3abc", "gr-3"),
    ]})
    stub.add_response("get_guardrail", _guardrail_detail("gr1abc", "gr-1"))
    stub.add_response(
        "get_guardrail", _guardrail_detail("gr2abc", "gr-2", ar_policies=[POLICY_ARN])
    )
    stub.add_client_error("get_guardrail", service_error_code="AccessDeniedException")

    with stub:
        r = _service(c)._fetch_coverage()

    _assert_invariants(r)
    assert r.guardrails_total == 3
    assert r.guardrails_measured == 2          # the DENOMINATOR, not 3
    assert r.guardrails_protected == 1
    assert r.guardrails_unprotected == 1       # the refused one is NOT here
    assert r.guardrails_unmeasured == 1
    assert r.coverage_pct == 50.0              # 1/2, not 1/3
    assert r.verdict == "some-measured-agents-unprotected"
    assert r.outcome == "partial"

    refused = next(a for a in r.attachments if a.guardrail_id == "gr3abc")
    assert refused.attached is None            # tri-state: never False
    assert refused.policy_count is None
    assert "AccessDenied" in refused.unmeasured_reason
    assert "refused or failed for 1 of 3 guardrails" in r.note
    assert "unknown rather than absent" in r.note


def test_every_getguardrail_refused_is_not_a_measured_zero():
    """The case the three-bucket rule exists for. Attachment is UNMEASURED: no bucket may
    claim a value, `coverage_pct` must be absent, and the verdict must not be a shortfall
    finding - it must be "not measured"."""
    stub = Stubber(c := _client())
    stub.add_response(
        "list_automated_reasoning_policies",
        {"automatedReasoningPolicySummaries": [_policy_summary()]},
    )
    stub.add_response("list_guardrails", {"guardrails": [
        _guardrail_summary("gr1abc", "gr-1"), _guardrail_summary("gr2abc", "gr-2"),
    ]})
    stub.add_client_error("get_guardrail", service_error_code="AccessDeniedException")
    stub.add_client_error("get_guardrail", service_error_code="AccessDeniedException")

    with stub:
        r = _service(c)._fetch_coverage()

    _assert_invariants(r)
    assert r.guardrails_total == 2
    assert r.guardrails_measured == 0          # 0 ANSWERED - itself a measured fact
    assert r.guardrails_protected is None      # but coverage is unknown, not zero
    assert r.guardrails_unprotected is None
    assert r.guardrails_unmeasured == 2
    assert r.coverage_pct is None
    assert r.verdict == "coverage-not-measured"
    assert r.outcome == "partial"
    assert r.attachment_live is False
    # The inventory still answered, so `live` is a FLOOR - and the envelope says so.
    assert r.live is True
    assert r.sources_measured == 1
    assert "1 of 2 sources answered" in r.note
    assert "floor" in r.note


def test_a_measured_zero_and_an_unmeasured_read_are_distinguishable_on_the_wire():
    """Both responses report zero Automated Reasoning coverage. A consumer must be able to
    tell which one is a finding about the account. This is the pair, side by side."""
    def _measured_zero():
        stub = Stubber(c := _client())
        stub.add_response("list_automated_reasoning_policies",
                          {"automatedReasoningPolicySummaries": []})
        stub.add_response("list_guardrails", {"guardrails": [_guardrail_summary()]})
        stub.add_response("get_guardrail", _guardrail_detail())
        with stub:
            return _service(c)._fetch_coverage()

    def _unmeasured():
        stub = Stubber(c := _client())
        stub.add_client_error("list_automated_reasoning_policies",
                              service_error_code="AccessDeniedException")
        stub.add_response("list_guardrails", {"guardrails": [_guardrail_summary()]})
        stub.add_client_error("get_guardrail", service_error_code="AccessDeniedException")
        with stub:
            return _service(c)._fetch_coverage()

    measured, unmeasured = _measured_zero(), _unmeasured()
    _assert_invariants(measured)
    _assert_invariants(unmeasured)

    # Measured: the inventory is really empty and the guardrail really has nothing.
    assert measured.policies_total == 0           # 0, not None
    assert measured.policy_inventory_live is True
    assert measured.guardrails_measured == 1
    assert measured.guardrails_protected == 0     # 0, not None
    assert measured.coverage_pct == 0.0
    assert measured.sources_measured == 2
    assert measured.live is True

    # Unmeasured: nobody could look. Every count that would read as a measurement is None.
    assert unmeasured.policies_total is None      # None, not 0
    assert unmeasured.policy_inventory_live is False
    assert unmeasured.guardrails_protected is None
    assert unmeasured.coverage_pct is None
    assert unmeasured.sources_measured == 0
    assert unmeasured.live is False

    # And the two are not confusable by any single field a card might bind to.
    assert (measured.policies_total, measured.coverage_pct, measured.live) != (
        unmeasured.policies_total, unmeasured.coverage_pct, unmeasured.live
    )


# ───────────────────────── the caps, and their disclosure ─────────────────────────


def test_the_getguardrail_count_cap_is_disclosed_and_skips_count_as_unmeasured(monkeypatch):
    """The N+1 bound. Guardrails past the cap are UNMEASURED, so a performance decision
    cannot manufacture a coverage finding - and the note has to name the cap, because a
    silently truncated fan-out looks exactly like a measured shortfall."""
    monkeypatch.setattr(mod, "_ATTACH_MAX_GUARDRAILS", 2)

    stub = Stubber(c := _client())
    stub.add_response("list_automated_reasoning_policies",
                      {"automatedReasoningPolicySummaries": [_policy_summary()]})
    stub.add_response("list_guardrails", {"guardrails": [
        _guardrail_summary(f"gr{i}abc", f"gr-{i}") for i in range(1, 5)
    ]})
    # Only two GetGuardrail calls are stubbed. Stubber raises UnStubbedResponseError on a
    # third, so the cap is proven by the absence of a call rather than by a counter.
    stub.add_response("get_guardrail", _guardrail_detail("gr1abc", "gr-1"))
    stub.add_response("get_guardrail",
                      _guardrail_detail("gr2abc", "gr-2", ar_policies=[POLICY_ARN]))

    with stub:
        r = _service(c)._fetch_coverage()
    stub.assert_no_pending_responses()

    _assert_invariants(r)
    assert r.guardrails_total == 4
    assert r.guardrails_measured == 2
    assert r.guardrails_protected == 1
    assert r.guardrails_unprotected == 1
    assert r.guardrails_unmeasured == 2
    assert r.coverage_pct == 50.0               # over the MEASURED 2, not the listed 4
    assert "2 of 4 guardrails were not read" in r.note
    assert "per-request cap of 2 GetGuardrail calls" in r.note
    assert "unmeasured, not as unattached" in r.note
    skipped = [a for a in r.attachments if a.attached is None]
    assert len(skipped) == 2
    assert all("cap" in a.unmeasured_reason for a in skipped)


def test_the_attachment_time_budget_is_disclosed_and_makes_nothing_unattached(monkeypatch):
    """A zero budget means the deadline is already past on the first guardrail, so no
    GetGuardrail is issued at all. Every guardrail is unmeasured and the walk says so."""
    monkeypatch.setattr(mod, "_ATTACH_BUDGET_S", 0.0)

    stub = Stubber(c := _client())
    stub.add_response("list_automated_reasoning_policies",
                      {"automatedReasoningPolicySummaries": []})
    stub.add_response("list_guardrails", {"guardrails": [
        _guardrail_summary("gr1abc", "gr-1"), _guardrail_summary("gr2abc", "gr-2"),
    ]})

    with stub:
        r = _service(c)._fetch_coverage()
    stub.assert_no_pending_responses()          # no GetGuardrail was issued

    _assert_invariants(r)
    assert r.guardrails_measured == 0
    assert r.guardrails_unmeasured == 2
    assert r.guardrails_unprotected is None
    assert r.verdict == "coverage-not-measured"
    assert "attachment-read budget was reached" in r.note
    assert "unmeasured, not as unattached" in r.note


# ───────────────────────── the fully failed reads ─────────────────────────


def test_both_lists_failing_writes_live_false_and_offers_no_count():
    """Nothing answered. `live` must be False and no field on the response may carry a
    number a card could render as a measurement."""
    stub = Stubber(c := _client())
    stub.add_client_error("list_automated_reasoning_policies",
                          service_error_code="AccessDeniedException")
    stub.add_client_error("list_guardrails", service_error_code="AccessDeniedException")

    with stub:
        r = _service(c)._fetch_coverage()

    _assert_invariants(r)
    assert r.live is False
    assert r.sources_measured == 0 and r.sources_total == 2
    assert r.policies_total is None
    assert r.guardrails_total is None
    assert r.guardrails_measured is None
    assert r.guardrails_protected is None
    assert r.guardrails_unprotected is None
    assert r.guardrails_unmeasured is None
    assert r.coverage_pct is None
    assert r.policies == [] and r.attachments == []
    assert r.verdict == "coverage-not-measured"
    assert r.outcome != "pass"
    assert "no count on this response is a measurement" in r.note
    # The note names the CODE AWS returned and the action it returned it on, which is a
    # stronger claim than the "bedrock:ListAutomatedReasoningPolicies may not be granted"
    # this replaced: that sentence was a guess the call site made after discarding the
    # error code, and it read identically for a throttle or an unreachable endpoint.
    assert "AccessDeniedException" in r.note
    assert "bedrock:ListAutomatedReasoningPolicies" in r.note
    # ...and still stops short of asserting the grant is missing, because an error code
    # cannot establish that - several services report "not enabled" as a denial.
    assert "Grant that action" in r.note


def test_a_failed_guardrail_list_is_not_an_account_with_no_guardrails():
    """ListGuardrails failing while the inventory answers. The inventory count stands;
    attachment must be absent rather than zero, and the note must say the difference."""
    stub = Stubber(c := _client())
    stub.add_response("list_automated_reasoning_policies",
                      {"automatedReasoningPolicySummaries": [_policy_summary()]})
    stub.add_client_error("list_guardrails", service_error_code="AccessDeniedException")

    with stub:
        r = _service(c)._fetch_coverage()

    _assert_invariants(r)
    assert r.policies_total == 1
    assert r.guardrails_total is None            # None, not 0
    assert r.guardrails_measured is None
    assert r.attachment_live is False
    assert r.coverage_pct is None
    assert r.verdict == "coverage-not-measured"
    assert r.outcome != "pass"
    assert "this is not a report of zero" in r.note
    # The policy row must NOT claim it is attached to nothing - attachment never ran.
    assert r.policies[0].attached_guardrail_count is None
    assert "existence is the only fact here and it is not coverage" in r.evidence


def test_no_guardrails_in_the_account_uses_the_shared_no_guardrail_arm():
    """An account with a policy and no guardrails is a MEASURED attachment answer - there
    is nothing that could carry it - and it still does not pass. Uses the same
    NO_GUARDRAIL_IN_ACCOUNT verdict as the per-agent check rather than a local arm."""
    stub = Stubber(c := _client())
    stub.add_response("list_automated_reasoning_policies",
                      {"automatedReasoningPolicySummaries": [_policy_summary()]})
    stub.add_response("list_guardrails", {"guardrails": []})

    with stub:
        r = _service(c)._fetch_coverage()

    _assert_invariants(r)
    assert r.guardrails_total == 0
    assert r.guardrails_measured == 0
    assert r.guardrails_unmeasured == 0
    assert r.attachment_live is True             # the question WAS answered
    assert r.verdict == "no-guardrail-in-account"
    assert r.outcome == "fail"
    assert r.sources_measured == 2
    assert "no guardrails in this account" in r.evidence


# ───────────────────────── masking and request shape ─────────────────────────


def test_no_account_id_reaches_the_response():
    """Policy ARNs structurally contain the account id, and an AccessDenied message quotes
    the caller's own role ARN. Nothing on this response may carry 123456789012."""
    stub = Stubber(c := _client())
    stub.add_response("list_automated_reasoning_policies",
                      {"automatedReasoningPolicySummaries": [_policy_summary()]})
    stub.add_response("list_guardrails", {"guardrails": [_guardrail_summary()]})
    stub.add_response("get_guardrail", _guardrail_detail(ar_policies=[POLICY_ARN]))

    with stub:
        r = _service(c)._fetch_coverage()

    blob = r.model_dump_json()
    assert ACCOUNT not in blob
    # Masked, but still correlatable: the policy id survives, which is the point of using
    # mask_account_id here rather than mask_arn (mask_arn keeps only the segment after the
    # final ':', which for a versioned policy ARN is the version number).
    assert POLICY_ID in blob
    assert "************" in r.policies[0].policy_arn
    assert POLICY_ID in r.policies[0].policy_arn


def test_the_version_listguardrails_reported_is_the_version_read():
    """Attachment is version-specific, so the row and the config it describes must be the
    same object. Pinned with expected_params - a hardcoded DRAFT would measure a different
    configuration than the one the row names."""
    stub = Stubber(c := _client())
    stub.add_response("list_automated_reasoning_policies",
                      {"automatedReasoningPolicySummaries": []})
    stub.add_response("list_guardrails", {"guardrails": [
        _guardrail_summary("gr1abc", "gr-1", version="4"),
    ]})
    stub.add_response(
        "get_guardrail",
        _guardrail_detail("gr1abc", "gr-1", version="4", ar_policies=[POLICY_ARN]),
        expected_params={"guardrailIdentifier": "gr1abc", "guardrailVersion": "4"},
    )

    with stub:
        r = _service(c)._fetch_coverage()

    stub.assert_no_pending_responses()
    assert r.attachments[0].version == "4"
    assert r.attachments[0].attached is True
    assert "a different published version can carry a different policy set" in r.evidence


def test_the_page_size_is_within_the_service_model_maximum():
    """`maxResults` is min 1 / max 1000 on both list operations, per the pinned botocore
    service model. A page size over the maximum is a ParamValidationError at runtime, and
    one well under it silently becomes a ceiling on a reported total."""
    assert 1 <= mod._PAGE <= 1000
    assert mod._POLICY_MAX_ITEMS >= mod._PAGE
    assert mod._GUARDRAIL_MAX_ITEMS >= mod._PAGE


def test_verify_buckets_declines_rather_than_publishing_arithmetic_that_does_not_sum():
    """The guard on the one identity `_buckets` cannot make structural: a row count that
    disagrees with the listed total. It must refuse, not publish."""
    assert GovernAutomatedReasoningService._verify_buckets(2, 1, 1, 0, 2) is True
    assert GovernAutomatedReasoningService._verify_buckets(2, 1, 1, 1, 2) is False   # sums to 3
    assert GovernAutomatedReasoningService._verify_buckets(3, 1, 1, 0, 3) is False   # 3 != 1+1
    assert GovernAutomatedReasoningService._verify_buckets(2, 3, -1, 0, 2) is False  # negative


def test_buckets_are_derived_from_the_rows_so_the_identities_are_structural():
    """`measured == protected + unprotected` and `measured + unmeasured == total` hold for
    any tri-state row set, because those are the only three values `attached` can take."""
    from models.govern_automated_reasoning import GuardrailAutomatedReasoningAttachment as Row

    rows = [
        Row(guardrail_id="a", name="a", attached=True, policy_count=1),
        Row(guardrail_id="b", name="b", attached=False, policy_count=0),
        Row(guardrail_id="c", name="c", attached=False, policy_count=0),
        Row(guardrail_id="d", name="d", unmeasured_reason="refused"),
    ]
    measured, protected, unprotected, unmeasured = GovernAutomatedReasoningService._buckets(rows, 4)
    assert (measured, protected, unprotected, unmeasured) == (3, 1, 2, 1)
    assert measured == protected + unprotected
    assert measured + unmeasured == 4


@pytest.mark.parametrize("raw,expected", [
    (f"{POLICY_ARN}", POLICY_ID),
    (f"{POLICY_ARN}:3", POLICY_ID),
    (f"arn:aws:bedrock:us-east-1:************:automated-reasoning-policy/{POLICY_ID}", POLICY_ID),
    (None, ""),
])
def test_the_policy_join_key_survives_masking_and_a_version_suffix(raw, expected):
    """The inventory ARN is masked before the join runs and an attached ARN may be
    version-qualified. Both have to reduce to the same key, or every versioned attachment
    would be missed and the policy would report `attached_guardrail_count` 0 - a
    measured-looking zero produced by string handling."""
    assert mod._policy_key(raw) == expected
