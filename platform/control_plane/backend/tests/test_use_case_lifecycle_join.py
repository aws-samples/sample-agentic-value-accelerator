"""A USE CASE MUST BE IDENTIFIABLE THROUGH ITS LIFECYCLE FROM PLAN, AND SO MUST THE
ABSENCE OF A BUSINESS CASE WHERE ONE IS NEEDED.

WHY THIS EXISTS. Measured 2026-11-30: `frontend/src/components/Prioritization.tsx` had
ZERO references to the Govern lifecycle stage. Its `Status` column is Plan's own six-value
`UseCaseStatus` (Concept / Active / Pilot / Production / Paused / Archived), which is the
owner's declared disposition and NOT the governed stage, and nothing on that surface
mentioned a business case at all. So a use case could not be followed through its lifecycle
from the module that creates it, and nobody could see whether the justification REQ-05 asks
for was attached.

WHAT EVERY ASSERTION HERE DEFENDS, because the cheap wrong answer is available for all of
them:

  * an UNREADABLE lifecycle store rendered as "not registered in governance" - an outage
    published as a governance finding,
  * an unreadable BUSINESS-CASE store rendered as "no business case attached" - a DynamoDB
    error published as a control failure,
  * `missing-past-gate` folded into `needed-to-advance`, which hides the only state on that
    axis that is a skipped control rather than work in flight,
  * `rows_read: 0` on a read that FAILED, which asserts a measured empty store,
  * one unreadable store poisoning the other, so a reader cannot tell which half is blind,
  * and the N+1: one read of each store PER USE CASE instead of one for the whole response.
    That last one is the only defect here a reviewer cannot eyeball, so the call counts are
    asserted rather than described.

NO AWS. Every store is a hand-written fake that records its call count; the lifecycle fake
answers the real `all_lifecycles()` tuple shape and the business-case fake returns real
`BusinessCase` models, so a wrong field name fails rather than passing against a mock that
accepts anything. `conftest._DynamoDBWriteBlocked` has nothing to fire on.
"""

from __future__ import annotations

import inspect
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError

from models.business_case import BusinessCase
from models.govern_use_case_lifecycle import LifecycleStage, new_lifecycle
from models.prioritization import UseCase, UseCaseStatus
from models.use_case_lifecycle_join import (
    REQ_05_GATED_STAGE,
    BusinessCaseRequirement,
    BusinessCaseState,
    StageState,
    business_case_requirement_of,
    requirement_buckets,
    stage_state_buckets,
)
from core.ttl_cache import clear_all
from services.prioritization_service import PrioritizationService


@pytest.fixture(autouse=True)
def _clear_caches() -> None:
    """Clear the process-global TTL caches around every test in this file.

    ADDED 2026-11-30 after the file landed without one. `GovernUseCaseLifecycleService.
    all_lifecycles()` is `get_or_load`-cached with `_TTL_LIFECYCLE = 30` seconds, so one
    test's lifecycle snapshot is served to the next - and this file's whole point is
    distinguishing a READ that succeeded from one that failed. A cached success surviving
    into a test that fakes an unreadable store is the precise way these assertions stop
    meaning anything, and they would stop meaning it SILENTLY, by passing.

    The sibling `test_govern_use_case_artefact_gate_join.py` carries the identical fixture
    and states the other half of the reason: "a leftover entry from a previously-run module
    poisons the first test here just as badly" - so the clear runs on BOTH sides of the yield,
    not just before.
    """
    clear_all()
    yield
    clear_all()


S = LifecycleStage
R = BusinessCaseRequirement
ACTOR = "operator@example.test"

UC_A = "uc-aaaaaaaaaa"
UC_B = "uc-bbbbbbbbbb"
UC_C = "uc-cccccccccc"


# ───────────────────────────── fakes ─────────────────────────────


class _FakeTable:
    """Answers `scan` with fixed items and COUNTS the calls.

    The count is the point: `lifecycle_join` must scan this table once for the whole
    response, so a per-row read shows up here as N.
    """

    def __init__(self, items: List[Dict[str, Any]], raises: Optional[Exception] = None):
        self.items = items
        self.scans = 0
        self._raises = raises

    def scan(self, **kwargs):
        self.scans += 1
        if self._raises is not None:
            raise self._raises
        return {"Items": list(self.items)}

    def put_item(self, Item=None, **kwargs):  # noqa: N803 - boto3's keyword
        return {}


class _FakeLifecycle:
    """Returns the REAL `all_lifecycles()` tuple shape and counts the calls.

    Not a MagicMock: the contract that matters is the three-tuple `(records, unparseable,
    source)`. A mock would happily return a sentinel for `get_lifecycles`, a method that
    does not exist on the real service, and every assertion below would still pass.
    """

    def __init__(
        self,
        records: Optional[Dict[str, Any]] = None,
        unparseable: int = 0,
        source: str = "dynamodb",
        raises: Optional[Exception] = None,
    ):
        self._records = dict(records or {})
        self._unparseable = unparseable
        self._source = source
        self._raises = raises
        self.calls = 0

    def all_lifecycles(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return dict(self._records), self._unparseable, self._source


class _FakeBusinessCases:
    """Returns real `BusinessCase` models and counts the calls."""

    def __init__(
        self, cases: Optional[List[BusinessCase]] = None, raises: Optional[Exception] = None
    ):
        self._cases = list(cases or [])
        self._raises = raises
        self.calls = 0

    def list(self, status=None):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return list(self._cases)


def _client_error(code: str = "ProvisionedThroughputExceededException") -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": "fake"}}, "Scan")


def _lc(uc_id: str, stage: LifecycleStage):
    return new_lifecycle(uc_id, stage, ACTOR)


def _svc(
    use_cases: Optional[List[UseCase]] = None,
    lifecycle: Optional[_FakeLifecycle] = None,
    business_cases: Optional[_FakeBusinessCases] = None,
    plan_raises: Optional[Exception] = None,
):
    """A service wired to fakes, with its table replaced by a counting one."""
    svc = PrioritizationService(
        table_name="test-prioritization",
        region="us-east-1",
        lifecycle_service=lifecycle,  # type: ignore[arg-type]
        business_case_service=business_cases,  # type: ignore[arg-type]
    )
    items = [svc._to_item(uc) for uc in (use_cases or [])]
    table = _FakeTable(items, raises=plan_raises)
    svc.table = table  # type: ignore[assignment]
    return svc, table


def _uc(uc_id: str, name: str, status: UseCaseStatus = UseCaseStatus.CONCEPT) -> UseCase:
    return UseCase(use_case_id=uc_id, name=name, status=status)


def _row_by_id(resp, uc_id: str):
    matches = [r for r in resp.rows if r.use_case_id == uc_id]
    assert len(matches) == 1, f"expected exactly one row for {uc_id}, got {len(matches)}"
    return matches[0]


# ═════════════════ 1. the happy join ═════════════════


def test_the_happy_join_reports_stage_band_position_and_the_attached_business_case():
    """One registered use case with a business case attributed to it.

    The band and position are published, not left for a consumer to derive: the platform
    this axis was ported from redeclares its stage list in six files at three different
    lengths, and a frontend restating the band table is how that starts.
    """
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "Summarise claims correspondence")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.DEPLOYED)}),
        business_cases=_FakeBusinessCases(
            [BusinessCase(name="Claims automation", scope_use_case_id=UC_A)]
        ),
    )

    resp = svc.lifecycle_join()

    assert resp.total == 1
    row = resp.rows[0]
    assert row.use_case_id == UC_A
    assert row.name == "Summarise claims correspondence", (
        "the name must travel with the row, or a consumer needs a second lookup to render it"
    )
    assert row.governed_stage is S.DEPLOYED
    assert row.governed_band == "governance"
    assert row.governed_position == 11, (
        "Deployed is the 11th pipeline position; a drifting position would mis-draw the funnel"
    )
    assert row.stage_state is StageState.REGISTERED
    assert row.business_case is BusinessCaseState.ATTACHED
    assert len(row.business_case_ids) == 1
    assert row.business_case_ids[0].startswith("bc-")
    assert row.business_case_requirement is R.ATTACHED
    assert row.requirement_note, "a verdict with no stated reason is an unanswerable chip"

    assert resp.live is True
    assert resp.plan.live is True and resp.plan.rows_read == 1
    assert resp.lifecycle.live is True and resp.lifecycle.rows_read == 1
    assert resp.business_cases.live is True
    assert resp.business_cases.rows_read == 1
    assert resp.business_cases.attributed_rows == 1
    assert resp.source == "prioritization+dynamodb+business-cases"


def test_two_business_cases_on_one_use_case_are_both_published():
    """Nothing enforces one-to-one, so reporting the first would publish an undercount."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.APPROVED)}),
        business_cases=_FakeBusinessCases(
            [
                BusinessCase(name="First", scope_use_case_id=UC_A),
                BusinessCase(name="Second", scope_use_case_id=UC_A),
            ]
        ),
    )

    resp = svc.lifecycle_join()

    assert len(resp.rows[0].business_case_ids) == 2
    assert resp.business_cases.attributed_rows == 2


# ═════════════════ 2. no lifecycle record is NOT a failed read ═════════════════


def test_a_use_case_with_no_lifecycle_record_is_not_registered_not_unreadable():
    """The normal state for anything created before the entry-stage path landed.

    `not-registered` is an absence somebody closes by registering the use case;
    `unreadable` is an outage nobody closes by doing governance work. The null
    `governed_stage` is identical in both, so only `stage_state` can tell them apart.
    """
    lifecycle = _FakeLifecycle({})  # the store ANSWERED and holds nothing
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "Never governed")],
        lifecycle=lifecycle,
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()
    row = resp.rows[0]

    assert row.stage_state is StageState.NOT_REGISTERED
    assert row.governed_stage is None
    assert row.governed_band is None and row.governed_position is None
    assert row.business_case_requirement is R.NOT_NEEDED_YET, (
        "a use case nobody entered into the lifecycle has not failed a gate - it has not "
        "reached one"
    )
    assert resp.lifecycle.live is True, (
        "an empty store that ANSWERED is a live read with zero rows, not a failed one"
    )
    assert resp.lifecycle.rows_read == 0
    assert resp.live is True


def test_an_empty_registry_is_a_live_read_with_zero_rows():
    """`live` is about the READ, not the rows."""
    svc, _ = _svc(
        use_cases=[],
        lifecycle=_FakeLifecycle({}),
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()

    assert resp.rows == [] and resp.total == 0
    assert resp.live is True
    assert resp.plan.rows_read == 0


# ═════════════════ 3. an UNREADABLE lifecycle store ═════════════════


@pytest.mark.parametrize(
    "lifecycle",
    [
        pytest.param(_FakeLifecycle(source="unavailable"), id="source_unavailable"),
        pytest.param(_FakeLifecycle(raises=_client_error()), id="the_call_raised"),
    ],
)
def test_an_unreadable_lifecycle_store_is_never_reported_as_not_registered(lifecycle):
    """THE CENTRAL PROPERTY. An outage must not render as an ungoverned portfolio."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A"), _uc(UC_B, "B")],
        lifecycle=lifecycle,
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()

    for row in resp.rows:
        assert row.stage_state is StageState.UNREADABLE, (
            "an unreadable lifecycle store was reported as 'not registered', which "
            "publishes a DynamoDB failure as a governance finding"
        )
        assert row.governed_stage is None
        assert row.business_case_requirement is R.UNKNOWN, (
            "the requirement verdict is derived from the stage, so with no stage it must be "
            "unknown and never 'not needed'"
        )
    assert resp.lifecycle.live is False
    assert resp.lifecycle.rows_read is None, (
        "rows_read must be NULL on a failed read; a 0 claims a measured empty store"
    )
    assert resp.lifecycle.note and "NOT" in resp.lifecycle.note
    assert resp.live is False


def test_an_unavailable_lifecycle_read_discards_the_partial_memory_map():
    """A partly-populated map would report the unread remainder as never-registered.

    `GovernUseCaseLifecycleService._load_all` returns its in-memory fallback dict ALONGSIDE
    `source="unavailable"`. Merging that would make one row `registered` with a live-looking
    stage and the other `not-registered`, on a read where neither fact is known.
    """
    lifecycle = _FakeLifecycle({UC_A: _lc(UC_A, S.DEPLOYED)}, source="unavailable")
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A"), _uc(UC_B, "B")],
        lifecycle=lifecycle,
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()

    assert {r.stage_state for r in resp.rows} == {StageState.UNREADABLE}
    assert resp.rows[0].governed_stage is None, (
        "a stage from the fallback map was published on a read the store said it could not "
        "answer"
    )


def test_an_unreadable_lifecycle_store_does_not_poison_the_business_case_read():
    """One blind half must not blind the other."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle(source="unavailable"),
        business_cases=_FakeBusinessCases(
            [BusinessCase(name="BC", scope_use_case_id=UC_A)]
        ),
    )

    resp = svc.lifecycle_join()

    assert resp.business_cases.live is True, (
        "the business-case store answered and must still be reported as measured"
    )
    assert resp.business_cases.attributed_rows == 1
    assert resp.rows[0].business_case is BusinessCaseState.ATTACHED, (
        "the attachment WAS measured; only the stage was not"
    )
    assert resp.rows[0].stage_state is StageState.UNREADABLE
    assert resp.live is False
    assert resp.note and "lifecycle" in resp.note


# ═════════════════ 4. an unreadable business-case store ═════════════════


@pytest.mark.parametrize(
    "business_cases,expected_source",
    [
        pytest.param(_FakeBusinessCases(raises=_client_error()), "unavailable", id="raised"),
        pytest.param(None, "not-wired", id="not_wired"),
    ],
)
def test_an_unreadable_business_case_store_is_never_reported_as_none_attached(
    business_cases, expected_source
):
    """An absent dependency is a CONFIGURATION, not a control failure and not a crash."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.DEPLOYED)}),
        business_cases=business_cases,
    )

    resp = svc.lifecycle_join()
    row = resp.rows[0]

    assert row.business_case is BusinessCaseState.UNREADABLE, (
        "an unreadable business-case store was reported as 'not attached', which "
        "manufactures a REQ-05 finding out of a DynamoDB error"
    )
    assert row.business_case_ids == []
    assert row.business_case_requirement is R.UNKNOWN
    assert resp.business_cases.live is False
    assert resp.business_cases.source == expected_source
    assert resp.business_cases.rows_read is None
    assert resp.business_cases.attributed_rows is None
    assert resp.business_cases.note
    # The other half still answered.
    assert resp.lifecycle.live is True
    assert row.stage_state is StageState.REGISTERED
    assert row.governed_stage is S.DEPLOYED


def test_a_missing_lifecycle_service_is_unreadable_rather_than_a_crash():
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=None,
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()

    assert resp.lifecycle.source == "not-wired"
    assert resp.lifecycle.live is False
    assert resp.lifecycle.rows_read is None
    assert resp.rows[0].stage_state is StageState.UNREADABLE
    assert resp.rows[0].business_case_requirement is R.UNKNOWN


def test_a_failed_plan_read_publishes_no_rows_and_says_so():
    """A failed population read must never render as an empty portfolio."""
    svc, _ = _svc(
        use_cases=[],
        lifecycle=_FakeLifecycle({}),
        business_cases=_FakeBusinessCases([]),
        plan_raises=_client_error(),
    )

    resp = svc.lifecycle_join()

    assert resp.rows == []
    assert resp.plan.live is False
    assert resp.plan.source == "unavailable"
    assert resp.plan.rows_read is None, "a 0 here would claim a measured empty registry"
    assert resp.live is False
    assert resp.note and "NOT A COMPLETE READ" in resp.note


def test_a_resource_not_found_plan_read_publishes_the_inherited_caveat():
    """`list()` swallows ResourceNotFoundException, so an absent table reads as empty.

    That hole is inherited rather than introduced here - fixing it would change what
    `GET /prioritization` itself returns - so the honest move is to publish it. A zero with
    no caveat would be read as a measured empty registry.
    """
    svc, _ = _svc(
        use_cases=[],
        lifecycle=_FakeLifecycle({}),
        business_cases=_FakeBusinessCases([]),
        plan_raises=_client_error("ResourceNotFoundException"),
    )

    resp = svc.lifecycle_join()

    assert resp.plan.rows_read == 0
    assert resp.plan.note and "ResourceNotFoundException" in resp.plan.note, (
        "a zero-row plan read must carry the reason it may not be a measurement"
    )


# ═════════════════ 5. the requirement verdicts, including missing-past-gate ═════════════════


def test_the_four_requirement_states_on_one_board_including_missing_past_the_gate():
    """All four live verdicts in one response, each from its own stage.

    `missing-past-gate` is its own state because a transition is checked against the
    transition TABLE and never against the requirement gate - promotion is not
    readiness-enforced, so a use case genuinely reaches Deployed with REQ-05 unmet. Folding
    it into `needed-to-advance` would present a skipped control as work in flight.
    """
    svc, _ = _svc(
        use_cases=[
            _uc(UC_A, "An idea"),
            _uc(UC_B, "At the gate"),
            _uc(UC_C, "Past the gate"),
            _uc("uc-dddddddddd", "Has a case"),
        ],
        lifecycle=_FakeLifecycle(
            {
                UC_A: _lc(UC_A, S.PROTOTYPE),
                UC_B: _lc(UC_B, REQ_05_GATED_STAGE),
                UC_C: _lc(UC_C, S.DEPLOYED),
                "uc-dddddddddd": _lc("uc-dddddddddd", S.REVIEWED),
            }
        ),
        business_cases=_FakeBusinessCases(
            [BusinessCase(name="Only one", scope_use_case_id="uc-dddddddddd")]
        ),
    )

    resp = svc.lifecycle_join()

    assert _row_by_id(resp, UC_A).business_case_requirement is R.NOT_NEEDED_YET
    assert _row_by_id(resp, UC_B).business_case_requirement is R.NEEDED_TO_ADVANCE
    assert _row_by_id(resp, UC_C).business_case_requirement is R.MISSING_PAST_GATE
    assert _row_by_id(resp, "uc-dddddddddd").business_case_requirement is R.ATTACHED

    # The finding row must SAY it is past the gate, not merely be labelled so.
    past = _row_by_id(resp, UC_C)
    assert "PAST" in past.requirement_note
    assert REQ_05_GATED_STAGE.value in past.requirement_note

    assert resp.by_requirement == {
        "not-needed-yet": 1,
        "needed-to-advance": 1,
        "attached": 1,
        "missing-past-gate": 1,
        "not-applicable": 0,
        "unknown": 0,
    }


def test_a_terminal_stage_is_not_applicable_rather_than_a_finding():
    """A use case that is not advancing has no gate for a business case to be needed for."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "Retired")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.DECOMMISSIONED)}),
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()
    row = resp.rows[0]

    assert row.business_case_requirement is R.NOT_APPLICABLE
    assert row.governed_position is None, "a terminal stage is an outcome, not a step"
    assert row.governed_band == "terminal"


@pytest.mark.parametrize("stage", sorted(S, key=lambda s: s.value))
def test_every_stage_yields_exactly_one_verdict_and_a_reason(stage):
    """A TOTAL function over the axis: a new stage cannot arrive with no verdict.

    Parametrized over the enum rather than a hand-typed list, so adding a 15th stage
    enrols it here automatically - the drift the source platform's six redeclared stage
    lists already suffers.
    """
    for bc_state in BusinessCaseState:
        verdict, note = business_case_requirement_of(StageState.REGISTERED, stage, bc_state)
        assert isinstance(verdict, BusinessCaseRequirement)
        assert note and len(note.split()) >= 10, (
            f"the verdict for {stage.value} / {bc_state.value} carries no usable reason"
        )


def test_an_unreadable_stage_outranks_an_attached_business_case():
    """With no stage there is no verdict, even when a case is attached.

    Reporting ATTACHED here would publish "the gate is satisfied" for a use case whose
    position nobody can see - and REQ-05 is a statement about a GATE, not about the
    existence of a document.
    """
    verdict, _note = business_case_requirement_of(
        StageState.UNREADABLE, None, BusinessCaseState.ATTACHED
    )
    assert verdict is R.UNKNOWN


def test_a_pre_governance_stage_decides_the_verdict_without_the_business_case_store():
    """Documented asymmetry, asserted so it cannot drift into UNKNOWN.

    "No business case is needed at Ideation" is a true statement about the requirement even
    when the attachment is unknown. Downgrading it to UNKNOWN would report an outage in a
    store this row's verdict does not depend on - and would bury the three pre-governance
    stages under unknowns every time the business-case table hiccups.
    """
    for stage in (S.IDEATION, S.PROTOTYPE, S.PROVE_VALUE):
        verdict, _ = business_case_requirement_of(
            StageState.REGISTERED, stage, BusinessCaseState.UNREADABLE
        )
        assert verdict is R.NOT_NEEDED_YET, stage


@pytest.mark.parametrize("stage", sorted(S, key=lambda s: s.value))
def test_an_attached_business_case_wins_at_every_stage_including_pre_governance(stage):
    """ATTACHED OUTRANKS THE STAGE AXIS, and that precedence was asserted by nothing.

    Added after a mutation sweep: narrowing the attached branch to
    `business_case is ATTACHED and stage not in PRE_GOVERNANCE_STAGES` left all 42 tests
    GREEN, because every verdict fixture that attached a case did so at a GOVERNANCE-band
    stage. The documented rule - "a business case attributed to an idea is a fact worth
    stating, and 'not needed yet' rendered over a use case that HAS one reads as though
    none exists" - was therefore free to invert.

    Parametrized over the whole enum so the rule is TOTAL: a 15th stage cannot arrive and
    quietly report `not-needed-yet` over an attached case. `not-registered` is covered
    separately below, and the UNREADABLE stage state is the documented exception (with no
    stage there is no verdict), which `test_an_unreadable_stage_outranks_an_attached_
    business_case` pins.
    """
    verdict, note = business_case_requirement_of(
        StageState.REGISTERED, stage, BusinessCaseState.ATTACHED
    )
    assert verdict is R.ATTACHED, (
        f"{stage.value} with a business case attached graded {verdict.value}; an attached "
        "case is a fact at every stage, including the three pre-governance ones"
    )
    assert "scope_use_case_id" in note, (
        "the attached verdict must name the attribution key it was derived from"
    )


def test_an_attached_business_case_wins_on_an_unregistered_use_case_too():
    """No lifecycle record and a business case: the case still EXISTS and is reported."""
    verdict, _ = business_case_requirement_of(
        StageState.NOT_REGISTERED, None, BusinessCaseState.ATTACHED
    )
    assert verdict is R.ATTACHED, (
        "a use case nobody registered can still have a business case attributed to it, and "
        "reporting `not-needed-yet` over one that HAS a case reads as though none exists"
    )


def test_an_idea_with_a_business_case_reports_attached_end_to_end():
    """The same precedence through the real join, not only the pure derivation.

    The user-facing case this whole surface was built for: an idea submitted into Plan,
    sitting at Ideation, that someone already attached a business case to.
    """
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "An idea with a business case")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.IDEATION)}),
        business_cases=_FakeBusinessCases(
            [BusinessCase(name="Early justification", scope_use_case_id=UC_A)]
        ),
    )

    resp = svc.lifecycle_join()
    row = resp.rows[0]

    assert row.governed_stage is S.IDEATION
    assert row.governed_band == "pre-governance"
    assert row.business_case is BusinessCaseState.ATTACHED
    assert row.business_case_requirement is R.ATTACHED
    assert resp.by_requirement["attached"] == 1
    assert resp.by_requirement["not-needed-yet"] == 0, (
        "the pre-governance stage reported the requirement as not-needed over a use case "
        "that has a business case attached"
    )


def test_past_the_gate_is_derived_from_the_pipeline_order_not_a_hand_typed_list():
    """Every governance-band stage after the gated one is a finding; the gated one is not."""
    from models.govern_use_case_lifecycle import GOVERNANCE_STAGES, PIPELINE_STAGES

    gate_idx = PIPELINE_STAGES.index(REQ_05_GATED_STAGE)
    for stage in GOVERNANCE_STAGES:
        verdict, _ = business_case_requirement_of(
            StageState.REGISTERED, stage, BusinessCaseState.NOT_ATTACHED
        )
        expected = (
            R.NEEDED_TO_ADVANCE
            if PIPELINE_STAGES.index(stage) == gate_idx
            else R.MISSING_PAST_GATE
        )
        assert verdict is expected, f"{stage.value} graded {verdict.value}"


# ═════════════════ 6. ONE read of each store for N use cases ═════════════════


def test_each_store_is_read_exactly_once_for_n_use_cases():
    """THE N+1 GATE, and the one defect here a reviewer cannot eyeball.

    `GovernUseCasePortfolioService._value_join` calls `business_case_service.list()` once
    per use case, which is correct there (it builds ONE detail) and would be N full Scans
    here. The counts are asserted against a board of five, so a per-row read reports 5 and
    cannot be mistaken for 1.
    """
    ids = [f"uc-{c * 10}" for c in "abcde"]
    lifecycle = _FakeLifecycle({i: _lc(i, S.DEPLOYED) for i in ids})
    business_cases = _FakeBusinessCases(
        [BusinessCase(name=f"BC {i}", scope_use_case_id=i) for i in ids]
    )
    svc, table = _svc(
        use_cases=[_uc(i, f"Use case {i}") for i in ids],
        lifecycle=lifecycle,
        business_cases=business_cases,
    )

    resp = svc.lifecycle_join()

    assert resp.total == 5, "the fixture must actually cross 1 for this gate to mean anything"
    assert table.scans == 1, (
        f"the prioritization table was scanned {table.scans} times for 5 use cases; "
        "this read must be ONE scan for the whole response"
    )
    assert lifecycle.calls == 1, (
        f"the lifecycle store was read {lifecycle.calls} times for 5 use cases; "
        "`all_lifecycles()` must be called once for the whole response"
    )
    assert business_cases.calls == 1, (
        f"the business-case store was scanned {business_cases.calls} times for 5 use cases; "
        "a per-row read is N full table Scans"
    )


def test_the_read_count_does_not_grow_when_a_store_is_unreadable():
    """A failed read must not be retried per row, which would be N failures and N log lines."""
    ids = [f"uc-{c * 10}" for c in "abcde"]
    lifecycle = _FakeLifecycle(raises=_client_error())
    business_cases = _FakeBusinessCases(raises=_client_error())
    svc, table = _svc(
        use_cases=[_uc(i, f"Use case {i}") for i in ids],
        lifecycle=lifecycle,
        business_cases=business_cases,
    )

    resp = svc.lifecycle_join()

    assert resp.total == 5
    assert table.scans == 1
    assert lifecycle.calls == 1
    assert business_cases.calls == 1


# ═════════════════ 7. the accounting identities and the honesty triple ═════════════════


def test_the_two_bucket_maps_partition_the_population():
    """`by_stage_state` and `by_requirement` each sum to `total`, with every key present.

    Total maps rather than sparse ones: a state that drops to zero must stay visible, or a
    renderer reading `by_requirement['missing-past-gate']` gets `undefined` on a clean
    board and `0` is indistinguishable from "that key no longer exists".
    """
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A"), _uc(UC_B, "B"), _uc(UC_C, "C")],
        lifecycle=_FakeLifecycle(
            {UC_A: _lc(UC_A, S.IDEATION), UC_B: _lc(UC_B, S.SUBMITTED)}
        ),
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()

    assert set(resp.by_stage_state) == set(stage_state_buckets())
    assert set(resp.by_requirement) == set(requirement_buckets())
    assert sum(resp.by_stage_state.values()) == resp.total == 3
    assert sum(resp.by_requirement.values()) == resp.total == 3
    assert resp.by_stage_state == {"registered": 2, "not-registered": 1, "unreadable": 0}


def test_the_response_carries_the_honesty_triple_and_live_is_the_conjunction():
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.IDEATION)}),
        business_cases=_FakeBusinessCases([]),
    )
    resp = svc.lifecycle_join()
    assert resp.live is True
    assert resp.source and resp.note

    svc2, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.IDEATION)}, source="memory"),
        business_cases=_FakeBusinessCases([]),
    )
    resp2 = svc2.lifecycle_join()
    assert resp2.lifecycle.source == "memory"
    assert resp2.lifecycle.live is False, (
        "a process-local store is not a durable read; the lifecycle service itself reports "
        "memory as live=false and this response must not disagree with it"
    )
    assert resp2.live is False
    assert resp2.rows[0].stage_state is StageState.REGISTERED, (
        "memory IS the store when no table is configured, so the stage is still known"
    )


def test_unparseable_lifecycle_rows_are_published_rather_than_swallowed():
    """A corrupt row makes a use case report `not-registered`; the count is the only tell."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle({}, unparseable=2),
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()

    assert resp.lifecycle.unparseable_rows == 2
    assert resp.lifecycle.note and "2" in resp.lifecycle.note


def test_the_zero_attribution_wiring_gap_is_named_on_the_response_note():
    """Rows exist and none is attributed: that is the wiring gap, not a measured absence."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.DEPLOYED)}),
        business_cases=_FakeBusinessCases([BusinessCase(name="Unattributed")]),
    )

    resp = svc.lifecycle_join()

    assert resp.business_cases.rows_read == 1
    assert resp.business_cases.attributed_rows == 0
    assert "WIRING" in (resp.business_cases.note or "")
    assert "wiring gap" in (resp.note or "")
    assert resp.rows[0].business_case is BusinessCaseState.NOT_ATTACHED
    assert resp.rows[0].business_case_requirement is R.MISSING_PAST_GATE


def test_an_empty_business_case_store_is_not_reported_as_an_attribution_wiring_gap():
    """ZERO CASES AND ZERO ATTRIBUTED CASES ARE DIFFERENT FACTS, and they prescribe
    different work.

    "8 business cases exist and none names a use case" is a WIRING gap: the justification
    may well have been written and simply not linked, so the fix is attribution. "The store
    answered and holds no business cases at all" is the absence of the artefact itself.
    Reporting the second with the first's wording sends a reader off to link documents that
    were never written, and it is the state the live demo account will NOT be in - so it is
    the branch least likely to be noticed if it drifts.

    Added after a mutation sweep: deleting the empty-store branch entirely (so an empty
    store fell through to the `attributed == 0` wording) left all 42 tests GREEN, because
    every fixture using an empty business-case store asserted the row states and never the
    note.
    """
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "A")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.DEPLOYED)}),
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()
    note = resp.business_cases.note or ""

    assert resp.business_cases.live is True, "an empty store that ANSWERED is a live read"
    assert resp.business_cases.rows_read == 0
    assert resp.business_cases.attributed_rows == 0
    assert "holds no business cases at all" in note, (
        "an empty business-case store must say so; every `not-attached` below it is then the "
        "absence of any case rather than an attribution gap"
    )
    assert "WIRING" not in note, (
        "an empty store was reported as an attribution WIRING gap, which tells a reader to "
        "go link business cases that do not exist"
    )
    assert "wiring gap" not in (resp.note or ""), (
        "the response-level wiring caveat must fire only when cases EXIST and none is "
        "attributed"
    )
    assert resp.rows[0].business_case is BusinessCaseState.NOT_ATTACHED
    assert resp.rows[0].business_case_requirement is R.MISSING_PAST_GATE


def test_a_partly_attributed_business_case_store_publishes_the_attribution_floor():
    """The third note branch: some cases are attributed, so `not-attached` is a FLOOR.

    Attribution is sparse, so an unattributed case names no use case at all and the work it
    justifies may exist. The rate is what qualifies every per-row zero, and it is published
    rather than described.
    """
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "Anchored"), _uc(UC_B, "Not anchored")],
        lifecycle=_FakeLifecycle(
            {UC_A: _lc(UC_A, S.DEPLOYED), UC_B: _lc(UC_B, S.DEPLOYED)}
        ),
        business_cases=_FakeBusinessCases(
            [
                BusinessCase(name="Anchored case", scope_use_case_id=UC_A),
                BusinessCase(name="Unanchored case"),
            ]
        ),
    )

    resp = svc.lifecycle_join()
    note = resp.business_cases.note or ""

    assert resp.business_cases.rows_read == 2
    assert resp.business_cases.attributed_rows == 1
    assert "1 of 2" in note, "the attribution RATE is the floor under every per-row zero"
    assert "FLOOR" in note
    assert "WIRING" not in note, (
        "a partly-attributed store is not the zero-attribution wiring gap"
    )
    assert "wiring gap" not in (resp.note or "")
    assert _row_by_id(resp, UC_A).business_case_requirement is R.ATTACHED
    assert _row_by_id(resp, UC_B).business_case_requirement is R.MISSING_PAST_GATE


def test_a_plan_use_case_id_that_is_not_normalised_still_joins_to_both_stores():
    """THE TWO SIDES OF THIS JOIN NORMALISE DIFFERENTLY, so the join itself must.

    Measured against the models rather than assumed:

      * `models/prioritization.py::UseCase.use_case_id` is a PLAIN `str` with a
        `default_factory` and no validator, so Plan's table can legitimately hold
        `"  UC-AAAAAAAAAA  "` - constructing it preserves the string byte for byte.
      * `models/govern_use_case_lifecycle.py::UseCaseLifecycle.use_case_id` is a
        `ScopeUseCaseId`, whose `BeforeValidator` strips and lowercases, and
        `GovernUseCaseLifecycleService._load_all` keys its map on `records[lc.use_case_id]`
        - i.e. on the NORMALISED id.
      * `models/business_case.py::BusinessCase.scope_use_case_id` is the same annotated
        type and normalises identically.

    So a join keyed on Plan's raw string would report a registered, business-cased use case
    as `not-registered` AND `not-attached` at once - two false findings on one row, with
    nothing on the response to hint that the id was the problem. Added after a mutation
    sweep: dropping the use-case-side `normalize_uc_id` left every test green, because
    every fixture id was already lowercase.
    """
    raw = "  UC-AAAAAAAAAA  "
    svc, _ = _svc(
        use_cases=[_uc(raw, "Shouty id")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.DEPLOYED)}),
        business_cases=_FakeBusinessCases(
            [BusinessCase(name="BC for the shouty one", scope_use_case_id=raw)]
        ),
    )

    resp = svc.lifecycle_join()
    row = resp.rows[0]

    assert row.use_case_id == raw, (
        "the row must publish PLAN's own id so the frontend can join it back to "
        "`GET /prioritization`; rewriting it here would strand the row"
    )
    assert row.stage_state is StageState.REGISTERED, (
        "a non-normalised Plan id missed the lifecycle map and was reported as never "
        "registered"
    )
    assert row.governed_stage is S.DEPLOYED
    assert row.business_case is BusinessCaseState.ATTACHED, (
        "the same miss reported an attributed business case as not attached"
    )
    assert row.business_case_requirement is R.ATTACHED


def test_an_unattributed_business_case_is_not_joined_to_an_arbitrary_use_case():
    """`scope_use_case_id` is the ONLY attribution key. Nothing is inferred from a name."""
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "Claims automation")],
        lifecycle=_FakeLifecycle({UC_A: _lc(UC_A, S.SUBMITTED)}),
        business_cases=_FakeBusinessCases(
            [BusinessCase(name="Claims automation")]  # identical name, no anchor
        ),
    )

    resp = svc.lifecycle_join()

    assert resp.rows[0].business_case is BusinessCaseState.NOT_ATTACHED
    assert resp.rows[0].business_case_ids == []


def test_the_declared_plan_status_is_not_used_as_the_governed_stage():
    """Two axes, and publishing them as one is how two axes become one wrong number.

    A use case whose Plan `status` says Production but which has no lifecycle record must
    report NO stage. Deriving the stage from the dropdown would let a submitter claim a
    governance journey nobody performed.
    """
    svc, _ = _svc(
        use_cases=[_uc(UC_A, "Claims", status=UseCaseStatus.PRODUCTION)],
        lifecycle=_FakeLifecycle({}),
        business_cases=_FakeBusinessCases([]),
    )

    resp = svc.lifecycle_join()

    assert resp.rows[0].governed_stage is None
    assert resp.rows[0].stage_state is StageState.NOT_REGISTERED


# ═════════════════ 8. the route itself ═════════════════


def test_the_route_is_viewer_gated_sync_and_declared_before_the_path_parameter():
    """Three properties of the handler that no response assertion can reach.

    The declaration ORDER is load-bearing: FastAPI matches in order, so a static segment
    after `/{use_case_id}` at the same depth is unreachable and `/lifecycle-join` would
    bind as a use-case id.
    """
    import api.routes.prioritization as route_mod

    src = inspect.getsource(route_mod)
    join_at = src.index('@router.get("/lifecycle-join"')
    param_at = src.index('@router.get("/{use_case_id}"')
    assert join_at < param_at, (
        "`/lifecycle-join` is declared AFTER `/{use_case_id}`, so FastAPI will bind it as a "
        "use-case id and the endpoint is unreachable"
    )

    assert not inspect.iscoroutinefunction(route_mod.get_lifecycle_join), (
        "three blocking DynamoDB reads on an async handler block the event loop for every "
        "other request in the process"
    )

    handler_src = inspect.getsource(route_mod.get_lifecycle_join)
    assert "require_role(Role.VIEWER)" in handler_src


def test_the_join_response_is_reachable_through_the_registered_app_route():
    """The model is wired as the response_model on a route the app actually serves."""
    from main import app
    from models.use_case_lifecycle_join import UseCaseLifecycleJoinResponse

    matches = [
        r
        for r in app.routes
        if getattr(r, "path", None) == "/api/v1/prioritization/lifecycle-join"
    ]
    assert len(matches) == 1, "the join route is not registered on the app"
    assert matches[0].response_model is UseCaseLifecycleJoinResponse
    assert "GET" in matches[0].methods
