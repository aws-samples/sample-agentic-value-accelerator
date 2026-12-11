"""Security Hub CSPM standards: enablement vs verdict, the empty posture, and the identity.

NO AWS CALL IS MADE. Every test drives a hand-written fake client installed on
`GovernCspmStandardsService._client` - **the attribute the source actually consults**,
verified by reading `_securityhub()`:

    def _securityhub(self):
        if self._client is None:
            self._client = aws_clients.client("securityhub", self.region)
        return self._client

Verified rather than guessed, because a `monkeypatch` of a name the source does not use is
a no-op that reads as a precaution. A run that patched a guessed DynamoDB accessor wrote
251 rows to a live table, which is why `tests/conftest.py::_block_real_dynamodb` exists.

THE THING THIS FILE IS REALLY DEFENDING is the accounting identity

    controls_passed + controls_failed + controls_unknown == controls_enabled

over a population where most controls have NO verdict. Measured on the demo account
2026-11-30: one enabled standard (FSBP v1.0.0, StandardsStatus PENDING), 366 controls all
ENABLED, 85 with a verdict (39 FAILED / 46 PASSED) - so 281 unknown. A percentage over
`passed + failed` alone publishes 54% for a standard that has evaluated 23% of its
controls, and "0 of 0 failing" publishes 100% for one that has evaluated none. Both are
the division-by-empty-population defect this module refuses.

MUTATION-TESTED; the mutations and their parsed summary lines are in the final report. The
three that matter:
  * `unknown += 1` -> `passed += 1` in the no-finding branch: turns an unevaluated estate
    into a clean one.
  * `pct = ... if denom else None` -> `else 100.0`.
  * `standards_id_from_arn` reverted to an `arn.split("::", 1)[1]` form: still correct for
    FSBP and silently wrong for the one standard whose ARN has an empty region AND an
    empty account.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError

from core import ttl_cache
from core.aws_errors import SERVICE_REFUSAL_HINTS
from services import govern_cspm_standards_service as mod
from services.govern_cspm_standards_service import (
    GovernCspmStandardsService,
    standards_id_from_arn,
)

_FSBP_ARN = "arn:aws:securityhub:us-east-1::standards/aws-foundational-security-best-practices/v/1.0.0"
_FSBP_ID = "standards/aws-foundational-security-best-practices/v/1.0.0"
# The real shape that breaks a `"::"` split - empty region AND empty account, and a
# `ruleset/` resource rather than `standards/`. Read off DescribeStandards 2026-11-30.
_CIS12_ARN = "arn:aws:securityhub:::ruleset/cis-aws-foundations-benchmark/v/1.2.0"
_CIS12_ID = "ruleset/cis-aws-foundations-benchmark/v/1.2.0"
_SUB_ARN = "arn:aws:securityhub:us-east-1:111111111111:subscription/aws-foundational-security-best-practices/v/1.0.0"


# --------------------------------------------------------------------------------------
# The fake client. Same three `paginate_bounded` behaviours as the conformance-pack fake:
# can_paginate, the pre-call attribution off `meta`, and a resume_token that is populated
# only when items really remained past MaxItems.
# --------------------------------------------------------------------------------------

_RESULT_KEYS = {
    "get_enabled_standards": "StandardsSubscriptions",
    "describe_standards": "Standards",
    "describe_standards_controls": "Controls",
    "get_findings": "Findings",
}

_API_NAMES = {
    "get_enabled_standards": "GetEnabledStandards",
    "describe_standards": "DescribeStandards",
    "describe_standards_controls": "DescribeStandardsControls",
    "get_findings": "GetFindings",
}


class _Meta:
    def __init__(self):
        self.method_to_api_mapping = dict(_API_NAMES)

        class _SM:
            service_name = "securityhub"

        self.service_model = _SM()


class _PageIterator:
    def __init__(self, pages, result_key, max_items, raises):
        self._pages = pages
        self._key = result_key
        self._max = max_items
        self._raises = raises
        self.resume_token: Optional[str] = None

    def __iter__(self):
        if self._raises is not None:
            raise self._raises
        emitted = 0
        for index, page in enumerate(self._pages):
            items = page.get(self._key, [])
            remaining = self._max - emitted
            if remaining <= 0:
                self.resume_token = "more"
                return
            if len(items) > remaining:
                clipped = dict(page)
                clipped[self._key] = items[:remaining]
                yield clipped
                self.resume_token = "more"
                return
            emitted += len(items)
            yield page
            if emitted >= self._max and index < len(self._pages) - 1:
                self.resume_token = "more"
                return


class _Paginator:
    def __init__(self, pages, result_key, raises, recorder, op, cap):
        self._pages = pages
        self._key = result_key
        self._raises = raises
        self._recorder = recorder
        self._op = op
        self._cap = cap

    def paginate(self, PaginationConfig=None, **kwargs):  # noqa: N803 - botocore's name
        self._recorder.append((self._op, kwargs))
        limit = (PaginationConfig or {}).get("MaxItems", 100_000)
        if self._cap is not None:
            limit = min(limit, self._cap)
        return _PageIterator(self._pages, self._key, limit, self._raises)


class FakeHub:
    """`pages[op]` may be a list of responses, or a callable taking the paginate kwargs."""

    def __init__(self, pages=None, raises=None, caps=None):
        self.pages = pages or {}
        self.raises = raises or {}
        self.caps = caps or {}
        self.calls: List[tuple] = []
        self.meta = _Meta()

    def can_paginate(self, op: str) -> bool:
        return op in _RESULT_KEYS

    def get_paginator(self, op: str) -> _Paginator:
        pages = self.pages.get(op, [])
        return _Paginator(
            pages, _RESULT_KEYS[op], self.raises.get(op), self.calls, op, self.caps.get(op)
        )


def _denied(action: str) -> ClientError:
    return ClientError(
        {
            "Error": {
                "Code": "AccessDeniedException",
                "Message": (
                    "User: arn:aws:sts::111111111111:assumed-role/task/abc is not "
                    f"authorized to perform: {action}"
                ),
            }
        },
        action.split(":", 1)[-1],
    )


def _service_refusal() -> ClientError:
    return ClientError(
        {
            "Error": {
                "Code": "AccessDeniedException",
                "Message": (
                    "The request failed because your account is not authorized to "
                    "perform this operation."
                ),
            }
        },
        "GetEnabledStandards",
    )


def _subscription(status: str = "READY", arn: str = _FSBP_ARN) -> Dict[str, Any]:
    return {
        "StandardsSubscriptionArn": _SUB_ARN,
        "StandardsArn": arn,
        "StandardsStatus": status,
        "StandardsControlsUpdatable": "READY_FOR_UPDATES",
        "Provider": "AWS",
    }


def _control(cid: str, status: str = "ENABLED") -> Dict[str, Any]:
    return {"ControlId": cid, "ControlStatus": status, "Title": f"title {cid}"}


def _finding(cid: str, status: str) -> Dict[str, Any]:
    return {"Compliance": {"SecurityControlId": cid, "Status": status}}


@pytest.fixture(autouse=True)
def _clean_cache():
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _service(fake: FakeHub, region: str = "us-east-1") -> GovernCspmStandardsService:
    svc = GovernCspmStandardsService(region=region)
    assert hasattr(svc, "_client"), "the service no longer caches its client on `_client`"
    svc._client = fake
    return svc


# --------------------------------------------------------------------------------------
# The ARN parse, on its own, because a wrong id returns ZERO findings rather than an error
# --------------------------------------------------------------------------------------


def test_the_standards_id_parse_handles_both_real_arn_shapes():
    assert standards_id_from_arn(_FSBP_ARN) == _FSBP_ID
    # THE ONE THAT BREAKS A `"::"` SPLIT. `_CIS12_ARN.split("::", 1)[1]` is
    # ":ruleset/..." - a leading colon that no API accepts and that returns zero findings
    # instead of an error, i.e. a plausible wrong answer.
    assert standards_id_from_arn(_CIS12_ARN) == _CIS12_ID
    assert _CIS12_ARN.split("::", 1)[1] != _CIS12_ID, (
        "the fixture no longer demonstrates the '::' trap; pick an ARN whose region AND "
        "account segments are both empty"
    )


def test_the_standards_id_parse_returns_none_rather_than_guessing():
    """None is load-bearing: the caller SKIPS the read rather than querying a guess."""
    for bad in (None, "", "not-an-arn", "arn:aws:securityhub:us-east-1::", "arn:aws:securityhub"):
        assert standards_id_from_arn(bad) is None, bad


def test_the_parse_is_not_a_normaliser():
    """Adjacent versions of one benchmark must never collapse into each other.

    CIS v1.2.0 and v1.4.0 are different standards with different control sets. A parse
    that trimmed the version would make a read against one report the other's posture,
    which is the same hazard recorded for `bare_model_id` elsewhere in this repo.
    """
    v14 = "arn:aws:securityhub:us-east-1::standards/cis-aws-foundations-benchmark/v/1.4.0"
    assert standards_id_from_arn(v14) != standards_id_from_arn(_CIS12_ARN)
    assert standards_id_from_arn(v14).endswith("/1.4.0")


# --------------------------------------------------------------------------------------
# 1. POPULATED
# --------------------------------------------------------------------------------------


def _populated_fake(**over) -> FakeHub:
    pages = {
        "get_enabled_standards": [{"StandardsSubscriptions": [_subscription()]}],
        "describe_standards": [
            {
                "Standards": [
                    {
                        "StandardsArn": _FSBP_ARN,
                        "Name": "AWS Foundational Security Best Practices v1.0.0",
                        "Provider": "AWS",
                    },
                    {"StandardsArn": _CIS12_ARN, "Name": "CIS AWS Foundations Benchmark v1.2.0"},
                ]
            }
        ],
        "describe_standards_controls": [
            {
                "Controls": [
                    _control("ACM.1"),
                    _control("ACM.2"),
                    _control("S3.1"),
                    _control("EC2.9", status="DISABLED"),
                ]
            }
        ],
        "get_findings": [
            {
                "Findings": [
                    _finding("ACM.1", "PASSED"),
                    _finding("ACM.2", "FAILED"),
                    # Two findings for one control, worst wins.
                    _finding("ACM.2", "PASSED"),
                ]
            }
        ],
    }
    pages.update(over)
    return FakeHub(pages=pages)


def test_populated_read_separates_enablement_from_verdict():
    r = _service(_populated_fake()).get_standards_posture()

    assert r.live is True
    assert r.source == "aws-securityhub-cspm"
    assert r.total_enabled == 1
    assert r.measured_zero is False
    assert r.catalog_measured is True
    assert r.catalog_total == 2
    # Published as a field so the API limit is auditable from the response itself.
    assert r.control_status_is_enablement_not_verdict is True

    s = r.standards[0]
    assert s.standards_id == _FSBP_ID
    assert s.name == "AWS Foundational Security Best Practices v1.0.0"
    assert s.enabled is True
    assert s.subscription_status == "READY"
    assert s.controls_updatable == "READY_FOR_UPDATES"

    # ENABLEMENT - from DescribeStandardsControls. Not a verdict.
    assert s.controls_measured is True
    assert (s.controls_total, s.controls_enabled, s.controls_disabled) == (4, 3, 1)

    # VERDICT - from findings, joined to the ENABLED population only.
    assert s.verdicts_measured is True
    assert s.controls_passed == 1        # ACM.1
    assert s.controls_failed == 1        # ACM.2, worst-wins over its PASSED sibling
    assert s.controls_unknown == 1       # S3.1 has no finding
    assert s.controls_evaluated == 2
    assert s.verdicts_unjoined == 0
    # NO PERCENTAGE: one of three enabled controls has no verdict. 1/(1+1) = 50% would
    # describe the two that answered, not the standard the label names. See
    # test_a_fully_evaluated_standard_is_the_only_case_that_publishes_a_percentage.
    assert s.pct_controls_passing is None
    assert s.note is not None and "No passing percentage is published" in s.note

    # THE ACCOUNTING IDENTITY. The DISABLED control is excluded from it by construction,
    # because a disabled control generates no findings and can never be any of the three.
    assert s.controls_passed + s.controls_failed + s.controls_unknown == s.controls_enabled
    assert r.controls_enabled_total == 3
    assert r.controls_failed_total == 1
    assert r.controls_unknown_total == 1
    assert r.standards_with_measured_verdicts == 1
    # The unevaluated remainder must be stated in words too - it is what stops a sparse
    # standard reading as a clean one.
    assert r.note is not None and "NO pass/fail verdict" in r.note


def test_a_fully_evaluated_standard_is_the_only_case_that_publishes_a_percentage():
    """The ONE publishable case: every enabled control has a verdict.

    The percentage's denominator is `controls_enabled`, which equals
    `passed + failed` exactly when `unknown == 0` - so when it IS published the two
    readings agree, and when they would disagree it is withheld.
    """
    fake = _populated_fake(
        **{
            "describe_standards_controls": [
                {
                    "Controls": [
                        _control("A.1"),
                        _control("A.2"),
                        _control("A.3"),
                        _control("A.4"),
                        _control("Z.9", status="DISABLED"),
                    ]
                }
            ],
            "get_findings": [
                {
                    "Findings": [
                        _finding("A.1", "PASSED"),
                        _finding("A.2", "PASSED"),
                        _finding("A.3", "PASSED"),
                        _finding("A.4", "FAILED"),
                        # The DISABLED control deliberately has NO finding and must not
                        # block the percentage - it is outside the denominator.
                    ]
                }
            ],
        }
    )
    s = _service(fake).get_standards_posture().standards[0]

    assert s.controls_enabled == 4
    assert s.controls_unknown == 0
    assert s.controls_evaluated == 4
    assert s.pct_controls_passing == 75.0
    # No caveat at all when the measurement is complete. A reflexive caveat is its own
    # small dishonesty and an unfalsifiable one, because a reader cannot tell it from a
    # real one - `PageResult.note` is None on a complete walk for the same reason.
    assert s.note is None


def test_one_evaluated_control_out_of_many_publishes_no_percentage():
    """THE DEFECT FOUND BY DRIVING THIS READER LIVE ON 2026-11-30.

    The live demo account's CRI Profile v2.2.0 came back with 399 enabled controls, 1
    PASSED, 0 FAILED and 398 UNKNOWN - and the first version of this service published
    `pct_controls_passing: 100.0`. The zero-guard it had did not fire, because the
    denominator `passed + failed` was 1, not 0. A perfect score for a standard that had
    evaluated 0.25% of its controls.

    So the rule is not "guard against zero", it is "a ratio's population must be the
    population its label names". This fixture is that live shape, shrunk.
    """
    fake = _populated_fake(
        **{
            "describe_standards_controls": [
                {"Controls": [_control(f"C.{i}") for i in range(20)]}
            ],
            "get_findings": [{"Findings": [_finding("C.0", "PASSED")]}],
        }
    )
    s = _service(fake).get_standards_posture().standards[0]

    assert s.controls_enabled == 20
    assert s.controls_passed == 1
    assert s.controls_failed == 0
    assert s.controls_unknown == 19
    assert s.controls_evaluated == 1
    assert s.pct_controls_passing is None, (
        "one evaluated control of 20 published a passing percentage - this is the live "
        "CRI Profile defect reintroduced"
    )
    assert s.note is not None
    assert "19 of 20 enabled controls have no verdict" in s.note


def test_a_control_with_only_a_warning_or_not_available_finding_is_unknown_never_passed():
    """WARNING and NOT_AVAILABLE mean the check could not complete. That is not a pass.

    The default is pessimistic on purpose: an unrecognised future status must not become a
    pass either, which the `ZZZ_FUTURE` row asserts.
    """
    fake = _populated_fake(
        **{
            "describe_standards_controls": [
                {
                    "Controls": [
                        _control("W.1"),
                        _control("N.1"),
                        _control("F.1"),
                        _control("P.1"),
                    ]
                }
            ],
            "get_findings": [
                {
                    "Findings": [
                        _finding("W.1", "WARNING"),
                        _finding("N.1", "NOT_AVAILABLE"),
                        _finding("F.1", "ZZZ_FUTURE"),
                        _finding("P.1", "PASSED"),
                    ]
                }
            ],
        }
    )
    s = _service(fake).get_standards_posture().standards[0]
    assert s.controls_passed == 1
    assert s.controls_failed == 0
    assert s.controls_unknown == 3
    assert s.controls_passed + s.controls_failed + s.controls_unknown == s.controls_enabled


def test_a_failed_finding_outranks_everything_including_an_unknown_future_status():
    fake = _populated_fake(
        **{
            "describe_standards_controls": [{"Controls": [_control("X.1")]}],
            "get_findings": [
                {
                    "Findings": [
                        _finding("X.1", "PASSED"),
                        _finding("X.1", "ZZZ_FUTURE"),
                        _finding("X.1", "FAILED"),
                        _finding("X.1", "WARNING"),
                    ]
                }
            ],
        }
    )
    s = _service(fake).get_standards_posture().standards[0]
    assert s.controls_failed == 1
    assert s.controls_passed == 0


def test_the_findings_read_is_narrowed_to_this_standards_control_findings():
    """Filtering on ComplianceStatus alone measures the WRONG population.

    Measured live 2026-11-30: a sweep filtered only on ComplianceStatus returned 421
    findings carrying ZERO `Compliance.SecurityControlId` values - GuardDuty and
    Inspector findings that also have a compliance status. So the filter must key on
    `ComplianceAssociatedStandardsId`, and this asserts the WHOLE filter rather than a
    fragment, including the SUPPRESSED exclusion Security Hub itself applies.
    """
    fake = _populated_fake()
    _service(fake).get_standards_posture()
    calls = [kwargs for op, kwargs in fake.calls if op == "get_findings"]
    assert len(calls) == 1
    flt = calls[0]["Filters"]
    assert flt["ComplianceAssociatedStandardsId"] == [
        {"Value": _FSBP_ID, "Comparison": "EQUALS"}
    ]
    assert flt["RecordState"] == [{"Value": "ACTIVE", "Comparison": "EQUALS"}]
    assert flt["WorkflowStatus"] == [{"Value": "SUPPRESSED", "Comparison": "NOT_EQUALS"}]
    # Filtering on ComplianceStatus would select the wrong population; assert its absence.
    assert "ComplianceStatus" not in flt


def test_a_control_id_in_the_findings_but_not_in_the_standard_is_reported_not_dropped():
    fake = _populated_fake(
        **{
            "describe_standards_controls": [{"Controls": [_control("A.1")]}],
            "get_findings": [
                {"Findings": [_finding("A.1", "PASSED"), _finding("GHOST.9", "FAILED")]}
            ],
        }
    )
    s = _service(fake).get_standards_posture().standards[0]
    assert s.verdicts_unjoined == 1
    # The ghost must NOT enter the identity - the denominator is the standard's own
    # enabled controls.
    assert s.controls_passed + s.controls_failed + s.controls_unknown == s.controls_enabled == 1
    assert s.note is not None and "not in its control list" in s.note


def test_no_subscription_arn_or_account_id_reaches_the_response():
    body = _service(_populated_fake()).get_standards_posture().model_dump_json()
    assert "111111111111" not in body
    assert "arn:aws:securityhub:us-east-1:1" not in body
    assert "subscription/" not in body


# --------------------------------------------------------------------------------------
# 2. EMPTY BUT SUCCESSFUL
# --------------------------------------------------------------------------------------


def test_zero_enabled_standards_is_a_measured_zero_and_not_compliant():
    fake = FakeHub(
        pages={
            "get_enabled_standards": [{"StandardsSubscriptions": []}],
            "describe_standards": [
                {"Standards": [{"StandardsArn": _FSBP_ARN, "Name": "FSBP"}] * 1}
            ],
        }
    )
    r = _service(fake).get_standards_posture()

    assert r.live is True
    assert r.total_enabled == 0
    assert r.measured_zero is True
    # The catalog IS read on the empty path, because "0 of N available" is a materially
    # better statement than "0", and its denominator is what makes it one.
    assert r.catalog_measured is True
    assert r.catalog_total == 1
    assert r.note is not None
    assert "measured zero" in r.note
    assert "not a failed read" in r.note
    assert "not a compliance verdict" in r.note
    assert "nothing passes and nothing fails" in r.note
    assert "none of them switched on" in r.note
    # No standard means nothing to count controls or verdicts over, so these stay None
    # rather than becoming zeros a consumer could divide.
    assert r.controls_enabled_total is None
    assert r.controls_failed_total is None
    assert r.controls_unknown_total is None
    assert r.standards_with_measured_verdicts == 0
    # And no per-standard call was made at all.
    assert [op for op, _ in fake.calls] == ["get_enabled_standards", "describe_standards"]


def test_an_enabled_standard_with_zero_verdicts_does_not_render_as_100_percent():
    """THE DEFECT THIS WHOLE SURFACE EXISTS TO REFUSE.

    366 enabled controls, 0 findings: `passed + failed == 0`. A percentage over that
    denominator is 100% by the arithmetic and a lie by the facts. It is None.
    """
    fake = _populated_fake(
        **{
            "describe_standards_controls": [
                {"Controls": [_control(f"C.{i}") for i in range(10)]}
            ],
            "get_findings": [{"Findings": []}],
        }
    )
    s = _service(fake).get_standards_posture().standards[0]

    assert s.verdicts_measured is True        # the read HAPPENED and returned nothing
    assert s.controls_enabled == 10
    assert s.controls_passed == 0
    assert s.controls_failed == 0
    assert s.controls_unknown == 10           # every control, unevaluated
    assert s.pct_controls_passing is None     # NOT 100.0, and not 0.0 either
    assert s.controls_passed + s.controls_failed + s.controls_unknown == s.controls_enabled


def test_an_unfinished_walk_that_returned_no_standard_is_not_a_measured_zero():
    """FOUND BY MUTATION, 2026-11-30 (survivor N14b). The empty branch asserted it blindly.

    `paginate_bounded` checks its deadline AFTER extending from each page, so a walk can
    end with zero items and `timed_out` True. The old code then published
    `measured_zero=True` - "no standard is enabled in this account" - from a read that gave
    up. `live` stays True because the call did not fail, which is precisely why
    `measured_zero` must carry COMPLETENESS and not merely success.
    """
    fake = FakeHub(
        pages={
            "get_enabled_standards": [{"StandardsSubscriptions": [_subscription()]}],
            "describe_standards": [{"Standards": []}],
        },
        caps={"get_enabled_standards": 0},
    )
    r = _service(fake).get_standards_posture()

    assert r.live is True
    assert r.total_enabled == 0
    assert r.measured_zero is False
    assert r.standards_truncated is True
    assert r.note is not None
    assert "NOT a measured" in r.note
    assert "unfinished read" in r.note


def test_a_pending_standard_says_so_because_a_low_failure_count_means_not_evaluated():
    fake = _populated_fake(
        **{"get_enabled_standards": [{"StandardsSubscriptions": [_subscription(status="PENDING")]}]}
    )
    s = _service(fake).get_standards_posture().standards[0]
    assert s.subscription_status == "PENDING"
    assert s.note is not None and "not yet evaluated" in s.note


def test_a_measured_zero_is_cached_but_a_failure_is_not():
    empty = FakeHub(pages={"get_enabled_standards": [{"StandardsSubscriptions": []}]})
    svc = _service(empty, region="cspm-cache-zero")
    assert svc.get_standards_posture().measured_zero is True
    before = len(empty.calls)
    svc.get_standards_posture()
    assert len(empty.calls) == before, "a live measured zero was not cached"

    broken = FakeHub(raises={"get_enabled_standards": _denied("securityhub:GetEnabledStandards")})
    svc2 = _service(broken, region="cspm-cache-fail")
    assert svc2.get_standards_posture().live is False
    svc2.get_standards_posture()
    assert len(broken.calls) == 2, "a failed read was cached, which it must never be"


# --------------------------------------------------------------------------------------
# 3. FAILED
# --------------------------------------------------------------------------------------


def test_a_failed_subscription_read_is_live_false_and_never_a_measured_zero():
    fake = FakeHub(
        raises={
            "get_enabled_standards": ClientError(
                {"Error": {"Code": "InvalidAccessException", "Message": "Account not subscribed"}},
                "GetEnabledStandards",
            )
        }
    )
    r = _service(fake).get_standards_posture()

    assert r.live is False
    assert r.total_enabled == 0
    assert r.measured_zero is False
    assert r.standards == []
    assert r.note is not None
    assert "could not be read" in r.note
    assert "InvalidAccessException" in r.note
    # Not in DENIAL_CODES, so no remediation is offered rather than a guessed one.
    assert r.refusal_kind == "unknown"
    assert r.remediation == "none"


def test_a_catalog_failure_degrades_names_only_not_live():
    fake = _populated_fake()
    fake.raises["describe_standards"] = _denied("securityhub:DescribeStandards")
    r = _service(fake).get_standards_posture()

    assert r.live is True
    assert r.total_enabled == 1
    assert r.catalog_measured is False
    assert r.catalog_total is None
    assert r.standards[0].name is None
    # The control and verdict reads are unaffected - three secondary reads degrade
    # independently, which is the point of separate *_measured flags.
    assert r.standards[0].controls_measured is True
    assert r.standards[0].verdicts_measured is True
    assert r.note is not None and "unmeasured" in r.note


def test_an_unmeasured_control_read_suppresses_the_verdict_read_entirely():
    """A verdict split without its denominator is not a measurement, so it is not taken.

    This is the stricter of the two possible behaviours and the right one: with no control
    population there is nothing to call `unknown`, so a findings-only split would report
    passed/failed over a denominator it invented.
    """
    fake = _populated_fake()
    fake.raises["describe_standards_controls"] = _denied("securityhub:DescribeStandardsControls")
    r = _service(fake).get_standards_posture()
    s = r.standards[0]

    assert r.live is True
    assert s.controls_measured is False
    assert s.controls_total is None and s.controls_enabled is None
    assert s.verdicts_measured is False
    assert s.controls_passed is None and s.controls_failed is None and s.controls_unknown is None
    assert s.pct_controls_passing is None
    assert s.note is not None and "unknown, not zero" in s.note
    assert "no denominator" in s.note
    assert [op for op, _ in fake.calls].count("get_findings") == 0
    assert r.standards_with_measured_verdicts == 0


def test_the_verdict_phase_carries_a_count_bound_and_a_shared_time_bound():
    """Two bounds, and the time one is not implied by the count one.

    Measured live 2026-11-30: four standards cost 23.7s end to end, almost all of it the
    four findings walks. At `_MAX_STANDARDS_WITH_VERDICTS` = 5 and a 15s per-walk budget
    the worst case is 75s on a route a page calls, so the phase also carries a shared
    wall-clock deadline.

    Both are asserted by VALUE rather than by behaviour, because a time bound cannot be
    crossed in a unit test without sleeping - and a test that sleeps 30s is a test nobody
    runs. The behaviour that IS exercised is the denial path: a standard the budget refuses
    reports `verdicts_measured=False` with the reason, and its counts stay null.
    """
    assert mod._MAX_STANDARDS_WITH_VERDICTS == 5
    assert mod._VERDICTS_TOTAL_BUDGET_S == 30.0
    # The shared deadline must be strictly less than count x per-walk budget, or it adds
    # nothing - which is the whole reason it exists.
    assert mod._VERDICTS_TOTAL_BUDGET_S < (
        mod._MAX_STANDARDS_WITH_VERDICTS * mod._FINDINGS_BUDGET_S
    )

    # Six enabled standards, so the sixth is past the COUNT bound.
    subs = [
        {
            "StandardsSubscriptionArn": f"arn:aws:securityhub:us-east-1:111111111111:subscription/s{i}/v/1.0.0",
            "StandardsArn": f"arn:aws:securityhub:us-east-1::standards/s{i}/v/1.0.0",
            "StandardsStatus": "READY",
        }
        for i in range(6)
    ]
    fake = FakeHub(
        pages={
            "get_enabled_standards": [{"StandardsSubscriptions": subs}],
            "describe_standards": [{"Standards": []}],
            "describe_standards_controls": [{"Controls": [_control("A.1")]}],
            "get_findings": [{"Findings": [_finding("A.1", "PASSED")]}],
        }
    )
    r = _service(fake).get_standards_posture()

    assert r.total_enabled == 6
    assert r.standards_with_measured_verdicts == 5
    denied = [s for s in r.standards if not s.verdicts_measured]
    assert len(denied) == 1
    # Its ENABLEMENT counts are still measured - only the verdicts were refused.
    assert denied[0].controls_enabled == 1
    assert denied[0].controls_passed is None
    assert denied[0].controls_unknown is None
    assert denied[0].note is not None
    assert "control-findings budget was spent" in denied[0].note
    assert "null, not zero" in denied[0].note
    assert r.note is not None and "measured for 5 of 6" in r.note


def test_an_unmeasured_verdict_read_keeps_the_enablement_counts():
    fake = _populated_fake()
    fake.raises["get_findings"] = _denied("securityhub:GetFindings")
    s = _service(fake).get_standards_posture().standards[0]

    assert s.controls_measured is True
    assert (s.controls_total, s.controls_enabled, s.controls_disabled) == (4, 3, 1)
    assert s.verdicts_measured is False
    # NULL, not 0. "No control is failing" and "nobody could read the verdicts" are
    # opposite statements.
    assert s.controls_failed is None
    assert s.controls_passed is None
    assert s.controls_unknown is None
    assert s.pct_controls_passing is None
    assert s.note is not None and "null, not zero" in s.note


# --------------------------------------------------------------------------------------
# 4. TRUNCATED / PAGINATED
# --------------------------------------------------------------------------------------


def test_a_multi_page_control_read_is_walked_to_completion():
    fake = _populated_fake(
        **{
            "describe_standards_controls": [
                {"Controls": [_control("A.1"), _control("A.2")]},
                {"Controls": [_control("A.3"), _control("A.4", status="DISABLED")]},
                {"Controls": [_control("A.5")]},
            ],
            "get_findings": [{"Findings": [_finding("A.5", "FAILED")]}],
        }
    )
    s = _service(fake).get_standards_posture().standards[0]
    assert (s.controls_total, s.controls_enabled, s.controls_disabled) == (5, 4, 1)
    assert s.controls_truncated is False
    assert s.controls_failed == 1
    assert s.controls_unknown == 3


def test_a_truncated_control_read_is_a_floor_and_the_percentage_survives():
    """Control truncation is disclosed and does NOT withhold the pct - verdict truncation does.

    The two bounds point in different directions and must not collapse into one flag: a
    short control list understates the denominator, while a short findings walk understates
    the numerator and inflates `unknown`. Only the second makes the ratio unsafe.
    """
    fake = _populated_fake(
        **{
            "describe_standards_controls": [
                {"Controls": [_control("A.1"), _control("A.2")]},
                {"Controls": [_control("A.3")]},
            ],
            "get_findings": [{"Findings": [_finding("A.1", "PASSED"), _finding("A.2", "FAILED")]}],
        }
    )
    fake.caps["describe_standards_controls"] = 2
    s = _service(fake).get_standards_posture().standards[0]

    assert s.controls_truncated is True
    assert s.controls_total == 2
    assert s.verdicts_truncated is False
    assert s.pct_controls_passing == 50.0
    assert s.note is not None and "floor" in s.note


def test_a_truncated_verdict_read_inflates_unknown_and_withholds_the_percentage():
    fake = _populated_fake(
        **{
            "describe_standards_controls": [
                {"Controls": [_control(f"A.{i}") for i in range(1, 5)]}
            ],
            "get_findings": [
                {"Findings": [_finding("A.1", "PASSED"), _finding("A.2", "PASSED")]},
                {"Findings": [_finding("A.3", "FAILED"), _finding("A.4", "FAILED")]},
            ],
        }
    )
    fake.caps["get_findings"] = 2
    s = _service(fake).get_standards_posture().standards[0]

    assert s.verdicts_measured is True
    assert s.verdicts_truncated is True
    assert s.controls_passed == 2
    # The two FAILED findings were past the bound. Truncation can only UNDERSTATE failures
    # and inflate unknown, which is the safe direction - but it is not a safe ratio.
    assert s.controls_failed == 0
    assert s.controls_unknown == 2
    assert s.pct_controls_passing is None, (
        "a truncated verdict walk published a percentage; 100% here would be a floor of 2 "
        "passes read as a clean standard"
    )
    assert s.note is not None and "inflated" in s.note


def test_a_truncated_verdict_walk_withholds_the_percentage_even_with_no_unknowns():
    """The truncation guard is NOT redundant with the `controls_unknown == 0` guard.

    ADDED BECAUSE MUTATION N3 SURVIVED. Dropping `and not verdicts_truncated` from the
    percentage condition left the file green, because every existing truncation fixture
    also had unknowns - so the surviving mutation was a real hole in the fixtures, not a
    redundant guard.

    The case it defends: a bound reached AFTER every enabled control already has a verdict.
    Here A.1 and A.2 both read PASSED from page one, so `controls_unknown` is 0 and the
    percentage looks publishable - but page two carries `A.1 FAILED`, and the complete walk
    would have given 50%, not 100%. Truncation can flip a control from passing to failing,
    which is why completeness of the POPULATION is not sufficient; the WALK has to have
    finished too.
    """
    fake = _populated_fake(
        **{
            "describe_standards_controls": [{"Controls": [_control("A.1"), _control("A.2")]}],
            "get_findings": [
                {"Findings": [_finding("A.1", "PASSED"), _finding("A.2", "PASSED")]},
                # Past the bound. The real answer for A.1 is FAILED.
                {"Findings": [_finding("A.1", "FAILED")]},
            ],
        }
    )
    fake.caps["get_findings"] = 2
    s = _service(fake).get_standards_posture().standards[0]

    assert s.verdicts_truncated is True
    assert s.controls_unknown == 0
    assert s.controls_passed == 2
    assert s.controls_failed == 0
    assert s.pct_controls_passing is None, (
        "a truncated verdict walk published 100% while a FAILED finding for A.1 sat past "
        "the bound; the complete walk gives 50%"
    )


def test_a_truncated_subscription_read_is_a_floor_not_an_empty_posture():
    fake = FakeHub(
        pages={
            "get_enabled_standards": [
                {"StandardsSubscriptions": [_subscription()]},
                {"StandardsSubscriptions": [_subscription(arn=_CIS12_ARN)]},
            ],
            "describe_standards": [{"Standards": []}],
            "describe_standards_controls": [{"Controls": []}],
            "get_findings": [{"Findings": []}],
        },
        caps={"get_enabled_standards": 1},
    )
    r = _service(fake).get_standards_posture()
    assert r.live is True
    assert r.total_enabled == 1
    assert r.standards_truncated is True
    assert r.measured_zero is False
    assert r.note is not None and "floor" in r.note


# --------------------------------------------------------------------------------------
# 5. DENIAL - classified, not assumed to be IAM
# --------------------------------------------------------------------------------------


def test_an_iam_shaped_denial_is_classified_iam_and_leaks_nothing():
    fake = FakeHub(raises={"get_enabled_standards": _denied("securityhub:GetEnabledStandards")})
    r = _service(fake).get_standards_posture()

    assert r.live is False
    assert r.measured_zero is False
    assert r.refusal_kind == "iam"
    assert r.remediation == "grant-iam"
    assert r.note is not None
    assert "securityhub:GetEnabledStandards" in r.note
    assert "arn:aws:sts" not in r.note
    assert "111111111111" not in r.note
    assert "or confirm the service is enabled" in r.note


def test_a_service_shaped_refusal_is_enable_service_not_grant_iam():
    fake = FakeHub(raises={"get_enabled_standards": _service_refusal()})
    r = _service(fake).get_standards_posture()
    assert r.live is False
    assert r.refusal_kind == "service"
    assert r.remediation == "enable-service"
    assert r.remediation != "grant-iam"


def test_service_refusal_hints_are_a_subset_of_the_probe_hints():
    """`core.aws_errors.SERVICE_REFUSAL_HINTS` is a deliberate PARTIAL duplicate.

    `govern_data_source_probes._NOT_ENABLED_HINTS` is the superset and cannot be imported
    into `core` (core must not depend on a service). This is the gate that stops the two
    copies silently disagreeing about a shared anchor - the same device the repo already
    uses for `_IAM_SERVICE_PREFIX` and its test-side twin.

    One direction only: the probe tuple legitimately carries extras for services this
    classifier never sees.
    """
    from services import govern_data_source_probes as probes

    missing = [h for h in SERVICE_REFUSAL_HINTS if h not in probes._NOT_ENABLED_HINTS]
    assert missing == [], (
        f"these anchors are in core.aws_errors.SERVICE_REFUSAL_HINTS but not in "
        f"govern_data_source_probes._NOT_ENABLED_HINTS, so the two classifiers now "
        f"disagree about the same message shape: {missing}"
    )
    # Non-vacuity: an empty tuple would satisfy the comprehension above.
    assert len(SERVICE_REFUSAL_HINTS) >= 5
    assert "your account is not authorized to perform this operation" in SERVICE_REFUSAL_HINTS
