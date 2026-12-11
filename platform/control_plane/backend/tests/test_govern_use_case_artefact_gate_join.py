"""THE ARTEFACT STORE DRIVEN THROUGH THE REAL GATE ENGINE, end to end.

WHY THIS FILE EXISTS SEPARATELY from `test_govern_use_case_artefacts.py` (which tests the
store) and `test_govern_use_case_gates.py` (which tests the table). Neither of those crosses
the seam, and the seam is where this repo's measured defects live: a store can be correct, a
gate table can be correct, and the JOIN between them can still discard the distinction they
were both built to preserve. The precedent is recorded in CLAUDE.md - `_ava_profile_names`
returned `[]` on a FAILED list call, so the pure module's measured/unmeasured split was
discarded at the service boundary and `MAP_UNREADABLE` became unreachable. Only mutation
found it, and it is the same shape as a DENIED tag read counted as an untagged agent.

So every test here runs the REAL `GovernUseCaseArtefactService` (in its in-memory mode, where
writes are legitimate) through the REAL `GovernUseCaseGateService`. No fake signal objects:
a hand-built `ArtefactSignal` would let me assert the mapping I intended rather than the one
the store produces.

THE PROPERTY THAT MATTERS MOST IS THE THIRD ARM. `recorded` -> MET and `absent` -> UNMET are
the easy two. `unknown` -> UNMEASURABLE is the one worth a test file, because collapsing it
into `absent` reports a use case as having no threat model whenever the store is unreadable -
four control findings manufactured out of one outage, each of which looks exactly like a real
governance gap. `test_an_unreadable_store_never_reports_an_absent_artefact` is the gate on
that, and it is asserted over all four kinds rather than one.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

import pytest

from core.ttl_cache import clear_all
from models.govern_use_case_artefacts import (
    ArtefactKind,
    ArtefactRecordRequest,
    ReferenceKind,
)
from models.govern_use_case_gates import (
    GATE_REQUIREMENTS,
    SIGNAL_NONE,
    RequirementVerdict,
    UnmeasurableKind,
)
from models.govern_use_case_lifecycle import LifecycleStage
from services.govern_use_case_artefact_service import GovernUseCaseArtefactService
from services.govern_use_case_gate_service import GovernUseCaseGateService

# The gate fixtures are IMPORTED rather than rebuilt. Two test modules here already do this
# (`test_govern_operations_scope_attribution` imports from
# `test_govern_operations_write_path`), and a second hand-built portfolio fake would be a
# second thing to keep in step with `UseCasePortfolioRow`.
from test_govern_use_case_gates import UC, UC2, _FakePortfolio, _declared, _row

# The artefact store's own fixtures, for the same reason: `_FakeTable` is the shape
# `_get_table` consults (asserted by `inspect.getsource` inside that fixture, so a renamed
# accessor fails loudly rather than patching nothing), and it allocates a UNIQUE table name
# per instance - which is load-bearing, because `_cache_key` includes the table name and two
# services sharing one name share a process-global cache entry.
from test_govern_use_case_artefacts import _FakeTable
from test_govern_use_case_artefacts import _svc as _artefact_svc

K = ArtefactKind
RK = ReferenceKind

AUTHOR = "sec.analyst@example.test"
ACTOR = "operator@example.test"

#: The four requirement ids this join closes, and the kind each one reads. Written as the
#: PAIRING rather than two lists, because the defect worth catching is a crossed wire - REQ-11
#: reading the threat model would pass every test that only counts verdicts.
REQ_BY_KIND = {
    K.THREAT_MODEL: "REQ-10",
    K.ARCHITECTURE: "REQ-11",
    K.DEPENDENCY_MAP: "REQ-12",
    K.DRIFT_BASELINE: "REQ-27",
}

#: The three Threat Modeled requirements, which are the whole stage.
THREAT_STAGE_REQS = ("REQ-10", "REQ-11", "REQ-12")


@pytest.fixture(autouse=True)
def _clear() -> None:
    """Readiness reads are `get_or_load`-cached and the artefact store caches its snapshot,
    so one test's verdicts would be served to the next. Cleared on BOTH sides: a leftover
    entry from a previously-run module poisons the first test here just as badly."""
    clear_all()
    yield
    clear_all()


def _store(table=None) -> GovernUseCaseArtefactService:
    """A real service over a FAKE TABLE, so the read reports `live=True`.

    NOT THE IN-MEMORY MODE, and the first version of this file used it and five tests failed
    for one honest reason worth recording here. With `table_name=""` the service falls back
    to its own dict and reports `live=False` with the note "nothing here is durable
    evidence" - so every verdict came back UNMEASURABLE and no met/unmet arm was reachable.

    THAT IS THE STORE BEING RIGHT, NOT A FIXTURE PROBLEM TO WORK AROUND. For an EVIDENCE
    store, a process-local dict is not evidence: grading REQ-10 `met` off it would claim a
    governance attestation exists when it will vanish on restart, and grading it `unmet`
    would publish a measured absence from a store nobody can read. `live` is about the READ,
    not the rows. The behaviour is pinned deliberately in
    `test_a_memory_mode_store_is_not_durable_evidence` rather than left as an accident of
    whichever fixture a future author reaches for.

    Nothing is monkeypatched: `_table` is the attribute `_get_table` actually consults, and
    `_artefact_svc` asserts that by reading the source. CLAUDE.md records a test run that
    reached a LIVE table and wrote 251 rows because it patched a GUESSED accessor name that
    did not exist - a no-op that read as a precaution.
    """
    return _artefact_svc(table if table is not None else _FakeTable())


def _memory_store() -> GovernUseCaseArtefactService:
    """The in-memory fallback, used ONLY by the test that pins its non-durability."""
    return GovernUseCaseArtefactService(table_name="", region="us-east-1")


def _svc(
    store: Optional[GovernUseCaseArtefactService],
    stage: LifecycleStage = LifecycleStage.THREAT_MODELED,
    uc_id: str = UC,
) -> GovernUseCaseGateService:
    return GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            [_row(use_case_id=uc_id, stage=stage)],
            {uc_id: _declared(use_case_id=uc_id)},
        ),
        artefact_service=store,
    )


def _record(
    store: GovernUseCaseArtefactService,
    kind: ArtefactKind,
    uc_id: str = UC,
    **over,
) -> None:
    """Record one artefact through the service's real append-only write path."""
    kwargs = {
        "kind": kind,
        "title": f"{kind.value} for {uc_id}",
        "reference_kind": RK.DOCUMENT_NAME,
        "reference": "SEC-TM-0142",
        "author": AUTHOR,
        "actor": ACTOR,
    }
    kwargs.update(over)
    store.record_artefact(uc_id, ArtefactRecordRequest(**kwargs))


def _of(report, req_id: str):
    matches = [r for r in report.requirements if r.id == req_id]
    assert len(matches) == 1, f"{req_id} appears {len(matches)} times"
    return matches[0]


def _only_record(
    store: GovernUseCaseArtefactService,
    kind: ArtefactKind = ArtefactKind.THREAT_MODEL,
    uc_id: str = UC,
) -> Dict[str, Any]:
    """The one stored record of `kind`, as a dict, READ BACK THROUGH THE SERVICE.

    Through `get_artefacts` rather than off `_FakeTable.items`, deliberately: the table holds
    a JSON `data` blob, so reading it directly would assert what was serialized and skip the
    model round-trip that every real consumer goes through. A field that serializes and fails
    to rehydrate would pass the cheaper check.
    """
    signals = store.get_artefacts(uc_id).signals
    match = next((s for s in signals if s.kind is kind), None)
    assert match is not None, f"no {kind.value} signal in the response"
    assert match.current is not None, f"no current {kind.value} record stored"
    return match.current.model_dump()


# ═════════════════ 0. the join is actually wired ═════════════════


def test_all_four_requirements_are_wired_and_none_records_a_blocker():
    """The precondition for everything below, asserted rather than assumed.

    If these four reverted to SIGNAL_NONE every verdict test in this file would still pass -
    they would all report unmeasurable, which is a legitimate verdict. So the wiring is
    pinned independently, and `unmeasurable_reason` is asserted ABSENT: the model forbids it
    alongside a real signal, and a leftover one would be a stale "why this had no signal"
    sentence beside a requirement that now has one.
    """
    by_id = {
        s.id: s
        for gate in GATE_REQUIREMENTS.values()
        for s in gate.requirements
    }
    for kind, req_id in REQ_BY_KIND.items():
        spec = by_id[req_id]
        assert spec.signal != SIGNAL_NONE, f"{req_id} is not wired"
        assert "artefact" in spec.signal.lower(), (
            f"{req_id}'s signal is {spec.signal!r}, which does not name the artefact store - "
            f"it may have been wired to something else"
        )
        assert spec.unmeasurable_reason is None, (
            f"{req_id} is wired AND records an unmeasurable reason; the reason is stale prose"
        )


def test_threat_modeled_is_no_longer_a_stage_with_nothing_to_act_on():
    """The deliverable, stated as a property of the table rather than of a report.

    Threat Modeled was the last of the eight stages with ZERO wired requirements. Asserted
    over every stage, not just this one, so a future stage that goes to zero also fails here.
    """
    for stage, gate in GATE_REQUIREMENTS.items():
        wired = [s for s in gate.requirements if s.signal != SIGNAL_NONE]
        assert wired, (
            f"{stage.value} has no wired requirement, so an operator standing at that gate "
            f"has nothing they can act on. Threat Modeled was the last such stage and was "
            f"closed on 2026-11-25"
        )


# ═════════════════ 1. absent is MEASURED, and that is UNMET ═════════════════


def test_a_readable_empty_store_makes_the_whole_stage_unmet_not_unmeasurable():
    """THE DISTINCTION THIS JOIN EXISTS TO PRESERVE, in its most consequential direction.

    The store answered and holds nothing. That is a MEASURED absence: somebody can fix it by
    recording the artefact. Reporting it `unmeasurable` instead would be the opposite failure
    from the one this module usually guards - it would hide actionable work behind "we cannot
    tell", which is how a gate stops being a gate.
    """
    report = _svc(_store()).get_readiness(UC)
    for req_id in THREAT_STAGE_REQS:
        result = _of(report, req_id)
        assert result.verdict is RequirementVerdict.UNMET, (
            f"{req_id} was graded {result.verdict.value} against a readable, empty store; an "
            f"absence the store CONFIRMED is unmet work, not an unread signal"
        )
        assert result.unmeasurable_kind is None
        # And it must say what to do, or an unmet verdict is just a red light.
        assert result.reason and len(result.reason) > 20, (
            f"{req_id} is unmet with no actionable reason"
        )

    # The stage summary must agree with its own rows - an accounting identity, because a
    # summary computed independently of the rows is how "2 met, 0 unmet, 4 unmeasurable"
    # survived beside a denominator of 5.
    stage_rows = [r for r in report.requirements if r.id in THREAT_STAGE_REQS]
    assert len(stage_rows) == 3
    assert not report.ready, "a stage with three unmet requirements reported ready"


def test_recording_one_kind_moves_exactly_that_requirement():
    """THE CROSSED-WIRE TEST. Each requirement must read ITS OWN kind.

    Driven one kind at a time, asserting the other two stay unmet. A join that read the same
    kind for all three would pass any test that merely counts how many requirements are met.
    """
    for kind, req_id in REQ_BY_KIND.items():
        if req_id not in THREAT_STAGE_REQS:
            continue
        clear_all()
        store = _store()
        _record(store, kind)
        report = _svc(store).get_readiness(UC)
        assert _of(report, req_id).verdict is RequirementVerdict.MET, (
            f"recording a {kind.value} did not satisfy {req_id}"
        )
        for other_kind, other_id in REQ_BY_KIND.items():
            if other_id == req_id or other_id not in THREAT_STAGE_REQS:
                continue
            assert _of(report, other_id).verdict is RequirementVerdict.UNMET, (
                f"recording a {kind.value} also satisfied {other_id}, which reads "
                f"{other_kind.value} - the requirements are crossed"
            )


def test_the_whole_stage_can_be_satisfied_and_then_reports_ready():
    """The positive end state: three records, three met, and `ready` true.

    Non-vacuity on every assertion above. If the join could never report MET, the unmet tests
    would all pass and the gate would be unsatisfiable - which is its own defect, and one this
    repo has shipped (a deny-plan guard that counted measured COVERAGE as a missing INPUT, so
    it could never be satisfied; a control that can never run is not a control).
    """
    store = _store()
    for kind in (K.THREAT_MODEL, K.ARCHITECTURE, K.DEPENDENCY_MAP):
        _record(store, kind)
    report = _svc(store).get_readiness(UC)
    for req_id in THREAT_STAGE_REQS:
        result = _of(report, req_id)
        assert result.verdict is RequirementVerdict.MET, (
            f"{req_id} is {result.verdict.value} with its artefact recorded"
        )
    assert report.ready, (
        "every Threat Modeled requirement is met and the stage still does not report ready"
    )


def test_req_27_reads_the_drift_baseline_on_the_onboarding_gate():
    """REQ-27 is on a different stage, so it is driven separately or it is never inspected.

    A loop over the Threat Modeled stage cannot see it. This repo's own recorded failure mode
    is a filtered loop that matched nothing and passed vacuously, so the fourth kind gets its
    own test at the gate that actually carries it.
    """
    store = _store()
    before = _svc(store, stage=LifecycleStage.ONBOARDING).get_readiness(UC)
    assert _of(before, "REQ-27").verdict is RequirementVerdict.UNMET

    clear_all()
    store2 = _store()
    _record(store2, K.DRIFT_BASELINE)
    after = _svc(store2, stage=LifecycleStage.ONBOARDING).get_readiness(UC)
    assert _of(after, "REQ-27").verdict is RequirementVerdict.MET


# ═════════════════ 2. unknown is NOT absent ═════════════════


def test_an_unreadable_store_never_reports_an_absent_artefact():
    """THE SHARPEST REGRESSION THIS FILE CAN CATCH, over all four kinds.

    A store that raises must produce UNMEASURABLE, never UNMET. The failure being guarded is
    not a crash: it is four plausible, actionable-looking governance findings ("no threat
    model recorded") manufactured out of one outage, indistinguishable by inspection from
    four real gaps. That is the same shape as a DENIED tag read counted as an untagged agent.
    """

    class _Exploding:
        def get_artefacts(self, use_case_id: str):
            raise RuntimeError("table unavailable")

    for stage, req_ids in (
        (LifecycleStage.THREAT_MODELED, THREAT_STAGE_REQS),
        (LifecycleStage.ONBOARDING, ("REQ-27",)),
    ):
        clear_all()
        report = _svc(_Exploding(), stage=stage).get_readiness(UC)
        for req_id in req_ids:
            result = _of(report, req_id)
            assert result.verdict is RequirementVerdict.UNMEASURABLE, (
                f"{req_id} was graded {result.verdict.value} when the store could not be "
                f"read at all - an unreadable store is not a use case with no artefact"
            )
            assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
            assert result.reason


def test_a_store_answering_not_live_is_unmeasurable_rather_than_unmet():
    """The quieter half: the store did not RAISE, it answered with `live=False`.

    This is the honesty triple's whole point - `live` is about the READ, not the rows. A
    response carrying zero artefacts and `live=False` is an unread store, and grading it
    unmet would publish a finding from a degraded read. Harder to catch than the raising
    case because there is a well-formed response object to be fooled by.
    """

    class _NotLive:
        def __init__(self) -> None:
            self.calls = 0

        def get_artefacts(self, use_case_id: str):
            self.calls += 1
            real = _store().get_artefacts(use_case_id)
            return real.model_copy(
                update={"live": False, "note": "the store was not read", "source": "unavailable"}
            )

    svc_store = _NotLive()
    report = _svc(svc_store).get_readiness(UC)
    assert svc_store.calls >= 1, "the fake was never consulted, so this test proves nothing"
    for req_id in THREAT_STAGE_REQS:
        result = _of(report, req_id)
        assert result.verdict is RequirementVerdict.UNMEASURABLE, (
            f"{req_id} was graded {result.verdict.value} off a response whose own `live` flag "
            f"is False"
        )


def test_no_artefact_service_wired_is_unmeasurable_with_no_signal():
    """The degrade the service's constructor promises, exercised rather than assumed.

    `artefact_service=None` must cost exactly these four requirements a stated unmeasurable,
    not raise and not take out the other twenty-seven.
    """
    report = _svc(None).get_readiness(UC)
    for req_id in THREAT_STAGE_REQS:
        result = _of(report, req_id)
        assert result.verdict is RequirementVerdict.UNMEASURABLE
        assert result.unmeasurable_kind is UnmeasurableKind.NO_SIGNAL
        assert result.reason
    # The rest of the report still exists - the degrade is scoped.
    assert len(report.requirements) == 3, (
        "the Threat Modeled stage should carry exactly its three requirements"
    )


def test_a_memory_mode_store_is_not_durable_evidence():
    """A PROCESS-LOCAL DICT CANNOT SATISFY A GOVERNANCE GATE, even holding the right record.

    Pinned because it is counter-intuitive and because this file's first version got it
    wrong: the artefact service's in-memory fallback accepts the write, returns it on the
    next read, and reports `live=False` with a note saying nothing in it is durable evidence.
    So the record is RIGHT THERE and the verdict is still unmeasurable.

    That is correct for an evidence store and is the whole reason `live` is about the READ
    rather than the rows. A `met` here would claim an attestation exists when it will vanish
    on the next restart - and critically, it would do so while LOOKING like the healthy case,
    because the record it is reading back is real. An `unmet` would be just as wrong in the
    other direction: a measured absence published from a store nobody can read.

    THE WRITE IS ASSERTED TO HAVE LANDED FIRST, or this test would pass for the trivial
    reason that nothing was recorded, which is a different fact entirely.
    """
    store = _memory_store()
    _record(store, K.THREAT_MODEL)
    direct = store.get_artefacts(UC)
    recorded = [
        s for s in direct.signals if s.kind is K.THREAT_MODEL and s.verdict.value == "recorded"
    ]
    assert recorded, (
        "the in-memory write did not come back on a direct read, so this test is not "
        "measuring what it claims"
    )
    assert direct.live is False, (
        "the in-memory store reported live=True; if that changed deliberately, this whole "
        "test needs rewriting rather than deleting"
    )

    report = _svc(store).get_readiness(UC)
    result = _of(report, "REQ-10")
    assert result.verdict is RequirementVerdict.UNMEASURABLE, (
        f"REQ-10 was graded {result.verdict.value} off a non-durable store that holds the "
        f"record - a governance attestation that does not survive a restart is not evidence"
    )


# ═════════════════ 3. one snapshot, and the disclaimer travels ═════════════════


def test_the_three_verdicts_come_off_one_store_read():
    """MEMOISATION IS LOAD-BEARING HERE, NOT AN OPTIMISATION.

    The artefact service's own docstring says four `artefact_signal` calls are four cache
    lookups inside a TTL window and four Queries across one, so four verdicts could STRADDLE
    A WRITE and disagree with each other on the same screen. One read per use case is what
    makes the stage internally consistent, so it is asserted by COUNTING the calls.
    """

    class _Counting:
        def __init__(self) -> None:
            self.calls: List[str] = []
            self._real = _store()

        def get_artefacts(self, use_case_id: str):
            self.calls.append(use_case_id)
            return self._real.get_artefacts(use_case_id)

    counting = _Counting()
    report = _svc(counting).get_readiness(UC)
    assert len([r for r in report.requirements if r.id in THREAT_STAGE_REQS]) == 3, (
        "fewer than three requirements were graded, so the call count below means nothing"
    )
    assert len(counting.calls) == 1, (
        f"the store was read {len(counting.calls)} times for one use case's three artefact "
        f"requirements; they can now straddle a write and disagree"
    )


# ═════════════════ 4. the arms the real store cannot currently produce ═════════════════
#
# FOUND BY MUTATION, NOT BY INSPECTION, and the finding is worth more than the tests.
#
# Two mutations SURVIVED the first sweep of this join: collapsing `unknown` into unmet, and
# grading a response that lost a kind as unmet. Both are the single most consequential
# mapping in the module - "manufacture a control finding out of an outage" - so a survivor
# there is not a cosmetic gap.
#
# THE REASON THEY SURVIVED IS THAT BOTH ARMS ARE CURRENTLY UNREACHABLE THROUGH THE REAL
# STORE. Traced by reading `_signal_from`: the only arm that yields an `unknown` verdict
# fires when `snapshot.source == "unavailable"`, and that same snapshot carries
# `live=False`, which `get_artefacts` propagates to the RESPONSE - so the evaluator's
# earlier `if not read.live` guard catches it first and returns the same unmeasurable
# verdict by a different route. Likewise the response is contracted to carry all four kinds,
# so a missing one cannot happen while that contract holds.
#
# THE ARMS ARE KEPT, AND GRADED HERE DIRECTLY. Deleting them because they are unreachable
# would be wrong: the artefact store is another workstream's module, the invariant that makes
# them unreachable is ITS invariant and not this file's, and the cost of being wrong is four
# fabricated governance findings. So each arm gets a test that reaches it with a doctored
# response - the one place in this file where a fake response is the right instrument, since
# the point is precisely to simulate a store that has stopped honouring its contract.


class _FakeResponse:
    """A live response whose signals are whatever the test needs. Deliberately minimal:
    the evaluator reads `signals`, `live`, `source` and `note` with `getattr`."""

    def __init__(self, signals, live=True, source="dynamodb", note=None):
        self.signals = signals
        self.live = live
        self.source = source
        self.note = note


class _FakeSignal:
    def __init__(self, kind, verdict, observed=None, note=None):
        self.kind = kind
        self.verdict = verdict
        self.observed = observed
        self.note = note


class _Doctored:
    """A service returning one hand-built response, to reach an arm the real store cannot."""

    def __init__(self, response):
        self._response = response

    def get_artefacts(self, use_case_id: str):
        return self._response


def test_an_unknown_verdict_on_a_live_response_is_unmeasurable_not_unmet():
    """THE ARM THE FIRST MUTATION SWEEP LEFT UNGRADED.

    A store that answers `live=True` while reporting one kind as `unknown` must produce
    UNMEASURABLE. If this ever became UNMET, an operator would be handed "no threat model
    recorded" for a use case whose threat model the store simply could not resolve - a
    finding that looks identical to a real gap and is actionable in the wrong direction.

    `ArtefactVerdict`'s own docstring states this mapping, and this is the test that holds
    the service to it rather than trusting the docstring.
    """
    from models.govern_use_case_artefacts import ArtefactVerdict

    signals = [
        _FakeSignal(K.THREAT_MODEL, ArtefactVerdict.UNKNOWN, note="could not resolve"),
        _FakeSignal(K.ARCHITECTURE, ArtefactVerdict.ABSENT),
        _FakeSignal(K.DEPENDENCY_MAP, ArtefactVerdict.ABSENT),
        _FakeSignal(K.DRIFT_BASELINE, ArtefactVerdict.ABSENT),
    ]
    report = _svc(_Doctored(_FakeResponse(signals))).get_readiness(UC)
    tm = _of(report, "REQ-10")
    assert tm.verdict is RequirementVerdict.UNMEASURABLE, (
        f"REQ-10 was graded {tm.verdict.value} off an `unknown` signal; unknown and absent "
        f"are different facts and only one of them is actionable"
    )
    assert tm.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    # NON-VACUITY: the other three must still grade, or this could pass because nothing was
    # evaluated at all.
    for req_id in ("REQ-11", "REQ-12"):
        assert _of(report, req_id).verdict is RequirementVerdict.UNMET, (
            f"{req_id} did not grade, so the assertion above may be measuring nothing"
        )


def test_a_response_missing_a_kind_is_a_read_defect_not_an_absent_artefact():
    """THE SECOND UNGRADED ARM. A broken contract is OUR defect, not the use case's.

    `UseCaseArtefactsResponse` is contracted to carry all four kinds whatever the verdicts.
    If one goes missing, the honest verdict is unmeasurable with a reason naming the read -
    grading it unmet would publish a governance finding caused by our own serialization.
    """
    from models.govern_use_case_artefacts import ArtefactVerdict

    # Three kinds only: the threat model is MISSING entirely.
    signals = [
        _FakeSignal(K.ARCHITECTURE, ArtefactVerdict.ABSENT),
        _FakeSignal(K.DEPENDENCY_MAP, ArtefactVerdict.ABSENT),
        _FakeSignal(K.DRIFT_BASELINE, ArtefactVerdict.ABSENT),
    ]
    report = _svc(_Doctored(_FakeResponse(signals))).get_readiness(UC)
    tm = _of(report, "REQ-10")
    assert tm.verdict is RequirementVerdict.UNMEASURABLE, (
        f"REQ-10 was graded {tm.verdict.value} when the response carried no threat-model "
        f"signal at all - that is a defect in the read, not an absent artefact"
    )
    assert tm.reason and "contracted" in tm.reason.lower(), (
        f"the reason does not identify this as a response-contract breach: {tm.reason!r}"
    )
    assert _of(report, "REQ-11").verdict is RequirementVerdict.UNMET, (
        "the kinds that WERE present must still grade normally; one missing kind must not "
        "take out the others"
    )


# ═════════════════ 5. REQ-05, the business-case join ═════════════════
#
# WIRED 2026-11-29 BECAUSE ITS BLOCKER WAS REFUTED, NOT CLOSED. The requirement sat at
# SIGNAL_NONE on the claim that no frontend path writes `BusinessCase.scope_use_case_id`,
# while a rendered writer for that field already existed. Tested here rather than in a new
# file because it is the same question as the artefact gates - does an attributed record
# exist - and the same three-valued answer.


class _BC:
    """A business case, minimally: the evaluator reads `scope_use_case_id` and
    `description` with `getattr`, which is deliberate (the model is another
    workstream's)."""

    def __init__(self, scope_use_case_id=None, description="A real justification."):
        self.scope_use_case_id = scope_use_case_id
        self.description = description


class _BCStore:
    def __init__(self, cases, raises=False):
        self._cases = cases
        self._raises = raises
        self.list_calls = 0

    def list(self):
        self.list_calls += 1
        if self._raises:
            raise RuntimeError("business-case table unavailable")
        return list(self._cases)


def _bc_svc(store, uc_id: str = UC) -> GovernUseCaseGateService:
    """A gate service at SUBMITTED, which is the stage carrying REQ-05."""
    return GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            [_row(use_case_id=uc_id, stage=LifecycleStage.SUBMITTED)],
            {uc_id: _declared(use_case_id=uc_id)},
        ),
        business_case_service=store,
    )


def test_req05_is_met_by_an_attributed_business_case_with_a_description():
    report = _bc_svc(_BCStore([_BC(scope_use_case_id=UC)])).get_readiness(UC)
    r = _of(report, "REQ-05")
    assert r.verdict is RequirementVerdict.MET, (
        f"REQ-05 is {r.verdict.value} with an attributed, described business case"
    )
    # The limit must travel with the tick, as it does for the artefact kinds.
    assert "adequate" in (r.observed or "").lower(), (
        f"REQ-05's met verdict does not disclaim judging adequacy: {r.observed!r}"
    )


def test_req05_is_unmet_when_the_store_answers_and_holds_none():
    """A MEASURED absence, and the actionable one. This is the live state today: four
    business cases exist and all four carry a null anchor."""
    report = _bc_svc(_BCStore([_BC(scope_use_case_id=None), _BC(scope_use_case_id="uc-ffffffffff")])).get_readiness(UC)
    r = _of(report, "REQ-05")
    assert r.verdict is RequirementVerdict.UNMET
    assert r.unmeasurable_kind is None
    assert "attribute" in (r.reason or "").lower(), (
        f"REQ-05 unmet without telling anyone what to do: {r.reason!r}"
    )


def test_req05_treats_an_attributed_shell_as_unmet_not_met():
    """ATTRIBUTION IS NOT DOCUMENTATION. A case attributed with an empty description
    satisfies the join and not the requirement, whose whole claim is 'documented'. Without
    this arm the gate would pass for a record created by clicking save on an empty form."""
    report = _bc_svc(_BCStore([_BC(scope_use_case_id=UC, description="   ")])).get_readiness(UC)
    r = _of(report, "REQ-05")
    assert r.verdict is RequirementVerdict.UNMET, (
        f"REQ-05 is {r.verdict.value} for a business case with a blank description"
    )
    assert "empty description" in (r.reason or "").lower()


def test_req05_is_unmeasurable_when_the_store_cannot_be_read():
    """The arm that must never become unmet: an unreadable store is not a use case without
    a business case. Reporting unmet here would publish a governance finding from an
    outage - and it would look identical to the real, actionable unmet above."""
    report = _bc_svc(_BCStore([], raises=True)).get_readiness(UC)
    r = _of(report, "REQ-05")
    assert r.verdict is RequirementVerdict.UNMEASURABLE, (
        f"REQ-05 is {r.verdict.value} when the business-case store raised"
    )
    assert r.unmeasurable_kind is UnmeasurableKind.READ_FAILED


def test_req05_with_no_service_wired_is_unmeasurable_with_no_signal():
    report = _bc_svc(None).get_readiness(UC)
    r = _of(report, "REQ-05")
    assert r.verdict is RequirementVerdict.UNMEASURABLE
    assert r.unmeasurable_kind is UnmeasurableKind.NO_SIGNAL


def test_the_business_case_store_is_scanned_ONCE_FOR_THE_WHOLE_BOARD():
    """`svc.list()` IS A FULL TABLE SCAN, so the memo must be store-wide, not per use case.

    DRIVEN OVER TWO USE CASES, which is what makes this falsifiable. A per-use-case memo is
    indistinguishable from a store-wide one when only one use case is graded - the first
    version of this test did exactly that, and its mutation SURVIVED because removing the
    memo changed nothing observable. Two use cases separate them: a per-use-case memo scans
    twice, a store-wide memo scans once.

    That survivor is also what revealed the real defect. Ten use cases on the live board
    would have meant TEN full scans of the business-case table to render one portfolio
    readiness sweep. A mutation you cannot kill sometimes means the code is wrong rather
    than the test.
    """
    store = _BCStore([_BC(scope_use_case_id=UC), _BC(scope_use_case_id=UC2)])
    svc = GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            [
                _row(use_case_id=UC, stage=LifecycleStage.SUBMITTED),
                _row(use_case_id=UC2, stage=LifecycleStage.SUBMITTED),
            ],
            {UC: _declared(use_case_id=UC), UC2: _declared(use_case_id=UC2)},
        ),
        business_case_service=store,
    )
    # NON-VACUITY FIRST: both must actually grade, or the call count means nothing.
    first = svc.get_readiness(UC)
    second = svc.get_readiness(UC2)
    assert _of(first, "REQ-05").verdict is RequirementVerdict.MET
    assert _of(second, "REQ-05").verdict is RequirementVerdict.MET

    # Two SEPARATE requests legitimately scan twice - each builds its own `_Signals`. The
    # property under test is WITHIN one request, so it is asserted on ONE portfolio sweep,
    # which grades every use case in a single loader call. Called UNCONDITIONALLY: a
    # `hasattr` guard here would make this whole test pass silently if the method were ever
    # renamed, which is the vacuity failure the file above is built to avoid.
    clear_all()
    store.list_calls = 0
    board = svc.get_portfolio_readiness()
    assert board is not None, "the portfolio sweep returned nothing to grade"
    assert store.list_calls == 1, (
        f"a portfolio-wide readiness sweep over 2 use cases scanned the business-case store "
        f"{store.list_calls} times. `svc.list()` is a FULL TABLE SCAN, so with N use cases "
        f"this is N scans to render one board."
    )


# ═════════════════ 6. REQ-22, the service-approval join ═════════════════
#
# WIRED 2026-11-30. The store's verdict is already three-valued and distinguishes SIX
# unmeasured states from a measured negative, so this evaluator is a deliberate
# pass-through - re-deriving that here would be a second opinion on a question the
# service-approval module answers more carefully. These tests therefore pin the MAPPING and
# the refusal, not the parsing.


class _SAResp:
    """A service-approval response, minimally. The evaluator reads `verdict`, `observed`,
    `claim`, `note` and `does_not_claim` with `getattr`, which is deliberate - the model is
    another workstream's and a rename must cost one verdict, not thirty-one."""

    def __init__(self, verdict, observed=None, note=None, does_not_claim=None, live=True):
        self.verdict = type("V", (), {"value": verdict})()
        self.observed = observed
        self.claim = observed
        self.note = note
        self.does_not_claim = does_not_claim
        self.live = live
        self.source = "dynamodb"


class _SAStore:
    def __init__(self, resp=None, raises=False):
        self._resp = resp
        self._raises = raises
        self.calls = 0

    def service_approval_state(self, use_case_id):
        self.calls += 1
        if self._raises:
            raise RuntimeError("approval store unavailable")
        return self._resp


def _sa_svc(store, uc_id: str = UC) -> GovernUseCaseGateService:
    """A gate service at APPROVED, the stage carrying REQ-22."""
    return GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            [_row(use_case_id=uc_id, stage=LifecycleStage.APPROVED)],
            {uc_id: _declared(use_case_id=uc_id)},
        ),
        service_approval_service=store,
    )


def test_req22_granted_is_met_and_carries_the_coverage_limit():
    resp = _SAResp(
        "granted",
        observed="A service approval is recorded for this use case.",
        does_not_claim="that every service this use case calls is approved.",
    )
    r = _of(_sa_svc(_SAStore(resp)).get_readiness(UC), "REQ-22")
    assert r.verdict is RequirementVerdict.MET
    # The coverage limit must travel: one approved service is not every service.
    assert "does not claim" in (r.observed or "").lower()


def test_req22_not_granted_is_unmet_and_actionable():
    """A MEASURED absence. This is the live state on this estate - the service-approval
    table holds zero rows - so it is the verdict an operator will actually see."""
    r = _of(_sa_svc(_SAStore(_SAResp("not-granted"))).get_readiness(UC), "REQ-22")
    assert r.verdict is RequirementVerdict.UNMET
    assert r.unmeasurable_kind is None
    assert "attribute" in (r.reason or "").lower()


def test_req22_unknown_is_unmeasurable_never_unmet():
    """THE ARM THAT MUST NOT COLLAPSE. The store produces `unknown` for six distinct
    unmeasured states - failed Query, truncated Query, unparseable row, unreadable report,
    unparseable report, no artifact store. Grading any of them `not-granted` would publish
    'no approval was granted' from an outage, which is indistinguishable on screen from the
    real, actionable unmet above."""
    resp = _SAResp("unknown", note="the approval report could not be read")
    r = _of(_sa_svc(_SAStore(resp)).get_readiness(UC), "REQ-22")
    assert r.verdict is RequirementVerdict.UNMEASURABLE
    assert r.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    # The store's own reason must survive into the verdict, or the six states collapse into
    # one unexplained abstention.
    assert "report could not be read" in (r.reason or "")


def test_req22_a_raising_store_is_unmeasurable():
    r = _of(_sa_svc(_SAStore(raises=True)).get_readiness(UC), "REQ-22")
    assert r.verdict is RequirementVerdict.UNMEASURABLE
    assert r.unmeasurable_kind is UnmeasurableKind.READ_FAILED


def test_req22_with_no_service_wired_is_no_signal():
    r = _of(_sa_svc(None).get_readiness(UC), "REQ-22")
    assert r.verdict is RequirementVerdict.UNMEASURABLE
    assert r.unmeasurable_kind is UnmeasurableKind.NO_SIGNAL


def test_req22_reads_the_store_once():
    store = _SAStore(_SAResp("not-granted"))
    report = _sa_svc(store).get_readiness(UC)
    assert _of(report, "REQ-22").verdict is RequirementVerdict.UNMET, (
        "the requirement did not grade, so the call count proves nothing"
    )
    assert store.calls == 1, (
        f"the approval store was read {store.calls} times; the accessor pays a Query plus "
        f"up to 25 bounded S3 report reads"
    )


def test_req22_does_not_treat_a_completed_status_as_an_approval():
    """THE CIRCULARITY REFUSAL, asserted on the EVALUATOR's source.

    `RunStatus.COMPLETED` is not a granted approval: a completed run whose report says
    REQUIRES REMEDIATION is byte-identical on the row to an approved one. Reading status as
    verdict would reproduce REQ-22's own recorded `source_defect` - asserting the approval
    from the stage it is meant to be evidence for - through a new mechanism, and the local
    simulator writes APPROVED unconditionally so it would have looked right in dev.

    Asserted over COMMENT-STRIPPED source, because this evaluator's docstring discusses
    `RunStatus.COMPLETED` at length and a raw-source check would be satisfied by the prose
    explaining the refusal. That exact trap is recorded in this repo twice.
    """
    import inspect
    import re

    import services.govern_use_case_gate_service as gate_mod

    src = inspect.getsource(gate_mod._eval_service_approval)
    code_only = re.sub(r'"""[\s\S]*?"""', "", src)
    code_only = "\n".join(l.split("#")[0] for l in code_only.split("\n"))
    for forbidden in ("COMPLETED", "RunStatus", "status"):
        assert forbidden not in code_only, (
            f"REQ-22's evaluator references {forbidden!r} in CODE. The verdict must come "
            f"from the parsed report via the accessor, never from the run status - that is "
            f"the circularity this requirement was ported with."
        )


def test_a_met_verdict_carries_what_the_record_does_not_prove():
    """A RECORD IS AN ATTESTATION, AND THE TICK MUST SAY SO.

    `met` here means a named person stated on a dated record that the artefact exists - not
    that it is complete, reviewed, or current. The kind's `what_a_record_does_not_prove` is
    required by the model precisely so the disclaimer reaches the screen beside the tick, and
    this asserts it reaches the VERDICT too. Without it the strongest-looking verdict in the
    stage is the one that over-claims most.
    """
    store = _store()
    _record(store, K.THREAT_MODEL)
    report = _svc(store).get_readiness(UC)
    result = _of(report, "REQ-10")
    assert result.verdict is RequirementVerdict.MET
    assert result.observed, "a met verdict with no observed sentence says nothing"
    assert "attestation" in result.observed.lower(), (
        f"REQ-10's met verdict does not say the record is an attestation rather than an "
        f"inspection; it reads: {result.observed!r}"
    )


# ═════════════════ 6. REQ-10 publishes the LENS, and never gates on it ═════════════════
#
# WHY REQ-10 IS SPECIALIZED AND THE OTHER THREE ARE NOT. `method` exists on every
# `ArtefactRecord`, but it only carries a governance claim for a threat model: "an
# architecture document produced under STRIDE" is not a meaningful sentence, whereas which
# lens a threat model used determines what it can be expected to have found. MAESTRO and
# STRIDE are agent- and application-level lenses; an AWS or CSA control framework (CCMv4 /
# Lightning Lane, NIST 800-53, CIS, ISO 27001) is equally valid and finds different things.
#
# THE REQUIREMENT USED TO BE CALLED "MAESTRO/STRIDE threat model completed" and nothing
# checked either methodology - the same spec object's `what_a_record_does_not_prove` said so
# outright. Renamed to "Threat model recorded" on 2026-11-30, which is what the check proves,
# with the lens moved into the published sentence where it belongs.
#
# THE LOAD-BEARING PROPERTY IS THAT THE LENS NEVER CHANGES THE VERDICT. Making a missing lens
# unmeasurable would regress every record written before the field was asked for, and this
# module's own argument applies - an unmeasurable requirement is not a stronger control than
# an attested one, it is an absent one. A mandatory lens is a POLICY decision (plausibly
# tier-conditional) and belongs in the gate table as its own requirement, not as a side
# effect of reporting.


def test_req10_publishes_the_declared_lens_and_where_it_is_published():
    """Both fields reach the sentence, because the operator reading the tick is who needs them."""
    store = _store()
    _record(
        store,
        K.THREAT_MODEL,
        method="CCMv4 / Lightning Lane",
        lens_reference="s3://example-bucket/CCMv4_LightningLane.xlsx",
    )
    result = _of(_svc(store).get_readiness(UC), "REQ-10")
    assert result.verdict is RequirementVerdict.MET
    assert "CCMv4 / Lightning Lane" in result.observed, (
        f"the declared lens is on the record and absent from the verdict: {result.observed!r}"
    )
    assert "CCMv4_LightningLane.xlsx" in result.observed, (
        f"the lens reference is on the record and absent from the verdict: {result.observed!r}"
    )
    # AND THE LIMIT TRAVELS WITH IT. Naming a standard beside a tick invites the reading that
    # the artefact was checked against that standard. Nothing reads the lens.
    #
    # ANCHORED ON THIS CLAUSE'S OWN WORDING, AND THE FIRST VERSION WAS `"provenance" in
    # observed.lower()`, WHICH SURVIVED MUTATION. The kind spec's
    # `what_a_record_does_not_prove` also says "...so this reports PROVENANCE and never
    # COVERAGE", and `_eval_artefact` appends that caveat to every met verdict - so the bare
    # word was satisfied by a DIFFERENT string and the assertion passed with this clause
    # deleted. Assertion-satisfied-by-a-nearby-string, which CLAUDE.md records and which this
    # is a fresh instance of. The caveat is a property of all four kinds; this sentence is
    # REQ-10's own, so it has to be identified by text only it carries.
    assert "nothing reads the lens" in result.observed.lower(), (
        f"REQ-10 names a lens without stating that nothing reads it, which invites exactly "
        f"the wrong conclusion - that the threat model was checked against the standard: "
        f"{result.observed!r}"
    )


def test_req10_distinguishes_a_lens_with_no_published_location():
    """A named lens nobody can go and read is weaker than one with a reference, and says so."""
    store = _store()
    _record(store, K.THREAT_MODEL, method="MAESTRO")
    result = _of(_svc(store).get_readiness(UC), "REQ-10")
    assert result.verdict is RequirementVerdict.MET
    assert "MAESTRO" in result.observed
    assert "no reference to where that lens is published" in result.observed, (
        f"a lens with no location reads identically to one with a reference: {result.observed!r}"
    )


def test_req10_with_no_lens_declared_says_so_and_does_NOT_say_none_was_used():
    """THE DISTINCTION THIS WHOLE MODULE IS ABOUT, applied one level down.

    An empty `method` means the field was not filled in. It does NOT mean no threat-modelling
    standard was followed, and a sentence saying "no lens was used" would be a governance
    finding manufactured out of a blank form - the same shape as reporting a measured absence
    from a store nobody read.
    """
    store = _store()
    _record(store, K.THREAT_MODEL)  # no method, no lens_reference
    result = _of(_svc(store).get_readiness(UC), "REQ-10")
    assert result.verdict is RequirementVerdict.MET, (
        "a missing lens downgraded the verdict; the lens is published, never gated"
    )
    assert "No lens is declared" in result.observed
    assert "not evidence that no standard was followed" in result.observed, (
        f"the sentence reports a missing lens without disclaiming the inference that no "
        f"standard was used: {result.observed!r}"
    )


def test_a_whitespace_lens_is_normalised_at_the_REQUEST_boundary():
    """`method="   "` never reaches the store: `_blank_is_none` turns it into None.

    THIS TEST PASSES FOR A REASON THAT IS NOT THE GATE, and saying so is the point - the
    first version of it was the only whitespace test here and it SURVIVED a mutation removing
    the gate's own `.strip()`. It was measuring the request validator while claiming to
    measure the gate. The gate-level property is pinned separately below, by a record that
    bypasses this validator entirely.

    It also caught a real defect when `lens_reference` was added: the field went in beside
    `method` and was left OFF `_blank_is_none`, so `method="  "` normalised to None while
    `lens_reference="  "` stored two spaces. Both are now in the validator's field list.
    """
    store = _store()
    _record(store, K.THREAT_MODEL, method="   ", lens_reference="  ")
    result = _of(_svc(store).get_readiness(UC), "REQ-10")
    assert result.verdict is RequirementVerdict.MET
    assert "No lens is declared" in result.observed, (
        f"a whitespace-only method was treated as a declared lens: {result.observed!r}"
    )
    # The mechanism, asserted rather than implied: BOTH fields normalised, not just `method`.
    stored = _only_record(store)
    assert stored["method"] is None, f"method stored as {stored['method']!r}, not None"
    assert stored["lens_reference"] is None, (
        f"lens_reference stored as {stored['lens_reference']!r}, not None - the field was "
        f"added beside `method` without being added to `_blank_is_none`"
    )


def test_the_GATE_itself_treats_a_whitespace_lens_as_absent():
    """A stored record carrying literal whitespace, written past the request validator.

    WHY THIS EXISTS AND WHY IT DOES NOT USE `_record`. Every write through
    `ArtefactRecordRequest` is normalised by `_blank_is_none`, so no test using the normal
    path can reach the gate's own `.strip()` - which is exactly why a mutation removing that
    `.strip()` survived. A record can arrive in the table by other means (a backfill, an
    importer, a direct `put_item`, or simply a row written before a field's validator
    existed), and then the gate is the only thing standing between a whitespace string and a
    verdict reading "Declared lens:    " - provenance claimed over nothing.

    The item is built by recording normally and then rewriting the `data` blob, so the fixture
    carries the REAL stored shape rather than a hand-made guess at it.
    """
    probe = _FakeTable()
    _record(_artefact_svc(probe), K.THREAT_MODEL)
    item = dict(probe.items[0])
    blob = json.loads(item["data"])
    blob["method"] = "   "
    blob["lens_reference"] = "  "
    item["data"] = json.dumps(blob)

    store = _store(_FakeTable(items=[item]))
    result = _of(_svc(store).get_readiness(UC), "REQ-10")
    assert result.verdict is RequirementVerdict.MET
    assert "No lens is declared" in result.observed, (
        f"the GATE published a whitespace string as a declared lens: {result.observed!r}"
    )
    assert "Declared lens:" not in result.observed, (
        f"the sentence claims a declared lens over whitespace: {result.observed!r}"
    )


def test_the_lens_never_turns_an_absent_threat_model_into_a_met_one():
    """The suffix is appended to MET only, and an UNMET keeps its own actionable reason.

    Appending "No lens is declared" to an absent threat model would read as a second, separate
    finding - and worse, a reader skimming for the word "lens" would see REQ-10 discussing one
    for a use case that has no threat model at all.
    """
    store = _store()  # readable and empty
    result = _of(_svc(store).get_readiness(UC), "REQ-10")
    assert result.verdict is RequirementVerdict.UNMET
    assert "lens" not in (result.observed or "").lower(), (
        f"an UNMET REQ-10 discusses a lens: {result.observed!r}"
    )
    assert "lens" not in (result.reason or "").lower(), (
        f"an UNMET REQ-10's remediation discusses a lens: {result.reason!r}"
    )


def test_the_other_three_kinds_do_not_publish_a_lens_even_when_one_is_recorded():
    """THE CROSSED-WIRE GUARD. `method` is on every record; only REQ-10 reports it.

    If `_eval_architecture` started appending the lens too, every test above would still pass -
    they only read REQ-10. This is the test that fails, and it matters because "architecture
    document produced under MAESTRO" is not a claim anybody should be publishing beside a tick.
    """
    store = _store()
    for kind in (K.ARCHITECTURE, K.DEPENDENCY_MAP, K.DRIFT_BASELINE):
        _record(store, kind, method="MAESTRO", lens_reference="https://example.test/lens")
    # REQ-27 is on a different gate, so read the stage that carries 11 and 12.
    report = _svc(store).get_readiness(UC)
    for req_id in ("REQ-11", "REQ-12"):
        result = _of(report, req_id)
        assert "MAESTRO" not in (result.observed or ""), (
            f"{req_id} publishes the declared lens, which is a REQ-10-only claim: "
            f"{result.observed!r}"
        )
        assert "Declared lens" not in (result.observed or ""), (
            f"{req_id} carries REQ-10's lens sentence: {result.observed!r}"
        )
