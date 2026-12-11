"""THE ATTRIBUTION FLOOR MUST NOT BE ASSUMED TO BE ZERO WHEN IT CANNOT BE READ.

ONE PROPERTY ACROSS FOUR REQUIREMENTS, which is why it has its own file rather than living
in the Evaluated tests or the REQ-28 tests. REQ-13, REQ-14, REQ-16 (`_latest_run`) and
REQ-28 (`_eval_reval_eval`) all decide between "a measured absence of evaluation runs" and
"a floor we cannot see past" by reading one number:

    coverage = getattr(evidence, "coverage", None)
    unattributed = int(getattr(coverage, "unattributed", 0) or 0)

`scope_use_case_id` is SPARSE WITH NO BACKFILL, so `matched == 0` has two causes the rows
cannot distinguish - never evaluated, or evaluated and never attributed. `unattributed > 0`
is the signal that makes the zero a floor, and `UseCaseEvalCoverage`'s own docstring says
so: "EXISTS BECAUSE `matched` ALONE IS NOT PUBLISHABLE".

THE DEFECT THIS FILE PINS: THE DEFAULT IS WRONG-WAY-ROUND. If `coverage` is absent, or
present without `unattributed`, the expression yields **0** - and 0 is indistinguishable
from a genuine "no blind spot". So the four requirements would stop applying the floor rule
in exactly the circumstance that should trigger it, and publish a confident UNMET - "this
use case has never been evaluated", "this system was never re-evaluated" - off a denominator
nobody could read.

The `getattr` is there precisely BECAUSE the evaluations store belongs to another workstream
and its shape may move. So the shape change it defends against is the same event that
silences the floor. That is the dangerous pairing: the defence and the failure share a
trigger.

WHY IT CANNOT HAPPEN FROM THE REAL STORE TODAY, stated so this is not oversold.
`UseCaseEvalEvidence.coverage` carries a `default_factory`, so a real read always produces a
coverage object. This is a LATENT defect: it needs a field rename, a shape change, or a
second producer of evidence-shaped objects to become live. It is pinned anyway, because the
cost of being wrong is a governance finding manufactured out of an unreadable denominator,
and because `UNKNOWN` being the pessimistic answer is the whole house style - the same rule
`RevalidationStatus.UNKNOWN` states ("the alternative is publishing CURRENT, which asserts
that a system has been re-checked recently when nothing of the kind was measured").

THE CONTROL IN THE OTHER DIRECTION IS IN THIS FILE TOO. A fix that made every verdict
unmeasurable whenever the floor was zero would destroy the measured-absence case, which is
real and actionable. `test_a_READABLE_zero_floor_still_produces_a_measured_unmet` is the
guard on the fix.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, List, Optional

import pytest

from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind
from models.govern_use_case_lifecycle import LifecycleStage
from services.govern_use_case_gate_service import GovernUseCaseGateService

from test_govern_use_case_gates import UC, _FakePortfolio, _declared, _row

#: REQ-13/14/16 are the wired requirements on the Evaluated gate; REQ-28 is on Deployed.
#: Both lists are DERIVED in `test_every_affected_requirement_is_covered_here` rather than
#: trusted, so a requirement joining either gate cannot quietly escape this property.
EVALUATED_REQS = ("REQ-13", "REQ-14", "REQ-16")
DEPLOYED_REQ = "REQ-28"

ANCHOR = datetime(2026, 6, 1, 12, 0, 0, tzinfo=timezone.utc)
BEFORE = ANCHOR - timedelta(days=1)


@dataclass
class _Coverage:
    unattributed: int = 0


@dataclass
class _Run:
    run_id: str = "r1"
    started_at: str = BEFORE.isoformat()
    overall_score: Optional[float] = None
    safety_score: Optional[float] = None
    test_cases: Optional[int] = None


@dataclass
class _Evidence:
    """Evidence whose `coverage` can be REMOVED, which is the point of the file.

    `coverage` defaults to a real object so the control test has a readable floor; the
    unreadable cases pass `coverage=None` or an object with no `unattributed` attribute.
    """

    live: bool = True
    source: str = "evaluations-table"
    reason: Optional[str] = None
    runs: tuple = ()
    coverage: Any = field(default_factory=_Coverage)


class _NoCoverageAtAll:
    """An evidence object with NO `coverage` attribute whatsoever.

    Not `coverage=None` - the attribute is absent, which is what a field RENAME upstream
    actually looks like to `getattr(evidence, "coverage", None)`.
    """

    live = True
    source = "evaluations-table"
    reason = None
    runs: tuple = ()


class _CoverageWithoutTheField:
    """A coverage object that exists but has lost `unattributed`.

    The second half of the shape-change hazard: `getattr(coverage, "unattributed", 0)`
    cannot tell this from a genuine zero either.
    """

    scope_use_case_id = UC
    matched = 0
    scanned = 0


@dataclass
class _EvidenceCoverageLostField:
    live: bool = True
    source: str = "evaluations-table"
    reason: Optional[str] = None
    runs: tuple = ()
    coverage: Any = field(default_factory=_CoverageWithoutTheField)


class _FakeEvaluations:
    def __init__(self, evidence: Any) -> None:
        self._evidence = evidence

    def runs_for_use_case(self, uc_id: str) -> Any:
        return self._evidence


@dataclass
class _RevalBlock:
    anchored_at: Any = ANCHOR
    anchor_stage: Optional[str] = "Deployed"
    status: str = "current"
    reason: str = "fixture"


@dataclass
class _TierResponse:
    revalidation: Any = field(default_factory=_RevalBlock)


class _FakeTiering:
    def get_tier(self, uc_id: str) -> Any:
        return _TierResponse()


def _svc(evidence: Any, stage: LifecycleStage) -> GovernUseCaseGateService:
    return GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            [_row(use_case_id=UC, stage=stage)],
            {UC: _declared(use_case_id=UC)},
        ),
        tiering_service=_FakeTiering(),
        evaluations_service=_FakeEvaluations(evidence),
    )


def _results(evidence: Any, stage: LifecycleStage, req_ids) -> dict:
    report = _svc(evidence, stage).get_readiness(UC)
    out = {}
    for req_id in req_ids:
        matches = [r for r in report.requirements if r.id == req_id]
        assert len(matches) == 1, f"{req_id} appears {len(matches)} times at {stage.value}"
        out[req_id] = matches[0]
    return out


#: Every (requirement, stage) pair this property covers, so the parametrised tests below run
#: over one list and a new member cannot be added to only some of them.
CASES = [(r, LifecycleStage.EVALUATED) for r in EVALUATED_REQS] + [
    (DEPLOYED_REQ, LifecycleStage.DEPLOYED)
]


# ═══════════════ the defect: an unreadable floor must not read as zero ═══════════════


@pytest.mark.parametrize("req_id,stage", CASES)
def test_absent_coverage_is_unmeasurable_not_a_measured_unmet(req_id, stage):
    """THE LOAD-BEARING TEST. `coverage` is gone; the floor is UNKNOWN, not zero.

    A verdict of UNMET here is a governance finding - "never evaluated" / "never
    re-evaluated" - asserted on the strength of a denominator nobody could read.
    """
    result = _results(_NoCoverageAtAll(), stage, [req_id])[req_id]
    assert result.verdict is RequirementVerdict.UNMEASURABLE, (
        f"{req_id} returned {result.verdict.value} with no readable attribution floor. "
        f"An unreadable denominator cannot support a measured absence."
    )
    assert result.unmeasurable_kind is not None


@pytest.mark.parametrize("req_id,stage", CASES)
def test_coverage_that_lost_the_field_is_also_unmeasurable(req_id, stage):
    """The other half of the shape change: the object survives, the field does not."""
    result = _results(_EvidenceCoverageLostField(), stage, [req_id])[req_id]
    assert result.verdict is RequirementVerdict.UNMEASURABLE, (
        f"{req_id} returned {result.verdict.value} when `unattributed` was missing from a "
        f"coverage object that still existed"
    )


@pytest.mark.parametrize("req_id,stage", CASES)
def test_the_reason_names_the_unreadable_floor_rather_than_blaming_the_use_case(
    req_id, stage
):
    """A reason that says "no runs" would send an operator to launch an evaluation.

    The actionable truth is that the store's coverage could not be read, which is somebody
    else's problem entirely. A verdict is only as useful as the sentence beside it.
    """
    result = _results(_NoCoverageAtAll(), stage, [req_id])[req_id]
    reason = (result.reason or "").lower()
    assert any(w in reason for w in ("coverage", "attribution", "denominator", "floor")), (
        f"{req_id}'s reason does not mention the unreadable coverage: {result.reason!r}"
    )


@pytest.mark.parametrize("req_id,stage", CASES)
@pytest.mark.parametrize("junk", ["", "lots", [], {}, object()])
def test_a_NON_INTEGER_floor_is_unreadable_rather_than_zero(req_id, stage, junk):
    """`int("")` and `int(None)` RAISE, and an uncaught raise here costs all 31 verdicts.

    Added because the sweep found this branch untested: without it, a mutation replacing
    the `except (TypeError, ValueError): return None` with `return 0` SURVIVES, and the
    helper silently resumes asserting "no blind spot" for a garbage value.

    Parametrised over the shapes a DynamoDB attribute or a renamed field actually produces
    - an empty string, a word, and the two containers a shape change tends to leave behind
    - rather than one representative, because `int([])` and `int("")` raise different
    exception types and only one of them was obvious.
    """
    result = _results(_Evidence(coverage=_Coverage(unattributed=junk)), stage, [req_id])[
        req_id
    ]
    assert result.verdict is RequirementVerdict.UNMEASURABLE, (
        f"{req_id} returned {result.verdict.value} for a non-integer floor {junk!r}"
    )


# ═══════════════ the control: the fix must NOT swallow the measured case ═══════════════


@pytest.mark.parametrize("req_id,stage", CASES)
def test_a_READABLE_zero_floor_still_produces_a_measured_unmet(req_id, stage):
    """THE GUARD ON THE FIX, and it is as important as the tests above.

    A readable `unattributed == 0` means the store WAS read and holds no unattributed runs,
    so "this use case has no evaluation" is a measurement and an operator can act on it.
    A fix that turned every zero floor into `unmeasurable` would delete the one actionable
    verdict these four requirements can produce - over-correction that looks like caution.
    """
    result = _results(_Evidence(coverage=_Coverage(unattributed=0)), stage, [req_id])[req_id]
    assert result.verdict is RequirementVerdict.UNMET, (
        f"{req_id} went {result.verdict.value} against a READABLE zero floor; the measured "
        f"absence is the actionable case and must survive"
    )
    assert result.unmeasurable_kind is None


@pytest.mark.parametrize("req_id,stage", CASES)
def test_a_readable_nonzero_floor_is_partial_coverage_as_before(req_id, stage):
    """Unchanged behaviour, pinned so the fix does not disturb the case that worked."""
    result = _results(_Evidence(coverage=_Coverage(unattributed=4)), stage, [req_id])[req_id]
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "4" in result.reason


# ═══════════════ the population is derived, not declared ═══════════════


def test_every_affected_requirement_is_covered_here():
    """A REQUIREMENT THAT STARTS READING THE EVALUATION FLOOR MUST NOT ESCAPE THIS FILE.

    `EVALUATED_REQS` and `DEPLOYED_REQ` are hand-written lists, which this repo records as
    unsafe on their own: deleting an entry shrinks the sweep and nothing goes red. So the
    population is checked against an INDEPENDENT derivation - the wired requirements on the
    two gates whose evaluators read `coverage` - and the lists must account for all of them.
    """
    from models.govern_use_case_gates import GATE_REQUIREMENTS, SIGNAL_NONE

    wired_evaluated = {
        r.id
        for r in GATE_REQUIREMENTS[LifecycleStage.EVALUATED].requirements
        if r.signal != SIGNAL_NONE
    }
    assert wired_evaluated == set(EVALUATED_REQS), (
        f"the Evaluated gate's wired set is {sorted(wired_evaluated)} but this file covers "
        f"{sorted(EVALUATED_REQS)} - a requirement reading the evaluation floor is untested"
    )
    deployed = {
        r.id
        for r in GATE_REQUIREMENTS[LifecycleStage.DEPLOYED].requirements
        if r.signal != SIGNAL_NONE
    }
    assert DEPLOYED_REQ in deployed
    # And the parametrised list really does run over all four, so a `CASES` edit that
    # dropped one would fail here rather than silently narrowing every test above.
    assert len(CASES) == len(EVALUATED_REQS) + 1 == 4
