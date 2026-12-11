"""REQ-28 `reval_eval`: has an evaluation been run SINCE this use case was last confirmed fit?

WHY THIS REQUIREMENT IS DANGEROUS TO WIRE, which is why it sat unwired longest of the five
"closable" targets. Its own `source_defect` records what the platform this table came from
did: it checked a STAGE INDEX - the use case had reached `Revalidated`, therefore the
revalidation evaluation was complete. That asserts the gate's own outcome as its evidence,
so the requirement could never fail once somebody moved the stage.

The retired `unmeasurable_reason` named the trap precisely and then ALSO carried a premise
that had gone stale:

    "The EVALUATION is still unaddressable from a use case, for the reason REQ-13 gives, so
     there is nothing to read that says one was completed. The lifecycle history DOES record
     a transition INTO Revalidated, and reading that would be the same circularity the
     source's stage-index checks have: it is the outcome this gate is deciding."

  * The first sentence was STALE - REQ-13 is wired, so the evaluation is addressable.
  * The second is PERMANENT, and these tests enforce it.

WHY READING THE ANCHOR IS NOT THAT CIRCULARITY, stated here because it is the single
judgement this file exists to defend. REQ-28 to REQ-31 live on the **Deployed** gate
(`STAGES_WITHOUT_A_GATE` explains why: `Revalidated` is a cycle back to `Deployed`, so it
has no gate of its own). The gate is therefore evaluated while the use case sits at
`Deployed`, and the decision is whether it may enter `Revalidated`. The anchor -
`revalidation_anchor`'s most recent entry into `Revalidated` else the FIRST entry into
`Deployed` - is necessarily a PAST confirmation. It is used as a clock ORIGIN, and the
evidence answering the question is an evaluation run's own date from a different store.

WHAT IS AND IS NOT COVERED. These tests drive the REAL `GovernUseCaseGateService` with fake
dependency services, so `_Signals.revalidation`, `_load_revalidation`, the memo and
`_eval_reval_eval` are all exercised together. They do NOT re-implement the date comparison
and assert against their own version of it - that is the assert-against-the-fixture's-own-stub
shape CLAUDE.md records, and it would pass over any defect the fixture shared with the code.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, List, Optional

import pytest

from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind
from models.govern_use_case_lifecycle import LifecycleStage
from services.govern_use_case_gate_service import GovernUseCaseGateService

# The gate module's own fixtures, for the reason the artefact join test gives: `_row` and
# `_declared` are the shapes the service really consumes, and a local copy would drift.
from test_govern_use_case_gates import UC, _FakePortfolio, _declared, _row

REQ = "REQ-28"

#: The anchor every test measures from. Fixed, never `utcnow()`: a relative anchor makes a
#: failure depend on the hour the suite runs, and this file is entirely about which side of
#: a date a run falls on.
ANCHOR = datetime(2026, 6, 1, 12, 0, 0, tzinfo=timezone.utc)
BEFORE = ANCHOR - timedelta(days=1)
AFTER = ANCHOR + timedelta(days=1)


# ═════════════════════════ fakes ═════════════════════════


@dataclass
class _Coverage:
    unattributed: int = 0
    #: Runs attributed to this use case that are still `running` or have `failed`. Counted
    #: by the store, never graded - a failed run is not a bad score and a running one has no
    #: score yet.
    attributed_incomplete: int = 0


@dataclass
class _Run:
    """One completed attributed run. `started_at` is a STRING, as the real evidence has it.

    Typed `Any` rather than `str` on purpose: one test passes a non-string to prove an
    unreadable date is not silently treated as a date outside the window.
    """

    run_id: str
    started_at: Any


@dataclass
class _Evidence:
    live: bool = True
    source: str = "evaluations-table"
    reason: Optional[str] = None
    runs: tuple = ()
    coverage: _Coverage = field(default_factory=_Coverage)


class _FakeEvaluations:
    """Stands in for `EvaluationStore`, answering only `runs_for_use_case`."""

    def __init__(self, evidence: _Evidence) -> None:
        self._evidence = evidence
        self.calls: List[str] = []

    def runs_for_use_case(self, uc_id: str) -> _Evidence:
        self.calls.append(uc_id)
        return self._evidence


@dataclass
class _RevalBlock:
    anchored_at: Any = None
    anchor_stage: Optional[str] = None
    status: str = "current"
    reason: str = "fixture"


@dataclass
class _TierResponse:
    revalidation: Any = None


class _FakeTiering:
    """Stands in for the tiering service, answering only `get_tier`.

    COUNTS ITS CALLS, because the memo in `_Signals.revalidation` is a correctness property
    and not only a cost one: two requirements reading two different snapshots of the same
    use case could disagree with each other.
    """

    def __init__(self, response: Any, raises: bool = False) -> None:
        self._response = response
        self._raises = raises
        self.calls: List[str] = []

    def get_tier(self, uc_id: str) -> Any:
        self.calls.append(uc_id)
        if self._raises:
            raise RuntimeError("tier store unavailable")
        return self._response


def _svc(
    *,
    tiering: Any = None,
    evaluations: Any = None,
    stage: LifecycleStage = LifecycleStage.DEPLOYED,
) -> GovernUseCaseGateService:
    """A gate service at the stage whose gate actually carries REQ-28.

    `LifecycleStage.DEPLOYED`, not `REVALIDATED`: `STAGES_WITHOUT_A_GATE` records that
    Revalidated is a cycle with no gate of its own, and REQ-28 to REQ-31 are the Deployed
    gate's requirements. A test written against REVALIDATED would find the requirement
    out of scope and pass vacuously.
    """
    return GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            [_row(use_case_id=UC, stage=stage)],
            {UC: _declared(use_case_id=UC)},
        ),
        tiering_service=tiering,
        evaluations_service=evaluations,
    )


def _result(svc: GovernUseCaseGateService):
    report = svc.get_readiness(UC)
    matches = [r for r in report.requirements if r.id == REQ]
    assert len(matches) == 1, f"{REQ} appears {len(matches)} times in the report"
    return matches[0]


def _anchored(anchored_at: Any = ANCHOR, stage: str = "Deployed") -> _FakeTiering:
    return _FakeTiering(
        _TierResponse(revalidation=_RevalBlock(anchored_at=anchored_at, anchor_stage=stage))
    )


def _evidence(
    *runs: _Run, unattributed: int = 0, incomplete: int = 0, **over
) -> _FakeEvaluations:
    return _FakeEvaluations(
        _Evidence(
            runs=tuple(runs),
            coverage=_Coverage(
                unattributed=unattributed, attributed_incomplete=incomplete
            ),
            **over,
        )
    )


# ═════════════════════════ the central comparison ═════════════════════════


def test_a_run_after_the_anchor_satisfies_the_requirement():
    result = _result(
        _svc(tiering=_anchored(), evaluations=_evidence(_Run("r-after", AFTER.isoformat())))
    )
    assert result.verdict is RequirementVerdict.MET, result.reason
    # The verdict must CITE the run and the window, or an operator cannot audit it.
    assert "r-after" in result.observed
    assert ANCHOR.isoformat() in result.observed
    assert "Deployed" in result.observed


def test_a_run_BEFORE_the_anchor_does_NOT_satisfy_it():
    """THE LOAD-BEARING TEST IN THIS FILE.

    An evaluation from the last governance cycle is not evidence for this one. If this
    passes while the comparison is inverted or dropped, the requirement is satisfied by any
    evaluation that ever ran - which is the stage-index defect in a new costume: a control
    that cannot fail once the use case has been evaluated even once.
    """
    result = _result(
        _svc(tiering=_anchored(), evaluations=_evidence(_Run("r-before", BEFORE.isoformat())))
    )
    assert result.verdict is RequirementVerdict.UNMET, (
        f"a run dated {BEFORE.isoformat()}, BEFORE the anchor {ANCHOR.isoformat()}, "
        f"satisfied a requirement asking whether one has run SINCE the anchor"
    )
    assert result.reason and len(result.reason) > 20


def test_a_run_exactly_AT_the_anchor_does_not_count():
    """The boundary, stated rather than left to a `>=` nobody chose deliberately.

    The anchor instant IS the previous confirmation. An evaluation timestamped at exactly
    that moment is part of what was confirmed then, not evidence gathered since.
    """
    result = _result(
        _svc(tiering=_anchored(), evaluations=_evidence(_Run("r-at", ANCHOR.isoformat())))
    )
    assert result.verdict is RequirementVerdict.UNMET


def test_the_newest_in_window_run_is_the_one_cited():
    """Several runs in the window is the normal case, and the citation must be the latest.

    Ordering is NOT taken from the evidence tuple's order here: the runs are deliberately
    supplied oldest-first, the opposite of the store's documented newest-first contract, so
    a reading that trusted position rather than the date would cite the wrong run.
    """
    older = AFTER
    newer = AFTER + timedelta(days=5)
    result = _result(
        _svc(
            tiering=_anchored(),
            evaluations=_evidence(
                _Run("r-older", older.isoformat()), _Run("r-newer", newer.isoformat())
            ),
        )
    )
    assert result.verdict is RequirementVerdict.MET
    assert "r-newer" in result.observed, result.observed
    assert "r-older" not in result.observed


# ═════════════════════════ the three-way split on "no run in the window" ═════════════════


def test_no_attributed_run_and_no_unattributed_rows_is_a_MEASURED_unmet():
    result = _result(_svc(tiering=_anchored(), evaluations=_evidence(unattributed=0)))
    assert result.verdict is RequirementVerdict.UNMET
    assert result.unmeasurable_kind is None
    assert result.reason and "evaluation" in result.reason.lower()


def test_no_attributed_run_but_UNATTRIBUTED_rows_is_unmeasurable_not_unmet():
    """A SPARSE ATTRIBUTE WITH NO BACKFILL CANNOT PRODUCE A MEASURED ZERO.

    An unattributed run could be this use case's revalidation evaluation, and the coverage
    object carries no DATES for those rows, so they cannot even be ruled out of the window.
    Grading this UNMET would manufacture a governance finding - "this system was never
    re-evaluated" - out of a missing join key.
    """
    result = _result(_svc(tiering=_anchored(), evaluations=_evidence(unattributed=3)))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "3" in result.reason
    # It must say the floor is a floor, not just that something is missing.
    assert "floor" in result.reason.lower()


def test_a_pre_anchor_attributed_run_PLUS_unattributed_rows_is_still_unmeasurable():
    """The two rules compose, and this is the case a naive implementation gets wrong.

    There IS an attributed run, so a check for "any attributed runs at all" is satisfied and
    the unattributed remainder never gets consulted - producing UNMET. But the attributed
    run is outside the window, so it answers nothing, and the remainder still could.
    """
    result = _result(
        _svc(
            tiering=_anchored(),
            evaluations=_evidence(_Run("r-before", BEFORE.isoformat()), unattributed=2),
        )
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE


# ═════════════════════════ absent and unreadable anchors ═════════════════════════


def test_no_anchor_at_all_is_NO_POPULATION_rather_than_unmet():
    """A use case that has never been confirmed fit has no window to have re-evaluated in.

    UNMET here would report a missing revalidation for a system that has never gone live,
    which is a finding against an owner who has nothing to do about it.
    """
    result = _result(
        _svc(tiering=_anchored(anchored_at=None), evaluations=_evidence(unattributed=0))
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.NO_POPULATION


def test_an_unwired_tiering_service_is_READ_FAILED_and_says_so():
    result = _result(_svc(tiering=None, evaluations=_evidence(unattributed=0)))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "not 'never confirmed'" in result.reason.lower().replace("’", "'")


def test_a_raising_tier_read_is_READ_FAILED_not_a_missing_anchor():
    """An exception must not degrade into "this use case has no anchor".

    The two are different answers: one is "we could not look", the other is "we looked and
    there is nothing". Collapsing them would let an outage read as a never-deployed system.
    """
    result = _result(
        _svc(
            tiering=_FakeTiering(None, raises=True),
            evaluations=_evidence(_Run("r-after", AFTER.isoformat())),
        )
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert result.unmeasurable_kind is not UnmeasurableKind.NO_POPULATION


def test_a_tier_response_with_no_revalidation_block_is_READ_FAILED():
    """The tiering module belongs to another workstream; a rename must cost ONE verdict."""
    result = _result(
        _svc(tiering=_FakeTiering(_TierResponse(revalidation=None)), evaluations=_evidence())
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED


def test_an_unreadable_evaluation_store_is_READ_FAILED_even_with_a_good_anchor():
    result = _result(
        _svc(
            tiering=_anchored(),
            evaluations=_FakeEvaluations(
                _Evidence(live=False, source="unavailable", reason="the store did not answer")
            ),
        )
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED


# ═════════════════════════ dates: awareness and parse failure ═════════════════════════


def test_a_NAIVE_anchor_is_compared_without_raising():
    """`StageHistoryEntry.at` DEFAULTS TO `datetime.utcnow()`, WHICH IS NAIVE.

    The same field hydrated from a stored ISO string ending `Z` is AWARE, so one history can
    hold both shapes. `aware > naive` raises `TypeError` in Python, and an exception here
    would take out the whole readiness report over a timezone suffix rather than costing one
    verdict. Naive is treated as UTC, which is correct rather than a guess: the only
    producer is `utcnow`.
    """
    naive_anchor = ANCHOR.replace(tzinfo=None)
    result = _result(
        _svc(
            tiering=_anchored(anchored_at=naive_anchor),
            evaluations=_evidence(_Run("r-after", AFTER.isoformat())),
        )
    )
    assert result.verdict is RequirementVerdict.MET, result.reason


def test_a_naive_anchor_is_not_shifted_by_the_host_timezone():
    """Treating a naive anchor as LOCAL time would move the window by the host's offset.

    A run 30 minutes after the anchor is the tightest case that distinguishes "naive means
    UTC" from "naive means local": any non-zero local offset pushes it to the wrong side.
    CLAUDE.md records that this host exports a region and a timezone nobody chose for the
    app, so this is a live risk rather than a hypothetical one.
    """
    naive_anchor = ANCHOR.replace(tzinfo=None)
    just_after = (ANCHOR + timedelta(minutes=30)).isoformat()
    result = _result(
        _svc(
            tiering=_anchored(anchored_at=naive_anchor),
            evaluations=_evidence(_Run("r-just-after", just_after)),
        )
    )
    assert result.verdict is RequirementVerdict.MET, result.reason


@pytest.mark.parametrize(
    "stamp",
    [
        "2026-06-02T12:00:00Z",
        "2026-06-02T12:00:00+00:00",
        "2026-06-02T12:00:00.123456Z",
        "2026-06-02T14:00:00+02:00",
    ],
)
def test_the_ISO_shapes_the_store_actually_emits_all_parse(stamp: str):
    """Every one of these is strictly after the anchor, including the +02:00 form.

    The last is the interesting one: 14:00+02:00 is 12:00Z, a day after the anchor, and a
    parser that dropped the offset would still land after it - so it also carries
    `2026-06-02`, which no naive misreading can move to the wrong side of 2026-06-01.
    """
    result = _result(_svc(tiering=_anchored(), evaluations=_evidence(_Run("r", stamp))))
    assert result.verdict is RequirementVerdict.MET, f"{stamp} did not parse: {result.reason}"


def test_an_unparseable_date_is_not_treated_as_outside_the_window():
    """A DATE-FORMAT CHANGE MUST NOT READ AS A GOVERNANCE FINDING.

    If every attributed run's date is unreadable there is no evidence either way. Silently
    counting them as "not in the window" would publish "this system was never re-evaluated"
    on the strength of a parsing bug - a finding manufactured from a string.
    """
    result = _result(
        _svc(tiering=_anchored(), evaluations=_evidence(_Run("r-bad", "not-a-date")))
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "undated" in result.reason.lower() or "unreadable" in result.reason.lower()


def test_a_non_string_date_is_also_unreadable_rather_than_a_crash():
    result = _result(_svc(tiering=_anchored(), evaluations=_evidence(_Run("r-none", None))))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED


def test_one_undated_run_does_not_suppress_a_dated_one_in_the_window():
    """Partial unreadability is not total. One good run still answers the question.

    And the count of undated runs must be DISCLOSED somewhere, not dropped - otherwise a
    growing parse failure is invisible until it reaches 100%.
    """
    result = _result(
        _svc(
            tiering=_anchored(),
            evaluations=_evidence(
                _Run("r-bad", "not-a-date"), _Run("r-after", AFTER.isoformat())
            ),
        )
    )
    assert result.verdict is RequirementVerdict.MET
    assert "r-after" in result.observed


def test_an_undated_run_is_disclosed_alongside_an_unmet_verdict():
    result = _result(
        _svc(
            tiering=_anchored(),
            evaluations=_evidence(
                _Run("r-bad", "not-a-date"), _Run("r-before", BEFORE.isoformat())
            ),
        )
    )
    assert result.verdict is RequirementVerdict.UNMET
    assert "1" in result.observed or "1" in (result.reason or ""), (
        "the single undated run was not disclosed, so a growing parse failure would be "
        "invisible until every run was affected"
    )


# ═════════════════════════ the circularity, enforced ═════════════════════════


def test_the_verdict_does_not_consult_the_lifecycle_history_for_its_evidence():
    """NO LIFECYCLE SERVICE IS WIRED AT ALL and the requirement is still answerable.

    This is the structural statement of the non-circularity: if the verdict could be
    reached from the lifecycle history's entry into `Revalidated`, it would need a lifecycle
    read. It needs the ANCHOR (via tiering) and an evaluation RUN - and nothing else.
    """
    svc = _svc(tiering=_anchored(), evaluations=_evidence(_Run("r-after", AFTER.isoformat())))
    assert svc.operations is None or not hasattr(svc, "lifecycle"), (
        "a lifecycle dependency appeared on the gate service; if REQ-28 now reads it, "
        "check it is not reading the Revalidated entry it is deciding"
    )
    assert _result(svc).verdict is RequirementVerdict.MET


def test_a_revalidated_anchor_restarts_the_clock_rather_than_satisfying_the_gate():
    """An anchor stage of `Revalidated` is the PREVIOUS cycle's confirmation.

    This is the case where the circularity would bite if the anchor were mistaken for the
    answer: the use case HAS been revalidated before, so a stage-index check would pass. The
    only run available is older than that confirmation, so the honest verdict is UNMET -
    this cycle has no evaluation.
    """
    result = _result(
        _svc(
            tiering=_anchored(stage="Revalidated"),
            evaluations=_evidence(_Run("r-before", BEFORE.isoformat())),
        )
    )
    assert result.verdict is RequirementVerdict.UNMET, (
        "a previous Revalidated entry satisfied the gate on its own - the anchor is being "
        "read as the verdict, which is the stage-index defect REQ-28 records"
    )


# ═════════════════════════ an evaluation IN FLIGHT ═════════════════════════


def test_an_in_flight_run_is_DISCLOSED_beside_an_unmet_verdict():
    """A RUN STILL GOING IS NOT A RUN THAT DID NOT HAPPEN, and the difference is what the
    operator does next.

    `attributed_incomplete` counts runs attributed to this use case that are still
    `running` or have `failed`. A bare UNMET beside one in flight invites a duplicate
    launch - the operator reads "not re-evaluated", starts another, and now two runs
    compete for the same window.
    """
    result = _result(_svc(tiering=_anchored(), evaluations=_evidence(incomplete=2)))
    assert result.verdict is RequirementVerdict.UNMET
    assert "2" in (result.reason or ""), result.reason
    assert "running" in (result.reason or "").lower()
    # And the actionable sentence must carry it too, since that is the half an operator
    # acts on - a disclosure only in `observed` would be read past.
    assert "in flight" in (result.reason or "").lower()


def test_an_in_flight_run_does_NOT_satisfy_the_requirement():
    """THE VERDICT MUST STAND ON DATED EVIDENCE, never on a run with no outcome.

    Letting an incomplete run reach `met` would pass a revalidation gate on an evaluation
    that has not produced a score - and `attributed_incomplete` includes FAILED runs, so it
    would pass on an evaluation that demonstrably did not complete.
    """
    result = _result(_svc(tiering=_anchored(), evaluations=_evidence(incomplete=5)))
    assert result.verdict is RequirementVerdict.UNMET, (
        "an incomplete run satisfied the requirement; `attributed_incomplete` includes "
        "FAILED runs, so this would pass the gate on an evaluation that did not finish"
    )


def test_an_in_flight_run_does_not_force_the_verdict_unmeasurable_either():
    """Over-correction is the other failure, and it hides the measured case.

    The count carries NO DATES, so an incomplete run might predate the anchor entirely.
    Letting it force `unmeasurable` would bury an actionable measured absence behind a
    stale failed run nobody intends to retry.
    """
    result = _result(_svc(tiering=_anchored(), evaluations=_evidence(incomplete=1)))
    assert result.verdict is RequirementVerdict.UNMET
    assert result.unmeasurable_kind is None


def test_a_dated_run_in_the_window_still_wins_over_an_in_flight_one():
    """A completed run in the window answers the question regardless of what else is going."""
    result = _result(
        _svc(
            tiering=_anchored(),
            evaluations=_evidence(_Run("r-after", AFTER.isoformat()), incomplete=3),
        )
    )
    assert result.verdict is RequirementVerdict.MET
    assert "r-after" in result.observed


def test_the_in_flight_count_is_disclosed_on_the_partial_coverage_branch_too():
    """Both non-met branches disclose it, or the operator sees it only sometimes."""
    result = _result(
        _svc(tiering=_anchored(), evaluations=_evidence(unattributed=2, incomplete=4))
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "4" in result.reason
    assert "running" in result.reason.lower()


# ═════════════════════════ the memo ═════════════════════════


def test_the_anchor_read_is_MEMOISED_at_the_accessor():
    """TESTED AT THE ACCESSOR, because at the readiness level the memo is unobservable.

    REWRITTEN 2026-11-30. This asserted `calls.count(UC) <= 1` after ONE `get_readiness`,
    which passes whether or not the memo exists: REQ-28 is its only caller and the evaluator
    runs once, so the count is 1 either way. The identical defect was found in the REQ-18
    memo test by a mutation that deleted the memo and SURVIVED, and the same mutation would
    have survived here.

    A test of a memo needs TWO calls. The memo is a correctness property rather than only a
    cost one - two requirements reading two snapshots of one use case could disagree on one
    report - so it is worth testing properly rather than gesturing at.
    """
    from services.govern_use_case_gate_service import _Signals

    tiering = _anchored()
    svc = _svc(tiering=tiering, evaluations=_evidence(_Run("r", AFTER.isoformat())))
    signals = _Signals(svc, include_live_signals=False)
    first = signals.revalidation(UC)
    second = signals.revalidation(UC)
    assert tiering.calls.count(UC) == 1, (
        f"the tier store was read {tiering.calls.count(UC)} times for one use case - the "
        f"memo is gone"
    )
    assert first is second, "the memo returned a different object, so it is not memoising"
