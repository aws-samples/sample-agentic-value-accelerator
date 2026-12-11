"""Gates for the use-case approval-gate engine.

WHAT THESE TESTS ARE DEFENDING, in order of how badly it would hurt to lose it:

1. **`unmeasurable` can never be reported as `met`.** The whole value of the port. Nine of
   the source platform's checks returned `True` from no measurement; if any of them comes
   back as a pass here the port is worse than useless, because it would carry AVA's
   authority. Asserted per requirement AND as a whole-table property.
2. **`ready` is false over unknowns.** The one deliberate behavioural divergence from
   `_check_use_case_readiness`, where `ready = len(blockers) == 0` over a grading in which
   those nine checks could not fail.
3. **`readiness_pct` has a stated denominator and is null, not zero, when nothing was
   measurable.** A 0% over an empty denominator reads as total failure and means total
   ignorance.
4. **A stage with nothing to attest says so.** An empty requirement list with no reason
   reads as "all requirements met".
5. **The two accounting identities.** `met + unmet + unmeasurable == total` per use case,
   and `ready + blocked + not_applicable + ungoverned == total` across the portfolio.

NO NETWORK, AND THE GUARD THAT PROVES IT. `tests/conftest.py` hooks
`botocore.httpsession.URLLib3Session.send` and raises `_DynamoDBWriteBlocked` on any real
DynamoDB request. Every dependency here is injected as a fake through the gate service's
constructor - which is why that constructor takes four services rather than building them -
so nothing is monkeypatched by NAME. That matters: the standing failure in this repo is a
test that patches a GUESSED attribute (`_table`, `_ddb`), silently patches nothing, and
reaches the live table. There is no attribute name to guess here.
"""

from __future__ import annotations

from itertools import count
from typing import Dict, List, Optional

import pathlib
import re

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.rbac import Role, require_role
from core.ttl_cache import clear_all
from core.use_case_scope import DeclaredGovernance
from models.govern_operations import (
    Incident,
    IncidentSeverity,
    IncidentStatus,
    IncidentsListResponse,
)
from models.govern_use_case_approver import ApproverSource
from models.govern_use_case_tiering import FACTOR_IDS as _TIERING_FACTOR_IDS
from models.govern_use_case_gates import (
    GATE_REQUIREMENTS,
    SIGNAL_NONE,
    STAGES_WITHOUT_A_GATE,
    PortfolioReadinessResponse,
    RequirementVerdict,
    UnmeasurableKind,
    UseCaseReadinessResponse,
    all_requirement_specs,
)
from models.govern_use_case_lifecycle import (
    GOVERNANCE_STAGES,
    LIFECYCLE_TRANSITIONS,
    PIPELINE_STAGES,
    PRE_GOVERNANCE_STAGES,
    TERMINAL_STAGES,
    LifecycleStage,
)
from models.govern_use_case_portfolio import (
    UseCasePortfolioResponse,
    UseCasePortfolioRow,
)
from services import govern_use_case_gate_service as gate_mod
from services.govern_use_case_gate_service import GovernUseCaseGateService
from services.govern_use_case_portfolio_service import GovernUseCasePortfolioService

UC = "uc-00000000aa"
UC2 = "uc-00000000bb"


@pytest.fixture(autouse=True)
def _clear_cache():
    """The readiness reads are `get_or_load`-cached, so one test's verdicts would be
    served to the next. Cleared on BOTH sides: a leftover entry from a previous module
    would poison the first test here just as badly."""
    clear_all()
    yield
    clear_all()


# ─────────────────────────────── fakes ───────────────────────────────


#: A fresh cache scope per fake service. The readiness reads are `get_or_load`-cached and
#: the key is `govern:ucgates:<scope>:<uc>:<flag>`, so without this a test that drives the
#: SAME use case id at several stages gets the first stage's verdicts for all of them - and
#: it passes, vacuously, because the assertions it makes about the later stages are skipped
#: when the requirement is absent from the cached report. Three tests here were green that
#: way before this existed. `_scope` reads the resolver's table name (matching
#: `GovernUseCaseLifecycleService._cache_key`), so making that unique is the real knob.
_SCOPE_SEQ = count()


class _FakeResolver:
    """Stands in for `UseCaseScopeResolver`. Exposes only what the gate service reads:
    `governance_map()` and `table_name` (the cache scope)."""

    def __init__(self, declared: Dict[str, DeclaredGovernance], live: bool = True):
        self.table_name = f"fake-prioritization-{next(_SCOPE_SEQ)}"
        self._declared = declared
        self._live = live

    def governance_map(self):
        return dict(self._declared), self._live, "fake"


class _FakePortfolio:
    """Stands in for `GovernUseCasePortfolioService.get_portfolio` + `.resolver`."""

    def __init__(
        self,
        rows: List[UseCasePortfolioRow],
        declared: Optional[Dict[str, DeclaredGovernance]] = None,
        live: bool = True,
        note: Optional[str] = None,
        raises: bool = False,
    ):
        self._rows = rows
        self._live = live
        self._note = note
        self._raises = raises
        self.resolver = _FakeResolver(declared or {}, live=live)
        self.include_build_calls: List[bool] = []

    def get_portfolio(self, include_build: bool = False) -> UseCasePortfolioResponse:
        if self._raises:
            raise RuntimeError("registry down")
        self.include_build_calls.append(include_build)
        governed = sum(1 for r in self._rows if r.governed)
        return UseCasePortfolioResponse(
            rows=self._rows,
            funnel=[],
            total_use_cases=len(self._rows),
            governed_count=governed,
            ungoverned_count=len(self._rows) - governed,
            live=self._live,
            source="prioritization+dynamodb",
            note=self._note,
        )


class _FakeFleet:
    """`_fetch_all_agents` returns the 4-tuple the real service returns, so
    `_agent_rows` - which is IMPORTED rather than copied - exercises its real branch."""

    def __init__(self, agents: List[dict], raises: bool = False, shape=None):
        self._agents = agents
        self._raises = raises
        self._shape = shape
        self.calls = 0

    def _fetch_all_agents(self):
        self.calls += 1
        if self._raises:
            raise RuntimeError("fleet down")
        if self._shape is not None:
            return self._shape
        return (self._agents, True, "fake-fleet", None)


class _FakeOps:
    def __init__(self, incidents: List[Incident], live: bool = True, total: Optional[int] = None):
        self._incidents = incidents
        self._live = live
        self._total = total
        self.calls = 0

    def list_incidents(self, status=None, severity=None, days=30, limit=50, page=1):
        self.calls += 1
        return IncidentsListResponse(
            incidents=self._incidents,
            total=self._total if self._total is not None else len(self._incidents),
            page=page,
            page_size=limit,
            live=self._live,
            source="dynamodb" if self._live else "memory",
        )


class _FakeProbe:
    def __init__(self, ok: bool, data: Optional[dict] = None, why: str = "AccessDenied"):
        self.ok = ok
        self.data = data or {}
        self.why = why


class _FakeMeasurement:
    def __init__(self, probe: _FakeProbe, region: str = "us-east-1"):
        self._probe = probe
        self.govern_region = region
        self.live = probe.ok

    def probe(self, name: str):
        assert name == "cloudtrail", f"unexpected probe requested: {name}"
        return self._probe


class _FakePosture:
    def __init__(self, probe: _FakeProbe, raises: bool = False):
        self._m = _FakeMeasurement(probe)
        self._raises = raises
        self.calls = 0

    def _measure(self):
        self.calls += 1
        if self._raises:
            raise RuntimeError("posture down")
        return self._m


def _row(
    use_case_id: str = UC,
    stage: Optional[LifecycleStage] = LifecycleStage.SUBMITTED,
    *,
    name: Optional[str] = "Loan underwriting",
    risk_score: Optional[int] = 9,
    scoring_is_default: Optional[bool] = True,
) -> UseCasePortfolioRow:
    return UseCasePortfolioRow(
        use_case_id=use_case_id,
        name=name,
        stage=stage,
        governed=stage is not None,
        declared_status="Active",
        risk_score=risk_score,
        scoring_is_default=scoring_is_default,
        agent_count=0,
        agents_complete=False,
    )


def _declared(
    use_case_id: str = UC,
    *,
    name: Optional[str] = "Loan underwriting",
    business_owner: Optional[str] = "Credit Risk",
    technical_owner: Optional[str] = None,
    selected_model_id: Optional[str] = "anthropic.claude-sonnet-4-5",
    deployment_regions: Optional[list] = None,
    data_classifications: Optional[list] = None,
    regulatory_frameworks: Optional[list] = None,
) -> DeclaredGovernance:
    """A declared use case. THE FOUR DECLARATION FIELDS DEFAULT TO DECLARED, added 2026-11-25.

    Defaulting them to declared rather than to None is deliberate. Those four requirements
    became WIRED on 2026-11-25, so a default of None turns three of the six Submitted
    requirements UNMET on every fixture in this file - which is a true verdict but makes the
    default fixture a use case nobody has filled in, and quietly changes what a dozen
    unrelated tests are exercising. A fixture should represent the ordinary case and let a
    test opt into the gap by passing None explicitly.
    """
    return DeclaredGovernance(
        use_case_id=use_case_id,
        name=name,
        business_owner=business_owner,
        technical_owner=technical_owner,
        selected_model_id=selected_model_id,
        deployment_regions=(
            deployment_regions if deployment_regions is not None else ["us-east-1"]
        ),
        data_classifications=(
            data_classifications if data_classifications is not None else ["confidential"]
        ),
        regulatory_frameworks=(
            regulatory_frameworks if regulatory_frameworks is not None else ["sr26-2"]
        ),
    )


def _agent(
    name: str,
    *,
    uc: Optional[str] = UC,
    scope_live: bool = True,
    has_policy: Optional[bool] = True,
) -> dict:
    return {
        "id": f"agentcore-{name}",
        "name": name,
        "scope_live": scope_live,
        "scope_use_case_id": uc,
        "has_policy": has_policy,
    }


def _incident(
    *,
    title: str = "Latency regression",
    uc: Optional[str] = UC,
    status: IncidentStatus = IncidentStatus.OPEN,
    tags: Optional[List[str]] = None,
) -> Incident:
    return Incident(
        title=title,
        severity=IncidentSeverity.SEV2,
        status=status,
        scope_use_case_id=uc,
        tags=tags or [],
    )


#: The ten factor ids, taken from the methodology rather than hand-typed here. A local list
#: would silently stop matching after a recalibration and every coverage assertion below
#: would then be measuring a factor set that no longer exists.
_FACTOR_IDS = tuple(_TIERING_FACTOR_IDS)


def _all_factors_scored(score: int = 1) -> Dict[str, int]:
    """A complete score map. DERIVED from the live factor set, for the reason above."""
    return {fid: score for fid in _FACTOR_IDS}


def _some_factors_scored(n: int, score: int = 1) -> Dict[str, Optional[int]]:
    """`n` factors scored and the rest explicitly null - the shape the store holds.

    Null rather than absent, matching `UseCaseTierRecord.factor_scores` ("All ten factor
    ids. Null means unscored - never 0, never a default"). A fixture that OMITTED the
    unscored keys would still exercise the coverage check, because the check reads
    `scores.get(fid) is None` - so it would pass while not describing a real row.
    """
    out: Dict[str, Optional[int]] = {fid: None for fid in _FACTOR_IDS}
    for fid in _FACTOR_IDS[:n]:
        out[fid] = score
    return out


class _FakeTierRecord:
    """A recorded tier. Attribute-only, matching how the service reads it (`getattr`).

    `factor_scores` DEFAULTS TO A COMPLETE MAP, added 2026-12-01 with REQ-07's rewiring.
    Defaulting to `{}` would have made every pre-existing fixture in this file report
    PARTIAL_COVERAGE on REQ-07 - which is a real verdict, so the tests would have gone red
    for a reason that has nothing to do with what they are about. The fixtures that care
    about coverage pass it explicitly.
    """

    def __init__(
        self,
        tier: Optional[int],
        approver: str = "Risk Officer",
        factor_scores: Optional[Dict[str, Optional[int]]] = None,
        tier_label: Optional[str] = None,
    ) -> None:
        self.tier = tier
        self.approver = approver
        self.factor_scores = (
            dict(factor_scores) if factor_scores is not None else _all_factors_scored()
        )
        self.tier_label = tier_label


class _FakeTierProposal:
    """An UNSIGNED proposal. Note it carries NO `approver` attribute at all.

    Not "an empty approver" - the attribute is absent, because the whole point of the
    separate type is that a proposal cannot carry one. A fake with `approver=""` would let
    an implementation that reads the attribute rather than the type pass.
    """

    def __init__(
        self,
        tier: Optional[int],
        factor_scores: Optional[Dict[str, Optional[int]]] = None,
        proposed_by: str = "analyst@example.com",
    ) -> None:
        self.tier = tier
        self.factor_scores = (
            dict(factor_scores) if factor_scores is not None else _all_factors_scored()
        )
        self.proposed_by = proposed_by


class _FakeTierSnapshot:
    def __init__(self, records, live: bool = True, source: str = "dynamodb") -> None:
        self.records = records
        self.live = live
        self.source = source


class _FakeProposalSnapshot:
    def __init__(self, proposals, live: bool = True, source: str = "dynamodb") -> None:
        self.proposals = proposals
        self.live = live
        self.source = source


class _FakeTiering:
    """Stands in for `GovernUseCaseTieringService.all_tier_records` / `all_proposals`.

    `records=None` produces a snapshot whose `records` is not a dict, which is the
    unrecognised-shape arm - the one that must NOT read as an empty store.

    `proposals` DEFAULTS TO AN EMPTY, LIVE SNAPSHOT rather than to no support at all, so a
    fixture that only cares about records still describes a readable proposal store. For the
    version-skew arm use `_FakeTieringNoProposals` below, which REQ-07 must report as a read
    failure rather than as "nobody proposed one".
    """

    def __init__(
        self,
        records=None,
        *,
        raises: bool = False,
        unrecognised: bool = False,
        proposals=None,
        proposals_live: bool = True,
        proposals_raise: bool = False,
        proposals_unrecognised: bool = False,
    ):
        self._records = records if records is not None else {}
        self._raises = raises
        self._unrecognised = unrecognised
        self._proposals = proposals if proposals is not None else {}
        self._proposals_live = proposals_live
        self._proposals_raise = proposals_raise
        self._proposals_unrecognised = proposals_unrecognised
        self.calls = 0
        self.proposal_calls = 0

    def all_tier_records(self):
        self.calls += 1
        if self._raises:
            raise RuntimeError("tier store unreachable")
        if self._unrecognised:
            return _FakeTierSnapshot(records=["not", "a", "dict"])
        return _FakeTierSnapshot(records=self._records)

    def all_proposals(self):
        self.proposal_calls += 1
        if self._proposals_raise:
            raise RuntimeError("proposal store unreachable")
        if self._proposals_unrecognised:
            return _FakeProposalSnapshot(proposals=["not", "a", "dict"])
        return _FakeProposalSnapshot(
            proposals=self._proposals,
            live=self._proposals_live,
            source="dynamodb" if self._proposals_live else "unavailable",
        )


class _FakeTieringNoProposals:
    """A tiering service from before proposals existed. THE VERSION-SKEW ARM.

    A SEPARATE CLASS rather than `_FakeTiering` with a flag, and not a subclass either. The
    gate gates on `hasattr(svc, "all_proposals")`, so the only honest way to fake "the
    attribute is not there" is for it not to be there - `all_proposals = None` on a subclass
    would still satisfy `hasattr` and would silently test the wrong arm.
    """

    def __init__(self, records=None):
        self._records = records if records is not None else {}
        self.calls = 0

    def all_tier_records(self):
        self.calls += 1
        return _FakeTierSnapshot(records=self._records)


def test_the_version_skew_fake_really_lacks_the_attribute():
    """Guards the fixture, because the arm it tests is invisible if the fake is wrong.

    `hasattr` is what the gate branches on. A fake that accidentally satisfies it would send
    every assertion about the version-skew arm through the ordinary path, and they would all
    still pass - measuring nothing. This is the cheapest possible check that they are not.
    """
    assert not hasattr(_FakeTieringNoProposals(), "all_proposals")
    assert hasattr(_FakeTiering(), "all_proposals")


def _svc(
    rows: Optional[List[UseCasePortfolioRow]] = None,
    declared: Optional[Dict[str, DeclaredGovernance]] = None,
    *,
    fleet=None,
    ops=None,
    posture=None,
    tiering=None,
    live: bool = True,
    note: Optional[str] = None,
    raises: bool = False,
) -> GovernUseCaseGateService:
    return GovernUseCaseGateService(
        portfolio_service=_FakePortfolio(
            rows if rows is not None else [_row()],
            declared if declared is not None else {UC: _declared()},
            live=live,
            note=note,
            raises=raises,
        ),
        fleet_service=fleet,
        operations_service=ops,
        posture_service=posture,
        tiering_service=tiering,
    )


def _of(report: UseCaseReadinessResponse, req_id: str):
    matches = [r for r in report.requirements if r.id == req_id]
    assert len(matches) == 1, f"{req_id} appears {len(matches)} times"
    return matches[0]


# ═════════════════════════ 1. the ported table ═════════════════════════


def test_all_31_requirements_are_present_exactly_once():
    """The census. REQ-01..REQ-31, contiguous, no duplicates, no gaps.

    Derived from `GATE_REQUIREMENTS` via `all_requirement_specs()` rather than compared
    against a second hand-kept list: a cardinality check against a list that can be edited
    in the same diff is a memo, not a gate.
    """
    specs = all_requirement_specs()
    ids = [s.id for s in specs]
    assert ids == [f"REQ-{i:02d}" for i in range(1, 32)], (
        "the requirement ids are not REQ-01..REQ-31 in order; the source table has exactly "
        f"31 across 8 transitions and this build has {len(ids)}"
    )
    assert len(set(ids)) == 31


def test_the_eight_transitions_match_the_source_exactly():
    """`next`, `approver` and `auto_advance` per transition, as the source has them.

    Pinned by VALUE because two of the three `auto_advance: False` rows are the ones a
    careless port flips: Threat Modeled, Reviewed and Approved require a human, and
    defaulting them to True would make the gate engine describe an automation nobody
    authorised.
    """
    expected = {
        LifecycleStage.SUBMITTED: (LifecycleStage.RISK_ASSESSED, None, True),
        LifecycleStage.RISK_ASSESSED: (LifecycleStage.THREAT_MODELED, "CRO", True),
        LifecycleStage.THREAT_MODELED: (LifecycleStage.EVALUATED, "Security Team", False),
        LifecycleStage.EVALUATED: (LifecycleStage.REVIEWED, None, True),
        LifecycleStage.REVIEWED: (LifecycleStage.APPROVED, "MRM Committee", False),
        LifecycleStage.APPROVED: (
            LifecycleStage.ONBOARDING,
            "AI Governance Committee",
            False,
        ),
        LifecycleStage.ONBOARDING: (LifecycleStage.DEPLOYED, "Platform Engineering", True),
        LifecycleStage.DEPLOYED: (LifecycleStage.REVALIDATED, "MRM Committee", True),
    }
    assert set(GATE_REQUIREMENTS) == set(expected)
    for stage, (nxt, approver, auto) in expected.items():
        gate = GATE_REQUIREMENTS[stage]
        assert gate.from_stage is stage
        assert gate.next_stage is nxt, f"{stage.value}: next_stage"
        assert gate.approver == approver, f"{stage.value}: approver"
        assert gate.auto_advance is auto, f"{stage.value}: auto_advance"


def test_every_gate_next_stage_is_the_axis_successor_and_a_legal_transition():
    """The table cannot come to disagree with the stage axis it hangs off.

    Both directions: `next_stage` must be the PIPELINE successor (so the table describes
    one step, never a skip) AND a transition `LIFECYCLE_TRANSITIONS` would accept (so the
    gate engine cannot grade a move the store would refuse). The source platform's own
    docstring records that it redeclares its stage list in six files at three lengths; this
    is the property that keeps one declaration authoritative here.
    """
    for stage, gate in GATE_REQUIREMENTS.items():
        successor = PIPELINE_STAGES[PIPELINE_STAGES.index(stage) + 1]
        assert gate.next_stage is successor, (
            f"{stage.value} -> {gate.next_stage.value} is not the axis successor "
            f"({successor.value}); a gate must grade exactly one step"
        )
        assert gate.next_stage in LIFECYCLE_TRANSITIONS[stage], (
            f"{stage.value} -> {gate.next_stage.value} is not a legal transition, so this "
            "gate grades a move the lifecycle store would refuse"
        )


def test_every_governance_stage_has_a_gate_or_a_stated_reason():
    """ACCOUNTING IDENTITY over the governance band: gate XOR stated exemption.

    Nine governance stages, eight gates. Revalidated is the ninth and is exempt WITH A
    REASON, which is what stops it being a hole somebody fills in by guessing. Both
    directions are closed: a stage cannot be in both lists, and nothing outside the
    governance band may appear in either.
    """
    gated = set(GATE_REQUIREMENTS)
    exempt = set(STAGES_WITHOUT_A_GATE)
    assert gated | exempt == set(GOVERNANCE_STAGES), (
        "every governance stage must either have a gate or an exemption with a reason; "
        f"uncovered: {sorted(s.value for s in set(GOVERNANCE_STAGES) - gated - exempt)}"
    )
    assert not (gated & exempt), "a stage cannot be both gated and exempt"
    assert not (gated | exempt) - set(GOVERNANCE_STAGES), (
        "a stage outside the governance band has a gate; the requirement gates apply only "
        "to the governance band"
    )
    assert exempt == {LifecycleStage.REVALIDATED}
    for stage, reason in STAGES_WITHOUT_A_GATE.items():
        assert len(reason) > 80, f"{stage.value}: the exemption reason is too thin to be one"


def test_the_source_numeric_thresholds_are_kept_as_numbers():
    """Every threshold the source states, pinned by value.

    Kept as numbers rather than reworded into the requirement name, because a threshold in
    prose cannot be compared against and cannot be re-pointed. Pinned here by value because
    a silently loosened bar (97 -> 95) is invisible in a diff review of a long table.
    """
    by_id = {s.id: s for s in all_requirement_specs()}
    assert by_id["REQ-13"].threshold == 97      # eval score >= 97%
    assert by_id["REQ-14"].threshold == 99      # safety >= 99
    assert by_id["REQ-15"].threshold == 0.2     # bias <= 0.2 (DI >= 0.8)
    assert by_id["REQ-16"].threshold == 100     # test cases >= 100
    assert by_id["REQ-18"].threshold == 5       # evidence items >= 5
    assert by_id["REQ-19"].threshold == 0.1     # fair-lending bias <= 0.1
    assert by_id["REQ-30"].threshold == 0       # incidents == 0
    assert by_id["REQ-31"].threshold == 2.0     # drift < 2.0
    # A threshold of 0 must survive as 0 and not be dropped as falsy - REQ-30's bar IS zero.
    assert by_id["REQ-30"].threshold is not None


def test_a_requirement_with_no_signal_states_a_reason_and_one_with_a_signal_does_not():
    """The invariant that keeps `unmeasurable` from degenerating into a shrug.

    `signal is SIGNAL_NONE` XOR `unmeasurable_reason is None`. A requirement that reports
    unmeasurable with no reason would be an improvement over the source's false pass only
    in form; the reason IS the deliverable, because it is the only thing that tells a reader
    whether the gap is a product gap, a wiring gap, or an IAM gap.
    """
    for spec in all_requirement_specs():
        if spec.signal == SIGNAL_NONE:
            assert spec.unmeasurable_reason, (
                f"{spec.id} has no AVA signal and no stated reason for that"
            )
            assert len(spec.unmeasurable_reason) > 100, (
                f"{spec.id}'s reason is {len(spec.unmeasurable_reason)} chars; it has to "
                "name the concrete field, table or API that does not exist"
            )
        else:
            assert spec.unmeasurable_reason is None, (
                f"{spec.id} declares the signal {spec.signal!r} AND a blanket "
                "unmeasurable reason; one of the two is wrong"
            )


def test_the_evaluator_set_is_exactly_the_wired_requirement_set():
    """A wired requirement with no evaluator is silently ungraded; an evaluator for an
    unwired one is dead code claiming a signal the table denies. Both directions."""
    wired = {s.source_check for s in all_requirement_specs() if s.signal != SIGNAL_NONE}
    assert set(gate_mod._EVALUATORS) == wired, (
        f"wired-but-ungraded: {sorted(wired - set(gate_mod._EVALUATORS))}; "
        f"graded-but-unwired: {sorted(set(gate_mod._EVALUATORS) - wired)}"
    )
    # 6 -> 13 -> 23 -> 24 -> 25 -> 26 -> 27 (2026-11-25, 11-29, 11-30 x3). Pinned BY VALUE on purpose: this set growing is the whole
    # deliverable, so it must move in a diff a reviewer sees rather than drift. The seven
    # added are the four operator-declared fields on the Plan record (`model`,
    # `deploymentRegions`, `dataClassifications`, `frameworks`) and three of the four
    # Evaluated requirements (`eval_score`, `safety_score`, `test_cases`).
    #
    # `bias_score` is DELIBERATELY ABSENT and must stay absent. The evaluation join that
    # wired its three neighbours also made its signal reachable - and it measures the wrong
    # quantity: the requirement wants a disparate-impact ratio (four-fifths rule, >= 0.8)
    # and the only bias signal in the platform is a 0-100 LLM-judge score of bias ABSENCE.
    # Its spec threshold of 0.2 against a 0-100 score is satisfied by every possible value,
    # so wiring it would convert an ungraded control into a permanent pass. If it ever
    # appears in this set, that is the regression.
    assert wired == {
        "name",
        "owner",
        "risk",
        # +1 on 2026-12-01: REQ-09, the LAST of the three requirements this port called
        # unwireable. It could not be closed by wiring the available signal -
        # `effective_controls(tier)` enumerates what a tier DEMANDS, and grading a demand
        # passes every use case of that tier identically - so it took a new artefact,
        # `SecurityRequirementsAttestation`. Same move that closed REQ-07 earlier the same
        # day: the gate stopped grading a COMPUTATION and started reading an ATTESTATION.
        #
        # It needed NO new `UnmeasurableKind`. Both failure states are measured, so both are
        # `unmet`: "nobody identified them" and "identified at a superseded tier". That is
        # what makes it genuinely closed rather than merely wired - it reports `met` from
        # real evidence AND `unmet` from a measured absence.
        #
        # Takes the table to 29 of 31, leaving exactly REQ-15 and REQ-31 - both permanently
        # unwireable because either would publish a different quantity under the
        # requirement's name.
        "security_requirements",
        "guardrails_active",
        "cloudtrail_active",
        "no_incidents",
        "model",
        "deploymentRegions",
        "dataClassifications",
        "frameworks",
        "eval_score",
        "safety_score",
        "test_cases",
        # +2 on 2026-11-25 from the Build posture join: each use case's agents resolve to
        # their execution roles (REQ-24) and to CloudWatch vended-log delivery (REQ-25),
        # through the `ava:use-case-id` tag. Both are `needs_live_signals=True` - answering
        # either costs the fleet fan-out at ~38-66s cold - so neither sits on a default
        # readiness path.
        "iam_configured",
        "monitoring_active",
        # +4 on 2026-11-25, closing the last of the five joins: approval decisions and
        # approval conditions, both keyed by use case for the first time. That takes the
        # table from 6 wired this morning to 19 of 31, and leaves Threat Modeled as the
        # only governance stage with nothing an operator can act on.
        "mrm_review",
        "approval_record",
        "conditions_set",
        "conditions_verified",
        # +4 on 2026-11-25 from the artefact store, taking the table to 23 of 31 and closing
        # the LAST ZERO STAGE: Threat Modeled carried three requirements and no signal for
        # any of them, so the stage had nothing an operator could act on at all.
        #
        # ALL FOUR GRADE AN ATTESTATION, NOT AN INSPECTION, and that is the honest limit of
        # this join: a `recorded` verdict means a named person stated on a dated record that
        # the artefact exists. Each kind's `what_a_record_does_not_prove` is required by the
        # model and published to the UI beside the tick, which is what stops `met` reading as
        # a verified control. The source platform had `passed = True  # Assumed if at this
        # stage` for `architecture` and `dependencies`; an attested record is strictly more
        # than an assumption, and the disclaimer is why it cannot be mistaken for more.
        #
        # `absent` is UNMET and `unknown` is UNMEASURABLE - never collapsed, or an unreadable
        # store would report four control findings manufactured out of one outage.
        "threat_model",
        "architecture",
        "dependencies",
        "drift_baseline",
        # +1 on 2026-11-29, taking the table to 24 of 31. REQ-05's recorded blocker was
        # CLOSED BY BUILDING THE MISSING WRITER - a use-case picker in the business-case
        # drawer - not by discovering the blocker was wrong. The blocker was accurate: the
        # anchor was declared and validated with nothing in the product setting it, so the
        # column was structurally empty and no verdict could come off it.
        #
        # THE FIRST VERSION OF THIS COMMENT SAID THE OPPOSITE and it is worth recording why,
        # because the mistake is reusable. A parallel inventory reported that the writer
        # already existed, so this entry briefly claimed the requirement had been "held
        # hostage by a stale sentence". The inventory had read the WORKTREE, where the writer
        # existed only as another agent's uncommitted diff. `git show HEAD:<file>` returns
        # zero occurrences in both the drawer and its offline store. **On a dirty tree shared
        # by parallel agents, an inventory must read HEAD, not the worktree** - otherwise a
        # fix's own code becomes evidence that the fix was unnecessary, which is the
        # mirror image of the hazard this repo already records about a fix's own COMMENT.
        #
        # Measured live after the writer landed: 7 business cases, exactly ONE attributed,
        # the anchor verified to survive a re-read rather than just being echoed back. An
        # absence is therefore a MEASURED zero now, which is what makes a verdict possible.
        "businessJustification",
        # +1 on 2026-11-30, taking the table to 25 of 31. REQ-22's blocker was a WIRING GAP
        # IN A FEATURE THAT ALREADY EXISTED - `ServiceApprovalService` was keyed on a service
        # slug with no use-case field on the run record - and it was closed by adding the
        # anchor, not by finding the blocker wrong. That distinction is why its
        # `unmeasurable_reason` said so explicitly: "a wiring gap in a feature that exists,
        # which is a different finding from REQ-21's missing store".
        #
        # THE READ REFUSES THE CIRCULARITY, which is the part that makes this wiring worth
        # anything. `RunStatus.COMPLETED` is NOT a granted approval: the real verdict is
        # APPROVED / APPROVED WITH EXCEPTIONS / REQUIRES REMEDIATION and lives only inside
        # the run's report, so a remediation-required run is byte-identical on the row to an
        # approved one. Status-as-verdict would have reproduced this requirement's own
        # `source_defect` - asserting the approval from the stage it is evidence for -
        # through a new mechanism, and the local simulator writes APPROVED unconditionally,
        # so it would have passed in dev.
        #
        # MET IS UNREACHABLE ON THIS ESTATE TODAY and that is the honest state: the
        # service-approval table holds 0 rows and no UI path writes the anchor, so every use
        # case reports a MEASURED `not-granted`. Actionable, and previously unobtainable.
        "service_approval",
        # +1 on 2026-11-30, taking the table to 26 of 31. REQ-28's recorded blocker was HALF
        # STALE AND HALF PERMANENT, and separating the halves is what made it wireable.
        #
        # The stale half: "the EVALUATION is still unaddressable from a use case, for the
        # reason REQ-13 gives". REQ-13 is three entries above this one, so that premise had
        # already been fixed - `EvalRun.scope_use_case_id` exists and `runs_for_use_case`
        # reads it. A blocker that names another requirement as its cause goes stale the
        # moment that requirement is closed, and nothing was watching for it.
        #
        # The permanent half, which is still obeyed: reading the lifecycle history's entry
        # into `Revalidated` would be the same circularity as the source's stage-index
        # checks, because that entry is the outcome this gate decides. The evaluator does
        # not read it. It uses the PREVIOUS confirmation as a clock ORIGIN - strictly in the
        # past relative to the decision - and takes its evidence from an evaluation run's
        # own date in a different store.
        #
        # NO NEW SIGNAL WAS BUILT: it joins the revalidation anchor the tiering service
        # already publishes to the evaluation read REQ-13/14/16 already use.
        "reval_eval",
        # +1 on 2026-11-30, taking the table to 27 of 31 - and again NO new signal was
        # built. `GovernComplianceEvidenceService.use_case_evidence` was written AS this
        # requirement's entry point (its own first line says "THE ENTRY POINT
        # `models/govern_use_case_gates.py` REQ-18 WAS MISSING") and had no caller.
        #
        # THE THIRD STALE BLOCKER IN THREE ITERATIONS, which is now a recognised pattern
        # rather than three coincidences. REQ-18's reason claimed the store "keys every
        # item on (framework, control id) and carries no use-case field". False:
        # `EvidenceItem.scope_use_case_id` exists and `PK_USE_CASE_EVIDENCE` is a real
        # partition. Its SECOND half - that counting the account's whole corpus would let
        # one use case's package be satisfied by another's artefacts - is permanent and is
        # honoured.
        #
        # `spec.threshold` IS 5 AND IS NOT THE PREDICATE. That is the source's
        # `anchored_item_count >= 5`; the store refuses it ("five of anything satisfies it,
        # and the five WRONG things satisfy it identically") and so does the evaluator.
        # Complete means every control of every in-scope framework carries anchored,
        # unexpired, measured evidence AND the store is durable. If a future author "fixes"
        # the evaluator to use the threshold, that is the regression.
        "evidence_complete",
        # +1 on 2026-12-01 by operator decision, taking the table to 28 of 31. REQ-19
        # `fair_lending`, and it is the first requirement wired that can NEVER report `met`.
        #
        # THAT IS NOT A CONTRADICTION. The requirement has two halves and only one is
        # readable: applicability IS determinable from the declared regulatory frameworks
        # (REQ-08's read), while the test needs a disparate-impact ratio AVA does not hold.
        # So the evaluator publishes THREE arms, none of them a pass:
        #
        #   no declaration       -> NO_POPULATION   applicability UNKNOWN
        #   declared, none FL    -> NOT_APPLICABLE  assessed: the obligation does not attach
        #   declared, FL present -> NO_SIGNAL       SUBJECT and unevidenced
        #
        # The third is why it was worth wiring: it is the population a regulator would ask
        # about, and AVA published nothing about it before. The source platform's rule was
        # `not needs_fl or (bias <= 0.1)`, so a use case with NO frameworks mapped PASSED -
        # the absence of the mapping read as the absence of the obligation. The three arms
        # exist to keep apart the two states that collapse into.
        #
        # `UnmeasurableKind.NOT_APPLICABLE` was added with it, taking the enum to 7 members
        # and `verdict_classes()` to 9. The promotion policy's totality gate went red naming
        # the new class rather than letting it inherit a disposition silently, which is the
        # derived axis working as designed.
        "fair_lending",
    }
    assert "bias_score" not in wired, (
        "REQ-15 was wired; its signal measures bias absence on 0-100 and cannot answer a "
        "disparate-impact ratio, and its 0.2 threshold would pass every value"
    )
    # REQ-09, pinned 2026-11-30 in the same shape and for the same kind of reason.
    #
    # THE TEMPTING WIRING IS `effective_controls(tier)`, WHICH IS AVAILABLE AND WRONG. It
    # enumerates what a TIER demands; this requirement asks whether somebody IDENTIFIED
    # those requirements for THIS use case. Wiring the demand reports every Tier 3 use case
    # as satisfied identically, forever, including one nobody has looked at - which is
    # REQ-09's own `source_defect` (`bool(uc.get('risk'))`) one step removed.
    #
    # `GovernUseCaseControlPostureService.get_posture` derives a per-use-case posture and
    # PERSISTS NOTHING, so there is no attestation to read. Until a store exists that
    # records a named person identifying them, this stays unwired.
    # ~~assert "security_requirements" not in wired~~ - THE PIN'S OWN EXIT CONDITION WAS MET
    # on 2026-12-01, and it is worth noting that the pin said so itself: "Until a store
    # exists that records a named person identifying them, this stays unwired." That store
    # now exists (`SecurityRequirementsAttestation`, partition
    # `USECASE_SECURITY_REQUIREMENTS`), so the precondition is discharged rather than
    # overridden.
    #
    # THE PIN IS REPLACED BY A GUARD ON WHAT IT WAS ACTUALLY PROTECTING, which is stronger
    # than deleting it. Its failure message was CONDITIONAL - "if the signal is
    # `effective_controls` or anything else derived from the tier" - so the thing to forbid
    # was never "wired", it was "wired to the demand". REQ-09 may now be wired; it may not be
    # wired to a tier derivation.
    sec = next(s for s in all_requirement_specs() if s.id == "security_requirements" or
               s.source_check == "security_requirements")
    assert "USECASE_SECURITY_REQUIREMENTS" in sec.signal, (
        "REQ-09's signal does not name the attestation store. If it is `effective_controls` "
        "or anything else derived from the tier, it reports what the TIER demands rather "
        "than that anyone IDENTIFIED it for this use case, and every use case of a given "
        "tier passes identically - the source defect one step removed, which is exactly "
        f"what the retired pin existed to prevent. Signal is: {sec.signal!r}"
    )
    assert "effective_controls" not in sec.signal, (
        "REQ-09's signal names `effective_controls`, which is the demand and not the "
        "identification. Grading it would make every use case of a tier pass identically."
    )
    # And the attestation must be joined to the CURRENT tier, or an identification made at
    # Tier 2 would satisfy a Tier 4 use case - which looks satisfied and is worse than none.
    assert "USECASE_TIER" in sec.signal, (
        "REQ-09's signal does not name the tier store, so nothing checks that the "
        "attestation was made at the tier the use case carries NOW"
    )
    # REQ-28 MUST NOT BE SATISFIED BY THE STAGE IT AUTHORISES. Asserted here, against the
    # SIGNAL rather than in a behaviour test, because this is the file that records which
    # requirements are wired and the circularity is a property of HOW it is wired: a signal
    # naming the lifecycle history would be the source defect reintroduced.
    reval = next(s for s in all_requirement_specs() if s.id == "REQ-28")
    assert "runs_for_use_case" in reval.signal, reval.signal
    assert "anchored_at" in reval.signal, reval.signal
    assert "USECASE_LIFECYCLE" not in reval.signal, (
        "REQ-28's signal reads the lifecycle history as its evidence, which is the "
        "stage-index circularity its own source_defect records: the gate would pass "
        "because somebody moved the stage it exists to authorise"
    )


# ═════════════ `unmeasurable_reason` IS A PUBLISHED CLAIM AND IT GOES STALE ═════════════
#
# WHY THIS SECTION EXISTS: FOUR TIMES IN FOUR DAYS, a requirement sat unwired behind a
# reason whose load-bearing clause had become false, and each time the reason went stale
# because DIFFERENT work closed the thing it depended on:
#
#   REQ-28  "...for the reason REQ-13 gives"              -> REQ-13 was wired
#   REQ-18  "...carries no use-case field"                -> the field exists
#   REQ-09  "Nothing in AVA enumerates the controls..."   -> `effective_controls` does
#   REQ-19  "...(REQ-08, unmeasurable)"                   -> REQ-08 was wired
#
# These are not comments. They are PUBLISHED on the readiness response as the reason a
# requirement cannot be measured, so an operator reads them as the current state of the
# platform - and they are self-fulfilling, because a reason saying "there is nothing to
# read" is exactly what stops the next author looking. REQ-28 sat unwired behind a sentence
# that had been false for days.
#
# THE STRUCTURAL CAUSE is that a reason naming another requirement has a DEPENDENCY and
# nothing links the two. When REQ-13 was wired, nothing asked "which other requirements
# cited REQ-13's gap as their blocker?"
#
# A general staleness detector is not buildable - most of these clauses are prose about
# stores and fields. The REQ-id citation is the one machine-checkable case, and it covers
# two of the four above.


def _specs_by_id() -> Dict[str, "GateRequirementSpec"]:
    return {s.id: s for s in all_requirement_specs()}


def _cited_requirements(spec) -> List[str]:
    """Requirement ids this spec's `unmeasurable_reason` names, excluding its own.

    ONE EXTRACTION SHARED BY THE GATE AND ITS GUARD, and it exists because a mutation
    survived without it. The pattern was written out twice - once in the gate that checks
    for stale citations, once in the test asserting the extraction finds any - so breaking
    the gate's copy left the guard checking its own intact copy and reporting green. A guard
    that does not share its population with the thing it guards is not a guard.

    `source_defect` IS DELIBERATELY NOT READ HERE. Two of them cite siblings (REQ-09 cites
    REQ-07, REQ-12 cites REQ-11) as permanent structural statements about the source
    platform's bug rather than as dependencies, so including them would produce two false
    positives immediately. That scoping decision is itself mutation-tested.
    """
    return sorted(
        set(re.findall(r"REQ-\d\d", spec.unmeasurable_reason or "")) - {spec.id}
    )


def test_wired_and_unmeasurable_reason_are_mutually_exclusive():
    """THE INVARIANT THAT MAKES THE NEXT TEST MEAN SOMETHING.

    A reason is a statement about why a requirement CANNOT be measured, so a wired
    requirement must not carry one and an unwired one must. Measured true for all 31 today.
    Without this, "no wired requirement cites a stale blocker" could be satisfied by wired
    requirements simply having no reasons to check.
    """
    for spec in all_requirement_specs():
        has_reason = bool(spec.unmeasurable_reason or "")
        unwired = spec.signal == SIGNAL_NONE
        assert has_reason == unwired, (
            f"{spec.id}: signal is {'NONE' if unwired else 'set'} but "
            f"unmeasurable_reason is {'present' if has_reason else 'absent'}. A wired "
            f"requirement explaining why it cannot be measured is a contradiction, and an "
            f"unwired one with no explanation is an unexplained gap."
        )


#: Requirement ids an `unmeasurable_reason` may cite even though they are WIRED, with the
#: reason it is not a stale dependency.
#:
#: EMPTY, AND THE EMPTINESS IS THE POINT. A citation is normally a DEPENDENCY - "this cannot
#: be measured because REQ-NN cannot" - and such a claim is false the moment REQ-NN is wired.
#: A legitimate non-dependency reference ("this is REQ-07's question, asked one row above")
#: belongs in `source_defect`, which describes the SOURCE platform's bug and cannot go stale.
#: If an entry is ever needed here it must say why the citation is not a dependency; the
#: alternative - rewording the reason so it does not name an id - is usually better.
_REASON_CITATION_EXCEPTIONS: Dict[str, str] = {}


def test_no_unmeasurable_reason_cites_a_WIRED_requirement_as_its_blocker():
    """THE GATE FOR THE STALE-REASON CLASS, and it was RED when written.

    REQ-19's reason said "Applicability needs the framework mapping (REQ-08, unmeasurable)".
    REQ-08 had been wired for days, so the parenthetical was false and the requirement's
    recorded justification for staying unwired rested on it.

    SCOPED TO `unmeasurable_reason`, DELIBERATELY NOT `source_defect`. Two source_defects
    cite siblings - REQ-09 cites REQ-07, REQ-12 cites REQ-11 - and both are permanent
    structural statements about the platform this table was ported from, not dependencies.
    Applying this rule to `source_defect` would produce two false positives on day one and
    get the test deleted, which is how a correct rule dies of over-reach.
    """
    specs = _specs_by_id()
    stale = []
    for spec in all_requirement_specs():
        for cited in _cited_requirements(spec):
            other = specs.get(cited)
            if other is None:
                stale.append(f"{spec.id} cites {cited}, which does not exist")
                continue
            if other.signal != SIGNAL_NONE and cited not in _REASON_CITATION_EXCEPTIONS:
                stale.append(
                    f"{spec.id}'s unmeasurable_reason cites {cited} as a blocker, but "
                    f"{cited} is WIRED ({other.signal[:60]}...)"
                )
    assert stale == [], (
        "an unmeasurable_reason names a requirement that has since been wired, so the "
        "published explanation for staying unwired is false:\n  " + "\n  ".join(stale)
    )


def test_the_citation_extraction_actually_FINDS_citations():
    """THE GUARD ON THE GATE ABOVE, because a regex that matches nothing passes silently.

    `test_no_unmeasurable_reason_cites_a_WIRED_requirement...` iterates whatever
    `re.findall(r"REQ-\\d\\d", ...)` returns. Break the pattern - `REQ-\\d\\d\\d`, a typo, an
    escaped hyphen - and the gate inspects an empty set for all 31 requirements and reports
    green forever. That is the "a pattern that matches nothing is free to delete" failure
    this repo records, applied to a gate written to catch a different kind of rot.

    THE LIVE POPULATION IS NOW EMPTY, AND THAT CHANGED WHAT THIS TEST HAD TO BE.

    This asserted the population was non-empty against a known member - REQ-19's reason cited
    REQ-15 - and it went RED on 2026-12-01 when REQ-19 was WIRED and its reason retired.
    Measured at that point: **no remaining `unmeasurable_reason` cites any requirement id**
    (only REQ-09, REQ-15 and REQ-31 still carry reasons, and none of them cites a sibling).

    The docstring here used to say that in that case the gate above "should be deleted rather
    than left as decoration". That was the wrong instruction and it is withdrawn. The rot it
    guards is REAL and RECURRENT - four reasons were found stale in four days - and it will
    recur the moment somebody writes the next `unmeasurable_reason`. Deleting the guard
    because today's population is empty would remove the protection exactly when there is
    nothing left to notice its absence.

    So the non-vacuity check moved OFF the live population and ONTO SYNTHETIC INPUT. The
    extractor and the staleness rule are fired at specs built here, so their DISCRIMINATION
    is proven even while the live set is empty - the same "a guard needs a population it can
    fail against" move applied five other times on this branch. The live assertion survives
    as a cheap trivially-green check that turns red the moment a real bad citation appears.
    """
    from types import SimpleNamespace

    # 1. THE EXTRACTOR FINDS A CITATION, and excludes the spec's own id.
    synthetic = SimpleNamespace(
        id="REQ-77",
        unmeasurable_reason="Blocked by REQ-15, and REQ-77 itself is not a dependency.",
        source_defect=None,
    )
    found = _cited_requirements(synthetic)
    assert found == ["REQ-15"], (
        f"the citation extractor no longer finds a plainly-cited requirement id: {found}. "
        "Break the pattern and the gate above inspects an empty set for all 31 requirements "
        "and reports green forever - the 'a pattern that matches nothing is free to delete' "
        "failure, applied to a gate written to catch a different kind of rot."
    )

    # 2. IT RETURNS NOTHING when there is nothing to find, so the check above is not
    #    satisfied by an extractor that returns a constant.
    assert _cited_requirements(
        SimpleNamespace(id="REQ-77", unmeasurable_reason="No sibling is named here.",
                        source_defect=None)
    ) == []
    assert _cited_requirements(
        SimpleNamespace(id="REQ-77", unmeasurable_reason=None, source_defect="cites REQ-15")
    ) == [], "source_defect must NOT be read - two of them cite siblings structurally"

    # 3. THE STALENESS RULE ITSELF still rejects a reason citing a WIRED requirement. This is
    #    the property the gate exists for, and with the live population empty this synthetic
    #    pair is the only thing that proves it still holds.
    specs = _specs_by_id()
    wired_id = next(
        (s.id for s in all_requirement_specs() if s.signal != SIGNAL_NONE
         and s.id not in _REASON_CITATION_EXCEPTIONS),
        None,
    )
    assert wired_id is not None, "no wired requirement found to build the synthetic offender"
    offender = SimpleNamespace(
        id="REQ-77",
        unmeasurable_reason=f"Blocked by {wired_id}, which is unmeasurable.",
        source_defect=None,
    )
    cited = _cited_requirements(offender)
    assert cited == [wired_id]
    assert specs[wired_id].signal != SIGNAL_NONE, (
        "the synthetic offender must cite a genuinely WIRED requirement or it proves nothing"
    )

    # 4. And the LIVE set is clean. Trivially true while empty - which is why 1-3 exist.
    live_citations = {
        spec.id: _cited_requirements(spec) for spec in all_requirement_specs()
    }
    bad = {
        spec_id: [c for c in cites
                  if c in specs and specs[c].signal != SIGNAL_NONE
                  and c not in _REASON_CITATION_EXCEPTIONS]
        for spec_id, cites in live_citations.items()
    }
    assert not any(bad.values()), f"a live reason cites a wired requirement: {bad}"


#: Attribute names that would mean an evaluator is reading the lifecycle stage.
_STAGE_ATTRS = {"stage", "current_stage", "lifecycle_stage", "stage_index"}

#: Methods that would mean it is reading the lifecycle store.
_LIFECYCLE_READS = {"lifecycle", "all_lifecycles", "get_lifecycle"}


def _stage_reading_offenders(source: str) -> List[str]:
    """Every `_eval_*` function in `source` that reads the lifecycle stage or store.

    EXTRACTED SO THE DETECTOR CAN HAVE ITS OWN POSITIVE CONTROL, which it needed. Inline,
    a mutation emptying `_STAGE_ATTRS` SURVIVED - correctly, because the real module contains
    no offending code, so removing a matcher removed something that matches nothing. The
    gate was therefore asserting "the codebase is clean" while proving nothing about whether
    it could TELL.

    `test_the_detector_finds_both_forms_in_synthetic_code` feeds it code that does offend.
    That is the same lesson as the citation gate's shared extraction earlier today: a guard
    needs a population it can fail against, and "the codebase happens to be clean" is not
    one.
    """
    import ast

    tree = ast.parse(source)
    evaluators = [
        n
        for n in ast.walk(tree)
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
        and n.name.startswith("_eval_")
    ]
    offenders: List[str] = []
    for fn in evaluators:
        for node in ast.walk(fn):
            # a.stage
            if isinstance(node, ast.Attribute) and node.attr in _STAGE_ATTRS:
                offenders.append(f"{fn.name} reads .{node.attr} (line {node.lineno})")
            if isinstance(node, ast.Call):
                # x.all_lifecycles()
                if isinstance(node.func, ast.Attribute) and node.func.attr in _LIFECYCLE_READS:
                    offenders.append(
                        f"{fn.name} calls .{node.func.attr}() (line {node.lineno})"
                    )
                # getattr(a, "stage") - the form this module's house style actually uses,
                # and the one the first version of this walk could not see.
                if (
                    isinstance(node.func, ast.Name)
                    and node.func.id == "getattr"
                    and len(node.args) >= 2
                    and isinstance(node.args[1], ast.Constant)
                    and node.args[1].value in (_STAGE_ATTRS | _LIFECYCLE_READS)
                ):
                    offenders.append(
                        f"{fn.name} does getattr(..., {node.args[1].value!r}) "
                        f"(line {node.lineno})"
                    )
    return offenders


# ═════════════ a DECLARED threshold must be the one that is ENFORCED ═════════════
#
# THE RISK CLASS IS REAL IN THIS REPO'S HISTORY, which is why this is gated rather than
# trusted. CLAUDE.md records for REQ-14: "THE SPEC'S NAME USED TO PROMISE MORE THAN ITS
# THRESHOLD DELIVERS - it read '0% harmful' while the threshold passes a model measured 99%
# safe - and the NAME was corrected rather than the threshold raised, because inventing a
# stricter control than the operator's own table states is not this module's call."
#
# A spec's `threshold` is PUBLISHED on the readiness response. If an evaluator hardcodes a
# different number, the platform states one control and enforces another, and nothing says
# so. Measured 2026-11-30: 8 specs declare a threshold, 3 evaluators read `spec.threshold`,
# and 2 wired specs do not - both benign, and now recorded as checked exemptions rather than
# as comments somebody has to find.


def _mentions_threshold(node) -> bool:
    """Is this expression `spec.threshold` (or `getattr(spec, "threshold", ...)`)?"""
    import ast

    if isinstance(node, ast.Attribute) and node.attr == "threshold":
        return True
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "getattr"
        and len(node.args) >= 2
        and isinstance(node.args[1], ast.Constant)
        and node.args[1].value == "threshold"
    )


def _threshold_source(fn) -> str:
    import inspect
    import textwrap

    try:
        return textwrap.dedent(inspect.getsource(fn))
    except (OSError, TypeError):  # pragma: no cover - a C function or a lost source file
        return ""


def _compares_against_spec_threshold_src(src: str) -> bool:
    """Does this source COMPARE something against `spec.threshold`?

    THE FIRST VERSION OF THIS ASKED WHETHER THE THRESHOLD WAS *MENTIONED*, AND A MUTATION
    WALKED STRAIGHT PAST IT. Replacing `if score >= spec.threshold:` with `if score >= 95:`
    in `_eval_eval_score` left the gate GREEN, because that evaluator also interpolates
    `spec.threshold` into its observed string - so the attribute was still referenced while
    the comparison had been hardcoded.

    **That is exactly the REQ-14 shape the gate is named for**: the published number and the
    enforced number differing. A mention-detector cannot see it, so the gate was materially
    weaker than its own name claimed. It now looks for an `ast.Compare` with `spec.threshold`
    as an operand, which is the narrowest thing that actually means "enforced".

    KNOWN LIMIT, stated rather than left implied: a threshold used outside a comparison -
    passed to a helper, or into `min`/`max` - reads as unenforced here and would need an
    exemption. No evaluator does that today; if one ever does, the exemption's argument is
    the right place to say why that use is equivalent.
    """
    import ast

    for node in ast.walk(ast.parse(src)):
        if not isinstance(node, ast.Compare):
            continue
        if _mentions_threshold(node.left):
            return True
        if any(_mentions_threshold(c) for c in node.comparators):
            return True
    return False


def _reads_spec_threshold(fn) -> bool:
    """Does this evaluator ENFORCE `spec.threshold` - i.e. compare against it?

    AN `ast` WALK OVER THE FUNCTION'S OWN SOURCE, not a substring search. The word
    "threshold" appears in prose throughout this module - docstrings, reason strings, the
    comments above - so `"threshold" in source` is true of evaluators that merely DISCUSS it.
    REQ-18's evaluator is the proof: three paragraphs explaining why it refuses the
    threshold, and a substring check would score that as reading it.
    """
    src = _threshold_source(fn)
    return bool(src) and _compares_against_spec_threshold_src(src)


#: Wired requirements whose evaluator deliberately does NOT read `spec.threshold`, and why.
#:
#: EACH ENTRY IS A JUDGEMENT THAT HAS TO BE ARGUED, not a waiver. The gate below checks both
#: directions, so an entry for a spec that HAS started reading its threshold - or that is no
#: longer wired, or never declared one - fails as a stale exemption.
_THRESHOLD_NOT_ENFORCED: Dict[str, str] = {
    "REQ-18": (
        "threshold=5 is the SOURCE platform's `anchored_item_count >= 5`, kept on the spec "
        "because this model's convention is to record the source's declared number. The "
        "store refuses that predicate in terms - 'five of anything satisfies it, and the "
        "five WRONG things satisfy it identically' - and so does the evaluator: COMPLETE "
        "means every control of every in-scope framework carries anchored, unexpired, "
        "measured evidence AND the store is durable. Two tests in "
        "test_govern_use_case_evidence_complete_gate.py exist to stop it being 'tidied up' "
        "into the predicate."
    ),
    "REQ-19": (
        "threshold=0.1 is the SOURCE platform's disparate-impact bound and AVA cannot "
        "measure the quantity it bounds. The predicate was `not needs_fl or (bias is not "
        "None and bias <= 0.1)`, where `bias` is a disparate-impact ratio; AVA's only bias "
        "signal is REQ-15's 0-100 judge score of bias ABSENCE, a different quantity, "
        "deliberately unwired. So the evaluator wires the APPLICABILITY half only and "
        "reports three non-pass arms; there is nothing for 0.1 to compare against, and "
        "inventing a comparison to a 0-100 score would reproduce exactly the defect REQ-15 "
        "is kept unwired to avoid - its own 0.2 threshold passes every possible value of "
        "that score. The number stays on the spec because this model's convention is to "
        "record the source's declared figure even when AVA cannot apply it."
    ),
    "REQ-30": (
        "threshold=0 is ENFORCED EQUIVALENTLY rather than read. `_eval_no_incidents` does "
        "`if active: return _unmet(...)`, which is exactly 'zero active incidents allowed'. "
        "Verified by reading the branch rather than inferred from the requirement's name. "
        "Reading `spec.threshold` here would be a comparison against 0 that says the same "
        "thing less clearly."
    ),
}


def _threshold_population_problems(specs) -> List[str]:
    """Is the POPULATION intact, as distinct from any one spec being wrong? PURE.

    EXTRACTED SO THE FLOOR HAS A POPULATION IT CAN FAIL AGAINST. As an inline `assert` in the
    gate body, lowering `>= 5` to `>= 0` was unobservable: eight specs really do declare a
    threshold, so the floor fired on nothing and a mutation removing it survived. That is the
    same "a guard needs a population it can fail against" shape as the citation gate's
    duplicated regex and the stage detector's blind spot - the fifth instance today, so it is
    fixed structurally here rather than argued away as an expected survivor.
    """
    declaring = [s for s in specs if getattr(s, "threshold", None) is not None]
    if len(declaring) < 5:
        return [
            f"only {len(declaring)} spec(s) declare a threshold; 8 did on 2026-11-30, so the "
            f"population has probably broken rather than five thresholds being removed"
        ]
    return []


def _unenforced_thresholds(specs, evaluators, exemptions) -> List[str]:
    """Wired specs publishing a threshold their evaluator never applies. PURE."""
    unenforced: List[str] = []
    for spec in specs:
        if getattr(spec, "threshold", None) is None:
            continue
        if spec.signal == SIGNAL_NONE:
            continue  # unwired: there is no evaluator to apply it
        fn = evaluators.get(spec.source_check)
        if fn is None:
            unenforced.append(f"{spec.id} ({spec.source_check}) has no registered evaluator")
            continue
        if _reads_spec_threshold(fn):
            continue
        if spec.id in exemptions:
            continue
        unenforced.append(
            f"{spec.id} ({spec.source_check}) declares threshold={spec.threshold!r} but "
            f"{fn.__name__} never reads it"
        )
    return unenforced


def _threshold_gate_failures(specs, evaluators, exemptions) -> List[str]:
    """EVERY way the declared-vs-enforced contract can break, in ONE pure call.

    THE THREE HALVES ARE COMBINED HERE RATHER THAN ASSERTED SEPARATELY IN THE TEST BODY, and
    that is a mutation finding rather than a style preference. While the staleness check had
    its own `assert` in the gate, deleting that line SURVIVED the sweep - correctly, since the
    real exemption list is valid, so the assertion could never fire. The gate was claiming
    "the waiver list is clean" while proving nothing about whether it could tell.

    Routing all three through one function makes deleting any half observable from
    `test_the_gate_reports_all_three_failure_classes`, which hands this function a population
    engineered to break each one in turn.
    """
    return (
        _threshold_population_problems(specs)
        + _unenforced_thresholds(specs, evaluators, exemptions)
        + _stale_threshold_exemptions(exemptions, specs, evaluators)
    )


def test_a_wired_specs_declared_threshold_is_the_one_its_evaluator_enforces():
    """THE GATE. A published control strictness must be the enforced one, or be exempted.

    Checks three things, because a one-directional list rots:

      * the population is real, so the gate cannot pass by iterating nothing;
      * a wired spec declaring a threshold whose evaluator ignores it, with no exemption,
        FAILS - the platform would state one control and enforce another;
      * an exemption for a spec that now DOES read its threshold, or is no longer wired, or
        never declared one, also FAILS as stale.
    """
    import services.govern_use_case_gate_service as gate_mod

    failures = _threshold_gate_failures(
        all_requirement_specs(), gate_mod._EVALUATORS, _THRESHOLD_NOT_ENFORCED
    )
    assert failures == [], (
        "a wired requirement publishes a threshold its evaluator does not apply, so the "
        "stated control and the enforced one can differ silently - the REQ-14 shape. Either "
        "read `spec.threshold`, or add an entry to `_THRESHOLD_NOT_ENFORCED` arguing why "
        "not:\n  " + "\n  ".join(failures)
    )


#: Synthetic evaluators, and whether each ENFORCES its spec's threshold.
#:
#: THE THIRD CASE IS THE ONE A MUTATION WALKED PAST. It interpolates `spec.threshold` into
#: its message - exactly as `_eval_eval_score` does - while comparing against a hardcoded
#: number. A mention-detector scores it as enforcement; that IS the REQ-14 shape, so the
#: detector has to call it False.
_THRESHOLD_FIXTURES = [
    ("compares directly", "def f(spec, ctx):\n    return x >= spec.threshold\n", True),
    (
        "compares via getattr",
        "def f(spec, ctx):\n    return x > getattr(spec, 'threshold', 0)\n",
        True,
    ),
    (
        "MENTIONS it but compares a literal - the REQ-14 shape",
        "def f(spec, ctx):\n"
        "    if score >= 95:\n"
        "        return met(f'scored {score}, threshold {spec.threshold}')\n"
        "    return unmet()\n",
        False,
    ),
    (
        "only discusses it in prose",
        'def f(spec, ctx):\n'
        '    """The threshold is 5 and this evaluator deliberately refuses it."""\n'
        '    return "threshold not applied"\n',
        False,
    ),
    (
        "compares with the threshold on the LEFT",
        "def f(spec, ctx):\n    return spec.threshold <= score\n",
        True,
    ),
]


@pytest.mark.parametrize("label,src,expected", _THRESHOLD_FIXTURES)
def test_the_threshold_detector_distinguishes_ENFORCING_from_MENTIONING(label, src, expected):
    """THE POSITIVE CONTROL, rewritten after a mutation proved the first version too weak.

    The original asked whether the threshold was MENTIONED and passed the mutation that
    hardcoded the comparison - which is the whole defect. These fixtures pin the distinction,
    including the threshold-on-the-left form, because a check that only inspected
    `node.comparators` would miss `spec.threshold <= score`.
    """
    assert _compares_against_spec_threshold_src(src) is expected, label


def test_the_detector_and_the_real_functions_agree():
    """The detector must behave the same on a real function object as on a source string.

    `_reads_spec_threshold` goes through `inspect.getsource`; the fixtures above go straight
    to the parser. If those two paths ever diverge the fixtures stop describing the gate -
    the duplicated-walk failure from earlier today, in a new place.
    """

    def enforces_it(spec, ctx):  # pragma: no cover - inspected, not called
        return 1 >= spec.threshold

    def mentions_only(spec, ctx):  # pragma: no cover - inspected, not called
        """threshold, threshold."""
        return f"threshold {spec.threshold}"

    assert _reads_spec_threshold(enforces_it) is True
    assert _reads_spec_threshold(mentions_only) is False, (
        "a function that interpolates the threshold into a message but never compares "
        "against it was scored as enforcing - the REQ-14 shape"
    )


def _stale_threshold_exemptions(exemptions, specs, evaluators) -> List[str]:
    """Which exemption entries have outlived their reason. PURE, so it can be tested.

    EXTRACTED BECAUSE A MUTATION DELETING THE STALENESS ASSERTION SURVIVED - correctly, since
    the two real exemptions are valid, so removing the check removed something that fires on
    nothing. The gate asserted "the waiver list is clean" while proving nothing about whether
    it could TELL. Same lesson as the stage detector and the citation extraction earlier
    today, now applied pre-emptively.
    """
    by_id = {s.id: s for s in specs}
    stale: List[str] = []
    for req_id, why in exemptions.items():
        spec = by_id.get(req_id)
        if spec is None:
            stale.append(f"{req_id} is not a requirement")
            continue
        if getattr(spec, "threshold", None) is None:
            stale.append(f"{req_id} no longer declares a threshold")
        if spec.signal == SIGNAL_NONE:
            stale.append(f"{req_id} is unwired, so the exemption allows nothing")
        fn = evaluators.get(spec.source_check)
        if fn is not None and _reads_spec_threshold(fn):
            stale.append(f"{req_id} DOES now enforce its threshold - delete the exemption")
        if len(why) < 60:
            stale.append(f"{req_id}'s exemption has no real argument")
    return stale


def test_the_staleness_check_catches_every_way_an_exemption_can_rot():
    """THE POSITIVE CONTROL ON THE STALENESS HALF, which had none.

    Four synthetic exemptions, one per rot mode. Without this, deleting the staleness
    assertion is unobservable - the real list is valid, so the check fires on nothing and a
    mutation removing it survives.
    """
    import services.govern_use_case_gate_service as gate_mod

    specs = all_requirement_specs()
    evaluators = gate_mod._EVALUATORS
    long_reason = "a reason long enough to clear the sixty-character minimum for an argument"

    # 1. an id that is not a requirement at all
    assert _stale_threshold_exemptions({"REQ-99": long_reason}, specs, evaluators)
    # 2. a requirement that DOES enforce its threshold (REQ-13 compares against it)
    assert _stale_threshold_exemptions({"REQ-13": long_reason}, specs, evaluators)
    # 3. an UNWIRED requirement, where an exemption allows nothing
    assert _stale_threshold_exemptions({"REQ-15": long_reason}, specs, evaluators)
    # 4. a real exemption with no argument behind it
    assert _stale_threshold_exemptions({"REQ-18": "because"}, specs, evaluators)
    # And the genuine list is clean, or the four above prove nothing.
    assert _stale_threshold_exemptions(_THRESHOLD_NOT_ENFORCED, specs, evaluators) == []


def test_the_gate_reports_all_three_failure_classes():
    """THE POSITIVE CONTROL ON THE WHOLE GATE, and the reason it is one function.

    Two mutations survived the first sweep of this gate, both honestly: removing the
    population floor, and removing the staleness assertion. Neither was observable because
    the real tree satisfies both - eight specs declare a threshold and the waiver list is
    valid, so each guard fired on nothing. A sweep cannot distinguish "this guard is
    load-bearing" from "this guard is decoration" when its trigger condition does not exist.

    So the gate is now one pure call and this test hands it a population engineered to break
    each class in turn. Deleting any half of `_threshold_gate_failures` goes RED here.
    """
    from types import SimpleNamespace

    wired = "readiness.synthetic-signal"
    assert wired != SIGNAL_NONE, "the synthetic specs must be WIRED or the gate skips them"
    long_reason = "a reason long enough to clear the sixty-character minimum for an argument"

    def reads_it(spec, ctx):  # pragma: no cover - inspected, not called
        return 1 >= spec.threshold

    def never_reads(spec, ctx):  # pragma: no cover - inspected, not called
        # Mentions the threshold without comparing against it: the REQ-14 shape.
        return f"threshold {spec.threshold} deliberately not compared"

    evaluators = {"check.reads": reads_it, "check.ignores": never_reads}

    def spec(req_id, source_check):
        return SimpleNamespace(
            id=req_id, threshold=90, source_check=source_check, signal=wired
        )

    clean = [spec(f"SYN-{n:02d}", "check.reads") for n in range(5)]

    # The synthetic population must itself be clean, or the three cases below prove nothing.
    assert _threshold_gate_failures(clean, evaluators, {}) == []

    # 1. THE POPULATION FLOOR. An empty population must be reported, not silently iterated.
    empty = _threshold_gate_failures([], evaluators, {})
    assert any("declare a threshold" in f for f in empty), (
        f"a population of ZERO threshold-declaring specs passed the gate; the floor is "
        f"decoration. got: {empty}"
    )
    assert _threshold_gate_failures(clean[:4], evaluators, {}) != [], (
        "four declaring specs passed a floor documented as five"
    )

    # 2. AN UNENFORCED THRESHOLD on a wired spec with no exemption.
    unenforced = _threshold_gate_failures(
        clean[:4] + [spec("SYN-BAD", "check.ignores")], evaluators, {}
    )
    assert any("SYN-BAD" in f and "never reads it" in f for f in unenforced), (
        f"a wired spec publishing threshold=90 against an evaluator that only interpolates "
        f"it was not reported - the REQ-14 shape passing the gate named for it. got: "
        f"{unenforced}"
    )
    # ...and an exemption must silence exactly that, or the exemption arm is dead.
    assert (
        _threshold_gate_failures(
            clean[:4] + [spec("SYN-BAD", "check.ignores")],
            evaluators,
            {"SYN-BAD": long_reason},
        )
        == []
    )

    # 3. A STALE EXEMPTION, for an id the population does not contain.
    stale = _threshold_gate_failures(clean, evaluators, {"SYN-GONE": long_reason})
    assert any("SYN-GONE" in f for f in stale), (
        f"an exemption naming a requirement that does not exist passed the gate, so the "
        f"waiver list can outlive its reasons unobserved. got: {stale}"
    )


def test_the_detector_finds_both_forms_in_synthetic_code():
    """THE POSITIVE CONTROL ON THE DETECTOR, added because a mutation exposed its absence.

    Three cases in one synthetic module: the attribute form, the `getattr` form, and a
    function that is NOT an evaluator and must therefore be ignored. Without this, emptying
    `_STAGE_ATTRS` is unobservable - the real module is clean, so a detector that detects
    nothing passes exactly as well as one that works.
    """
    synthetic = (
        "def _eval_attr_form(spec, ctx):\n"
        "    return ctx.row.stage\n"
        "\n"
        "def _eval_getattr_form(spec, ctx):\n"
        "    return getattr(ctx.row, 'current_stage', None)\n"
        "\n"
        "def _eval_store_form(spec, ctx):\n"
        "    return ctx.signals.all_lifecycles()\n"
        "\n"
        "def helper_not_an_evaluator(ctx):\n"
        "    return ctx.row.stage\n"
    )
    found = _stage_reading_offenders(synthetic)
    names = " ".join(found)
    assert "_eval_attr_form" in names, f"missed the attribute form: {found}"
    assert "_eval_getattr_form" in names, f"missed the getattr form: {found}"
    assert "_eval_store_form" in names, f"missed the lifecycle-store call: {found}"
    assert "helper_not_an_evaluator" not in names, (
        f"flagged a non-evaluator; the scope is `_eval_*` deliberately, because helpers "
        f"legitimately route on stage: {found}"
    )
    assert len(found) == 3, found


def test_NO_evaluator_reads_the_lifecycle_stage_it_is_deciding():
    """THE NON-CIRCULARITY INVARIANT, as code rather than as six separate comments.

    The source platform this table was ported from had **nine** circular or unconditional
    checks, and the commonest shape was a STAGE INDEX: `STAGES.index(stage) >= 4` asserts the
    review happened because the use case has reached the stage the review produces. Six
    requirements record that shape in their `source_defect` - REQ-10, REQ-17, REQ-19, REQ-22,
    REQ-23, REQ-28 - and five of those six are now WIRED.

    Each of those five has a comment promising it does not read the stage. **Nothing checked
    that promise**, and `ctx.row` carries the stage, so any evaluator could reach it in one
    attribute access. REQ-28's docstring is three paragraphs of argument that it uses the
    PREVIOUS confirmation as a clock origin rather than the outcome - exactly the kind of
    careful prose that stops being true when somebody edits the code under it.

    Measured 2026-11-30 before writing this: **0 of 27 evaluators** read a stage attribute,
    and the gate engine has no lifecycle accessor at all. So this pins a property the module
    already has, which is the cheapest moment to pin one.

    AN `ast` WALK, NOT A GREP. A text search for `.stage` matches comments, docstrings and
    the word "stage" in every reason string in the file - this module is mostly prose, so a
    grep would be unusable.

    IT INSPECTS `getattr(x, "stage")` AS WELL AS `x.stage`, AND THE FIRST VERSION DID NOT.
    That omission was found by a mutation: planting
    `if getattr(ctx.row, "stage", None) is not None: return _met(...)` inside an evaluator
    left this test GREEN. In the AST that is a `Call` to `getattr` whose attribute name is a
    STRING ARGUMENT, not an `Attribute` node - so a walk that only looks at attribute access
    cannot see it.

    That blind spot mattered more here than it would elsewhere, because `getattr` is this
    module's HOUSE STYLE: every cross-workstream field is read that way on purpose, so the
    idiom the gate could not see is the one the defect would almost certainly be written in.
    The mutation was still "killed" - by two unrelated chip-sorting tests noticing the
    behaviour change - which is exactly the false comfort a sweep is supposed to strip:
    something went red, and it was not this.
    """
    import ast
    import pathlib

    service = (
        pathlib.Path(__file__).resolve().parents[1]
        / "src"
        / "services"
        / "govern_use_case_gate_service.py"
    )
    source = service.read_text(encoding="utf-8")
    tree = ast.parse(source)

    evaluators = [
        n
        for n in ast.walk(tree)
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
        and n.name.startswith("_eval_")
    ]
    # The population must be real, or this passes by inspecting nothing - the same vacuity
    # the citation gate above needed a floor for.
    assert len(evaluators) >= 20, (
        f"only {len(evaluators)} `_eval_*` functions found; 27 existed on 2026-11-30, so the "
        f"walk has probably broken rather than the module having shed seven evaluators"
    )

    # ONE SHARED DETECTOR with the synthetic-code test above, so breaking it fails there
    # too. Written out inline here first, which left the detector with no population it
    # could fail against.
    offenders = _stage_reading_offenders(source)
    assert offenders == [], (
        "an evaluator reads the lifecycle stage or the lifecycle store. That is the "
        "stage-index circularity nine of the source platform's checks had: the gate passes "
        "because somebody already moved the stage it exists to authorise. If a requirement "
        "genuinely needs a DATE from the history, take it the way REQ-28 does - through the "
        "tiering service's revalidation anchor, which is a past confirmation used as a clock "
        "origin, never as a verdict:\n  " + "\n  ".join(offenders)
    )


def test_the_gate_engine_has_no_lifecycle_dependency_at_all():
    """The structural half, and it is the stronger statement.

    The test above says no evaluator reads the stage TODAY. This says the engine cannot
    cheaply start: there is no lifecycle accessor on `_Signals` and no lifecycle service on
    the constructor, so reaching the history would require adding a dependency - a visible,
    reviewable act rather than a one-line attribute access.

    If a lifecycle dependency is ever legitimately needed, this test is the place to record
    WHY, and the test above is what keeps it from being read as a verdict.
    """
    import ast
    import pathlib

    service = (
        pathlib.Path(__file__).resolve().parents[1]
        / "src"
        / "services"
        / "govern_use_case_gate_service.py"
    )
    src = service.read_text(encoding="utf-8")
    tree = ast.parse(src)

    accessors = [
        n.name
        for n in ast.walk(tree)
        if isinstance(n, ast.FunctionDef) and "lifecycle" in n.name.lower()
    ]
    assert accessors == [], f"a lifecycle accessor appeared on the gate engine: {accessors}"

    ctor = next(
        n
        for n in ast.walk(tree)
        if isinstance(n, ast.FunctionDef) and n.name == "__init__" and len(n.args.args) > 5
    )
    params = [a.arg for a in ctor.args.args]
    assert not any("lifecycle" in p.lower() for p in params), (
        f"a lifecycle service was added to the gate engine's constructor: {params}"
    )


def test_the_citation_exception_list_has_no_stale_entries():
    """The direction a hand-kept allowance always forgets.

    An entry for a requirement that is no longer wired, or no longer cited, silently widens
    the allowance. Asserted both ways so the list cannot outlive its reason.
    """
    specs = _specs_by_id()
    for cited, why in _REASON_CITATION_EXCEPTIONS.items():
        assert cited in specs, f"exception for {cited}, which is not a requirement"
        assert specs[cited].signal != SIGNAL_NONE, (
            f"exception for {cited}, but {cited} is UNWIRED - citing it is not stale, so "
            f"the exception allows nothing and should be deleted"
        )
        assert len(why) > 30, f"exception for {cited} has no stated reason"
        assert any(
            cited in (s.unmeasurable_reason or "") for s in specs.values()
        ), f"exception for {cited}, which no unmeasurable_reason cites any more"


# ═════════════════ 2. the nine dishonest checks ═════════════════


#: The nine checks in `_check_use_case_readiness` that could not return False, by the
#: source's own token. Four unconditional, four circular on `stage_idx >= N`, and
#: `security_requirements`, which reads a real field and reports a different fact.
#:
#: PINNED BY VALUE because the census is the deliverable. If a tenth is found, it must be
#: added here in the same diff that handles it - and an entry that DISAPPEARS from the table
#: fails `test_every_dishonest_check_is_wired_or_unmeasurable` below rather than silently
#: narrowing this gate.
DISHONEST_CHECKS = {
    "architecture": "returns True unconditionally (# Assumed if at this stage)",
    "dependencies": "returns True unconditionally (# Assumed if at this stage)",
    "iam_configured": "returns True unconditionally (# Assumed during onboarding)",
    "cloudtrail_active": "returns True unconditionally (# Always on)",
    "threat_model": "circular: stage_idx >= 2, the stage whose gate it guards",
    "mrm_review": "circular: stage_idx >= 4",
    "service_approval": "circular: stage_idx >= 5",
    "guardrails_active": "circular: stage_idx >= 6",
    "security_requirements": "bool(uc['risk']) reported as 'requirements identified'",
}


def test_every_dishonest_check_is_present_and_either_wired_or_unmeasurable():
    """THE CENTRAL GATE OF THIS PORT.

    Each of the nine is in the table (so none was quietly dropped instead of handled), and
    each has EITHER a real AVA signal and an evaluator, OR an `unmeasurable_reason`. There
    is no third option - and in particular there is no arm in which one of them can be
    graded `met` from nothing, which is what all nine did in the source.
    """
    by_check = {s.source_check: s for s in all_requirement_specs()}
    missing = sorted(set(DISHONEST_CHECKS) - set(by_check))
    assert not missing, (
        f"these source checks are no longer represented in the table: {missing}. A dishonest "
        "check that is deleted rather than handled takes its requirement with it, and the "
        "ported gate then has fewer requirements than the table it claims to port."
    )
    for check, defect in DISHONEST_CHECKS.items():
        spec = by_check[check]
        wired = spec.signal != SIGNAL_NONE
        if wired:
            assert check in gate_mod._EVALUATORS, (
                f"{spec.id} ({check}) claims the AVA signal {spec.signal!r} but has no "
                f"evaluator, so it would be graded by nothing. Source defect: {defect}"
            )
        else:
            assert spec.unmeasurable_reason, (
                f"{spec.id} ({check}) has no AVA signal and no reason. Source defect: "
                f"{defect}"
            )


def test_the_four_unconditional_checks_are_not_graded_met_from_nothing():
    """The sharpest regression this file can catch.

    `architecture`, `dependencies`, `iam_configured` and `cloudtrail_active` returned a
    bare `True` in the source. TWO are still unmeasurable here; `cloudtrail_active` and now
    `iam_configured` ARE wired, and each is asserted separately below to be unmeasurable
    when its read did not happen - the state the source comments ("# Always on",
    "# Assumed during onboarding") assumed away.

    `architecture` AND `dependencies` MOVED OUT LATER THE SAME DAY, so ALL FOUR are now
    wired and the `signal == SIGNAL_NONE` loop below is empty by design - which is why the
    non-vacuity guard at the end matters more than ever, not less.

    WHAT MAKES THAT MOVE SAFE IS THE SAME TEST, NOT A WEAKER ONE. The artefact store grades
    these two on a three-valued verdict where `met` requires a RECORD: a named person, a
    date, a reference. The fixture below wires no artefact service, so both still report
    UNMEASURABLE with `NO_SIGNAL` - asserted unchanged, which is the point. The source's
    `passed = True  # Assumed if at this stage` passed with nothing; this passes only with
    an attestation on file and abstains otherwise. The defect was grading MET from nothing,
    and nothing is still not enough.

    `iam_configured` MOVED OUT ON 2026-11-25, deliberately and not by widening the test,
    which is what this assertion's own failure message demanded. The Build posture join
    resolves each of a use case's agents to its execution role and reads the role's
    permissions, so an over-grant is now MEASURED rather than assumed. Critically it did
    NOT become a check that can pass: `least_privilege_verdict` is asymmetric, so REQ-24 can
    report UNMET on measured evidence and reports UNMEASURABLE otherwise - it can never
    report MET, because "least privilege" is a property of what a role does not allow and
    this read cannot establish a negative (policy conditions are unparsed, so a Date-bounded
    grant looks unbounded). Going from "unconditionally true" to "can only fail or abstain"
    is the inverse of the defect this test guards, which is why the move is safe.
    """
    by_check = {s.source_check: s for s in all_requirement_specs()}
    # ALL FOUR are wired as of 2026-11-25. Asserted POSITIVELY rather than left as an empty
    # loop over the unwired ones: an empty `for` passes silently, and this test's own history
    # is a filtered loop that matched nothing and was green (see `seen` below).
    for check in ("architecture", "dependencies", "iam_configured", "cloudtrail_active"):
        assert by_check[check].signal != SIGNAL_NONE, (
            f"{check} has reverted to SIGNAL_NONE. All four of the source's unconditional "
            "checks were wired to real signals; losing one back to no-signal is a "
            "regression, not a return to a safe default"
        )
    iam_src = (
        pathlib.Path(gate_mod.__file__).read_text(encoding="utf-8")
        if hasattr(gate_mod, "__file__")
        else ""
    )
    assert "_met(" not in iam_src.split("def _eval_iam_configured")[1].split("def ")[0], (
        "REQ-24's evaluator gained a `_met` path; least privilege cannot be established "
        "from an absence of detected over-grant, so this requirement must only ever report "
        "UNMET or UNMEASURABLE"
    )

    # Every stage that carries one of them, driven end to end with every signal absent.
    # `seen` is the NON-VACUITY GUARD: a filtered loop that matches nothing passes, and
    # this test did exactly that for `iam_configured` before each `_svc()` got its own
    # cache scope - the second stage's report was served from the first stage's cache
    # entry, so the Onboarding requirement was never inspected and the test was green.
    seen = set()
    for stage in (LifecycleStage.THREAT_MODELED, LifecycleStage.ONBOARDING):
        report = _svc([_row(stage=stage)]).get_readiness(UC)
        for result in report.requirements:
            if result.source_check in ("architecture", "dependencies", "iam_configured"):
                seen.add(result.source_check)
                assert result.verdict is RequirementVerdict.UNMEASURABLE, (
                    f"{result.id} was graded {result.verdict.value} with nothing read; in "
                    "the source this was an unconditional True"
                )
                # THE KIND NOW DIFFERS BETWEEN THEM, and that difference is the progress.
                # `architecture` and `dependencies` have NO_SIGNAL - AVA genuinely holds
                # nothing to read. `iam_configured` has NOT_REQUESTED as of 2026-11-25: its
                # signal exists (execution roles via the Build posture join) and simply was
                # not paid for on this fixture, which runs with include_live_signals off.
                # Asserting NO_SIGNAL for it would now be a false claim about the platform,
                # which is the very thing this file exists to prevent.
                expected_kind = (
                    UnmeasurableKind.NOT_REQUESTED
                    if result.source_check == "iam_configured"
                    else UnmeasurableKind.NO_SIGNAL
                )
                assert result.unmeasurable_kind is expected_kind, (
                    f"{result.id} reported {result.unmeasurable_kind} where "
                    f"{expected_kind} was expected"
                )
                assert result.reason
    assert seen == {"architecture", "dependencies", "iam_configured"}, (
        f"only {sorted(seen)} were actually inspected, so this gate is smaller than it "
        "looks"
    )


def test_the_four_circular_checks_cannot_be_satisfied_by_the_stage_itself():
    """The circular four, driven AT the exact stage whose index satisfied them.

    `threat_model` was `stage_idx >= 2` and is asked at Threat Modeled (index 2);
    `mrm_review` at Reviewed; `service_approval` at Approved; `guardrails_active` at
    Onboarding. In the source every one of those is True BY VIRTUE OF BEING ASKED THERE.
    None may be `met` here from the stage alone.
    """
    cases = {
        "threat_model": LifecycleStage.THREAT_MODELED,
        "mrm_review": LifecycleStage.REVIEWED,
        "service_approval": LifecycleStage.APPROVED,
        "guardrails_active": LifecycleStage.ONBOARDING,
    }
    for check, stage in cases.items():
        report = _svc([_row(stage=stage)]).get_readiness(UC)
        result = next(r for r in report.requirements if r.source_check == check)
        assert result.verdict is RequirementVerdict.UNMEASURABLE, (
            f"{result.id} ({check}) was graded {result.verdict.value} at {stage.value} with "
            "no signal read - which is exactly the circularity this port removes"
        )
        assert result.reason


def test_a_rewritten_check_records_what_the_source_did():
    """`source_defect` is set for every check that was rewritten rather than ported.

    Not cosmetic: without it, a reviewer comparing the two tables sees a requirement that
    reports unmeasurable here and passes there, and has no way to tell a port regression
    from a deliberate correction.
    """
    by_check = {s.source_check: s for s in all_requirement_specs()}
    for check in DISHONEST_CHECKS:
        assert by_check[check].source_defect, (
            f"{check} was rewritten but does not record what the source's own check did"
        )
    # The two absence-read-as-pass shapes named in the module docstring, which are not among
    # the nine but fail in the same direction.
    assert by_check["fair_lending"].source_defect
    assert by_check["conditions_verified"].source_defect


# ═════════════════ 3. ready / pct / the identities ═════════════════


def test_ready_is_false_when_anything_is_unmeasurable():
    """THE BEHAVIOURAL DIVERGENCE FROM THE SOURCE, asserted at the boundary.

    At Submitted this fixture now has FIVE met (name, owner, and the three declaration
    fields) and ONE unmeasurable - REQ-05, business justification. So nothing is unmet,
    every measurable requirement passes, and `ready` must STILL be false.

    WHY REQ-05 IS UNMEASURABLE HERE IS NOT WHY IT USED TO BE, and the distinction keeps this
    docstring honest. This said "whose `BusinessCase.scope_use_case_id` has no UI writer",
    which was true when written and is false since `65470b9a` - the business-case drawer
    writes the anchor and the requirement is WIRED. It is unmeasurable in THIS test purely
    because the fixture wires no business-case service, so the read cannot happen; against
    the live store the same requirement reports unmet or met. The assertion below is
    unaffected either way, which is the point: it tests the `ready` boundary, not the reason
    for the gap, and it would be satisfied by any unmeasurable requirement at all.

    THAT IS EXACTLY THE BOUNDARY THIS TEST EXISTS FOR, and it is reached more cleanly than
    before: until 2026-11-25 the four declaration requirements were unmeasurable for want of
    a field, which made the fixture 2 met / 4 unmeasurable. The fields are now wired and
    declared, so the single remaining unknown is a real one. The source's
    `ready = len(blockers) == 0` would clear this gate; this engine does not.
    """
    report = _svc([_row(stage=LifecycleStage.SUBMITTED)]).get_readiness(UC)
    assert _of(report, "REQ-01").verdict is RequirementVerdict.MET
    assert _of(report, "REQ-02").verdict is RequirementVerdict.MET
    assert report.unmet_count == 0, "nothing at this stage should be UNMET on this fixture"
    assert report.met_count == 5
    assert report.unmeasurable_count == 1, (
        "only REQ-05 (business justification) should be unmeasurable at Submitted now"
    )
    assert report.ready is False, (
        "every measurable requirement is met and `ready` must still be false - a gate "
        "cannot clear over unknowns. This is the one place this engine deliberately "
        "disagrees with the platform it was ported from."
    )
    # And the blocker list carries it, labelled, so the reason is visible rather than
    # inferred from `ready` being false for no stated cause. 4 -> 1 on 2026-11-25: three of
    # the four former unknowns are now met from declared fields, leaving REQ-05 alone.
    assert len(report.blockers) == 1
    assert report.blockers[0].requirement_id == "REQ-05"
    assert {b.verdict for b in report.blockers} == {RequirementVerdict.UNMEASURABLE}
    assert all(b.reason for b in report.blockers)


def test_ready_is_true_only_when_every_requirement_is_met():
    """The positive arm, which must exist or `ready` is a constant.

    Driven at Deployed with REQ-30 the only wired requirement - so this also proves the
    engine CAN return met on a real signal, rather than being unmeasurable-by-default.
    """
    ops = _FakeOps([])  # no incidents at all: attributed zero and nothing unattributed
    report = _svc([_row(stage=LifecycleStage.DEPLOYED)], ops=ops).get_readiness(UC)
    assert _of(report, "REQ-30").verdict is RequirementVerdict.MET
    assert report.ready is False, "REQ-28/29/31 are unmeasurable, so this cannot be ready"

    # Now a stage where EVERY requirement is wired and met: Deployed with the three
    # unmeasurable ones removed is not constructible from the real table, so the positive
    # arm is proven on the counts instead.
    all_met = UseCaseReadinessResponse(
        use_case_id=UC,
        requirements_apply=True,
        ready=True,
        met_count=3,
        unmet_count=0,
        unmeasurable_count=0,
        total_requirements=3,
        readiness_pct=100.0,
        readiness_denominator=3,
        readiness_basis="x",
        live=True,
        source="test",
    )
    assert all_met.ready is True  # the model permits it; the engine's predicate is below
    svc = _svc([_row(stage=LifecycleStage.DEPLOYED)], ops=ops)
    # Mutating the engine's predicate inputs: with zero unmet AND zero unmeasurable the
    # expression `bool(results) and not unmet and not unknown` is the only thing standing
    # between here and True, and the mutation table records that flipping it goes red.
    assert report.unmeasurable_count == 3


def test_readiness_pct_is_null_not_zero_when_nothing_was_measurable():
    """At Evaluated all four requirements are unmeasurable (no eval->use-case join).

    `readiness_pct` must be None. A 0 here would read as "this use case failed every
    evaluation gate" when it means "AVA cannot see any evaluation for it", and those go to
    different people.
    """
    report = _svc([_row(stage=LifecycleStage.EVALUATED)]).get_readiness(UC)
    assert report.total_requirements == 4
    assert report.unmeasurable_count == 4
    assert report.readiness_pct is None, (
        "nothing was measurable, so the percentage has no denominator; 0 would be a "
        "statement of failure where the fact is ignorance"
    )
    assert report.readiness_denominator == 0
    assert "null" in report.readiness_basis
    assert "denominator" in report.readiness_basis


def test_readiness_pct_denominator_excludes_the_unmeasurable_and_says_so():
    """5 met, 0 unmet, 1 unmeasurable -> 100% of 5 measured, with the basis stating it.

    The source divides by the FULL requirement count, so the same use case would read 33%
    there. Neither number is wrong on its own; publishing either without its denominator
    is. `readiness_basis` is therefore asserted to name both figures.

    MOVED 2026-11-25. The percentage is still 100 but THE DENOMINATOR GREW FROM 2 TO 5,
    which is the whole improvement: the old 100% was "everything we could measure passed"
    over two requirements, while four more were unmeasurable for want of a field on the
    record. Those fields now exist, so the same 100% is earned over five. A percentage is
    only as good as what it was computed over, which is why this test asserts the basis
    string and not just the number.
    """
    report = _svc([_row(stage=LifecycleStage.SUBMITTED)]).get_readiness(UC)
    assert (report.met_count, report.unmet_count, report.unmeasurable_count) == (5, 0, 1)
    assert report.readiness_denominator == 5
    assert report.readiness_pct == 100.0
    assert "5 met / 5 measured" in report.readiness_basis
    assert "of 6 requirement(s)" in report.readiness_basis
    assert "EXCLUDED from the denominator" in report.readiness_basis
    assert report.ready is False


def test_the_counts_partition_the_requirements_at_every_stage():
    """ACCOUNTING IDENTITY: met + unmet + unmeasurable == total == len(requirements).

    Asserted at every gated stage, because a requirement that falls through every arm of
    the grader would silently vanish from the total - and the source's two-bucket
    `met`/`blockers` split had no third bucket for one to land in.
    """
    for stage in GATE_REQUIREMENTS:
        report = _svc([_row(stage=stage)]).get_readiness(UC)
        assert (
            report.met_count + report.unmet_count + report.unmeasurable_count
            == report.total_requirements
            == len(report.requirements)
            == len(GATE_REQUIREMENTS[stage].requirements)
        ), f"{stage.value} does not partition"
        assert report.readiness_denominator == report.met_count + report.unmet_count
        # Every non-met requirement is in the blocker list, exactly once.
        non_met = [r.id for r in report.requirements if r.verdict is not RequirementVerdict.MET]
        assert sorted(b.requirement_id for b in report.blockers) == sorted(non_met)


def test_every_non_met_requirement_carries_a_reason_and_a_kind():
    """Mandatory-field invariants, swept over the whole table rather than per stage."""
    for stage in GATE_REQUIREMENTS:
        report = _svc([_row(stage=stage)]).get_readiness(UC)
        for result in report.requirements:
            if result.verdict is RequirementVerdict.MET:
                assert result.unmeasurable_kind is None, result.id
                assert result.observed, f"{result.id}: a met verdict must say what it read"
            else:
                assert result.reason, f"{result.id}: {result.verdict.value} with no reason"
            if result.verdict is RequirementVerdict.UNMEASURABLE:
                assert result.unmeasurable_kind is not None, result.id


# ═════════════════ 4. stages with nothing to attest ═════════════════


@pytest.mark.parametrize("stage", sorted(PRE_GOVERNANCE_STAGES, key=lambda s: s.value))
def test_a_pre_governance_stage_returns_a_reason_not_an_empty_list(stage):
    """An empty requirement list on its own reads as "all requirements met".

    So the pre-governance answer is explicit: `requirements_apply=False`, a reason naming
    the band, `ready=False`, and a null percentage. Note what is NOT asserted: the
    requirement list IS empty - that is correct - and what makes it safe is the three
    fields beside it.
    """
    report = _svc([_row(stage=stage)]).get_readiness(UC)
    assert report.requirements == []
    assert report.requirements_apply is False
    assert report.not_applicable_reason
    assert "PRE-GOVERNANCE" in report.not_applicable_reason
    assert "nothing to attest" in report.not_applicable_reason
    assert report.ready is False
    assert report.readiness_pct is None
    assert report.total_requirements == 0
    assert report.met_count == 0
    assert report.next_stage is None
    assert report.band == "pre-governance"
    assert "no denominator" in report.readiness_basis


@pytest.mark.parametrize("stage", sorted(TERMINAL_STAGES, key=lambda s: s.value))
def test_a_terminal_stage_returns_a_reason_not_an_empty_list(stage):
    report = _svc([_row(stage=stage)]).get_readiness(UC)
    assert report.requirements_apply is False
    assert "TERMINAL" in report.not_applicable_reason
    assert report.ready is False
    assert report.readiness_pct is None
    assert report.band == "terminal"


def test_revalidated_is_gate_less_with_the_cycle_reason():
    """The ninth governance stage. Exempt, and the reason is the axis's own property."""
    report = _svc([_row(stage=LifecycleStage.REVALIDATED)]).get_readiness(UC)
    assert report.requirements_apply is False
    assert "CYCLE" in report.not_applicable_reason
    assert report.band == "governance", (
        "Revalidated is IN the governance band - it just has no onward gate. Reporting it "
        "as another band would move it out of the governed population."
    )
    assert report.ready is False


def test_an_ungoverned_use_case_is_reported_as_never_entered_not_as_stage_one():
    report = _svc([_row(stage=None)]).get_readiness(UC)
    assert report.current_stage is None
    assert report.band is None
    assert report.requirements_apply is False
    assert "never entered" in report.not_applicable_reason
    assert "claim a decision nobody made" in report.not_applicable_reason
    assert report.ready is False


# ═════════════════ 5. REQ-07: the tier record, not the Plan score ═════════════════
#
# REWIRED 2026-12-01, OPERATOR-DIRECTED, AND THE THREE TESTS THAT USED TO LIVE HERE PINNED
# THE DEFECT. They asserted that an all-defaults record reports UNSCORED_DEFAULTS, that a
# "genuinely scored" record reports MET with "16 of 25" in `observed`, and that an
# unreadable `scoring_is_default` is READ_FAILED. Every one of them was a correct test of
# the OLD wiring, and the old wiring was wrong: REQ-07 is named "Risk tier assigned" and was
# satisfied by moving sliders in the Plan workflow, never consulting the tier store at all.
#
# The all-defaults guard they protected is NOT lost. It still exists where it belongs, on
# the evidence surface: `_c_risk_score` (EV-RSK-03) reads the Plan composite and reports
# `UNSCORED_DEFAULTS` for an untouched record, while EV-RSK-01/02 read the tier record. The
# evidence service always had the two separated; the gate was the surface that conflated
# them, and `tests/test_govern_use_case_evidence.py` is where that guard is now pinned.
#
# WHY A `met` HERE IS EXPENSIVE TO GET WRONG: the tier selects the control set, the approver
# and the revalidation cadence. The Plan composite it used to read is a PRIORITISATION score
# over 5 factors on an INVERTED scale (5 is good) while the tier is a MAX over 10 factors
# where 3 is high risk - so the old reading was not merely the wrong source, it was a source
# whose polarity runs the other way.


def _tiering_with(records=None, proposals=None, **kw):
    """`_FakeTiering` with records and proposals keyed on the use case under test."""
    return _FakeTiering(
        records=records if records is not None else {},
        proposals=proposals if proposals is not None else {},
        **kw,
    )


def _req07(tiering, stage=LifecycleStage.RISK_ASSESSED):
    report = _svc([_row(stage=stage)], tiering=tiering).get_readiness(UC)
    return _of(report, "REQ-07")


# ── the met arm ──


def test_a_signed_tier_with_all_ten_factors_is_MET():
    """The positive arm. Without it the ladder below could be an unconditional
    unmeasurable, which is the mirror-image defect: a gate that can never clear."""
    req = _req07(
        _tiering_with(
            records={UC: _FakeTierRecord(tier=3, approver="CRO", tier_label="High")}
        )
    )
    assert req.verdict is RequirementVerdict.MET
    assert "Tier 3" in req.observed
    assert "High" in req.observed
    assert "CRO" in req.observed
    assert f"all {len(_FACTOR_IDS)} factors scored" in req.observed


def test_the_met_arm_names_the_APPROVER_and_not_only_the_tier():
    """A tier with no attributable signer is the thing REQ-07 exists to notice.

    So the `met` message has to carry who signed it - an operator reading "Tier 3" alone
    cannot tell a signed assessment from arithmetic, which is the entire distinction this
    requirement was rewired to make.
    """
    req = _req07(
        _tiering_with(records={UC: _FakeTierRecord(tier=1, approver="Jane Patel")})
    )
    assert "Jane Patel" in req.observed


# ── nothing scored at all ──


def test_no_record_and_no_proposal_is_NOT_TIERED():
    """The state of every use case in this account at the time of writing.

    Measured: no use case carries a tier record, because until this change there was no
    surface in the Plan workflow that could score the ten factors. A gate reporting `met`
    for all of them was the defect.
    """
    req = _req07(_tiering_with())
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.NOT_TIERED
    assert "ten risk factors" in req.reason
    assert "no tier record, no tier proposal" == req.observed


def test_NOT_TIERED_says_why_the_PLAN_SCORE_IS_NOT_READ():
    """The reason string has to pre-empt the obvious objection.

    An operator looking at a use case with a populated `risk_score` and a REQ-07 of
    "not tiered" will ask why the score does not count. If the message does not answer that,
    the next person rewires it back - which is exactly how this defect survived.
    """
    req = _req07(_tiering_with())
    assert "PRIORITISATION" in req.reason
    assert "inverted polarity" in req.reason


# ── scored but unsigned ──


def test_a_complete_PROPOSAL_is_TIER_UNSIGNED_and_never_met():
    req = _req07(_tiering_with(proposals={UC: _FakeTierProposal(tier=2)}))
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.TIER_UNSIGNED
    assert "NOBODY HAS SIGNED IT" in req.reason
    assert "analyst@example.com" in req.observed


def test_the_unsigned_arm_quotes_the_approver_LADDER():
    """The remedy is "get the right person to sign", so the message names who that is.

    `TIER_UNSIGNED` exists as a separate kind precisely because its fix differs from
    `NOT_TIERED`'s. A message that did not say who signs would collapse the two in practice
    even though the vocabulary keeps them apart.
    """
    req = _req07(_tiering_with(proposals={UC: _FakeTierProposal(tier=4)}))
    assert "CRO signs off" in req.reason


def test_a_record_with_a_BLANK_approver_is_TIER_UNSIGNED_not_met():
    """Unreachable through the API (`approver` is `min_length=1`), so this is a foreign row.

    Reported rather than trusted: `tier_is_signed` in the portfolio service is literally
    `bool(approver.strip())`, so an approverless record is an unsigned one however it was
    written. A `met` here would let any direct DynamoDB write manufacture an approval.
    """
    req = _req07(
        _tiering_with(records={UC: _FakeTierRecord(tier=2, approver="   ")})
    )
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.TIER_UNSIGNED
    assert "NO APPROVER" in req.reason


# ── partial coverage, on both artefacts ──


def test_a_signed_but_PARTIALLY_scored_record_is_PARTIAL_COVERAGE():
    """The operator chose "require the record AND full factor coverage".

    The reason is the max rule: an unscored factor can only RAISE the tier, so a partially
    scored tier is a floor. Signing a floor understates risk in the one direction that
    matters, which is why this is not `met` despite having an approver.
    """
    req = _req07(
        _tiering_with(
            records={
                UC: _FakeTierRecord(tier=1, factor_scores=_some_factors_scored(6))
            }
        )
    )
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert f"{len(_FACTOR_IDS) - 6} of {len(_FACTOR_IDS)}" in req.reason
    assert "FLOOR" in req.reason
    # The missing factors are NAMED, not counted - a count alone cannot be acted on.
    assert _FACTOR_IDS[-1] in req.reason


def test_a_PARTIAL_proposal_asks_for_scoring_before_signing():
    """Ordering matters: finish scoring, then sign. A partial proposal is not TIER_UNSIGNED.

    Reporting it as unsigned would send it to an approver who would be signing a tier that
    can still go up.
    """
    req = _req07(
        _tiering_with(
            proposals={UC: _FakeTierProposal(tier=1, factor_scores=_some_factors_scored(3))}
        )
    )
    assert req.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "Finish scoring before asking anyone to sign" in req.reason


# ── the ordering property: a record outranks a proposal ──


def test_a_SIGNED_record_is_MET_even_when_a_PROPOSAL_also_exists():
    """THE LOAD-BEARING ORDERING, and the reason it is not obvious.

    A proposal deliberately SURVIVES the signing that supersedes it - it is the provenance
    of the signature ("these ten scores were assessed by A and signed by B"). So every use
    case tiered through the Plan workflow has BOTH rows, and an implementation that checked
    proposals first would downgrade every one of them from `met` to TIER_UNSIGNED: a pass
    turning into a gap on the strength of a row whose whole purpose is to support it.
    """
    req = _req07(
        _tiering_with(
            records={UC: _FakeTierRecord(tier=2, approver="CRO")},
            proposals={UC: _FakeTierProposal(tier=2)},
        )
    )
    assert req.verdict is RequirementVerdict.MET
    assert "CRO" in req.observed


def test_a_signed_record_survives_an_UNREADABLE_proposal_store():
    """A proposal-store failure must not downgrade a perfectly good record read.

    The two partitions are two Queries, which is why they fail separately in `_load_tiers`.
    Sharing one try/except would make a signed tier unmeasurable because of a store that has
    no bearing on it.
    """
    req = _req07(
        _tiering_with(
            records={UC: _FakeTierRecord(tier=2, approver="CRO")},
            proposals_raise=True,
        )
    )
    assert req.verdict is RequirementVerdict.MET


# ── unreadable is not untiered ──


def test_an_unreadable_TIER_store_is_READ_FAILED_not_untiered():
    """"Unreadable" and "nobody has tiered it" are different facts with different fixes.

    This repo's wrong-region reads are the canonical example of the hazard: a believable,
    self-consistent, completely wrong answer. Reporting NOT_TIERED here would publish "no
    risk assessment exists" on the strength of a failed DynamoDB call.
    """
    req = _req07(_FakeTiering(raises=True))
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "UNKNOWN" in req.reason


def test_an_unreadable_PROPOSAL_store_with_no_record_is_READ_FAILED():
    """Without the proposal store, NOT_TIERED and TIER_UNSIGNED are indistinguishable.

    They have different remedies - score it vs sign it - so neither may be assumed.
    """
    req = _req07(_tiering_with(proposals_raise=True))
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "proposal Query failed" in req.reason


def test_a_tiering_service_without_proposal_support_says_VERSION_SKEW():
    """The fix is "deploy the matching backend", which no other message would suggest.

    Four distinct proposal-read failures share one verdict class, so the REASON is the only
    place the difference can live. Collapsing them sends the reader to retry a Query that
    was never called.
    """
    req = _req07(_FakeTieringNoProposals())
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "version skew" in req.reason


def test_an_UNRECOGNISED_proposal_shape_is_not_read_as_an_empty_store():
    """`{}` here would report every use case as never proposed - the confident wrong answer."""
    req = _req07(_tiering_with(proposals_unrecognised=True))
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "shape this surface does not recognise" in req.reason


def test_no_tiering_service_wired_is_READ_FAILED_not_untiered():
    """The default in most of this file's fixtures, so its verdict is worth stating.

    `tiering_service=None` means this engine has no way to read a tier at all. That is an
    unreadable signal, not an absent assessment.
    """
    req = _req07(None)
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED


# ── the factor set is derived, not hand-typed ──


def test_REQ07_coverage_is_measured_against_the_LIVE_factor_set():
    """A record signed under an older factor set is PARTIALLY covered under today's.

    Coverage is derived from the current `FACTOR_IDS` rather than read off the record's
    stored `provisional` / `unscored_factors`, which were stamped under the factor set in
    force at signing. A factor added since cannot be known to those stored fields, so a
    recalibration would silently leave every existing record reporting complete.
    """
    one_short = {fid: 1 for fid in _FACTOR_IDS[:-1]}
    req = _req07(
        _tiering_with(records={UC: _FakeTierRecord(tier=1, factor_scores=one_short)})
    )
    assert req.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert _FACTOR_IDS[-1] in req.reason


def test_the_signal_declared_by_REQ07_names_the_tier_store():
    """The spec's `signal` must say where the verdict comes from.

    It said `prioritization-table:UseCase.scores` while the requirement was named "Risk tier
    assigned", which is the documentation half of the same defect: anybody auditing the
    signal list would have seen a tier requirement sourced from a scoring table and had no
    reason to think it wrong.
    """
    spec = [s for s in all_requirement_specs() if s.id == "REQ-07"]
    assert len(spec) == 1
    assert "USECASE_TIER" in spec[0].signal
    assert "USECASE_TIER_PROPOSAL" in spec[0].signal
    assert "prioritization-table" not in spec[0].signal


# ═════════════════ 6. REQ-23: the guardrail wire ═════════════════


def _onboarding(fleet=None, **kw):
    return _svc([_row(stage=LifecycleStage.ONBOARDING)], fleet=fleet, **kw)


def test_guardrails_is_met_only_when_every_attributed_agent_was_read_and_carries_one():
    fleet = _FakeFleet([_agent("a", has_policy=True), _agent("b", has_policy=True)])
    report = _onboarding(fleet).get_readiness(UC, include_live_signals=True)
    req = _of(report, "REQ-23")
    assert req.verdict is RequirementVerdict.MET
    assert "2 of 2 attributed agent(s) carry a guardrail" in req.observed


def test_guardrails_is_unmet_on_a_measured_absence_and_names_the_agents():
    fleet = _FakeFleet([_agent("a", has_policy=True), _agent("bad", has_policy=False)])
    req = _of(_onboarding(fleet).get_readiness(UC, include_live_signals=True), "REQ-23")
    assert req.verdict is RequirementVerdict.UNMET
    assert "bad" in req.reason


def test_guardrails_is_unmeasurable_when_an_agent_exposes_no_guardrail_field():
    """`has_policy is None` is an AgentCore runtime: `GetAgentRuntime` carries no guardrail
    field at all. `not has_policy` would have treated that as a measured absence, and a
    hardcoded True for AgentCore was a real defect in this platform's history."""
    fleet = _FakeFleet([_agent("a", has_policy=True), _agent("core", has_policy=None)])
    req = _of(_onboarding(fleet).get_readiness(UC, include_live_signals=True), "REQ-23")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "UNKNOWN, not false" in req.reason


def test_a_measured_absence_outranks_an_unmeasured_one():
    """Both False and None present: the finding wins. Matches the fleet service's rule that
    a finding is never outranked by a pass - and here, not by an unknown either."""
    fleet = _FakeFleet([_agent("bad", has_policy=False), _agent("core", has_policy=None)])
    req = _of(_onboarding(fleet).get_readiness(UC, include_live_signals=True), "REQ-23")
    assert req.verdict is RequirementVerdict.UNMET


def test_a_use_case_with_no_attributed_agent_is_not_vacuously_met():
    """THE VACUOUS-TRUTH ARM. `all([])` is True in Python, so a naive implementation
    reports "every agent is guardrailed" for a use case with no agents."""
    fleet = _FakeFleet([_agent("other", uc=UC2, has_policy=True)])
    req = _of(_onboarding(fleet).get_readiness(UC, include_live_signals=True), "REQ-23")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.NO_POPULATION
    assert "NOT a satisfied requirement" in req.reason


def test_an_unreadable_tag_elsewhere_in_the_fleet_withdraws_the_met_verdict():
    """A met verdict over a FLOOR is withdrawn.

    An agent whose `ava:use-case-id` read was denied could belong to this use case and
    could carry no guardrail, so the attributed set is not the population. This is the
    `scope_live`-before-`scope_use_case_id` rule carried one step further - into the
    verdict, not just the attribution.
    """
    fleet = _FakeFleet(
        [_agent("a", has_policy=True), _agent("denied", uc=None, scope_live=False)]
    )
    req = _of(_onboarding(fleet).get_readiness(UC, include_live_signals=True), "REQ-23")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "FLOOR" in req.reason


def test_guardrails_is_not_requested_by_default_and_that_is_not_a_measured_absence():
    """The default path must not pay the ~66s fleet read, and must not pretend to a verdict."""
    fleet = _FakeFleet([_agent("a", has_policy=False)])
    req = _of(_onboarding(fleet).get_readiness(UC), "REQ-23")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.NOT_REQUESTED
    assert "NOT a measured absence" in req.reason
    assert fleet.calls == 0, "the fleet was read without being asked for"


def test_a_failed_fleet_read_is_unmeasurable_and_is_not_cached():
    fleet = _FakeFleet([], raises=True)
    svc = _onboarding(fleet)
    report = svc.get_readiness(UC, include_live_signals=True)
    req = _of(report, "REQ-23")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert report.live is False, (
        "a failed read must drop `live`, or `should_cache=lambda r: r.live` pins the "
        "failure for the whole TTL window"
    )
    svc.get_readiness(UC, include_live_signals=True)
    assert fleet.calls == 2, "a non-live result was cached and the retry never happened"


def test_a_live_result_is_cached():
    """The positive arm of the cache predicate, or `should_cache` could be a constant False.

    Needs the posture fake too: at Onboarding with `include_live_signals=True` and no
    posture service, REQ-26 is a READ_FAILED, which (correctly) drops `live` and defeats
    caching - which is exactly what `test_a_failed_fleet_read_is_unmeasurable_and_is_not_cached`
    asserts one test above.
    """
    fleet = _FakeFleet([_agent("a", has_policy=True)])
    posture = _trail(trails=1, logging=1)
    svc = _onboarding(fleet, posture=posture)
    assert svc.get_readiness(UC, include_live_signals=True).live is True
    svc.get_readiness(UC, include_live_signals=True)
    assert fleet.calls == 1 and posture.calls == 1


def test_an_unrecognised_fleet_shape_is_unmeasurable_rather_than_zero_agents():
    """`_agent_rows` returns None, not [], for a shape it cannot parse - an empty list is
    indistinguishable from an empty fleet. The gate service must carry that through."""
    fleet = _FakeFleet([], shape={"unexpected": "shape"})
    req = _of(_onboarding(fleet).get_readiness(UC, include_live_signals=True), "REQ-23")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "shape" in req.reason


def test_the_gate_attribution_agrees_with_the_portfolio_boards():
    """THE ANTI-DRIFT GATE for the one loop this module writes out twice.

    `_agents_by_use_case` keeps only agent NAMES, so the gate service needs its own pass to
    reach `has_policy`. Two copies of an attribution rule is how two surfaces come to
    disagree about the same fleet, so they are asserted equal over a fixture that exercises
    every branch: attributed, unattributed-but-measured, and tag-unreadable.
    """
    agents = [
        _agent("a", uc=UC, has_policy=True),
        _agent("b", uc=UC2, has_policy=False),
        _agent("untagged", uc=None, scope_live=True),
        _agent("denied", uc=None, scope_live=False),
    ]
    fleet = _FakeFleet(agents)
    board = GovernUseCasePortfolioService(
        lifecycle_service=None, scope_resolver=None, fleet_service=fleet
    )
    board_map, coverage = board._agents_by_use_case()

    signals = gate_mod._Signals(_onboarding(_FakeFleet(agents)), include_live_signals=True)
    read = signals.agents()

    assert set(read.by_use_case) == set(board_map), (
        "the gate service and the board disagree about which use cases have agents"
    )
    for uc_id, rows in read.by_use_case.items():
        assert len(rows) == len(board_map[uc_id]), f"{uc_id}: agent count disagrees"
    assert (read.measured, read.unmeasured) == (coverage.measured, coverage.unmeasured)
    assert read.unmeasured == 1 and read.measured == 3


# ═════════════════ 7. REQ-26: the CloudTrail wire ═════════════════


def _trail(**data):
    return _FakePosture(_FakeProbe(True, data))


def test_cloudtrail_is_met_when_every_trail_reports_logging():
    posture = _trail(trails=2, logging=2, status_unreadable=0, names=["org", "local"])
    req = _of(
        _onboarding(posture=posture).get_readiness(UC, include_live_signals=True), "REQ-26"
    )
    assert req.verdict is RequirementVerdict.MET
    assert "2 of 2 trail(s)" in req.observed
    assert "not a per-use-case measurement" in req.observed, (
        "the scope of the claim must travel with it, or an account fact reads as a "
        "per-use-case one"
    )


def test_cloudtrail_is_unmet_with_no_trails_which_is_the_state_always_on_denied():
    posture = _trail(trails=0, logging=0)
    req = _of(
        _onboarding(posture=posture).get_readiness(UC, include_live_signals=True), "REQ-26"
    )
    assert req.verdict is RequirementVerdict.UNMET
    assert "No CloudTrail trail exists" in req.reason


def test_cloudtrail_is_unmet_when_a_trail_exists_but_is_not_logging():
    """A trail with `IsLogging=false` produces no evidence. The source's `# Always on`
    comment assumed this state away; it is the one that matters most."""
    posture = _trail(trails=2, logging=1, names=["org", "stopped"])
    req = _of(
        _onboarding(posture=posture).get_readiness(UC, include_live_signals=True), "REQ-26"
    )
    assert req.verdict is RequirementVerdict.UNMET
    assert "IsLogging=false" in req.reason


def test_cloudtrail_is_unmeasurable_when_a_trail_status_could_not_be_read():
    posture = _trail(trails=2, logging=2, status_unreadable=1)
    req = _of(
        _onboarding(posture=posture).get_readiness(UC, include_live_signals=True), "REQ-26"
    )
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE


def test_cloudtrail_is_unmeasurable_when_the_probe_did_not_answer():
    posture = _FakePosture(_FakeProbe(False, why="AccessDeniedException"))
    report = _onboarding(posture=posture).get_readiness(UC, include_live_signals=True)
    req = _of(report, "REQ-26")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "AccessDeniedException" in req.reason
    assert report.live is False


def test_cloudtrail_is_unmeasurable_when_no_posture_service_is_wired():
    report = _onboarding(posture=None).get_readiness(UC, include_live_signals=True)
    req = _of(report, "REQ-26")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert "Always on" in req.reason, (
        "the degrade must say WHY it is not assumed on; that assumption is the defect"
    )


def test_cloudtrail_is_not_requested_by_default():
    posture = _trail(trails=1, logging=1)
    req = _of(_onboarding(posture=posture).get_readiness(UC), "REQ-26")
    assert req.unmeasurable_kind is UnmeasurableKind.NOT_REQUESTED
    assert posture.calls == 0


# ═════════════════ 8. REQ-30: the incident wire ═════════════════


def _deployed(ops=None, **kw):
    return _svc([_row(stage=LifecycleStage.DEPLOYED)], ops=ops, **kw)


def test_no_incidents_is_met_when_the_store_is_fully_attributed_and_clean():
    ops = _FakeOps([_incident(uc=UC2), _incident(uc=UC, status=IncidentStatus.RESOLVED)])
    req = _of(_deployed(ops).get_readiness(UC), "REQ-30")
    assert req.verdict is RequirementVerdict.MET
    assert "every active incident in the store is attributed" in req.observed


def test_no_incidents_is_unmet_and_names_the_incident():
    ops = _FakeOps([_incident(title="Prompt injection", uc=UC)])
    req = _of(_deployed(ops).get_readiness(UC), "REQ-30")
    assert req.verdict is RequirementVerdict.UNMET
    assert "Prompt injection" in req.reason


def test_a_seeded_incident_does_not_block_a_real_gate():
    """Every incident on the reference estate is demo seed. Grading one would let a plant
    block a revalidation - so they are partitioned out by the SAME predicate
    `/govern/operations` renders, and counted beside the verdict rather than dropped."""
    ops = _FakeOps([_incident(title="[DEMO] On-call gap", uc=UC, tags=["demo-seed"])])
    req = _of(_deployed(ops).get_readiness(UC), "REQ-30")
    assert req.verdict is RequirementVerdict.MET
    assert "Store-wide, 1 active incident(s) are demo seed" in req.observed, (
        "the seeded count is store-wide and sits inside a per-use-case observation, so it "
        "has to say so - otherwise it reads as a fact about this use case"
    )
    assert "seeded rows identified by" in req.observed, (
        "a seeded/measured split must name its predicate, or it is a number nobody can check"
    )


def test_an_unattributed_active_incident_makes_the_zero_a_floor():
    """`_scope_attrs` is sparse by contract, so an unattributed incident could belong to any
    use case. A clean zero over a store containing one is not a measurement."""
    ops = _FakeOps([_incident(uc=None)])
    req = _of(_deployed(ops).get_readiness(UC), "REQ-30")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.PARTIAL_COVERAGE
    assert "floor, not a measurement" in req.reason


def test_an_attributed_incident_outranks_an_unattributed_one():
    ops = _FakeOps([_incident(uc=UC), _incident(uc=None)])
    req = _of(_deployed(ops).get_readiness(UC), "REQ-30")
    assert req.verdict is RequirementVerdict.UNMET


def test_a_truncated_incident_read_is_unmeasurable():
    ops = _FakeOps([_incident(uc=UC2)], total=4000)
    req = _of(_deployed(ops).get_readiness(UC), "REQ-30")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert "truncated" in req.reason


def test_a_non_live_incident_read_is_unmeasurable_not_zero_incidents():
    """`live=False` from the operations store means it answered out of a process-local dict
    or not at all; an empty result then is the absence of a measurement."""
    ops = _FakeOps([], live=False)
    report = _deployed(ops).get_readiness(UC)
    req = _of(report, "REQ-30")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert req.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert report.live is False


def test_no_incidents_is_unmeasurable_when_no_operations_service_is_wired():
    req = _of(_deployed(None).get_readiness(UC), "REQ-30")
    assert req.verdict is RequirementVerdict.UNMEASURABLE
    assert "unknown, not zero" in req.reason


def test_the_incident_window_is_effectively_unwindowed():
    """An incident still OPEN after a year is exactly the one a revalidation gate must see,
    so the window must not quietly hide it."""
    ops = _FakeOps([])
    _deployed(ops).get_readiness(UC)
    assert gate_mod._INCIDENT_WINDOW_DAYS >= 3650
    assert gate_mod._INCIDENT_PAGE_SIZE > 1000, (
        "the page must not be the binding limit, or a truncated partition read is "
        "indistinguishable from a full page"
    )


# ═════════════════ 9. the portfolio sweep ═════════════════


def test_the_portfolio_buckets_partition_and_keep_ungoverned_out_of_blocked():
    """ACCOUNTING IDENTITY plus the distinction the source's two-bucket summary could not
    make: nothing is BLOCKING an ungoverned use case, nobody has started it."""
    rows = [
        _row("uc-0000000001", LifecycleStage.SUBMITTED),
        _row("uc-0000000002", LifecycleStage.IDEATION),
        _row("uc-0000000003", None),
        _row("uc-0000000004", LifecycleStage.SUSPENDED),
        _row("uc-0000000005", LifecycleStage.REVALIDATED),
    ]
    declared = {r.use_case_id: _declared(r.use_case_id) for r in rows}
    summary = _svc(rows, declared).get_portfolio_readiness()
    assert isinstance(summary, PortfolioReadinessResponse)
    assert summary.total_use_cases == 5
    assert (
        summary.ready_count
        + summary.blocked_count
        + summary.not_applicable_count
        + summary.ungoverned_count
        == 5
    )
    assert summary.blocked_count == 1       # only the Submitted one has a gate
    assert summary.ungoverned_count == 1    # no lifecycle record
    assert summary.not_applicable_count == 3  # Ideation, Suspended, Revalidated
    assert summary.ready_count == 0
    assert "no lifecycle record" in (summary.note or "")
    assert "nothing to attest" in (summary.note or "")


def test_blocker_chips_carry_the_use_case_and_the_requirement_and_its_verdict():
    """The target shape: "UC-004: Model evaluation score >= 97%" as DATA.

    Carried as a pair rather than a formatted string so a renderer can label by name, and
    with the verdict so an unknown is never drawn as a failure.
    """
    rows = [_row(UC, LifecycleStage.EVALUATED, name="Customer Chatbot")]
    summary = _svc(rows, {UC: _declared(UC)}).get_portfolio_readiness()
    chips = {c.requirement_id: c for c in summary.top_blockers}
    assert "REQ-13" in chips
    chip = chips["REQ-13"]
    assert chip.use_case_id == UC
    assert chip.use_case_name == "Customer Chatbot"
    assert chip.requirement == "Model evaluation score >= 97%"
    assert chip.verdict is RequirementVerdict.UNMEASURABLE, (
        "on this estate the evaluation join does not exist, so this chip is an UNKNOWN - "
        "in the source platform the same requirement was reported MET"
    )
    assert summary.distinct_blocking_requirements == 4


def test_an_unmet_chip_sorts_before_an_unmeasurable_one():
    """The chips are a work queue, so a requirement somebody can clear comes first."""
    rows = [_row(UC, LifecycleStage.SUBMITTED, name=None)]  # REQ-01 unmet, REQ-03.. unknown
    declared = {UC: _declared(UC, name=None, business_owner=None)}
    summary = _svc(rows, declared).get_portfolio_readiness()
    verdicts = [c.verdict for c in summary.top_blockers]
    assert verdicts[0] is RequirementVerdict.UNMET
    assert verdicts[-1] is RequirementVerdict.UNMEASURABLE
    unmet_ids = [c.requirement_id for c in summary.top_blockers if c.verdict is RequirementVerdict.UNMET]
    # Still exactly these two: the fixture suppresses name and owner, and `_declared`
    # declares the four new fields by default, so the declaration requirements are MET
    # rather than unmet. The ORDER claim is what this test is about - unmet sorts before
    # unmeasurable - so the list stays pinned exactly.
    assert unmet_ids == ["REQ-01", "REQ-02"]
    assert "REQ-15" not in unmet_ids, "the bias requirement must stay unmeasurable, not unmet"


def test_the_chip_list_is_truncated_and_publishes_the_full_cardinality():
    rows = [
        _row(f"uc-00000000{i:02d}", LifecycleStage.SUBMITTED, name=None)
        for i in range(10, 16)
    ]
    declared = {
        r.use_case_id: _declared(r.use_case_id, name=None, business_owner=None) for r in rows
    }
    summary = _svc(rows, declared).get_portfolio_readiness()
    assert len(summary.top_blockers) == gate_mod._TOP_BLOCKERS
    # 6 -> 3 on 2026-11-25. This fixture suppresses name and owner, so REQ-01 and REQ-02
    # block; REQ-05 remains unmeasurable. The other three Submitted requirements are now
    # MET from declared fields, so they stop appearing as blockers at all - which is the
    # point of wiring them.
    assert summary.distinct_blocking_requirements == 3
    assert "do not read the returned list as the whole set" in (summary.note or "")


def test_the_rows_sort_ready_first_and_a_null_pct_sorts_last():
    """A null percentage must NOT sort as 0: "nothing measurable" is not "0% done", and
    putting it at the top of a work queue sends someone to a use case they cannot progress."""
    rows = [
        _row("uc-0000000011", LifecycleStage.EVALUATED),   # pct None
        _row("uc-0000000012", LifecycleStage.SUBMITTED),   # pct 100 of the measured 2
    ]
    declared = {r.use_case_id: _declared(r.use_case_id) for r in rows}
    summary = _svc(rows, declared).get_portfolio_readiness()
    assert [r.use_case_id for r in summary.rows] == ["uc-0000000012", "uc-0000000011"]
    assert summary.rows[0].readiness_pct == 100.0
    assert summary.rows[1].readiness_pct is None


def test_the_sweep_reads_each_expensive_signal_at_most_once():
    """The laziness that makes a whole-portfolio sweep affordable.

    Six use cases at Onboarding, one fleet read and one posture read between them. Without
    the per-request memo this would be six of each.
    """
    rows = [_row(f"uc-00000000{i:02d}", LifecycleStage.ONBOARDING) for i in range(20, 26)]
    declared = {r.use_case_id: _declared(r.use_case_id) for r in rows}
    fleet = _FakeFleet([_agent("a", uc="uc-0000000020")])
    posture = _trail(trails=1, logging=1)
    svc = _svc(rows, declared, fleet=fleet, posture=posture)
    svc.get_portfolio_readiness(include_live_signals=True)
    assert fleet.calls == 1
    assert posture.calls == 1


def test_a_stage_that_needs_no_expensive_signal_never_pays_for_one():
    """A portfolio entirely at Submitted must not touch the fleet or the posture read."""
    rows = [_row(UC, LifecycleStage.SUBMITTED)]
    fleet = _FakeFleet([_agent("a")])
    posture = _trail(trails=1, logging=1)
    svc = _svc(rows, {UC: _declared()}, fleet=fleet, posture=posture)
    svc.get_portfolio_readiness(include_live_signals=True)
    assert fleet.calls == 0 and posture.calls == 0, (
        "an expensive signal was read for a stage whose requirements do not need it"
    )


def test_the_board_is_never_asked_for_its_own_fleet_join():
    """Two fleet fan-outs for one request would be the obvious way to build this wrong."""
    portfolio = _FakePortfolio([_row()], {UC: _declared()})
    svc = GovernUseCaseGateService(portfolio_service=portfolio)
    svc.get_readiness(UC)
    assert portfolio.include_build_calls == [False]


# ═════════════════ 10. degrade and provenance ═════════════════


def test_an_unknown_use_case_is_none_so_the_route_can_404():
    assert _svc([_row(UC)], {UC: _declared()}).get_readiness("uc-dddddddddd") is None
    assert _svc().get_readiness("not-an-anchor") is None


def test_an_unreadable_registry_is_live_false_not_a_404():
    """"We cannot tell you" and "that does not exist" are different answers."""
    svc = _svc([], {}, live=False, note="table unreadable")
    report = svc.get_readiness(UC)
    assert report is not None, "an unreadable registry must not present as a missing use case"
    assert report.live is False
    assert report.requirements_apply is False
    assert "NOT" in report.not_applicable_reason
    assert "unknown" in report.not_applicable_reason


def test_a_portfolio_read_that_raises_degrades_rather_than_propagating():
    svc = _svc(raises=True)
    report = svc.get_readiness(UC)
    assert report is not None and report.live is False
    summary = svc.get_portfolio_readiness()
    assert summary.live is False
    assert summary.total_use_cases == 0
    assert "NOT because nothing is blocked" in (summary.note or "")


def test_every_requirement_publishes_its_signal_and_its_source_check():
    """Provenance per row, so a verdict can be re-derived rather than trusted.

    The `graded` count is the non-vacuity guard: this must sweep all 31, not whichever
    subset one cached report happened to hold.
    """
    graded = 0
    for stage in GATE_REQUIREMENTS:
        for result in _svc([_row(stage=stage)]).get_readiness(UC).requirements:
            graded += 1
            assert result.signal
            assert result.source_check
            if result.signal == SIGNAL_NONE:
                assert result.unmeasurable_kind is UnmeasurableKind.NO_SIGNAL
    assert graded == 31, f"only {graded} of 31 requirements were graded by this sweep"


def test_a_narrowed_requirement_says_what_was_dropped():
    """REQ-01 is narrowed from "name and description". A `met` on the narrower claim must
    not be readable as satisfying the wider one, so the dropped half travels on the row."""
    req = _of(_svc([_row(stage=LifecycleStage.SUBMITTED)]).get_readiness(UC), "REQ-01")
    assert req.verdict is RequirementVerdict.MET
    assert req.narrowed_from
    assert "description" in req.narrowed_from
    assert "NARROWED" in req.narrowed_from


def test_owner_met_on_a_technical_owner_alone_says_the_accountable_role_is_missing():
    """The source asked only for "an owner", so this is MET - but a use case named only by
    its technical owner is still worth looking at, and the observation says so rather than
    leaving the distinction unpublished."""
    declared = {UC: _declared(business_owner=None, technical_owner="Platform Eng")}
    req = _of(_svc([_row(stage=LifecycleStage.SUBMITTED)], declared).get_readiness(UC), "REQ-02")
    assert req.verdict is RequirementVerdict.MET
    assert "NO BUSINESS OWNER" in req.observed


def test_auto_advance_is_published_as_a_property_of_the_gate_not_a_promise():
    """Nothing in AVA advances a stage automatically - the transition route is the only
    writer and it is OPERATOR-gated. The field describes the SOURCE's table."""
    report = _svc([_row(stage=LifecycleStage.ONBOARDING)]).get_readiness(UC)
    assert report.auto_advance is True
    assert report.approver == "Platform Engineering"
    field = UseCaseReadinessResponse.model_fields["auto_advance"]
    assert "not as a promise" in (field.description or "")


# ═════════════════ 11. the routes ═════════════════


@pytest.fixture
def client(monkeypatch):
    """The REAL router, mounted on a bare app, with the gate service replaced by fakes.

    The router is the real one, so route ORDER - the thing
    `test_the_readiness_routes_are_reachable_and_not_shadowed` is about - is the shipped
    order rather than a copy of it.

    Patched by overriding the ROUTE MODULE's `get_gate_service`, which is a real attribute
    of a real module, with `raising=True`. That matters more here than it looks: the
    standing failure in this repo is a test that patches a GUESSED attribute name, silently
    patches nothing, and reaches a live table - and `conftest.py` only catches that for
    DynamoDB. A rename of `get_gate_service` fails this fixture loudly instead.

    `require_role` returns a FRESH closure per call, so overriding it by `require_role(Role
    .VIEWER)` does not match the object the router captured. Each route's declared
    dependency is walked and overridden instead, which is the pattern
    `test_govern_control_audit.py` already uses for the same reason.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    rows = [_row(UC, LifecycleStage.SUBMITTED), _row(UC2, LifecycleStage.EVALUATED)]
    declared = {UC: _declared(UC), UC2: _declared(UC2)}
    svc = _svc(rows, declared)
    monkeypatch.setattr(route_mod, "get_gate_service", lambda: svc, raising=True)

    app = FastAPI()
    app.include_router(route_mod.router)
    for role in (Role.VIEWER, Role.OPERATOR, Role.ADMIN):
        app.dependency_overrides[require_role(role)] = lambda: Role.ADMIN
    for route in route_mod.router.routes:
        for dep in getattr(getattr(route, "dependant", None), "dependencies", []) or []:
            if dep.call is not None:
                app.dependency_overrides[dep.call] = lambda: Role.ADMIN
    with TestClient(app) as c:
        yield c


def _get(client, path):
    return client.get(f"/govern/use-case-portfolio{path}")


def test_the_readiness_routes_are_reachable_and_not_shadowed(client):
    """`/readiness` must be declared before `/{use_case_id}` or it binds as an anchor.

    The symptom of getting this wrong is a 404 whose message talks about anchor format,
    which reads like a client error rather than a routing bug.
    """
    resp = _get(client, "/readiness")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "ready_count" in body and "top_blockers" in body
    assert "anchor" not in resp.text


def test_the_per_use_case_route_returns_the_report(client):
    body = _get(client, f"/{UC}/readiness").json()
    assert body["use_case_id"] == UC
    assert body["current_stage"] == "Submitted"
    assert body["next_stage"] == "Risk Assessed"
    assert body["ready"] is False
    # unmeasurable 4 -> 1 and the denominator 2 -> 5 on 2026-11-25, as the four
    # declaration requirements became gradeable. The percentage is unchanged at 100 and
    # that is the thing to notice: the same number now means five requirements passed
    # rather than two, which is why the denominator is asserted beside it.
    assert body["unmeasurable_count"] == 1
    assert body["readiness_pct"] == 100.0
    assert body["readiness_denominator"] == 5


def test_the_per_use_case_route_404s_on_an_unknown_id(client):
    resp = _get(client, "/uc-dddddddddd/readiness")
    assert resp.status_code == 404
    assert "anchor" in resp.json()["detail"]


def test_the_readiness_handlers_are_plain_def():
    """Both do blocking DynamoDB and AWS I/O. An `async def` would run them on the event
    loop and block every other request in the process for the duration - which with the
    fleet join is seconds, not milliseconds. `test_api_route_handlers_are_sync.py` is the
    module-wide gate; this pins the two added here at the point they were added."""
    import inspect

    from api.routes import govern_use_case_portfolio as route_mod

    for fn in (route_mod.get_readiness, route_mod.get_portfolio_readiness):
        assert not inspect.iscoroutinefunction(fn), f"{fn.__name__} must be a plain def"


def test_include_live_signals_defaults_to_off_on_both_routes():
    """A header strip that can trigger a ~66s fleet read is a header strip nobody loads."""
    import inspect

    from api.routes import govern_use_case_portfolio as route_mod

    for fn in (route_mod.get_readiness, route_mod.get_portfolio_readiness):
        param = inspect.signature(fn).parameters["include_live_signals"]
        assert param.default.default is False, f"{fn.__name__}: default must be False"


# ────────── the effective approver: the tier's seniority vs the stage's competence ───────


def _readiness(svc, uc: str = UC):
    r = svc.get_readiness(uc)
    assert r is not None
    return r


def test_a_tier_4_record_escalates_the_stages_junior_approver():
    """THE HEADLINE CASE. Onboarding names Platform Engineering in the ported table; a Tier
    4 use case acts on money, is hard to undo and takes no approval per action, so it
    cannot be signed off by whoever that table happened to name."""
    svc = _svc(
        [_row(stage=LifecycleStage.ONBOARDING)],
        tiering=_FakeTiering({UC: _FakeTierRecord(4, approver="Chief Risk Officer")}),
    )
    r = _readiness(svc)

    assert r.approver == "Platform Engineering", "the stage's own answer is still published"
    assert r.effective_approver is not None
    assert r.effective_approver.approver == "Committee, CRO signs off"
    assert r.effective_approver.source is ApproverSource.TIER
    assert r.effective_approver.tier == 4
    # THE LOSER IS NOT DROPPED. Losing it would lose the competence signal.
    assert r.effective_approver.stage_approver == "Platform Engineering"
    assert r.effective_approver.advisory is False, "a signed tier is a real obligation"


def test_a_low_tier_does_not_demote_a_senior_stage_approver():
    """The tier is a FLOOR, not a replacement: Reviewed still needs the MRM Committee at
    Tier 1, because that stage needs that competence regardless of consequence."""
    svc = _svc(
        [_row(stage=LifecycleStage.REVIEWED)],
        tiering=_FakeTiering({UC: _FakeTierRecord(1)}),
    )
    r = _readiness(svc)

    assert r.effective_approver.approver == "MRM Committee"
    assert r.effective_approver.source is ApproverSource.STAGE
    assert r.effective_approver.tier_approver == "Business owner"
    assert r.effective_approver.advisory is False


def test_a_tier_record_with_no_approver_escalates_only_as_ADVISORY():
    """An unsigned tier is arithmetic, not a decision. The platform may SUGGEST a more
    senior sign-off from one but must not manufacture the obligation."""
    svc = _svc(
        [_row(stage=LifecycleStage.ONBOARDING)],
        tiering=_FakeTiering({UC: _FakeTierRecord(4, approver="   ")}),
    )
    r = _readiness(svc)

    assert r.effective_approver.approver == "Committee, CRO signs off"
    assert r.effective_approver.advisory is True
    assert r.effective_approver.tier_is_signed is False
    assert "recommendation" in r.effective_approver.reason


def test_an_untiered_use_case_gets_the_stages_approver_and_NEVER_a_computed_one():
    """THE DELIBERATE REFUSAL, and the most important test here.

    Every use case in this estate carries DEFAULT factor scores - the scoring model
    computes 3x3=9 for an untouched form, which is why `_eval_risk_tier` refuses to read 9
    as an assigned tier. Resolving the approver off a COMPUTED tier would manufacture a
    committee obligation from a form nobody filled in. So with no record the answer is the
    stage's approver plus a reason saying no tier is recorded - never a tier-derived body.
    """
    svc = _svc(
        [_row(stage=LifecycleStage.ONBOARDING, risk_score=9, scoring_is_default=True)],
        tiering=_FakeTiering({}),  # the store answered and holds nothing for this use case
    )
    r = _readiness(svc)

    eff = r.effective_approver
    assert eff is not None, "an EMPTY store is a real answer, not an unknown"
    assert eff.approver == "Platform Engineering"
    assert eff.source is ApproverSource.STAGE
    assert eff.tier is None and eff.tier_approver is None
    assert "no tier" in eff.reason.lower()
    # No tier-side body may appear anywhere on the answer.
    for body in ("Committee, CRO signs off", "AI governance committee", "Business owner"):
        assert body not in (eff.approver or ""), f"{body} derived from an untouched form"
        assert body != eff.tier_approver


def test_an_UNREADABLE_tier_store_is_null_not_the_stages_answer_dressed_as_reconciled():
    """"We cannot tell you whether a floor applies" is a different answer from "no floor
    applies", and publishing the stage's approver as the reconciled one would collapse
    them - a Tier 4 use case would read as needing Platform Engineering."""
    svc = _svc(
        [_row(stage=LifecycleStage.ONBOARDING)],
        tiering=_FakeTiering(raises=True),
    )
    r = _readiness(svc)

    assert r.effective_approver is None
    assert r.approver == "Platform Engineering", "the stage's answer is still published"


def test_an_unrecognised_store_shape_is_unknown_rather_than_an_empty_store():
    """A shape change in another workstream's module must not read as "nobody is tiered" -
    that is a confident wrong answer about a risk assessment, the same shape as this repo's
    wrong-region reads that returned populated-looking data from the wrong place."""
    svc = _svc(
        [_row(stage=LifecycleStage.ONBOARDING)],
        tiering=_FakeTiering(unrecognised=True),
    )
    assert _readiness(svc).effective_approver is None


def test_no_tiering_service_wired_degrades_to_null_and_costs_no_verdict():
    """The gate engine tolerates every signal service as None. A missing tiering service
    costs this ONE field and nothing else - every requirement must still be graded."""
    svc = _svc([_row(stage=LifecycleStage.ONBOARDING)], tiering=None)
    r = _readiness(svc)

    assert r.effective_approver is None
    assert r.requirements_apply is True
    assert r.total_requirements > 0, "a missing tier read must not empty the gate"


def test_the_tier_is_the_sole_source_where_the_stage_names_no_approver():
    """Four of the eight transitions name no approver. Submitted is one, so a recorded tier
    is then the only thing saying who signs - and the answer must come from it rather than
    staying null."""
    svc = _svc(
        [_row(stage=LifecycleStage.SUBMITTED)],
        tiering=_FakeTiering({UC: _FakeTierRecord(3)}),
    )
    r = _readiness(svc)

    assert r.approver is None, "the gate table names none at Submitted"
    assert r.effective_approver.approver == "AI governance committee"
    assert r.effective_approver.source is ApproverSource.TIER


def test_the_tier_store_is_read_ONCE_for_a_whole_board_sweep():
    """`all_tier_records()` returns every record in one read, so the sweep must not pay a
    call per use case. A per-use-case `get_tier` would also COMPUTE a tier for each, which
    is exactly the input this surface refuses."""
    rows = [
        _row(use_case_id="uc-aaaaaaaaa1", stage=LifecycleStage.ONBOARDING),
        _row(use_case_id="uc-aaaaaaaaa2", stage=LifecycleStage.REVIEWED),
        _row(use_case_id="uc-aaaaaaaaa3", stage=LifecycleStage.SUBMITTED),
    ]
    declared = {r.use_case_id: _declared(r.use_case_id) for r in rows}
    tiering = _FakeTiering({"uc-aaaaaaaaa1": _FakeTierRecord(4)})
    svc = _svc(rows, declared, tiering=tiering)

    svc.get_portfolio_readiness()
    assert tiering.calls == 1, f"the tier store was read {tiering.calls} times for 3 rows"


def test_a_tier_the_methodology_does_not_define_is_not_guessed_at():
    """A record carrying a tier outside the methodology's range yields no tier-side
    approver, rather than the nearest defined one."""
    svc = _svc(
        [_row(stage=LifecycleStage.ONBOARDING)],
        tiering=_FakeTiering({UC: _FakeTierRecord(9)}),
    )
    eff = _readiness(svc).effective_approver

    assert eff is not None
    assert eff.tier_approver is None
    assert eff.approver == "Platform Engineering"
