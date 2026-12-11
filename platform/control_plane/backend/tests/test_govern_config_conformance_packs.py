"""AWS Config conformance packs: measured-zero vs failed, pagination, and the denial shape.

NO AWS CALL IS MADE. Every test drives a hand-written fake client, and it is installed on
`GovernConfigConformancePacksService._client` - **the attribute the source actually
consults**, verified by reading `_config()`:

    def _config(self):
        if self._client is None:
            self._client = aws_clients.client("config", self.region)
        return self._client

That verification is not ceremony. This repo's single most repeated self-inflicted defect
is a test that patches a GUESSED accessor name (`_table`, `_ddb`, `_config_client`), which
`monkeypatch` then applies to nothing at all, so the real client is reached and the test
reads as careful while being a no-op. A suite run once wrote 251 rows to a live DynamoDB
table that way. `tests/conftest.py::_block_real_dynamodb` exists because of it.

THE FIVE CASES THE BRIEF ASKED FOR, and why each is a different test rather than a
parametrize row:

  * populated         - counts, roll-up and percentage all present
  * EMPTY but SUCCESSFUL - `live=True, total=0, measured_zero=True`. This is the live
                        state of the demo account (0 conformance packs, measured
                        2026-11-30 against a recorder that IS recording), and it is the
                        case the whole model is shaped around.
  * failed            - `live=False, total=0, measured_zero=False`, nothing cached
  * truncated         - a floor disclosed structurally, not by silence
  * denied            - classified, and NOT assumed to be an IAM gap

MUTATION-TESTED. Every test in this file was taken RED by mutating the source before the
numbers below were published; the mutations and their parsed summary lines are recorded in
the final report for this change. The two that matter most, because they are the ones a
plausible refactor would introduce:

  * `measured_zero=True` -> `measured_zero=False` in the empty branch: a consumer can then
    no longer tell an empty estate from a failed read, which is the exact defect this
    surface exists to avoid.
  * `pct = ... if verdicts else None` -> `... if verdicts else 100.0`: publishes a perfect
    score for a population nobody assessed.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError

from core import ttl_cache
from services import govern_config_conformance_packs_service as mod
from services.govern_config_conformance_packs_service import (
    GovernConfigConformancePacksService,
)

# --------------------------------------------------------------------------------------
# The fake client. Mimics the three behaviours `core.aws_paging.paginate_bounded` depends
# on, because a fake that gets any of them wrong makes the pagination tests prove nothing:
#   1. `can_paginate(op)` -> True, or paginate_bounded raises ValueError.
#   2. `meta.service_model.service_name` / `meta.method_to_api_mapping`, read BEFORE the
#      call so the attribution survives a failure.
#   3. `PageIterator.resume_token` populated ONLY when items really remained past
#      MaxItems - including the edge case that an exact fit yields None, so an exact count
#      does not acquire a false truncation caveat.
# --------------------------------------------------------------------------------------

_API_NAMES = {
    "describe_conformance_packs": "DescribeConformancePacks",
    "describe_conformance_pack_status": "DescribeConformancePackStatus",
    "get_conformance_pack_compliance_summary": "GetConformancePackComplianceSummary",
    "describe_conformance_pack_compliance": "DescribeConformancePackCompliance",
}


class _Meta:
    def __init__(self):
        self.method_to_api_mapping = dict(_API_NAMES)

        class _SM:
            service_name = "config"

        self.service_model = _SM()


class _PageIterator:
    def __init__(self, pages: List[Dict[str, Any]], result_key: str, max_items: int, raises):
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
    def __init__(self, pages, result_key, raises, recorder, op, max_cap):
        self._pages = pages
        self._key = result_key
        self._raises = raises
        self._recorder = recorder
        self._op = op
        self._max_cap = max_cap

    def paginate(self, PaginationConfig=None, **kwargs):  # noqa: N803 - botocore's name
        self._recorder.append((self._op, kwargs))
        cap = (PaginationConfig or {}).get("MaxItems", 10_000)
        if self._max_cap is not None:
            cap = min(cap, self._max_cap)
        return _PageIterator(self._pages, self._key, cap, self._raises)


_RESULT_KEYS = {
    "describe_conformance_packs": "ConformancePackDetails",
    "describe_conformance_pack_status": "ConformancePackStatusDetails",
    "get_conformance_pack_compliance_summary": "ConformancePackComplianceSummaryList",
    "describe_conformance_pack_compliance": "ConformancePackRuleComplianceList",
}


class FakeConfig:
    """`pages[op]` is a list of response dicts; `raises[op]` an exception to throw."""

    def __init__(self, pages=None, raises=None, caps=None):
        self.pages = pages or {}
        self.raises = raises or {}
        self.caps = caps or {}
        self.calls: List[tuple] = []
        self.meta = _Meta()

    def can_paginate(self, op: str) -> bool:
        return op in _RESULT_KEYS

    def get_paginator(self, op: str) -> _Paginator:
        return _Paginator(
            self.pages.get(op, []),
            _RESULT_KEYS[op],
            self.raises.get(op),
            self.calls,
            op,
            self.caps.get(op),
        )


def _denied(action: str) -> ClientError:
    """An IAM-SHAPED denial: names the principal AND the action, with a colon."""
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


def _service_refusal(action: str) -> ClientError:
    """A SERVICE-shaped refusal: talks about the account, names no action.

    The live precedent is securitylake:ListDataLakes, where an `AdministratorAccess`
    principal received the identical message - which proves no IAM change can fix it.
    """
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
        action,
    )


def _pack(name: str) -> Dict[str, Any]:
    return {
        "ConformancePackName": name,
        "ConformancePackArn": f"arn:aws:config:us-east-1:111111111111:conformance-pack/{name}",
        "LastUpdateRequestedTime": "2026-11-20T10:00:00+00:00",
        "CreatedBy": "securityhub.amazonaws.com",
    }


def _status(name: str, state: str = "CREATE_COMPLETE") -> Dict[str, Any]:
    return {
        "ConformancePackName": name,
        "ConformancePackState": state,
        "LastUpdateCompletedTime": "2026-11-20T10:05:00+00:00",
        "ConformancePackStatusReason": None,
    }


def _rule(name: str, ctype: str) -> Dict[str, Any]:
    return {"ConfigRuleName": name, "ComplianceType": ctype}


@pytest.fixture(autouse=True)
def _clean_cache():
    """A shared TTL cache between tests is a cross-test state leak; this is the fix.

    Cleared BEFORE and AFTER, so neither a previous test's entry nor this one's can reach
    another test. Without it, the failed-read test could read the populated test's cached
    value and pass for the wrong reason.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _service(fake: FakeConfig, region: str = "us-east-1") -> GovernConfigConformancePacksService:
    svc = GovernConfigConformancePacksService(region=region)
    # The attribute `_config()` actually reads. Asserted, so a rename makes this test fail
    # loudly instead of silently reaching the real client.
    assert hasattr(svc, "_client"), "the service no longer caches its client on `_client`"
    svc._client = fake
    return svc


# --------------------------------------------------------------------------------------
# 1. POPULATED
# --------------------------------------------------------------------------------------


def test_populated_read_publishes_counts_the_roll_up_and_a_percentage():
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [
                {"ConformancePackDetails": [_pack("Alpha"), _pack("Beta")]}
            ],
            "describe_conformance_pack_status": [
                {
                    "ConformancePackStatusDetails": [
                        _status("Alpha"),
                        _status("Beta", "CREATE_FAILED"),
                    ]
                }
            ],
            # BOTH packs carry a verdict, which is what makes the percentage publishable
            # at all - see test_one_assessed_pack_beside_an_unassessed_one... below.
            "get_conformance_pack_compliance_summary": [
                {
                    "ConformancePackComplianceSummaryList": [
                        {"ConformancePackName": "Alpha", "ConformancePackComplianceStatus": "COMPLIANT"},
                        {"ConformancePackName": "Beta", "ConformancePackComplianceStatus": "NON_COMPLIANT"},
                    ]
                }
            ],
            "describe_conformance_pack_compliance": [
                {
                    "ConformancePackRuleComplianceList": [
                        _rule("r1", "COMPLIANT"),
                        _rule("r2", "NON_COMPLIANT"),
                        _rule("r3", "INSUFFICIENT_DATA"),
                    ]
                }
            ],
        }
    )
    r = _service(fake).get_conformance_packs()

    assert r.live is True
    assert r.source == "aws-config"
    assert r.total == 2
    # A populated read is NOT a measured zero. Asserted because the two flags are the
    # whole contract and a refactor that set measured_zero unconditionally would pass
    # every other assertion here.
    assert r.measured_zero is False
    assert r.packs_truncated is False
    assert r.status_measured is True
    assert r.summary_measured is True
    assert r.packs_deployed_complete == 1          # Beta is CREATE_FAILED
    assert r.packs_compliant == 1
    assert r.packs_non_compliant == 1
    assert r.pct_packs_compliant == 50.0
    assert r.rule_detail_packs_measured == 2
    assert r.last_evaluated_available is False

    alpha = next(p for p in r.packs if p.name == "Alpha")
    assert alpha.deployment_state == "CREATE_COMPLETE"
    assert alpha.pack_compliance == "COMPLIANT"
    assert alpha.rules_measured is True
    assert (alpha.rules_compliant, alpha.rules_non_compliant) == (1, 1)
    # INSUFFICIENT_DATA is its OWN bucket. An unevaluated rule is not a passing rule, so
    # folding it into either verdict would be the defect this field exists to prevent.
    assert alpha.rules_insufficient_data == 1
    assert alpha.rules_total == 3
    assert alpha.last_update_requested == "2026-11-20T10:00:00+00:00"
    assert alpha.last_deployment_completed == "2026-11-20T10:05:00+00:00"

    beta = next(p for p in r.packs if p.name == "Beta")
    assert beta.deployment_state == "CREATE_FAILED"


def test_no_arn_or_account_id_reaches_the_response():
    """The fixture pack carries an ARN with a 12-digit account id; none may be published.

    `mask_arn` would reduce a conformance-pack ARN to a meaningless tail, so the service
    publishes the pack NAME instead and the ARN is dropped entirely. This asserts the
    DROP, over the serialised response, because a field added later would otherwise
    reintroduce it unnoticed.
    """
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack("Alpha")]}],
            "describe_conformance_pack_status": [{"ConformancePackStatusDetails": [_status("Alpha")]}],
            "get_conformance_pack_compliance_summary": [{"ConformancePackComplianceSummaryList": []}],
            "describe_conformance_pack_compliance": [{"ConformancePackRuleComplianceList": []}],
        }
    )
    body = _service(fake).get_conformance_packs().model_dump_json()
    assert "arn:aws:" not in body
    assert "111111111111" not in body


# --------------------------------------------------------------------------------------
# 2. EMPTY BUT SUCCESSFUL - the live state of the demo account
# --------------------------------------------------------------------------------------


def test_empty_successful_read_is_a_measured_zero_and_not_a_failure():
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": []}],
            "describe_standards": [],
        }
    )
    r = _service(fake).get_conformance_packs()

    # THE CENTRAL CONTRACT. `live` is about the READ, not the rows.
    assert r.live is True
    assert r.total == 0
    assert r.measured_zero is True

    # And the note must say so in words, because the note is what a reader sees.
    assert r.note is not None
    assert "measured zero" in r.note
    assert "not a failed read" in r.note
    # Zero packs must never read as compliant - it is zero pack-based assurance.
    assert "not a compliance verdict" in r.note

    # Every roll-up stays None rather than becoming a 0 a consumer could divide.
    assert r.packs_compliant is None
    assert r.packs_non_compliant is None
    assert r.pct_packs_compliant is None
    assert r.packs_deployed_complete is None
    # No pack names means the three downstream APIs had nothing to be called ABOUT, so
    # claiming they were measured would be a claim about calls that never happened.
    assert r.status_measured is False
    assert r.summary_measured is False
    assert [op for op, _ in fake.calls] == ["describe_conformance_packs"]


def test_an_unfinished_walk_that_returned_no_pack_is_not_a_measured_zero():
    """FOUND BY MUTATION, 2026-11-30. The empty branch asserted a measured zero blindly.

    `paginate_bounded` checks its deadline AFTER extending from each page, so a walk can
    end with zero items collected and `timed_out` True - one slow page that returns nothing
    exhausts the budget. The same shape arises from an item bound reached before any item
    was taken, which is what this fixture reproduces (cap 0 over a non-empty page).

    The old code published `measured_zero=True` for it, i.e. "this account has no
    conformance packs", on the strength of a read that gave up. `live` is still True - the
    call did not fail - which is exactly why `measured_zero` has to carry the completeness
    and not just the success.

    This test is the reason N14b went from SURVIVED to KILLED, and the survivor was a real
    defect rather than a gap in the fixtures.
    """
    fake = FakeConfig(
        pages={"describe_conformance_packs": [{"ConformancePackDetails": [_pack("Alpha")]}]},
        caps={"describe_conformance_packs": 0},
    )
    r = _service(fake).get_conformance_packs()

    assert r.live is True            # the read did not fail
    assert r.total == 0
    assert r.measured_zero is False  # but zero is not a measurement here
    assert r.packs_truncated is True
    assert r.note is not None
    assert "NOT a measured zero" in r.note
    assert "unfinished read" in r.note


def test_a_measured_zero_is_cached_but_a_failure_is_not():
    """`should_cache=lambda r: r.live` - the module's standing pattern, asserted both ways.

    A cached failure would pin a surface as unmeasured for the whole TTL after one
    throttle. A cached measured zero is correct and is what makes the empty case cheap.
    """
    empty = FakeConfig(pages={"describe_conformance_packs": [{"ConformancePackDetails": []}]})
    svc = _service(empty, region="cache-zero")
    assert svc.get_conformance_packs().measured_zero is True
    svc.get_conformance_packs()
    assert len(empty.calls) == 1, "a live measured zero was not cached"

    broken = FakeConfig(raises={"describe_conformance_packs": _denied("config:DescribeConformancePacks")})
    svc2 = _service(broken, region="cache-fail")
    assert svc2.get_conformance_packs().live is False
    svc2.get_conformance_packs()
    assert len(broken.calls) == 2, "a failed read was cached, which it must never be"


# --------------------------------------------------------------------------------------
# 3. FAILED
# --------------------------------------------------------------------------------------


def test_a_failed_population_read_is_live_false_and_never_a_measured_zero():
    fake = FakeConfig(
        raises={
            "describe_conformance_packs": ClientError(
                {"Error": {"Code": "ThrottlingException", "Message": "Rate exceeded"}},
                "DescribeConformancePacks",
            )
        }
    )
    r = _service(fake).get_conformance_packs()

    assert r.live is False
    assert r.total == 0
    # The whole point: 0 here is an artifact of the failure, not a fact about the account.
    assert r.measured_zero is False
    assert r.packs == []
    assert r.note is not None
    assert "could not be read" in r.note
    assert "ThrottlingException" in r.note
    # Not a denial, so no remediation is offered rather than a guessed one.
    assert r.refusal_kind == "unknown"
    assert r.remediation == "none"


def test_a_status_failure_degrades_only_the_status_fields_not_live():
    """A secondary read failing must not erase a primary read that succeeded.

    The pack POPULATION is still measured. Only `deployment_state` and
    `packs_deployed_complete` are unmeasured, and both say so - the state fields go None
    and `status_measured` goes False, which is the flag a consumer gates on.
    """
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack("Alpha")]}],
            "get_conformance_pack_compliance_summary": [
                {
                    "ConformancePackComplianceSummaryList": [
                        {"ConformancePackName": "Alpha", "ConformancePackComplianceStatus": "COMPLIANT"}
                    ]
                }
            ],
            "describe_conformance_pack_compliance": [
                {"ConformancePackRuleComplianceList": [_rule("r1", "COMPLIANT")]}
            ],
        },
        raises={"describe_conformance_pack_status": _denied("config:DescribeConformancePackStatus")},
    )
    r = _service(fake).get_conformance_packs()

    assert r.live is True
    assert r.total == 1
    assert r.status_measured is False
    assert r.packs_deployed_complete is None
    assert r.packs[0].deployment_state is None
    # The summary still answered, so its fields ARE measured. Two secondary reads must
    # degrade independently.
    assert r.summary_measured is True
    assert r.packs[0].pack_compliance == "COMPLIANT"
    assert r.note is not None and "unmeasured" in r.note


def test_a_partial_summary_withholds_the_percentage_rather_than_computing_it():
    """Six packs = two summary batches. One batch failing makes the roll-up partial.

    A percentage over the batch that happened to answer is a confident wrong number, so
    `summary_measured` goes False and every roll-up including the pct is withheld.
    """
    names = [f"P{i}" for i in range(6)]
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack(n) for n in names]}],
            "describe_conformance_pack_status": [
                {"ConformancePackStatusDetails": [_status(n) for n in names]}
            ],
            "describe_conformance_pack_compliance": [
                {"ConformancePackRuleComplianceList": [_rule("r1", "COMPLIANT")]}
            ],
        },
        raises={"get_conformance_pack_compliance_summary": _denied("config:GetConformancePackComplianceSummary")},
    )
    r = _service(fake).get_conformance_packs()

    assert r.live is True
    assert r.total == 6
    assert r.summary_measured is False
    assert r.packs_compliant is None
    assert r.pct_packs_compliant is None
    assert r.note is not None and "withheld" in r.note


def test_packs_that_all_report_insufficient_data_do_not_render_as_100_percent():
    """A SUCCESSFUL summary over packs with NO verdict must not publish a percentage.

    This is the branch `test_a_partial_summary_...` cannot reach - there the summary read
    FAILED, so `summary_measured` is False and the pct is withheld for a different reason.
    Here the summary answered and every pack is INSUFFICIENT_DATA, so
    `compliant + non_compliant == 0`: the arithmetic gives 100% and the facts give
    "nothing has been assessed". Without this test the `else None` on that division is an
    uncrossed branch, and mutating it to `else 100.0` would leave the file green - the
    exact fixture-does-not-cross-the-branch shape that produced five unfailable gates here
    in one night.
    """
    names = ["Alpha", "Beta"]
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack(n) for n in names]}],
            "describe_conformance_pack_status": [
                {"ConformancePackStatusDetails": [_status(n) for n in names]}
            ],
            "get_conformance_pack_compliance_summary": [
                {
                    "ConformancePackComplianceSummaryList": [
                        {"ConformancePackName": n, "ConformancePackComplianceStatus": "INSUFFICIENT_DATA"}
                        for n in names
                    ]
                }
            ],
            "describe_conformance_pack_compliance": [
                {"ConformancePackRuleComplianceList": [_rule("r1", "INSUFFICIENT_DATA")]}
            ],
        }
    )
    r = _service(fake).get_conformance_packs()

    assert r.live is True
    assert r.summary_measured is True
    assert r.packs_compliant == 0
    assert r.packs_non_compliant == 0
    assert r.packs_insufficient_data == 2
    assert r.pct_packs_compliant is None, (
        "two packs with no verdict published a compliance percentage; 100% here is the "
        "division-by-empty-population defect"
    )


def test_one_assessed_pack_beside_an_unassessed_one_publishes_no_percentage():
    """A ZERO-GUARD ALONE IS NOT ENOUGH, and this is the test that proves it.

    One COMPLIANT pack and one INSUFFICIENT_DATA pack. Divided by
    `compliant + non_compliant` the denominator is 1, a zero-guard does not fire, and the
    answer is a confident 100% for an estate that is half unassessed.

    The sibling CSPM reader SHIPPED exactly that shape and it was caught only by driving
    it against the live account (CRI Profile v2.2.0: 399 enabled controls, 1 evaluated,
    `pct_controls_passing: 100.0`). The division-by-empty-population rule generalises -
    it is not about zero, it is about the ratio's population matching its label.
    """
    names = ["Alpha", "Beta"]
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack(n) for n in names]}],
            "describe_conformance_pack_status": [
                {"ConformancePackStatusDetails": [_status(n) for n in names]}
            ],
            "get_conformance_pack_compliance_summary": [
                {
                    "ConformancePackComplianceSummaryList": [
                        {"ConformancePackName": "Alpha", "ConformancePackComplianceStatus": "COMPLIANT"},
                        {"ConformancePackName": "Beta", "ConformancePackComplianceStatus": "INSUFFICIENT_DATA"},
                    ]
                }
            ],
            "describe_conformance_pack_compliance": [{"ConformancePackRuleComplianceList": []}],
        }
    )
    r = _service(fake).get_conformance_packs()

    assert r.summary_measured is True
    assert r.packs_compliant == 1
    assert r.packs_non_compliant == 0
    assert r.packs_insufficient_data == 1
    assert r.pct_packs_compliant is None, (
        "one assessed pack of two published a compliance percentage; 100% here is the "
        "same defect as a 0/0 division with 1 substituted for 0"
    )


def test_the_summary_call_is_chunked_at_the_service_models_own_maximum():
    """GetConformancePackComplianceSummary caps ConformancePackNames at 5, not 25.

    DescribeConformancePacks allows 25, which is the number a reader carries over - and a
    six-name call raises ParamValidationError, which `paginate_bounded` re-raises on
    purpose. So an unchunked implementation 500s on any account with six or more packs and
    never on the demo account, which has zero. The chunk size is read off botocore, and
    this asserts both the value AND that it was applied.
    """
    assert mod._SUMMARY_CHUNK == 5, (
        "the chunk size is no longer 5; re-read "
        "GetConformancePackComplianceSummary.ConformancePackNames['max'] in botocore "
        "before changing this"
    )
    names = [f"P{i}" for i in range(12)]
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack(n) for n in names]}],
            "describe_conformance_pack_status": [
                {"ConformancePackStatusDetails": [_status(n) for n in names]}
            ],
            "get_conformance_pack_compliance_summary": [{"ConformancePackComplianceSummaryList": []}],
            "describe_conformance_pack_compliance": [{"ConformancePackRuleComplianceList": []}],
        }
    )
    _service(fake).get_conformance_packs()

    batches = [
        kwargs["ConformancePackNames"]
        for op, kwargs in fake.calls
        if op == "get_conformance_pack_compliance_summary"
    ]
    assert [len(b) for b in batches] == [5, 5, 2]
    # Every pack reaches exactly one batch - a chunker that drops the tail is the other
    # half of this bug and a length check alone would not catch it.
    assert [n for b in batches for n in b] == names


# --------------------------------------------------------------------------------------
# 4. TRUNCATED / PAGINATED
# --------------------------------------------------------------------------------------


def test_a_multi_page_read_is_walked_to_completion_not_reported_from_page_one():
    """Three pages of 2 = 6 packs. Reporting 2 is this repo's recorded `--query` defect.

    One CLI call reported 10 agent runtimes where the paginated truth was 31. The fake
    yields three pages so a first-page-only implementation reports 2 and fails here.
    """
    names = [f"P{i}" for i in range(6)]
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [
                {"ConformancePackDetails": [_pack(names[0]), _pack(names[1])]},
                {"ConformancePackDetails": [_pack(names[2]), _pack(names[3])]},
                {"ConformancePackDetails": [_pack(names[4]), _pack(names[5])]},
            ],
            "describe_conformance_pack_status": [
                {"ConformancePackStatusDetails": [_status(n) for n in names[:3]]},
                {"ConformancePackStatusDetails": [_status(n) for n in names[3:]]},
            ],
            "get_conformance_pack_compliance_summary": [{"ConformancePackComplianceSummaryList": []}],
            "describe_conformance_pack_compliance": [{"ConformancePackRuleComplianceList": []}],
        }
    )
    r = _service(fake).get_conformance_packs()

    assert r.total == 6
    assert {p.name for p in r.packs} == set(names)
    # An exact walk must NOT acquire a truncation caveat it did not earn.
    assert r.packs_truncated is False
    assert r.packs[0].deployment_state == "CREATE_COMPLETE"


def test_truncation_is_disclosed_structurally_and_in_the_note():
    """The fake caps the pack walk below the data, exactly as MaxItems would.

    `packs_truncated` is the structural signal; the note is the human one. BOTH are
    asserted, because a reader who sees only the count must still learn it is a floor.
    """
    names = [f"P{i}" for i in range(6)]
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [
                {"ConformancePackDetails": [_pack(n) for n in names[:3]]},
                {"ConformancePackDetails": [_pack(n) for n in names[3:]]},
            ],
            "describe_conformance_pack_status": [{"ConformancePackStatusDetails": []}],
            "get_conformance_pack_compliance_summary": [{"ConformancePackComplianceSummaryList": []}],
            "describe_conformance_pack_compliance": [{"ConformancePackRuleComplianceList": []}],
        },
        caps={"describe_conformance_packs": 3},
    )
    r = _service(fake).get_conformance_packs()

    assert r.live is True
    assert r.total == 3
    assert r.packs_truncated is True
    assert r.note is not None and "floor" in r.note
    # Truncated is not empty: a floor of 3 is not a measured zero.
    assert r.measured_zero is False


def test_a_truncated_per_rule_walk_marks_that_pack_as_a_floor():
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack("Alpha")]}],
            "describe_conformance_pack_status": [{"ConformancePackStatusDetails": [_status("Alpha")]}],
            "get_conformance_pack_compliance_summary": [{"ConformancePackComplianceSummaryList": []}],
            "describe_conformance_pack_compliance": [
                {"ConformancePackRuleComplianceList": [_rule("r1", "COMPLIANT"), _rule("r2", "COMPLIANT")]},
                {"ConformancePackRuleComplianceList": [_rule("r3", "NON_COMPLIANT")]},
            ],
        },
        caps={"describe_conformance_pack_compliance": 2},
    )
    r = _service(fake).get_conformance_packs()
    pack = r.packs[0]
    assert pack.rules_measured is True
    assert pack.rules_total == 2
    assert pack.rules_truncated is True
    assert pack.note is not None and "floor" in pack.note


def test_an_unmeasured_per_rule_walk_leaves_the_counts_null_not_zero():
    fake = FakeConfig(
        pages={
            "describe_conformance_packs": [{"ConformancePackDetails": [_pack("Alpha")]}],
            "describe_conformance_pack_status": [{"ConformancePackStatusDetails": [_status("Alpha")]}],
            "get_conformance_pack_compliance_summary": [{"ConformancePackComplianceSummaryList": []}],
        },
        raises={"describe_conformance_pack_compliance": _denied("config:DescribeConformancePackCompliance")},
    )
    r = _service(fake).get_conformance_packs()
    pack = r.packs[0]

    assert r.live is True
    assert pack.rules_measured is False
    # NULL, not 0. "This pack has no failing rules" and "nobody could read this pack's
    # rules" are opposite statements and 0 would say the first.
    assert pack.rules_compliant is None
    assert pack.rules_non_compliant is None
    assert pack.rules_insufficient_data is None
    assert pack.rules_total is None
    assert pack.note is not None and "unknown, not zero" in pack.note
    assert r.rule_detail_packs_measured == 0


# --------------------------------------------------------------------------------------
# 5. DENIAL - classified, not assumed to be IAM
# --------------------------------------------------------------------------------------


def test_an_iam_shaped_denial_is_classified_iam_and_names_no_account_id():
    fake = FakeConfig(raises={"describe_conformance_packs": _denied("config:DescribeConformancePacks")})
    r = _service(fake).get_conformance_packs()

    assert r.live is False
    assert r.measured_zero is False
    assert r.refusal_kind == "iam"
    assert r.remediation == "grant-iam"
    assert r.note is not None
    assert "AccessDeniedException" in r.note
    assert "config:DescribeConformancePacks" in r.note
    # The AWS message quotes the caller's own ARN. It must not ride into the response.
    assert "arn:aws:sts" not in r.note
    assert "111111111111" not in r.note
    # And the note must not assert a missing grant: several services return
    # AccessDeniedException when the service is simply not enabled.
    assert "or confirm the service is enabled" in r.note


def test_a_service_shaped_refusal_is_enable_service_not_grant_iam():
    """The whole point of classifying rather than assuming.

    Measured precedent: securitylake:ListDataLakes returns this message shape to an
    `AdministratorAccess` principal, so no IAM change can fix it and a `grant-iam` hint is
    worse than none - the grant does nothing and suspicion then falls on the policy.
    """
    fake = FakeConfig(raises={"describe_conformance_packs": _service_refusal("DescribeConformancePacks")})
    r = _service(fake).get_conformance_packs()

    assert r.live is False
    assert r.refusal_kind == "service"
    assert r.remediation == "enable-service"
    # Negative AND positive on the same value, so a field that went absent cannot pass.
    assert r.remediation != "grant-iam"
