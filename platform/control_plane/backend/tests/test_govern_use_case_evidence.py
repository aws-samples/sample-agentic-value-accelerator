"""Gates for the use-case evidence-collection engine.

WHAT THESE TESTS ARE DEFENDING, in order of how badly it would hurt to lose it:

1. **A NOT-COLLECTABLE item can never be reported as COLLECTABLE.** The whole value of the
   three-state model. The platform this was ported from has two states, so "AVA cannot
   produce this" and "nobody has produced this yet" are one string there - and the second
   reads as somebody's fault. If a platform gap comes back as outstanding work it would
   carry AVA's authority onto a bill somebody cannot pay.
2. **A DENIED read is never a zero.** An `AccessDeniedException` makes an item
   `collectable: read-failed` carrying the masked error, never `collected` and never a
   measured absence. Asserted for a denial that names a principal (an IAM gap) AND for one
   that says "your account" (a service-level refusal), because they need different remedies
   and the demotion between them is the subtler half.
3. **Provenance survives.** Every collected or collectable item names whether a machine or
   a person produced it and which engine. The source platform's 41 fixture items carry 16
   distinct `'Auto -- <engine>'` labels for engines that do not exist; dropping the field
   here would make a read and a fiction indistinguishable.
4. **The per-stage expectation holds.** A pre-governance use case reports ZERO gaps, and it
   must be zero BY CONSTRUCTION (nothing expected) rather than by luck (everything
   collected). The source platform's own UI gets this wrong and renders every checklist row
   not-done for such a use case.
5. **No fabricated digest.** `content_sha256` is a real SHA-256 of the published items,
   recomputable here, and it CHANGES when the content changes. A random hex string is
   rejected. A false assurance in a compliance artifact is the worst defect available.
6. **The accounting identities.** `collected + collectable + not_collectable == total` and
   `expected + not_expected_yet + expectation_unknown == total`, per domain and overall.

NO NETWORK, AND THE GUARD THAT PROVES IT. `tests/conftest.py` hooks
`botocore.httpsession.URLLib3Session.send` and raises `_DynamoDBWriteBlocked` on any real
DynamoDB request. Every dependency here is injected as a fake through the evidence
service's constructor - which is why that constructor takes seven services rather than
building them - so NOTHING IS MONKEYPATCHED BY NAME. That matters: the standing failure in
this repo is a test that patches a GUESSED attribute (`_table`, `_ddb`), silently patches
nothing, and reaches the live table. There is no attribute name to guess here.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from itertools import count
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.rbac import Role, require_role
from core.ttl_cache import clear_all
from core.use_case_scope import DeclaredGovernance
from models.govern_use_case_evidence import (
    DOMAIN_CLAUSES,
    DOMAIN_DEFINITIONS,
    EVIDENCE_CATALOG,
    EVIDENCE_DOMAINS,
    SOURCE_NONE,
    EvidenceDomain,
    EvidenceGapKind,
    NOT_COLLECTABLE_KINDS,
    EvidenceProvenance,
    EvidenceScope,
    EvidenceStatus,
    StageExpectation,
    UseCaseEvidenceResponse,
    all_evidence_specs,
    content_digest,
    expectation_for,
    is_wired,
    provenance_label,
    spec_for,
    status_for_kind,
)
from models.govern_use_case_gates import UnmeasurableKind
from models.govern_use_case_lifecycle import (
    GOVERNANCE_STAGES,
    LIFECYCLE_STAGES,
    PRE_GOVERNANCE_STAGES,
    TERMINAL_STAGES,
    LifecycleStage,
)
from models.govern_use_case_portfolio import (
    UseCasePortfolioResponse,
    UseCasePortfolioRow,
)
from services.govern_use_case_evidence_service import GovernUseCaseEvidenceService

UC = "uc-00000000aa"
UC2 = "uc-00000000bb"


@pytest.fixture(autouse=True)
def _clear_cache():
    """The evidence reads are `get_or_load`-cached, so one test's package would be served
    to the next. Cleared on BOTH sides: a leftover entry from a previous module would
    poison the first test here just as badly."""
    clear_all()
    yield
    clear_all()


# ─────────────────────────────── fakes ───────────────────────────────


#: A fresh cache scope per fake service. The per-use-case read is keyed
#: `govern:ucevidence:one:<scope>:<uc>:<flag>`, so without this a test that drives the SAME
#: use case id at several stages gets the first stage's package for all of them - and it
#: passes vacuously, because assertions about the later stages are made against a cached
#: report that never saw them. `_scope` reads the resolver's table name, so making that
#: unique per fake is the real knob. The sibling gate test records three tests that were
#: green this way before it existed.
_SCOPE_SEQ = count()


class _FakeResolver:
    """Stands in for `UseCaseScopeResolver`. Exposes only what the engine reads:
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
            rows=list(self._rows),
            total_use_cases=len(self._rows),
            governed_count=governed,
            ungoverned_count=len(self._rows) - governed,
            live=self._live,
            source="fake" if self._live else "unavailable",
            note=self._note,
        )


class _FakeFleet:
    """Stands in for the fleet service's `_fetch_all_agents`."""

    def __init__(self, agents: Optional[List[Dict[str, Any]]] = None, raises=None):
        self._agents = agents or []
        self._raises = raises
        self.calls = 0

    def _fetch_all_agents(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return (list(self._agents), None, None, None)


class _FakeFeedResponse:
    def __init__(self, records, total=None, live=True, source="dynamodb", truncated=False):
        self.records = records
        self.total = total if total is not None else len(records)
        self.live = live
        self.source = source
        self.truncated = truncated


class _FakeControlAudit:
    """Stands in for `GovernControlAuditService.feed`."""

    def __init__(self, resp=None, raises=None):
        self._resp = resp if resp is not None else _FakeFeedResponse([])
        self._raises = raises
        self.calls = 0

    def feed(self, limit: int = 200):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._resp


class _FakeAction:
    """One `ControlActionRecord`, reduced to the three fields the engine reads."""

    def __init__(self, agent_id=None, dry_run=False):
        self.agent_id = agent_id
        self.dry_run = dry_run


class _FakeProbe:
    def __init__(self, ok=True, data=None, error_code=None):
        self.ok = ok
        self.data = data or {}
        self.error_code = error_code


class _FakeMeasurement:
    def __init__(self, probe: Optional[_FakeProbe], region="us-east-1"):
        self._probe = probe
        self.region = region

    def probe(self, _name):
        return self._probe


class _FakePosture:
    def __init__(self, probe=None, raises=None, region="us-east-1"):
        self._probe = probe
        self._raises = raises
        self._region = region
        self.calls = 0

    def _measure(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return _FakeMeasurement(self._probe, self._region)


class _Sev:
    def __init__(self, severity, cnt):
        self.severity = severity
        self.count = cnt


class _FakeGuardDutyResponse:
    def __init__(self, total=0, by_severity=(), live=True, source="guardduty"):
        self.total = total
        self.by_severity = list(by_severity)
        self.live = live
        self.source = source


class _FakeGuardDuty:
    def __init__(self, resp=None, raises=None):
        self._resp = resp if resp is not None else _FakeGuardDutyResponse()
        self._raises = raises
        self.calls = 0

    def get_findings(self, limit: int = 50):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._resp


class _FakeArtifactLimb:
    def __init__(self, status="measured", reports=None, by_series=None, truncated=False,
                 note=None):
        self.status = status
        self.reports = reports
        self.by_series = by_series or {}
        self.truncated = truncated
        self.note = note


class _FakeResilienceResponse:
    def __init__(self, limb=None, live=True, source="aws"):
        self.aws_artifact = limb
        self.live = live
        self.source = source


class _FakeResilience:
    def __init__(self, resp=None, raises=None):
        self._resp = resp
        self._raises = raises
        self.calls = 0

    def get_resilience_assurance(self):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._resp


class _FakeTierRecord:
    def __init__(
        self,
        tier_label="Tier 2",
        factor_scores=None,
        approver="S. Chen",
        recorded_at=None,
        determined_by="human",
        provisional=False,
        unscored_factors=(),
    ):
        self.tier = tier_label
        self.tier_label = tier_label
        self.factor_scores = (
            factor_scores
            if factor_scores is not None
            else {f"f{i}": 3 for i in range(10)}
        )
        self.approver = approver
        self.recorded_at = (
            recorded_at if recorded_at is not None else datetime(2026, 2, 10, 9, 0)
        )
        self.recorded_by = approver
        self.determined_by = determined_by
        self.provisional = provisional
        self.unscored_factors = list(unscored_factors)


class _FakeTierResponse:
    def __init__(self, recorded=None, approved=None, live=True, source="dynamodb",
                 note=None):
        self.recorded = recorded
        self.approved = (
            approved
            if approved is not None
            else bool(recorded is not None and getattr(recorded, "approver", ""))
        )
        self.live = live
        self.source = source
        self.note = note


class _FakeTierProposal:
    """An UNSIGNED proposal. Carries NO `approver` attribute at all, on purpose.

    Not "an empty approver" - the attribute is absent, because the separate type IS the
    guarantee. A fake with `approver=""` would let an implementation that reads the attribute
    rather than the type pass.
    """

    def __init__(self, tier=2, tier_label="Moderate", proposed_by="analyst@example.com",
                 unscored_factors=()):
        self.tier = tier
        self.tier_label = tier_label
        self.proposed_by = proposed_by
        self.unscored_factors = list(unscored_factors)
        self.provisional = bool(unscored_factors)


class _FakeTiering:
    """`proposal` is only consulted when the response carries no record - see `_load_tier`.

    `proposal_raises` and `no_proposal_support` are the two ways the proposal half can fail,
    and they are kept apart because they need different things done about them (a retry
    versus deploying a matching backend). `no_proposal_support` is served by the separate
    class below, since the service gates on `hasattr`.
    """

    def __init__(self, resp=None, raises=None, proposal=None, proposal_raises=None):
        self._resp = resp if resp is not None else _FakeTierResponse()
        self._raises = raises
        self._proposal = proposal
        self._proposal_raises = proposal_raises
        self.calls = 0
        self.proposal_calls = 0

    def get_tier(self, use_case_id: str):
        self.calls += 1
        if self._raises is not None:
            raise self._raises
        return self._resp

    def get_proposal(self, use_case_id: str):
        self.proposal_calls += 1
        if self._proposal_raises is not None:
            raise self._proposal_raises
        return self._proposal


class _FakeTieringNoProposals:
    """A tiering service from before proposals existed. THE VERSION-SKEW ARM.

    A separate class, not a flag and not a subclass: the service gates on
    `hasattr(svc, "get_proposal")`, so the only honest way to fake "the attribute is not
    there" is for it not to be there. `get_proposal = None` would still satisfy `hasattr`
    and would silently exercise the wrong branch.
    """

    def __init__(self, resp=None):
        self._resp = resp if resp is not None else _FakeTierResponse()
        self.calls = 0

    def get_tier(self, use_case_id: str):
        self.calls += 1
        return self._resp


def test_the_version_skew_tiering_fake_really_lacks_get_proposal():
    """Guards the fixture, because the arm it tests is invisible if the fake is wrong."""
    assert not hasattr(_FakeTieringNoProposals(), "get_proposal")
    assert hasattr(_FakeTiering(), "get_proposal")


# ─────────────────────────────── builders ───────────────────────────────


def _row(
    uc_id: str = UC,
    stage: Optional[LifecycleStage] = LifecycleStage.DEPLOYED,
    *,
    name: str = "Loan Underwriting",
    risk_score: Optional[int] = 42,
    scoring_is_default: Optional[bool] = False,
) -> UseCasePortfolioRow:
    return UseCasePortfolioRow(
        use_case_id=uc_id,
        name=name,
        stage=stage,
        governed=stage is not None,
        agents_complete=True,
        risk_score=risk_score,
        scoring_is_default=scoring_is_default,
    )


def _declared(
    uc_id: str = UC,
    *,
    name: Optional[str] = "Loan Underwriting",
    business_owner: Optional[str] = "J. Martinez",
    technical_owner: Optional[str] = "Platform Eng",
    autonomy_scope_level: Optional[int] = 2,
) -> DeclaredGovernance:
    return DeclaredGovernance(
        use_case_id=uc_id,
        name=name,
        business_owner=business_owner,
        technical_owner=technical_owner,
        autonomy_scope_level=autonomy_scope_level,
    )


def _agent(
    agent_id="agent-1",
    *,
    scope_live=True,
    scope_use_case_id=UC,
    has_policy=True,
    name=None,
) -> Dict[str, Any]:
    return {
        "id": agent_id,
        "name": name or agent_id,
        "scope_live": scope_live,
        "scope_use_case_id": scope_use_case_id,
        "has_policy": has_policy,
    }


def _trail_probe(trails=1, validated=1, digests=1, status_unreadable=0):
    return _FakeProbe(
        ok=True,
        data={
            "trails": trails,
            "validated": validated,
            "digests": digests,
            "status_unreadable": status_unreadable,
        },
    )


def _svc(
    rows: Optional[List[UseCasePortfolioRow]] = None,
    declared: Optional[Dict[str, DeclaredGovernance]] = None,
    *,
    fleet=None,
    control_audit=None,
    posture=None,
    guardduty=None,
    resilience=None,
    tiering=None,
    live: bool = True,
    note: Optional[str] = None,
    raises: bool = False,
) -> GovernUseCaseEvidenceService:
    return GovernUseCaseEvidenceService(
        portfolio_service=_FakePortfolio(
            rows if rows is not None else [_row()],
            declared if declared is not None else {UC: _declared()},
            live=live,
            note=note,
            raises=raises,
        ),
        fleet_service=fleet,
        control_audit_service=control_audit,
        posture_service=posture,
        guardduty_service=guardduty,
        resilience_service=resilience,
        tiering_service=tiering,
    )


def _fully_wired(
    stage: LifecycleStage = LifecycleStage.DEPLOYED, **kw
) -> GovernUseCaseEvidenceService:
    """Every signal present and answering. The fixture that reaches the collected arms."""
    defaults: Dict[str, Any] = dict(
        fleet=_FakeFleet([_agent()]),
        control_audit=_FakeControlAudit(
            _FakeFeedResponse([_FakeAction(agent_id="agent-1")])
        ),
        posture=_FakePosture(probe=_trail_probe()),
        guardduty=_FakeGuardDuty(_FakeGuardDutyResponse(total=3, by_severity=[_Sev("HIGH", 3)])),
        resilience=_FakeResilience(
            _FakeResilienceResponse(_FakeArtifactLimb(reports=397, by_series={"SOC": 12}))
        ),
        tiering=_FakeTiering(_FakeTierResponse(recorded=_FakeTierRecord())),
    )
    defaults.update(kw)
    return _svc([_row(stage=stage)], {UC: _declared()}, **defaults)


def _item(report: UseCaseEvidenceResponse, item_id: str):
    """One item off a package, asserting exactly one match."""
    found = [i for d in report.domains for i in d.items if i.id == item_id]
    assert len(found) == 1, f"expected exactly one {item_id}, got {len(found)}"
    return found[0]


def _all_items(report: UseCaseEvidenceResponse):
    return [i for d in report.domains for i in d.items]


# ═══════════════════════ 1. the catalog is well formed ═══════════════════════


def test_the_six_domains_are_present_exactly_once_and_in_order():
    assert len(EVIDENCE_DOMAINS) == 6
    assert len(set(EVIDENCE_DOMAINS)) == 6
    assert set(EVIDENCE_DOMAINS) == set(EvidenceDomain)
    assert set(EVIDENCE_CATALOG) == set(EvidenceDomain)
    assert [d.value for d in EVIDENCE_DOMAINS] == [
        "purpose",
        "risk",
        "control",
        "oversight",
        "resilience",
        "assurance",
    ]


def test_every_item_id_is_unique_and_its_domain_matches_the_bucket_it_sits_in():
    specs = all_evidence_specs()
    ids = [s.id for s in specs]
    assert len(ids) == len(set(ids)), "duplicate evidence item id"
    for domain, bucket in EVIDENCE_CATALOG.items():
        for spec in bucket:
            assert spec.domain is domain, (
                f"{spec.id} declares domain {spec.domain} but sits in {domain}"
            )


def test_the_clause_strings_are_carried_verbatim_including_the_ranges():
    """THE CLAUSES ARE THE AUDIT HOOK. A reviewer matches these strings against a policy
    document, so a range must NOT be expanded into its members - expanding '2.13-2.15'
    into three clauses asserts three obligations where the policy states one."""
    assert DOMAIN_CLAUSES[EvidenceDomain.PURPOSE] == ("2.1",)
    assert DOMAIN_CLAUSES[EvidenceDomain.RISK] == ("2.2",)
    assert DOMAIN_CLAUSES[EvidenceDomain.CONTROL] == ("2.3", "2.5-2.8", "2.11")
    assert DOMAIN_CLAUSES[EvidenceDomain.OVERSIGHT] == ("2.3", "2.4", "2.12", "2.16")
    assert DOMAIN_CLAUSES[EvidenceDomain.RESILIENCE] == ("2.10", "2.11")
    assert DOMAIN_CLAUSES[EvidenceDomain.ASSURANCE] == ("2.9", "2.13-2.15")
    # Every domain has at least one clause and a definition; a domain with neither would be
    # unauditable and would still render.
    for domain in EVIDENCE_DOMAINS:
        assert DOMAIN_CLAUSES[domain], f"{domain} carries no clause"
        assert DOMAIN_DEFINITIONS[domain].strip(), f"{domain} carries no definition"


def test_a_statically_gapped_spec_states_a_reason_and_a_kind_together():
    """The two fields are set together or not at all. A gap with no reason is the shrug
    this module replaced a two-state model to remove; a reason with no kind cannot be
    mapped to a status."""
    for spec in all_evidence_specs():
        if spec.static_gap_kind is None:
            assert spec.gap_reason is None, (
                f"{spec.id} carries a gap reason with no kind, so its status cannot be "
                "derived from it"
            )
            assert spec.source != SOURCE_NONE, (
                f"{spec.id} declares no gap but names no source either"
            )
        else:
            assert spec.gap_reason and len(spec.gap_reason) > 80, (
                f"{spec.id} declares a gap with no reason, or too short a one to act on"
            )
            assert spec.static_gap_kind in (
                EvidenceGapKind.NO_SIGNAL,
                EvidenceGapKind.JOIN_NOT_WIRED,
            ), f"{spec.id}: only NO_SIGNAL and JOIN_NOT_WIRED are static kinds"


def test_a_no_signal_spec_names_no_source_and_a_join_gap_names_one():
    """THE DISTINCTION IS THE FINDING. A join gap has both of its sides readable, so it
    must name the read it WOULD be; a product gap must not, because naming one would
    promise a signal that does not exist."""
    for spec in all_evidence_specs():
        if spec.static_gap_kind is EvidenceGapKind.NO_SIGNAL:
            assert spec.source == SOURCE_NONE, (
                f"{spec.id} is NO_SIGNAL but names source {spec.source!r}"
            )
            assert spec.provenance is None, (
                f"{spec.id} is NO_SIGNAL but claims a provenance - nothing produces it"
            )
            assert not is_wired(spec)
        elif spec.static_gap_kind is EvidenceGapKind.JOIN_NOT_WIRED:
            assert spec.source != SOURCE_NONE, (
                f"{spec.id} is a join gap but names no source, so the readable sides it "
                "claims to have are unstated"
            )
            assert spec.provenance is EvidenceProvenance.AUTO and spec.collector
            assert is_wired(spec), (
                "a join gap IS wired-in-principle: calling it unwired files a local code "
                "change alongside the product gaps and hides the cheapest fixes"
            )


#: The items whose join is ALREADY BUILT and read by another surface, so the only thing
#: missing is a collector in `services/govern_use_case_evidence_service.py`. Held as data
#: because the test below asserts a property of each, and a hand-inlined pair in two
#: assertions is how one of them quietly stops being checked.
#:
#: WHY THIS GATE EXISTS. Both of these shipped as `source=SOURCE_NONE` +
#: `static_gap_kind=NO_SIGNAL` until 2026-11-29, each with a gap reason stating in detail
#: that the join was structurally impossible - and `NO_SIGNAL` is the ONLY kind that reaches
#: `not-collectable`, so the rendered taxonomy told a reader the platform cannot attribute
#: an evaluation run or an approval decision to a use case. Both joins work. The write and
#: read halves are named in each item's expected source below, and `_EVAL_JOIN_NOT_COLLECTED`
#: / `_APPROVAL_JOIN_NOT_COLLECTED` in the model quote the retracted text and the greps that
#: fail it. Regressing either one to NO_SIGNAL is the specific mistake this pins.
_JOINS_THAT_EXIST = {
    "EV-OVS-03": "evaluations:EvalRun.scope_use_case_id -> EvaluationStore.runs_for_use_case",
    "EV-CTL-04": (
        "approval-requests:scope_use_case_id -> "
        "GovernUseCaseApprovalService.get_approvals"
    ),
}


def test_a_join_that_already_works_is_never_published_as_a_platform_gap():
    """THE MOST CONSEQUENTIAL ERROR THIS SURFACE CAN MAKE, pinned at both ends.

    `not-collectable` means "no work on this use case will close it" and it is the one
    status a reader cannot act on, so publishing a WORKING join under it is worse than
    publishing nothing: it tells somebody the platform cannot do a thing it does, and it
    does so in a compliance package.

    Asserted on the SPEC (so the catalog cannot drift) and on the RESOLVED ITEM over a
    fully-wired fixture (so a collector cannot override the spec and reach
    not-collectable anyway).
    """
    for item_id, expected_source in _JOINS_THAT_EXIST.items():
        spec = spec_for(item_id)
        assert spec is not None, f"{item_id} is not in the catalog at all"
        assert spec.static_gap_kind is EvidenceGapKind.JOIN_NOT_WIRED, (
            f"{item_id} is back to {spec.static_gap_kind} - its join is built and read by "
            "another surface, so NO_SIGNAL would publish a working capability as absent"
        )
        assert spec.source == expected_source, (
            f"{item_id} names source {spec.source!r}, not the read that actually produces "
            f"it ({expected_source!r}). This spelling is shared with the gate engine's own "
            "signal for the same read on purpose - two spellings of one read is how two "
            "surfaces come to disagree about whether it exists"
        )
        assert spec.provenance is EvidenceProvenance.AUTO and spec.collector
        # The reason must not re-assert the retracted claim. `impossible`/`cannot` is the
        # shape the old strings took ("No evaluation run CAN be attributed ...").
        assert "no evaluation run can be attributed" not in spec.gap_reason.lower()
        assert "no approval record joins" not in spec.gap_reason.lower()
        assert "BUILT" in spec.gap_reason, (
            f"{item_id}'s reason must say the join exists, or a reader files it with the "
            "product gaps it does not resemble"
        )

    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    for item_id, expected_source in _JOINS_THAT_EXIST.items():
        item = _item(report, item_id)
        assert item.status is EvidenceStatus.COLLECTABLE, (
            f"{item_id} resolved to {item.status.value}; a built-but-uncalled join is "
            "outstanding work and belongs to whoever writes the collector"
        )
        assert item.gap_kind is EvidenceGapKind.JOIN_NOT_WIRED
        assert item.source == expected_source
        assert item.source != SOURCE_NONE
        assert item.provenance is EvidenceProvenance.AUTO and item.collector
        assert item.observed is None, "nothing was read, so nothing may be claimed as read"


def test_every_auto_spec_names_its_engine():
    """The source platform's provenance is `'Auto -- <engine>'`. An `auto` with no engine
    is a read nobody can re-run."""
    for spec in all_evidence_specs():
        if spec.provenance is EvidenceProvenance.AUTO:
            assert spec.collector, f"{spec.id} is auto but names no collector"


def test_every_first_expected_at_is_a_governance_stage():
    """NOTHING IS EXPECTED IN THE PRE-GOVERNANCE BAND, and nothing is expected of a
    terminal stage. The source platform's own evidence fixtures tag items to exactly seven
    governance stage names and NOTHING to Ideation/Prototype/Prove Value, which is correct:
    an idea being shaped has attested nothing because nothing is asked of it yet."""
    for spec in all_evidence_specs():
        assert spec.first_expected_at in GOVERNANCE_STAGES, (
            f"{spec.id} is first expected at {spec.first_expected_at}, which is not a "
            "governance stage - an item expected of a pre-governance or terminal stage "
            "would make an empty list there read as a gap"
        )
        assert spec.first_expected_at not in PRE_GOVERNANCE_STAGES
        assert spec.first_expected_at not in TERMINAL_STAGES


def test_the_gap_kind_vocabulary_mirrors_the_gate_engines():
    """THE TWO SURFACES MUST DESCRIBE ONE PLATFORM GAP WITH ONE WORD. The gate engine's
    `UnmeasurableKind` is the same vocabulary for the same condition one surface over;
    adding a kind there without adding it here is how the readiness strip and the evidence
    package come to call the same thing two things."""
    gate_values = {k.value for k in UnmeasurableKind}
    mine = {k.value for k in EvidenceGapKind}
    missing = gate_values - mine
    assert not missing, (
        f"the gate engine has kind(s) {sorted(missing)} that this surface cannot express, "
        "so the same platform gap would be reported under two different vocabularies"
    )
    # AND THE REVERSE DIRECTION, which this test did not bound until 2026-11-25: a SECOND
    # addition to `EvidenceGapKind` would have passed silently, so the identity only caught
    # drift one way. `JOIN_NOT_WIRED` is the one deliberate extra and the set difference
    # must be exactly it - anything else is a vocabulary this surface invented alone.
    extra = mine - gate_values
    assert extra == {EvidenceGapKind.JOIN_NOT_WIRED.value}, (
        f"this surface has kind(s) {sorted(extra - {EvidenceGapKind.JOIN_NOT_WIRED.value})} "
        "the gate engine cannot express. Either add them to `UnmeasurableKind` or justify "
        "the asymmetry here the way JOIN_NOT_WIRED is justified"
    )


def test_status_is_derived_from_the_kind_and_only_the_two_terminal_kinds_are_not_collectable():
    """A collector that could pick its own status independently of its kind is a collector
    that can file a platform gap as outstanding work by typo.

    THE SET GREW FROM ONE TO TWO on 2026-12-01 and the rename is deliberate: this was
    `..._and_only_no_signal_is_not_collectable`, which stated the membership in its NAME, so
    the name itself went stale the moment `NOT_APPLICABLE` was added. A test whose name
    asserts a cardinality is a test that lies before it fails.

    WHY THE TWO BELONG TOGETHER AND WHY THEY STAY DISTINCT. Both mean "this item will never
    be collected", which is what the STATUS is for. They differ entirely in WHY, which is
    what the KIND is for: `NO_SIGNAL` is a product gap somebody could close, while
    `NOT_APPLICABLE` is work nobody should do. Mapping `NOT_APPLICABLE` to COLLECTABLE would
    put an inapplicable item on a backlog; collapsing the kinds would lose the difference
    between a gap worth funding and one worth closing as out of scope.
    """
    assert status_for_kind(None) is EvidenceStatus.COLLECTED

    # Derived from the module's own set, not retyped - a second copy of the membership here
    # would be free to disagree with the one `status_for_kind` consults.
    assert NOT_COLLECTABLE_KINDS == {
        EvidenceGapKind.NO_SIGNAL,
        EvidenceGapKind.NOT_APPLICABLE,
    }, (
        f"the not-collectable set changed to {sorted(k.value for k in NOT_COLLECTABLE_KINDS)}. "
        "Adding a member means some gap stopped being outstanding work - which is a product "
        "statement, so it belongs in a diff a reviewer sees."
    )

    for kind in EvidenceGapKind:
        expected = (
            EvidenceStatus.NOT_COLLECTABLE
            if kind in NOT_COLLECTABLE_KINDS
            else EvidenceStatus.COLLECTABLE
        )
        assert status_for_kind(kind) is expected, (
            f"{kind} resolved to the wrong status; a kind in NOT_COLLECTABLE_KINDS must "
            "never read as outstanding work, and one outside it must never read as a "
            "platform gap"
        )


def test_provenance_label_renders_the_source_platforms_own_spelling():
    assert provenance_label(EvidenceProvenance.MANUAL, None) == "Manual"
    assert (
        provenance_label(EvidenceProvenance.AUTO, "govern-fleet-service")
        == "Auto -- govern-fleet-service"
    )
    assert provenance_label(None, None) is None


def test_the_catalog_covers_every_part_of_each_domains_stated_definition():
    """A SPOT CHECK WITH TEETH: each domain's definition names the artefacts clause-side,
    and a domain that silently dropped one would still render a tidy package. Keyed on the
    distinctive noun of each half rather than on prose, so rewording a description does not
    fail this but deleting the item does."""
    wanted = {
        EvidenceDomain.PURPOSE: ("purpose", "permitted actions", "denials"),
        EvidenceDomain.RISK: ("factor scores", "approver"),
        EvidenceDomain.CONTROL: ("intervention", "approval record", "policy decision"),
        EvidenceDomain.OVERSIGHT: ("trace", "online evaluation", "kri"),
        EvidenceDomain.RESILIENCE: ("tested stops", "guardduty", "response"),
        EvidenceDomain.ASSURANCE: ("test results", "digest", "artifact"),
    }
    for domain, nouns in wanted.items():
        blob = " ".join(
            f"{s.name} {s.description}" for s in EVIDENCE_CATALOG[domain]
        ).lower()
        for noun in nouns:
            assert noun in blob, (
                f"{domain.value} has no item covering {noun!r}, which its own clause "
                "definition names"
            )


# ═══════════════ 2. the three states, and the one that must not slip ═══════════════


def test_a_not_collectable_item_is_never_reported_as_collectable_or_collected():
    """DEFECT 1, AND THE WHOLE POINT. Over a fully wired, fully answering fixture, every
    item whose spec declares NO_SIGNAL must still come back not-collectable. A platform gap
    reported as outstanding work puts a bill on somebody who cannot pay it."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    no_signal_ids = {
        s.id for s in all_evidence_specs()
        if s.static_gap_kind is EvidenceGapKind.NO_SIGNAL
    }
    assert no_signal_ids, "fixture is vacuous: no NO_SIGNAL items in the catalog"
    for item_id in sorted(no_signal_ids):
        item = _item(report, item_id)
        assert item.status is EvidenceStatus.NOT_COLLECTABLE, (
            f"{item_id} has no AVA signal but came back {item.status.value} - the two-state "
            "collapse this module exists to prevent"
        )
        assert item.gap_kind is EvidenceGapKind.NO_SIGNAL
        assert item.reason and len(item.reason) > 80
        assert item.source is None, (
            f"{item_id} is not collectable but names a source, which claims a read exists"
        )
        assert item.provenance is None and item.collector is None
        assert item.observed is None


def test_a_not_collectable_item_carries_a_reason_naming_what_is_missing():
    """A reason that could be any item's reason is a shrug. Each must name a concrete
    artefact of the platform - a module, a field, an API or a grep result."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    concrete = (
        "`", "grep", "field", "module", "API", "dimension", "table", "store", "series",
    )
    for item in _all_items(report):
        if item.status is not EvidenceStatus.NOT_COLLECTABLE:
            continue
        assert any(tok in item.reason for tok in concrete), (
            f"{item.id}'s reason names nothing concrete, so nobody can act on or refute "
            f"it: {item.reason[:160]}"
        )


def test_every_non_collected_item_carries_a_reason_and_a_kind():
    for stage in sorted(GOVERNANCE_STAGES, key=lambda s: s.value):
        report = _fully_wired(stage=stage).get_evidence(UC, include_live_signals=True)
        for item in _all_items(report):
            if item.status is EvidenceStatus.COLLECTED:
                assert item.gap_kind is None, f"{item.id}: collected carries no kind"
                assert item.reason is None
                assert item.observed, f"{item.id}: collected must say what was read"
            else:
                assert item.gap_kind is not None, f"{item.id}: needs a kind"
                assert item.reason, f"{item.id}: needs a reason"
                assert item.observed is None, (
                    f"{item.id} is {item.status.value} but carries an `observed` - only a "
                    "collected item has read something"
                )


def test_a_collected_item_says_what_was_read_and_from_where():
    """The source platform authors all 41 of its items in a fixture, artifact filenames and
    all. A collected item here must be traceable to a read."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    collected = [i for i in _all_items(report) if i.status is EvidenceStatus.COLLECTED]
    assert len(collected) >= 8, (
        f"only {len(collected)} items collected on a fully wired fixture - the fixture is "
        "not reaching the collected arms and the rest of this file would be vacuous"
    )
    for item in collected:
        assert item.observed and len(item.observed) > 20
        assert item.source and item.source != SOURCE_NONE
        assert item.provenance is not None


# ═══════════════════════ 3. provenance ═══════════════════════


def test_provenance_is_present_on_every_collected_and_collectable_item():
    """DEFECT 3. Drop the field and a read becomes indistinguishable from a fiction - which
    is the state the source platform's 16 invented engine names leave it in."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    for item in _all_items(report):
        if item.status is EvidenceStatus.NOT_COLLECTABLE:
            continue
        assert item.provenance is not None, (
            f"{item.id} is {item.status.value} with no provenance: a reader cannot tell "
            "whether a machine or a person would produce it"
        )
        assert item.source, f"{item.id} is {item.status.value} with no source"
        if item.provenance is EvidenceProvenance.AUTO:
            assert item.collector, (
                f"{item.id} is auto with no named engine, so the read cannot be re-run"
            )
            assert item.provenance_label == f"Auto -- {item.collector}"
        else:
            assert item.provenance_label == "Manual"


def test_the_concrete_source_is_a_rerunnable_read_not_a_feature_name():
    """A source naming a feature ('the fleet panel') cannot be re-run. The convention is
    `<service-or-store>:<call>`, which the gate engine's SIGNAL_* constants also follow."""
    for spec in all_evidence_specs():
        if spec.source == SOURCE_NONE:
            continue
        assert ":" in spec.source, (
            f"{spec.id} names source {spec.source!r}, which is not a re-runnable read"
        )


# ═══════════════════════ 4. a denied read is never a zero ═══════════════════════


def _denied(message: str) -> ClientError:
    return ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": message}}, "ListFindings"
    )


def test_a_denial_naming_a_principal_is_an_iam_gap_and_never_a_collected_zero():
    """DEFECT 2. An `AccessDeniedException` that names a principal and an action is an IAM
    gap - somebody grants the action. It is an UNKNOWN, not zero findings."""
    svc = _fully_wired(
        guardduty=_FakeGuardDuty(
            raises=_denied(
                "User: arn:aws:sts::1234:assumed-role/ava/x is not authorized to perform: "
                "guardduty:ListFindings"
            )
        )
    )
    item = _item(svc.get_evidence(UC, include_live_signals=True), "EV-RES-03")
    assert item.status is EvidenceStatus.COLLECTABLE, (
        "a denied read came back as something other than an unknown"
    )
    assert item.gap_kind is EvidenceGapKind.READ_FAILED
    assert "DENIED" in item.reason
    assert "IAM gap" in item.reason, (
        "a principal-and-action denial must be reported as an IAM gap, because that is the "
        "remedy: grant the action"
    )
    assert item.observed is None, "nothing was read, so nothing can be observed"


def test_a_denial_saying_your_account_is_a_service_refusal_with_a_different_remedy():
    """THE SUBTLER HALF, and the one this repo has already got wrong in the wild. A denial
    that talks about 'your account' and names no action is the SERVICE refusing, so no IAM
    change can fix it - publishing a grant-IAM hint there is an active trap, because after
    the policy fails to help, suspicion falls on the policy rather than on the hint."""
    svc = _fully_wired(
        guardduty=_FakeGuardDuty(
            raises=_denied(
                "The request failed because your account is not authorized to perform "
                "this operation."
            )
        )
    )
    item = _item(svc.get_evidence(UC, include_live_signals=True), "EV-RES-03")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.READ_FAILED
    assert "SERVICE" in item.reason or "ACCOUNT" in item.reason
    assert "no policy change will fix it" in item.reason
    assert "IAM gap" not in item.reason, (
        "a service-level refusal must NOT be reported as an IAM gap - the demotion is the "
        "whole reason classify_read_error is reused instead of a local code check"
    )


def test_a_denied_read_is_distinguishable_from_a_measured_empty():
    """The two produce different kinds, and that is the distinction the whole surface is
    organised around: READ_FAILED needs a grant or a retry, NO_POPULATION is an answer."""
    denied = _item(
        _fully_wired(
            guardduty=_FakeGuardDuty(raises=_denied("User: arn:x is not authorized"))
        ).get_evidence(UC, include_live_signals=True),
        "EV-RES-03",
    )
    empty = _item(
        _fully_wired(
            guardduty=_FakeGuardDuty(_FakeGuardDutyResponse(total=0))
        ).get_evidence(UC, include_live_signals=True),
        "EV-RES-03",
    )
    assert denied.gap_kind is EvidenceGapKind.READ_FAILED
    assert empty.gap_kind is EvidenceGapKind.NO_POPULATION
    assert denied.gap_kind is not empty.gap_kind
    assert "measured zero" in empty.reason.lower()


def test_a_non_live_response_is_a_read_failure_not_an_empty_catalog():
    """`live=False` means the read did not answer. An empty result under it is the absence
    of a measurement, not the absence of the thing."""
    item = _item(
        _fully_wired(
            guardduty=_FakeGuardDuty(
                _FakeGuardDutyResponse(total=0, live=False, source="unavailable")
            )
        ).get_evidence(UC, include_live_signals=True),
        "EV-RES-03",
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.READ_FAILED


def test_an_unreadable_registry_is_live_false_and_collects_nothing():
    """And it is NOT a 404: 'we cannot tell you' and 'that does not exist' are different
    answers, and a 404 is the wrong one for the first."""
    report = _svc(raises=True).get_evidence(UC)
    assert report is not None, "an unreadable registry must not 404"
    assert report.live is False
    assert report.evidence_expected_at_stage is False
    assert report.no_evidence_expected_reason
    assert "NOT" in report.no_evidence_expected_reason
    assert report.collected_count == 0
    assert report.gap_count == 0, (
        "nothing was evaluated, so nothing can be a gap - a gap count over an unread "
        "registry would invent work"
    )


def test_a_missing_id_on_a_live_registry_is_none_so_the_route_can_404():
    assert _svc([_row(UC)], {UC: _declared()}).get_evidence(UC2) is None
    assert _svc().get_evidence("not-an-anchor") is None


# ═══════════════════ 5. the per-stage expectation ═══════════════════


@pytest.mark.parametrize("stage", sorted(PRE_GOVERNANCE_STAGES, key=lambda s: s.value))
def test_a_pre_governance_stage_expects_nothing_and_reports_zero_gaps(stage):
    """DEFECT 4, AND IT MUST BE ZERO BY CONSTRUCTION. A use case being shaped has attested
    nothing because nothing is asked of it yet, so an empty package there is the RIGHT
    answer. The platform this was ported from renders the opposite: its detail view computes
    a stage index against a nine-item list, so a pre-governance use case yields -1 and every
    checklist row reads as not-done."""
    report = _fully_wired(stage=stage).get_evidence(UC, include_live_signals=True)
    assert report.evidence_expected_at_stage is False
    assert report.no_evidence_expected_reason
    assert "pre-governance" in report.no_evidence_expected_reason
    assert report.gap_count == 0
    assert report.platform_gap_count == 0
    for d in report.domains:
        assert d.expected_count == 0, f"{d.domain} expects something at {stage}"
        assert d.gap_count == 0
        assert d.platform_gap_count == 0
    for item in _all_items(report):
        assert item.expectation is StageExpectation.NOT_EXPECTED_YET


@pytest.mark.parametrize("stage", sorted(TERMINAL_STAGES, key=lambda s: s.value))
def test_a_terminal_stage_reports_the_expectation_as_unknown_not_as_none_expected(stage):
    """A terminal stage is an OUTCOME, not a position - `position_of` returns null for both
    - and the lifecycle row carries the current stage rather than the furthest one reached.
    So the expectation is genuinely unknown. Reporting it as 'none expected' would excuse
    every retired use case from ever having evidenced anything."""
    report = _fully_wired(stage=stage).get_evidence(UC, include_live_signals=True)
    assert report.evidence_expected_at_stage is False
    assert "terminal" in (report.no_evidence_expected_reason or "")
    assert report.gap_count == 0
    for item in _all_items(report):
        assert item.expectation is StageExpectation.EXPECTATION_UNKNOWN


def test_an_ungoverned_use_case_is_distinct_from_a_pre_governance_one():
    """Two different facts: a card somebody placed in the funnel, and one nobody has
    started governing."""
    report = _fully_wired(stage=None).get_evidence(UC, include_live_signals=True)
    assert report.current_stage is None
    assert report.band is None
    assert report.evidence_expected_at_stage is False
    assert "no lifecycle record" in (report.no_evidence_expected_reason or "")
    assert report.gap_count == 0
    pre = _fully_wired(stage=LifecycleStage.IDEATION).get_evidence(UC)
    assert pre.no_evidence_expected_reason != report.no_evidence_expected_reason


def test_an_item_not_yet_expected_is_excluded_from_both_gap_counts():
    """The distinction the whole stage axis exists for: 'no evidence expected here' must be
    a different state from 'evidence expected and missing'."""
    report = _fully_wired(stage=LifecycleStage.SUBMITTED).get_evidence(UC)
    later = [
        i for i in _all_items(report)
        if i.expectation is StageExpectation.NOT_EXPECTED_YET
    ]
    assert later, "fixture is vacuous: nothing is deferred at Submitted"
    for d in report.domains:
        counted = d.gap_count + d.platform_gap_count
        eligible = [
            i for i in d.items
            if i.expectation is StageExpectation.EXPECTED
            and i.status is not EvidenceStatus.COLLECTED
        ]
        assert counted == len(eligible), (
            f"{d.domain}: gap counts include an item that is not expected at this stage"
        )


def test_the_expectation_advances_monotonically_along_the_pipeline():
    """An item expected at stage N must still be expected at N+1. An expectation that
    lapsed would let a use case walk past a gap."""
    ordered = [s for s in LIFECYCLE_STAGES if s in GOVERNANCE_STAGES]
    seen: set = set()
    for stage in ordered:
        now = {
            s.id for s in all_evidence_specs()
            if expectation_for(stage, s.first_expected_at)[0]
            is StageExpectation.EXPECTED
        }
        assert seen <= now, (
            f"at {stage.value} the expectation LAPSED for {sorted(seen - now)} - an item "
            "once expected must stay expected"
        )
        seen = now
    assert len(seen) == len(all_evidence_specs()), (
        "by the last governance stage every catalog item must be expected, or some item is "
        "never asked for at all"
    )


def test_expectation_for_never_raises_on_a_terminal_stage():
    """`position_of` returns None for a terminal stage, and comparing None to an int
    raises. The branch order in `expectation_for` is the contract that prevents it."""
    for stage in list(LIFECYCLE_STAGES) + [None]:
        for spec in all_evidence_specs():
            verdict, reason = expectation_for(stage, spec.first_expected_at)
            assert verdict in StageExpectation
            assert reason and reason.strip()


# ═══════════════════ 6. no fabricated digest ═══════════════════


def test_the_content_hash_is_a_real_sha256_of_the_published_items():
    """DEFECT 5, AND THE WORST ONE AVAILABLE. The source platform emits
    `crypto.getRandomValues(new Uint8Array(32))` labelled 'Integrity Hash (SHA-256)' under
    the claim 'This document is tamper-evident'. That value is unrelated to the bytes it
    claims to authenticate. This one is recomputable, here, from the items published."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    assert report.content_sha256
    assert len(report.content_sha256) == 64
    assert all(c in "0123456789abcdef" for c in report.content_sha256)
    recomputed = content_digest(_all_items(report))
    assert report.content_sha256 == recomputed, (
        "the published digest is not the hash of the published items"
    )
    # And it is really SHA-256 of the canonical blob, not some other digest relabelled.
    canonical = [
        {
            "id": i.id,
            "status": i.status.value,
            "provenance": i.provenance.value if i.provenance else None,
            "collector": i.collector,
            "source": i.source,
            "observed": i.observed,
            "scope": i.scope.value,
            "expectation": i.expectation.value,
        }
        for i in _all_items(report)
    ]
    blob = json.dumps(canonical, sort_keys=True, separators=(",", ":"))
    assert report.content_sha256 == hashlib.sha256(blob.encode("utf-8")).hexdigest()


def test_the_content_hash_changes_when_the_content_changes():
    """A digest that does not move with its content authenticates nothing - which is
    exactly the property the fabricated one had."""
    deployed = _fully_wired(stage=LifecycleStage.DEPLOYED).get_evidence(
        UC, include_live_signals=True
    )
    unread = _fully_wired(stage=LifecycleStage.DEPLOYED).get_evidence(
        UC, include_live_signals=False
    )
    assert deployed.content_sha256 != unread.content_sha256, (
        "the same digest for a fully read and a barely read package means it is not a "
        "function of the content"
    )
    items = _all_items(deployed)
    mutated = [i.model_copy(update={"observed": "tampered"}) for i in items[:1]] + items[1:]
    assert content_digest(mutated) != content_digest(items)


def test_a_random_hex_string_is_not_accepted_as_the_digest():
    """The fabrication gate: a 64-char random hex looks exactly like a SHA-256 and must not
    validate against the content it would claim to cover."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    fabricated = hashlib.sha256(b"unrelated-randomness").hexdigest()
    assert len(fabricated) == 64
    assert report.content_sha256 != fabricated
    assert content_digest(_all_items(report)) != fabricated


def test_the_digest_field_description_refuses_the_tamper_evident_claim():
    """The claim is as load-bearing as the value. A hash that travels unsigned inside the
    document it covers is NOT tamper-evidence, and saying otherwise is what made the source
    platform's field worse than no field - it is load-bearing in a reader's decision not to
    verify."""
    desc = UseCaseEvidenceResponse.model_fields["content_sha256"].description or ""
    assert "NOT TAMPER-EVIDENCE" in desc.upper()
    assert "getRandomValues" in desc, (
        "the description must name the defect it is replacing, or the next author "
        "reintroduces it"
    )


# ═══════════════════ 7. the accounting identities ═══════════════════


@pytest.mark.parametrize(
    "stage",
    [
        LifecycleStage.IDEATION,
        LifecycleStage.SUBMITTED,
        LifecycleStage.RISK_ASSESSED,
        LifecycleStage.ONBOARDING,
        LifecycleStage.DEPLOYED,
        LifecycleStage.DECOMMISSIONED,
        None,
    ],
)
def test_the_status_and_expectation_counts_partition_at_every_stage(stage):
    report = _fully_wired(stage=stage).get_evidence(UC, include_live_signals=True)
    for d in report.domains:
        assert (
            d.collected_count + d.collectable_count + d.not_collectable_count
            == d.total_count
        ), f"{d.domain}: the status counts do not partition"
        assert (
            d.expected_count + d.not_expected_yet_count + d.expectation_unknown_count
            == d.total_count
        ), f"{d.domain}: the expectation counts do not partition"
        assert d.total_count == len(d.items)
        assert d.gap_count + d.platform_gap_count <= d.expected_count
    assert (
        report.collected_count
        + report.collectable_count
        + report.not_collectable_count
        == report.total_count
    )
    assert report.total_count == len(all_evidence_specs())
    assert report.gap_count == sum(d.gap_count for d in report.domains)
    assert report.platform_gap_count == sum(d.platform_gap_count for d in report.domains)


def test_a_gap_is_expected_and_collectable_and_a_platform_gap_is_expected_and_not():
    """The two counts go to different people, so they must never be derivable from each
    other or summed into one 'missing' number."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    for d in report.domains:
        gaps = [
            i for i in d.items
            if i.expectation is StageExpectation.EXPECTED
            and i.status is EvidenceStatus.COLLECTABLE
        ]
        pgaps = [
            i for i in d.items
            if i.expectation is StageExpectation.EXPECTED
            and i.status is EvidenceStatus.NOT_COLLECTABLE
        ]
        assert d.gap_count == len(gaps)
        assert d.platform_gap_count == len(pgaps)


def test_every_catalog_item_appears_exactly_once_in_the_package():
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    ids = [i.id for i in _all_items(report)]
    assert sorted(ids) == sorted(s.id for s in all_evidence_specs())
    assert len(ids) == len(set(ids))


# ═══════════════════ 8. every count has a coverage story ═══════════════════


def test_every_domain_carries_a_non_empty_coverage_note():
    """A collected count of zero with no explanation is the defect: it reads as a measured
    absence when it is usually an unasked question."""
    for stage in (None, LifecycleStage.IDEATION, LifecycleStage.DEPLOYED):
        report = _fully_wired(stage=stage).get_evidence(UC)
        for d in report.domains:
            assert d.coverage_note and len(d.coverage_note) > 40, (
                f"{d.domain} at {stage} publishes counts with no coverage story"
            )
            assert str(d.collected_count) in d.coverage_note


def test_a_zero_collected_count_says_so_explicitly():
    """The one shape that must never be silent."""
    report = _svc([_row(stage=LifecycleStage.DEPLOYED)], {UC: _declared(name=None)}).get_evidence(UC)
    zero = [d for d in report.domains if d.collected_count == 0]
    assert zero, "fixture is vacuous: no domain collected zero"
    for d in zero:
        assert "NOT A MEASURED ABSENCE" in d.coverage_note.upper(), (
            f"{d.domain} reports zero collected with no warning against reading it as a "
            "measured absence"
        )


def test_the_coverage_note_names_the_cause_of_each_shortfall():
    """Four causes need four different remedies, so the note names which one applied."""
    report = _fully_wired().get_evidence(UC, include_live_signals=False)
    notes = " ".join(d.coverage_note for d in report.domains)
    assert "not read" in notes or "did not ask" in notes
    assert "platform gap" in notes
    report_live = _fully_wired().get_evidence(UC, include_live_signals=True)
    notes_live = " ".join(d.coverage_note for d in report_live.domains)
    assert "NO AVA signal" in notes_live


def test_a_pre_governance_domain_note_says_the_shortfall_is_correct():
    report = _fully_wired(stage=LifecycleStage.PROTOTYPE).get_evidence(UC)
    for d in report.domains:
        assert "NO ITEM IN THIS DOMAIN IS EXPECTED YET" in d.coverage_note
        assert "by construction" in d.coverage_note


# ═══════════════════ 9. billable reads are opt-in ═══════════════════


def test_nothing_slow_is_read_unless_asked_for():
    """DEFECT: billable reads paid for on every view. Cost Explorer is not touched at all
    here; the five slow reads are each gated, and the gate is asserted by COUNTING CALLS on
    the fakes rather than by reading the response, because a response can look unread while
    the call was still made and paid for."""
    fleet = _FakeFleet([_agent()])
    audit = _FakeControlAudit(_FakeFeedResponse([_FakeAction(agent_id="agent-1")]))
    posture = _FakePosture(probe=_trail_probe())
    gd = _FakeGuardDuty(_FakeGuardDutyResponse(total=1))
    res = _FakeResilience(_FakeResilienceResponse(_FakeArtifactLimb(reports=1)))
    svc = _svc(
        [_row(stage=LifecycleStage.DEPLOYED)],
        {UC: _declared()},
        fleet=fleet,
        control_audit=audit,
        posture=posture,
        guardduty=gd,
        resilience=res,
        tiering=_FakeTiering(_FakeTierResponse(recorded=_FakeTierRecord())),
    )
    svc.get_evidence(UC, include_live_signals=False)
    assert fleet.calls == 0, "the fleet fan-out was paid for on a default view"
    assert audit.calls == 0
    assert posture.calls == 0
    assert gd.calls == 0
    assert res.calls == 0


def test_the_tier_and_plan_reads_always_run_because_they_are_cheap():
    """They are plain DynamoDB with their own caches, so gating them would cost honesty for
    nothing."""
    tiering = _FakeTiering(_FakeTierResponse(recorded=_FakeTierRecord()))
    svc = _fully_wired(tiering=tiering)
    report = svc.get_evidence(UC, include_live_signals=False)
    assert tiering.calls == 1
    assert _item(report, "EV-RSK-01").status is EvidenceStatus.COLLECTED
    assert _item(report, "EV-PUR-01").status is EvidenceStatus.COLLECTED


def test_a_not_requested_item_is_an_unknown_and_says_it_is_not_an_absence():
    report = _fully_wired().get_evidence(UC, include_live_signals=False)
    item = _item(report, "EV-PUR-04")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.NOT_REQUESTED
    assert "UNKNOWN" in item.reason
    assert "NOT evidence that the artifact does not exist" in item.reason


def test_each_slow_signal_is_read_at_most_once_per_request():
    """Three items share the fleet read; paying for it three times would triple a ~40s
    fan-out."""
    fleet = _FakeFleet([_agent()])
    svc = _fully_wired(fleet=fleet)
    svc.get_evidence(UC, include_live_signals=True)
    assert fleet.calls == 1, f"the fleet was read {fleet.calls} times for one package"


def test_the_board_is_asked_without_the_build_join():
    """Asking it for agent counts would pay the fleet fan-out twice in one request."""
    portfolio = _FakePortfolio([_row()], {UC: _declared()})
    svc = GovernUseCaseEvidenceService(portfolio_service=portfolio)
    svc.get_evidence(UC, include_live_signals=True)
    assert portfolio.include_build_calls == [False]


# ═══════════════════ 10. the wired collectors, per domain ═══════════════════


def test_purpose_collects_the_name_and_owners_and_flags_a_half_owner_record():
    svc = _svc([_row()], {UC: _declared(technical_owner=None)})
    report = svc.get_evidence(UC)
    assert _item(report, "EV-PUR-01").status is EvidenceStatus.COLLECTED
    owners = _item(report, "EV-PUR-02")
    assert owners.status is EvidenceStatus.COLLECTABLE
    assert owners.gap_kind is EvidenceGapKind.PARTIAL_COVERAGE
    assert "no technical owner" in owners.reason


def test_an_unnamed_use_case_is_a_measured_absence_not_an_unread_field():
    item = _item(
        _svc([_row(name=None)], {UC: _declared(name=None)}).get_evidence(UC), "EV-PUR-01"
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.NO_POPULATION
    assert "measured absence" in item.reason


def test_an_all_defaults_record_reports_the_risk_score_as_unscored_not_collected():
    """The portfolio model records the measurement behind this: all ten use cases on the
    reference estate reported risk_score 9 and 'CONDITIONAL GO' purely because the scoring
    model multiplies `6 - min(score)` by itself, so an entirely unscored use case computes
    3x3=9 and lands mid-scale. Publishing that as collected risk evidence would put a
    number nobody chose in front of an auditor."""
    item = _item(
        _svc([_row(risk_score=9, scoring_is_default=True)]).get_evidence(UC), "EV-RSK-03"
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.UNSCORED_DEFAULTS
    assert item.observed is None
    assert "arithmetic" in item.reason


def test_an_unreadable_scoring_provenance_is_a_third_state():
    item = _item(
        _svc([_row(scoring_is_default=None)]).get_evidence(UC), "EV-RSK-03"
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.READ_FAILED


def test_a_provisional_tier_is_a_floor_and_is_not_collected():
    """The tiering module's own field description says a provisional tier is a FLOOR,
    because the tier rule is a max so scoring a missing factor can only RAISE it.
    Publishing a floor as the assessed tier understates risk."""
    record = _FakeTierRecord(
        factor_scores={f"f{i}": (3 if i < 7 else None) for i in range(10)},
        provisional=True,
        unscored_factors=("f7", "f8", "f9"),
    )
    item = _item(
        _fully_wired(tiering=_FakeTiering(_FakeTierResponse(recorded=record))).get_evidence(UC),
        "EV-RSK-01",
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.PARTIAL_COVERAGE
    assert "FLOOR" in item.reason
    assert "PROVISIONAL" in item.reason


def test_an_unsigned_tier_cannot_evidence_the_approver_clause():
    """`approved=False` means the tier is arithmetic rather than a decision - exactly the
    distinction clause 2.2 asks for, so a scored-but-unsigned tier is one item collected
    and one not."""
    record = _FakeTierRecord(approver="")
    svc = _fully_wired(
        tiering=_FakeTiering(_FakeTierResponse(recorded=record, approved=False))
    )
    report = svc.get_evidence(UC)
    assert _item(report, "EV-RSK-01").status is EvidenceStatus.COLLECTED
    approver = _item(report, "EV-RSK-02")
    assert approver.status is EvidenceStatus.COLLECTABLE
    assert approver.gap_kind is EvidenceGapKind.NO_POPULATION
    assert "no approver" in approver.reason


def test_a_missing_tier_record_is_a_measured_absence_and_never_tier_one():
    """RECLASSIFIED 2026-12-01: `NO_POPULATION` -> `NOT_TIERED`, and the old class was wrong
    on this surface's own terms.

    `NO_POPULATION` is the vacuous-truth arm - for when the SUBJECT of the question does not
    exist. Here the subject (the use case) plainly does; what is absent is the ASSESSMENT,
    which is outstanding work rather than a vacuum. `UnmeasurableKind.NOT_TIERED`'s docstring
    makes exactly that argument, so leaving this as NO_POPULATION had the gate surface and
    the evidence surface calling one fact two things - the failure the mirrored enum exists
    to prevent.

    The "not Tier 1" clause is kept and still asserted: it is the more important half and it
    predates the reclassification.
    """
    svc = _fully_wired(tiering=_FakeTiering(_FakeTierResponse(recorded=None)))
    item = _item(svc.get_evidence(UC), "EV-RSK-01")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.NOT_TIERED
    assert "not Tier 1" in item.reason
    assert "no unsigned proposal either" in item.reason


def test_a_scored_but_UNSIGNED_proposal_is_TIER_UNSIGNED_not_untiered():
    """Two of the three parts exist. Saying so beats reporting the artefact as absent.

    The remedy differs from NOT_TIERED's - sign it rather than score it - which is why these
    are separate kinds rather than one "no tier" bucket.
    """
    svc = _fully_wired(
        tiering=_FakeTiering(
            _FakeTierResponse(recorded=None), proposal=_FakeTierProposal()
        )
    )
    item = _item(svc.get_evidence(UC), "EV-RSK-01")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.TIER_UNSIGNED
    assert "NOBODY HAS SIGNED IT" in item.reason
    assert "analyst@example.com" in item.reason
    # And it must NOT be collected: a proposal is not an assignment.
    assert item.status is not EvidenceStatus.COLLECTED


def test_a_PROVISIONAL_proposal_says_the_tier_is_a_floor():
    svc = _fully_wired(
        tiering=_FakeTiering(
            _FakeTierResponse(recorded=None),
            proposal=_FakeTierProposal(unscored_factors=("hard_to_undo", "autonomy_scope")),
        )
    )
    item = _item(svc.get_evidence(UC), "EV-RSK-01")
    assert item.gap_kind is EvidenceGapKind.TIER_UNSIGNED
    assert "FLOOR" in item.reason
    assert "hard_to_undo" in item.reason


def test_an_unreadable_PROPOSAL_store_is_READ_FAILED_not_untiered():
    """NOT_TIERED and TIER_UNSIGNED are indistinguishable without the proposal store.

    They need different things done about them, so neither may be assumed. The signed
    record's absence is still stated as measured in the same reason.
    """
    svc = _fully_wired(
        tiering=_FakeTiering(
            _FakeTierResponse(recorded=None),
            proposal_raises=RuntimeError("proposal store unreachable"),
        )
    )
    item = _item(svc.get_evidence(UC), "EV-RSK-01")
    assert item.gap_kind is EvidenceGapKind.READ_FAILED
    assert "measured absence" in item.reason
    assert "UNKNOWN" in item.reason


def test_a_tiering_service_without_proposal_support_is_READ_FAILED():
    """The version-skew arm. The fix is deploying a matching backend, nothing else."""
    svc = _fully_wired(
        tiering=_FakeTieringNoProposals(_FakeTierResponse(recorded=None))
    )
    item = _item(svc.get_evidence(UC), "EV-RSK-01")
    assert item.gap_kind is EvidenceGapKind.READ_FAILED


def test_a_SIGNED_record_does_not_pay_for_a_proposal_read():
    """The record always wins, so a read that cannot change the outcome is not made.

    A proposal SURVIVES the signature it provenances, so every tier scored in Plan has both
    rows. Reading the proposal anyway would be waste - and an implementation that consulted
    it FIRST would downgrade every signed tier, which is the ordering bug the gate's own
    sweep pins.
    """
    tiering = _FakeTiering(
        _FakeTierResponse(recorded=_FakeTierRecord()), proposal=_FakeTierProposal()
    )
    svc = _fully_wired(tiering=tiering)
    item = _item(svc.get_evidence(UC), "EV-RSK-01")
    assert item.status is EvidenceStatus.COLLECTED
    assert tiering.proposal_calls == 0, (
        "a signed record is the answer, so the proposal store must not be read at all"
    )


def test_kind_prose_covers_every_collectable_kind():
    """FOUND BY READING THE CONSUMER, and it would have been a 500 rather than a cosmetic gap.

    `_summary`'s `_KIND_PROSE[k]` is a direct subscript over the kinds of COLLECTABLE items,
    so a collectable kind with no entry raises KeyError while rendering the evidence summary.
    Every use case in the estate is currently untiered, so the first read after the REQ-07
    rewiring would have thrown.

    TOTALITY IS OVER THE COLLECTABLE KINDS, NOT THE WHOLE ENUM, and the set is DERIVED from
    `NOT_COLLECTABLE_KINDS` rather than listed here - a hand-kept list would let a future
    kind be added to the enum and silently omitted from both. `NOT_APPLICABLE` is legitimately
    absent because it is not collectable and takes the other branch.
    """
    from models.govern_use_case_evidence import NOT_COLLECTABLE_KINDS
    from services.govern_use_case_evidence_service import _KIND_PROSE

    collectable = set(EvidenceGapKind) - set(NOT_COLLECTABLE_KINDS)
    missing = sorted(k.value for k in collectable - set(_KIND_PROSE))
    assert not missing, (
        f"_KIND_PROSE has no entry for collectable kind(s) {missing}; `_KIND_PROSE[k]` is a "
        "direct subscript, so this is a KeyError in the evidence summary, not a wording gap"
    )

    # DELIBERATELY ONE-DIRECTIONAL, and the other direction was tried and withdrawn. A first
    # version of this test also asserted that no NOT_COLLECTABLE kind appears in the table,
    # and it went red on a PRE-EXISTING `NO_SIGNAL` entry - which is not a defect. A surplus
    # entry cannot cause the KeyError this test exists to prevent; it costs a line and it
    # would already be correct if that kind were ever reclassified as collectable. Asserting
    # against it would have meant deleting a harmless safety net to satisfy a gate invented
    # minutes earlier, which is the wrong way round: the test was wrong, not the table.
    #
    # So the property is "every kind that can ARRIVE has prose", never "the table is exactly
    # the arriving set". Missing entries break the app; spare ones do not.


def test_an_unreadable_tier_store_is_unknown_not_untiered():
    svc = _fully_wired(
        tiering=_FakeTiering(_FakeTierResponse(live=False, source="unavailable"))
    )
    item = _item(svc.get_evidence(UC), "EV-RSK-01")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.READ_FAILED
    assert "UNKNOWN" in item.reason
    assert "not the same as un-tiered" in item.reason


def test_guardrail_attachment_is_unmeasured_when_an_agent_exposes_no_field():
    """`has_policy` is TRI-STATE. None is UNMEASURED, not false: an AgentCore runtime's
    `GetAgentRuntime` exposes no guardrail field at all."""
    svc = _fully_wired(fleet=_FakeFleet([_agent(has_policy=None)]))
    item = _item(svc.get_evidence(UC, include_live_signals=True), "EV-CTL-01")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.PARTIAL_COVERAGE
    assert "UNKNOWN, not false" in item.reason


def test_a_measured_absence_of_a_guardrail_names_the_agents():
    svc = _fully_wired(fleet=_FakeFleet([_agent("a1", has_policy=False), _agent("a2")]))
    item = _item(svc.get_evidence(UC, include_live_signals=True), "EV-CTL-01")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert "a1" in item.reason
    assert "measured absence" in item.reason


def test_an_empty_agent_population_is_not_a_satisfied_control():
    """`all([])` being True in Python is exactly how a control like this gets reported as
    satisfied by accident."""
    svc = _fully_wired(fleet=_FakeFleet([]))
    item = _item(svc.get_evidence(UC, include_live_signals=True), "EV-CTL-01")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.NO_POPULATION
    assert "NOT A SATISFIED CONTROL" in item.reason.upper()


def test_an_unreadable_tag_makes_the_attributed_set_a_floor():
    """An agent whose tag read was DENIED also has a null use-case id, so testing the id
    first would file 'we could not look' under 'carries no tag'."""
    svc = _fully_wired(
        fleet=_FakeFleet([_agent("a1"), _agent("a2", scope_live=False, scope_use_case_id=None)])
    )
    item = _item(svc.get_evidence(UC, include_live_signals=True), "EV-PUR-04")
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.PARTIAL_COVERAGE
    assert "FLOOR" in item.reason


def test_a_tested_stop_is_collected_only_for_a_performed_non_dry_run_action():
    """A DRY RUN IS NOT A TESTED STOP. The route only records a live action, but an
    evidence item claiming containment was exercised must not rest on that invariant
    holding in another module."""
    collected = _item(
        _fully_wired().get_evidence(UC, include_live_signals=True), "EV-RES-01"
    )
    assert collected.status is EvidenceStatus.COLLECTED
    assert "performed" in collected.observed

    dry = _item(
        _fully_wired(
            control_audit=_FakeControlAudit(
                _FakeFeedResponse([_FakeAction(agent_id="agent-1", dry_run=True)])
            )
        ).get_evidence(UC, include_live_signals=True),
        "EV-RES-01",
    )
    assert dry.status is EvidenceStatus.COLLECTABLE
    assert dry.gap_kind is EvidenceGapKind.NO_POPULATION
    assert "never been exercised" in dry.reason


def test_a_stop_naming_another_use_cases_agent_is_not_attributed_here():
    item = _item(
        _fully_wired(
            control_audit=_FakeControlAudit(
                _FakeFeedResponse([_FakeAction(agent_id="somebody-elses-agent")])
            )
        ).get_evidence(UC, include_live_signals=True),
        "EV-RES-01",
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.NO_POPULATION


def test_an_in_memory_control_feed_is_not_durable_enough_to_collect():
    """`ControlAuditReceipt.live` is about the DynamoDB write. A row in the process's memory
    buffer evaporates on restart, and an evidence item collected off one is not
    reproducible."""
    item = _item(
        _fully_wired(
            control_audit=_FakeControlAudit(
                _FakeFeedResponse([_FakeAction(agent_id="agent-1")], source="memory")
            )
        ).get_evidence(UC, include_live_signals=True),
        "EV-RES-01",
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.PARTIAL_COVERAGE
    assert "not survive a restart" in item.reason


def test_a_truncated_control_feed_makes_the_stop_count_a_floor():
    item = _item(
        _fully_wired(
            control_audit=_FakeControlAudit(
                _FakeFeedResponse([_FakeAction(agent_id="agent-1")], total=99)
            )
        ).get_evidence(UC, include_live_signals=True),
        "EV-RES-01",
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert "FLOOR" in item.reason


def test_cloudtrail_validation_and_digest_delivery_are_separate_items():
    """Validation being ENABLED and a digest being DELIVERED are different claims, and
    neither is a VERIFIED digest. Three rungs, three items, and the strongest is not
    collectable."""
    svc = _fully_wired(posture=_FakePosture(probe=_trail_probe(trails=2, validated=1, digests=0)))
    report = svc.get_evidence(UC, include_live_signals=True)
    validation = _item(report, "EV-ASR-01")
    digest = _item(report, "EV-ASR-02")
    verified = _item(report, "EV-ASR-03")
    assert validation.status is EvidenceStatus.COLLECTABLE
    assert "1 of 2" in validation.reason
    assert digest.status is EvidenceStatus.COLLECTABLE
    assert verified.status is EvidenceStatus.NOT_COLLECTABLE, (
        "a cryptographically verified digest chain must stay not-collectable - no boto3 API "
        "offers one and this platform reads no digest object"
    )
    assert "validate-logs" in verified.reason


def test_an_account_scoped_collected_item_says_so_and_carries_the_scope_field():
    """A real, useful fact that is NOT about this use case. The scope field is what stops a
    renderer drawing it as an attestation about the use case."""
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    for item_id in ("EV-ASR-01", "EV-ASR-02", "EV-ASR-04", "EV-RES-03"):
        item = _item(report, item_id)
        assert item.scope is EvidenceScope.ACCOUNT, f"{item_id} must be account-scoped"
        if item.status is EvidenceStatus.COLLECTED:
            assert "ACCOUNT-SCOPED" in item.observed, (
                f"{item_id} is collected without saying it is about the account"
            )


def test_use_case_scoped_items_are_the_majority_and_are_labelled():
    uc_scoped = [s for s in all_evidence_specs() if s.scope is EvidenceScope.USE_CASE]
    acct = [s for s in all_evidence_specs() if s.scope is EvidenceScope.ACCOUNT]
    assert len(uc_scoped) > len(acct)
    assert len(acct) >= 3, "the account-scoped set is the one most easily over-read"


def test_the_artifact_catalog_is_collected_but_its_content_is_not():
    report = _fully_wired().get_evidence(UC, include_live_signals=True)
    catalog = _item(report, "EV-ASR-04")
    content = _item(report, "EV-ASR-05")
    assert catalog.status is EvidenceStatus.COLLECTED
    assert "397" in catalog.observed
    assert content.status is EvidenceStatus.NOT_COLLECTABLE
    assert "termToken" in content.reason


def test_a_starved_artifact_limb_is_unmeasured_not_zero():
    """A limb cut short by the shared 40s deadline reports unmeasured. Publishing its
    absent count as zero would claim the account has no assurance reports."""
    item = _item(
        _fully_wired(
            resilience=_FakeResilience(
                _FakeResilienceResponse(
                    _FakeArtifactLimb(status="unmeasured", reports=None, note="deadline")
                )
            )
        ).get_evidence(UC, include_live_signals=True),
        "EV-ASR-04",
    )
    assert item.status is EvidenceStatus.COLLECTABLE
    assert item.gap_kind is EvidenceGapKind.READ_FAILED
    assert "not measured" in item.reason


def test_a_missing_optional_service_degrades_only_its_own_items():
    """An evidence package that cannot be BUILT because one signal module failed to import
    would be worse than one reporting that signal as unread."""
    svc = _svc([_row()], {UC: _declared()})  # nothing but the portfolio
    report = svc.get_evidence(UC, include_live_signals=True)
    assert report is not None
    assert _item(report, "EV-PUR-01").status is EvidenceStatus.COLLECTED
    for item_id in ("EV-PUR-04", "EV-CTL-01", "EV-RES-01", "EV-RES-03", "EV-ASR-01"):
        item = _item(report, item_id)
        assert item.status is EvidenceStatus.COLLECTABLE
        assert item.gap_kind is EvidenceGapKind.READ_FAILED
        assert "wired" in item.reason


# ═══════════════════ 11. the taxonomy endpoint ═══════════════════


def test_the_taxonomy_lists_every_item_once_split_into_two_buckets():
    tax = _svc().get_taxonomy()
    assert tax.live is True
    assert tax.domain_count == 6
    assert tax.item_count == len(all_evidence_specs())
    ids = [
        s.id for d in tax.domains
        for s in list(d.signals_available) + list(d.signals_unavailable)
    ]
    assert sorted(ids) == sorted(s.id for s in all_evidence_specs())
    assert tax.available_count + tax.unavailable_count == tax.item_count
    for d in tax.domains:
        assert d.available_count + d.unavailable_count == d.total_count
        assert d.clauses == list(DOMAIN_CLAUSES[d.domain])


def test_every_unavailable_taxonomy_signal_states_a_reason():
    """This list is the platform's own gap register. An entry with no reason beside it is
    the shrug the three-state model exists to remove."""
    tax = _svc().get_taxonomy()
    assert tax.unavailable_count > 0
    for d in tax.domains:
        for sig in d.signals_unavailable:
            assert sig.gap_reason and len(sig.gap_reason) > 80, (
                f"{sig.id} is unavailable with no usable reason"
            )


def test_the_taxonomy_separates_a_join_gap_from_a_product_gap():
    """They go to different people: a join gap closes with a local code change, a product
    gap needs the platform extended."""
    tax = _svc().get_taxonomy()
    unavailable = [s for d in tax.domains for s in d.signals_unavailable]
    buildable = [s for s in unavailable if s.collectable_in_principle]
    product = [s for s in unavailable if not s.collectable_in_principle]
    assert buildable, "no join gaps reported - the distinction would be untested"
    assert product, "no product gaps reported"
    for sig in buildable:
        assert sig.source, "a join gap must name the read it would be"
    for sig in product:
        assert sig.source is None, (
            f"{sig.id} has no signal but names a source, which promises a read"
        )
    assert "JOIN GAPS" in (tax.note or "")


def test_the_taxonomy_declares_which_items_are_billable():
    tax = _svc().get_taxonomy()
    assert tax.billable_count > 0
    declared = {
        s.id for d in tax.domains for s in d.signals_available if s.needs_live_signals
    }
    assert len(declared) == tax.billable_count
    assert declared == {
        s.id for s in all_evidence_specs()
        if s.needs_live_signals and s.static_gap_kind is None
    }


def test_the_taxonomy_says_nothing_about_any_use_case():
    """It describes the PLATFORM. An item listed as available is one AVA knows how to read,
    not one that has been read."""
    tax = _svc().get_taxonomy()
    assert "PLATFORM" in (tax.note or "")
    assert "not one that has been read" in (tax.note or "")


# ═══════════════════ 12. the routes ═══════════════════


@pytest.fixture
def client(monkeypatch):
    """A bare app carrying only this router, with RBAC overridden.

    `monkeypatch.setattr` on the ROUTE MODULE's builder, with `raising=True`: the standing
    failure in this repo is a test that patches a GUESSED attribute, silently patches
    nothing, and reaches a live table. A rename of `get_evidence_service` fails this fixture
    loudly instead.

    `require_role` returns a FRESH closure per call, so overriding it by
    `require_role(Role.VIEWER)` does not match the object the router captured. Each route's
    declared dependency is walked and overridden instead, which is the pattern the sibling
    gate and control-audit tests already use for the same reason.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    svc = _fully_wired()
    monkeypatch.setattr(route_mod, "get_evidence_service", lambda: svc, raising=True)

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


def test_the_taxonomy_route_is_reachable_and_not_shadowed(client):
    """`/evidence/taxonomy` must not bind as `/{use_case_id}/...`. The symptom of that
    failure is a 404 whose message talks about anchor format."""
    resp = _get(client, "/evidence/taxonomy")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["domain_count"] == 6
    assert len(body["domains"]) == 6
    assert body["item_count"] == len(all_evidence_specs())
    assert "anchor" not in resp.text[:400]


def test_the_per_use_case_evidence_route_is_reachable(client):
    resp = _get(client, f"/{UC}/evidence")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["use_case_id"] == UC
    assert len(body["domains"]) == 6
    assert body["content_sha256"]


def test_the_evidence_route_404s_on_an_unknown_id(client):
    resp = _get(client, f"/{UC2}/evidence")
    assert resp.status_code == 404
    assert "registry" in resp.json()["detail"]


def test_the_evidence_route_defaults_the_live_signal_flag_off(client):
    """A default GET must not start a minute-long fan-out."""
    body = _get(client, f"/{UC}/evidence").json()
    purpose = next(d for d in body["domains"] if d["domain"] == "purpose")
    agents = next(i for i in purpose["items"] if i["id"] == "EV-PUR-04")
    assert agents["gap_kind"] == "not-requested"
    body_live = _get(client, f"/{UC}/evidence?include_live_signals=true").json()
    purpose_live = next(d for d in body_live["domains"] if d["domain"] == "purpose")
    agents_live = next(i for i in purpose_live["items"] if i["id"] == "EV-PUR-04")
    assert agents_live["gap_kind"] != "not-requested"


def test_both_new_routes_publish_the_honesty_triple(client):
    for path in ("/evidence/taxonomy", f"/{UC}/evidence"):
        body = _get(client, path).json()
        assert "live" in body and "source" in body and "note" in body, (
            f"{path} omits part of the live/source/note triple"
        )


def test_the_new_handlers_are_sync_and_the_module_keeps_its_rationale():
    """SYNC ON PURPOSE. Every handler here does blocking DynamoDB or AWS I/O; an
    `async def` would run it on the event loop and block every other request in the process
    for the duration. `tests/test_api_route_handlers_are_sync.py` is the real gate and it
    pins the comment itself, so this is a local tripwire for the two handlers added here."""
    import inspect
    from pathlib import Path

    from api.routes import govern_use_case_portfolio as route_mod

    for fn in (route_mod.get_evidence_taxonomy, route_mod.get_evidence):
        assert not inspect.iscoroutinefunction(fn), f"{fn.__name__} must be a plain def"
    src = Path(route_mod.__file__).read_text(encoding="utf-8")
    assert "SYNC ON PURPOSE" in src
