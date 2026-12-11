"""Gates for the Govern-owned use-case lifecycle axis, its store, and the portfolio join.

WHAT THESE TESTS ARE FOR
------------------------
Every assertion here defends a claim the module makes about ITS OWN HONESTY, because the
cheap wrong answer is available for all of them:

  * an absent lifecycle record reported as stage Ideation (a decision nobody made),
  * a terminal stage drawn as the thirteenth step of a funnel,
  * an unreadable tag added to the untagged count (an IAM gap read as attribution),
  * a not-asked zero rendered as a measured zero,
  * `days_in_stage` substituted with `created_at` (a time nobody observed),
  * a use case silently dropped from the board by failing to classify it,
  * `drop_from_previous` coming back and publishing -1 as a funnel shape.

The source platform this axis was ported from redeclares its stage list in six files at
three different lengths, and that is already a live bug there. So the first test is an
accounting identity over the bands plus an AST check that the governance band is DERIVED,
not retyped - the only two things that can stop that drift happening here.

NO AWS. Every lifecycle service is constructed with `table_name=''` (the in-memory path,
which reports `source="memory"`) or has `_table` set to a fake object, which is the
attribute `_get_table` actually consults. Nothing constructs a boto3 client, so
`conftest._DynamoDBWriteBlocked` never has anything to fire on.
"""

from __future__ import annotations

import ast
import inspect
import json
import types
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from pydantic import BaseModel

from core import ttl_cache
from core.use_case_scope import DeclaredGovernance
from models.prioritization import Scores
import models.govern_use_case_lifecycle as lifecycle_models
from models.govern_use_case_lifecycle import (
    GOVERNANCE_STAGES,
    LIFECYCLE_STAGES,
    LIFECYCLE_TRANSITIONS,
    PIPELINE_STAGES,
    PRE_GOVERNANCE_STAGES,
    PROMOTION_TARGET,
    STAGES_REQUIRING_REASON,
    TERMINAL_STAGES,
    LifecycleStage,
    LifecycleTransitionError,
    LifecycleTransitionRequest,
    StageHistoryEntry,
    UseCaseLifecycle,
    band_of,
    is_lifecycle_transition_legal,
    is_promotion,
    new_lifecycle,
    position_of,
)
from models.govern_use_case_portfolio import (
    UseCasePortfolioRow,
    UseCaseStageBucket,
)
from services.govern_use_case_lifecycle_service import (
    GovernUseCaseLifecycleService,
    LifecycleConflictError,
    LifecycleStoreUnavailableError,
)
from services.govern_use_case_portfolio_service import (
    PLAN_OUT_OF_SCOPE,
    GovernUseCasePortfolioService,
    _agent_rows,
    _funnel,
    _score_leaves,
)

S = LifecycleStage
ACTOR = "operator@example.test"


# ───────────────────────────── fixtures and fakes ─────────────────────────────


@pytest.fixture(autouse=True)
def _clean_cache():
    """`core.ttl_cache` is process-global and keyed by table name.

    `all_lifecycles()` caches only a `dynamodb` result, so the memory path cannot leak -
    but the fake-table tests DO cache, and pytest-randomly varies order deliberately.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _uc(n: int) -> str:
    """A well-formed anchor: `uc-` plus exactly 10 lowercase hex characters."""
    return f"uc-{n:010x}"


class _FakeTable:
    """Stands in for a boto3 Table. Records every call so paging/caching is testable."""

    def __init__(self, items=None, query_error=None, put_error=None, pages=None):
        self.items = items or []
        self.query_error = query_error
        self.put_error = put_error
        self.pages = pages
        self.query_calls: List[Dict[str, Any]] = []
        self.put_calls: List[Dict[str, Any]] = []

    def query(self, **kwargs):
        self.query_calls.append(kwargs)
        if self.query_error is not None:
            raise self.query_error
        if self.pages is not None:
            return self.pages[len(self.query_calls) - 1]
        return {"Items": self.items}

    def put_item(self, **kwargs):
        self.put_calls.append(kwargs)
        if self.put_error is not None:
            raise self.put_error
        return {}


def _client_error(code: str = "ProvisionedThroughputExceededException") -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": "fixture"}}, "Query")


def _mem_service() -> GovernUseCaseLifecycleService:
    """The intended unit-test mode: no table configured, so the dict IS the store."""
    return GovernUseCaseLifecycleService(table_name="")


def _table_service(table: _FakeTable, name: str) -> GovernUseCaseLifecycleService:
    """A service wired to a fake table.

    `_table` is the attribute `_get_table()` actually consults, so setting it short-circuits
    client construction entirely. The table NAME is still unique per test because it is the
    TTL cache key.
    """
    svc = GovernUseCaseLifecycleService(table_name=name)
    svc._table = table
    return svc


def _req(
    to_stage: LifecycleStage,
    reason: Optional[str] = None,
    expected: Optional[LifecycleStage] = None,
    actor: str = ACTOR,
) -> LifecycleTransitionRequest:
    return LifecycleTransitionRequest(
        to_stage=to_stage, actor=actor, reason=reason, expected_current_stage=expected
    )


def _walk(svc, uc_id: str, stages: List[LifecycleStage]) -> None:
    """Drive REAL transitions, so the history under test is the history the code writes."""
    for stage in stages:
        reason = "fixture reason" if stage in STAGES_REQUIRING_REASON else None
        svc.transition(uc_id, _req(stage, reason=reason))


class _FakeResolver:
    """Stands in for `UseCaseScopeResolver`, which the portfolio only asks for one thing."""

    def __init__(self, declared: Dict[str, DeclaredGovernance], live: bool = True, note: str = ""):
        self._declared = declared
        self._live = live
        self._note = note
        self.calls = 0

    def governance_map(self):
        self.calls += 1
        return dict(self._declared), self._live, self._note


def _declared(uc_id: str, **kw) -> DeclaredGovernance:
    return DeclaredGovernance(use_case_id=uc_id, name=kw.pop("name", f"UC {uc_id}"), **kw)


def _registry(*uc_ids: str, **kw) -> Dict[str, DeclaredGovernance]:
    return {u: _declared(u, **kw) for u in uc_ids}


class _FakeFleet:
    """Stands in for the fleet service. Counts reads, because include_build=False must pay 0."""

    def __init__(self, inventory=None, error=None):
        self.inventory = inventory
        self.error = error
        self.calls = 0

    def _fetch_all_agents(self):
        """Mirrors the REAL accessor the service calls, name and all.

        Was `get_inventory()` until 2026-11-24, which is what the service called then - and
        calling it was the bug: `get_inventory` returns a FleetInventoryResponse of
        `by_model: List[InventoryRow]`, i.e. model breakdowns with no `scope_live` or
        `scope_use_case_id` on them, so the build join read UNPARSED for every use case.
        A fake that mirrors the wrong method cannot catch that, which is why this one is
        named after the method the service actually uses.

        `_fetch_all_agents` is private on the real service; the service's own comment
        explains why it is used anyway (it is the only accessor returning per-agent dicts
        after the use-case tag has been resolved onto them).
        """
        self.calls += 1
        if self.error is not None:
            raise self.error
        return self.inventory


def _inventory(*agents: Dict[str, Any]):
    """The REAL shape: `_fetch_all_agents` returns `(agents, live, note, provenance)`.

    A SimpleNamespace with an `agents` attribute until 2026-11-24. `_agent_rows` still
    accepts that shape and its own parametrised tests still cover it - but the fixture the
    service-level tests run through now matches what the fleet service actually returns, so
    a change to that contract shows up here rather than only in production.
    """
    return (list(agents), True, "", None)


class _FakeScoreTable:
    """Stands in for the raw prioritization table used by the unscored check only."""

    def __init__(self, items=None, error=None):
        self.items = items or []
        self.error = error
        self.scan_calls: List[Dict[str, Any]] = []

    def scan(self, **kwargs):
        self.scan_calls.append(kwargs)
        if self.error is not None:
            raise self.error
        return {"Items": self.items}


def _nested_scores(default: Optional[int] = None, override: Optional[tuple] = None):
    """The REAL `Scores` default, dumped from the model rather than retyped here.

    Derived on purpose: a hand-typed fixture shape is the unsafe-list defect this repo has
    29 recorded instances of. Dumping `Scores()` means a seventh dimension, a 27th
    sub-criterion or a changed default all travel into this fixture automatically, instead
    of leaving the gate testing a shape the product no longer has.

    `override` is (dimension, criterion, value).
    """
    base = Scores().model_dump()
    out: Dict[str, Any] = {
        dim: {crit: (default if default is not None else value) for crit, value in sub.items()}
        for dim, sub in base.items()
    }
    if override is not None:
        dim, crit, value = override
        assert dim in out, f"{dim} is not a scoring dimension; the model has {sorted(out)}"
        assert crit in out[dim], f"{crit} is not a criterion of {dim}"
        out[dim][crit] = value
    return out


def _score_item(uc_id: str, scores: Optional[Dict[str, Any]], **extra) -> Dict[str, Any]:
    body: Dict[str, Any] = dict(extra)
    if scores is not None:
        body["scores"] = scores
    return {"use_case_id": uc_id, "data": json.dumps(body)}


def _portfolio(
    lifecycle_service=None,
    registry: Optional[Dict[str, DeclaredGovernance]] = None,
    gov_live: bool = True,
    gov_note: str = "",
    fleet=None,
    prioritization_table=None,
    tiering=None,
    business_cases=None,
) -> GovernUseCasePortfolioService:
    return GovernUseCasePortfolioService(
        lifecycle_service=lifecycle_service or _mem_service(),
        scope_resolver=_FakeResolver(registry or {}, live=gov_live, note=gov_note),
        fleet_service=fleet,
        prioritization_table=prioritization_table,
        tiering_service=tiering,
        # ADDED 2026-11-29 and it is the reason this parameter exists at all: until then
        # EVERY fixture in this file left the business-case service None, so the only
        # branch any test crossed was the one where the read does not answer. The
        # `business_case_count` derive could be inverted and the whole file stayed green,
        # because both arms returned 0 over an unwired store.
        business_case_service=business_cases,
    )


class _FakeBusinessCase:
    """A stored business case as `_value_join` reads it: `getattr` only, no pydantic.

    `computed` is None on purpose - the financial block is optional on a draft, and the
    service reaches it through nested `getattr`, so a None here exercises that path rather
    than hiding it behind a fully-populated fixture.
    """

    def __init__(self, bc_id: str, uc_id: Optional[str], status: str = "draft"):
        self.business_case_id = bc_id
        self.scope_use_case_id = uc_id
        self.status = status
        self.computed = None


class _FakeBusinessCaseStore:
    """The business-case service's one method the portfolio uses."""

    def __init__(self, cases, error: Optional[Exception] = None):
        self._cases = list(cases)
        self.error = error
        self.calls = 0

    def list(self):
        self.calls += 1
        if self.error is not None:
            raise self.error
        return list(self._cases)


class _FakeTierRecord:
    """A recorded tier as the board reads it: attribute access via `getattr` only."""

    def __init__(self, tier, *, label=None, approver="Risk Officer"):
        self.tier = tier
        self.tier_label = label or (f"Tier {tier}" if tier is not None else None)
        self.approver = approver


class _FakeTierSnapshot:
    def __init__(self, records, live=True, source="dynamodb"):
        self.records = records
        self.live = live
        self.source = source


class _FakeTiering:
    """Stands in for `GovernUseCaseTieringService.all_tier_records` on the board.

    `unrecognised=True` returns a snapshot whose `records` is not a dict - the arm that must
    read as UNKNOWN rather than as an empty store.
    """

    def __init__(self, records=None, *, raises=False, unrecognised=False, live=True,
                 source="dynamodb"):
        self._records = {} if records is None else records
        self._raises = raises
        self._unrecognised = unrecognised
        self._live = live
        self._source = source
        self.calls = 0

    def all_tier_records(self):
        self.calls += 1
        if self._raises:
            raise RuntimeError("tier store unreachable")
        if self._unrecognised:
            return _FakeTierSnapshot(["not", "a", "dict"])
        return _FakeTierSnapshot(self._records, live=self._live, source=self._source)


def _bucket(funnel: List[UseCaseStageBucket], stage: LifecycleStage) -> UseCaseStageBucket:
    matches = [b for b in funnel if b.stage == stage]
    assert len(matches) == 1, f"{stage.value} appears {len(matches)} times in the funnel"
    return matches[0]


def _row(uc_id: str, stage: Optional[LifecycleStage]) -> UseCasePortfolioRow:
    return UseCasePortfolioRow(
        use_case_id=uc_id, stage=stage, governed=stage is not None, agents_complete=False
    )


def _module_assign(name: str) -> ast.AnnAssign:
    """The module-level annotated assignment for `name`, as AST."""
    tree = ast.parse(inspect.getsource(lifecycle_models))
    for node in tree.body:
        if isinstance(node, ast.AnnAssign) and getattr(node.target, "id", None) == name:
            return node
    raise AssertionError(f"{name} is not a module-level annotated assignment")


# ════════════════════════ 1. the bands partition the axis ════════════════════════


def test_the_three_bands_partition_the_axis_exactly():
    """The accounting identity that stops a stage list drifting across files.

    The source platform redeclares its stage list in six files at three different lengths,
    and a detail view there computes position -1 for every pre-governance use case as a
    direct result. One axis, three disjoint bands, nothing left over.
    """
    assert len(LIFECYCLE_STAGES) == 14
    assert len(set(LIFECYCLE_STAGES)) == 14, "the axis must not repeat a stage"

    assert (
        len(PRE_GOVERNANCE_STAGES) + len(GOVERNANCE_STAGES) + len(TERMINAL_STAGES)
        == len(LIFECYCLE_STAGES)
        == 14
    )
    assert len(PRE_GOVERNANCE_STAGES) == 3
    assert len(GOVERNANCE_STAGES) == 9
    assert len(TERMINAL_STAGES) == 2

    # Disjoint, pairwise.
    assert PRE_GOVERNANCE_STAGES & GOVERNANCE_STAGES == frozenset()
    assert PRE_GOVERNANCE_STAGES & TERMINAL_STAGES == frozenset()
    assert GOVERNANCE_STAGES & TERMINAL_STAGES == frozenset()

    # Exhaustive.
    assert (
        PRE_GOVERNANCE_STAGES | GOVERNANCE_STAGES | TERMINAL_STAGES
        == frozenset(LIFECYCLE_STAGES)
    )

    # And every stage lands in exactly one band, by both routes: the frozensets and
    # `band_of`, which must never become a second table.
    for stage in LIFECYCLE_STAGES:
        memberships = [
            stage in PRE_GOVERNANCE_STAGES,
            stage in GOVERNANCE_STAGES,
            stage in TERMINAL_STAGES,
        ]
        assert sum(memberships) == 1, f"{stage.value} is in {sum(memberships)} bands"
        assert band_of(stage) in {"pre-governance", "governance", "terminal"}
    assert {band_of(s) for s in TERMINAL_STAGES} == {"terminal"}
    assert {band_of(s) for s in PRE_GOVERNANCE_STAGES} == {"pre-governance"}
    assert {band_of(s) for s in GOVERNANCE_STAGES} == {"governance"}


def test_governance_band_and_pipeline_are_derived_from_the_axis_not_retyped():
    """Asserted over the AST, because the set identity alone also holds for a retyped list.

    A hand-typed `frozenset({...})` that happens to be correct today passes every value
    assertion and then drifts the next time a stage is added. The property that cannot
    drift is that the declaration ITERATES the axis.
    """
    gov = _module_assign("GOVERNANCE_STAGES")
    assert isinstance(gov.value, ast.Call), "GOVERNANCE_STAGES must be built, not a literal"
    assert getattr(gov.value.func, "id", None) == "frozenset"
    assert len(gov.value.args) == 1
    comp = gov.value.args[0]
    assert isinstance(
        comp, (ast.GeneratorExp, ast.SetComp, ast.ListComp)
    ), "GOVERNANCE_STAGES must be a comprehension over the axis, not a retyped membership list"
    assert [getattr(g.iter, "id", None) for g in comp.generators] == ["LIFECYCLE_STAGES"]

    pipe = _module_assign("PIPELINE_STAGES")
    assert isinstance(pipe.value, ast.Call)
    assert getattr(pipe.value.func, "id", None) == "tuple"
    pipe_comp = pipe.value.args[0]
    assert isinstance(pipe_comp, (ast.GeneratorExp, ast.ListComp))
    assert [getattr(g.iter, "id", None) for g in pipe_comp.generators] == ["LIFECYCLE_STAGES"]

    # And the derived values themselves.
    assert GOVERNANCE_STAGES == frozenset(
        s for s in LIFECYCLE_STAGES if s not in TERMINAL_STAGES and s not in PRE_GOVERNANCE_STAGES
    )
    assert PIPELINE_STAGES == tuple(s for s in LIFECYCLE_STAGES if s not in TERMINAL_STAGES)
    assert len(PIPELINE_STAGES) == 12


def test_terminal_stages_are_exactly_the_two_outcomes_and_the_axis_order_is_pinned():
    assert TERMINAL_STAGES == frozenset({S.SUSPENDED, S.DECOMMISSIONED})
    assert PRE_GOVERNANCE_STAGES == frozenset({S.IDEATION, S.PROTOTYPE, S.PROVE_VALUE})
    # Cardinality pin on the ORDER: the funnel is drawn along it and a reorder is silent.
    assert [s.value for s in LIFECYCLE_STAGES] == [
        "Ideation",
        "Prototype",
        "Prove Value",
        "Submitted",
        "Risk Assessed",
        "Threat Modeled",
        "Evaluated",
        "Reviewed",
        "Approved",
        "Onboarding",
        "Deployed",
        "Revalidated",
        "Suspended",
        "Decommissioned",
    ]


# ════════════════════════ 2. transition legality, all of it ════════════════════════


def test_one_step_forward_is_legal_for_every_adjacent_pipeline_pair():
    for i in range(len(PIPELINE_STAGES) - 1):
        current, nxt = PIPELINE_STAGES[i], PIPELINE_STAGES[i + 1]
        assert is_lifecycle_transition_legal(current, nxt), f"{current.value} -> {nxt.value}"


def test_skipping_a_gate_is_illegal_inside_the_governance_band():
    """Each governance step is what a requirement gate attaches to, so a jump skips a gate.

    SCOPED TO THE GOVERNANCE BAND ON 2026-11-24, and the scoping is the product rule rather
    than a loosening. This asserted no-skip across all twelve pipeline stages, which also
    forbade moving an idea from Ideation straight to Prove Value - and triaging ideas is
    the entire point of the pre-governance band. Nothing is attested there, so there is no
    gate to skip. The band boundary (`-> Submitted`) is PROMOTION and is legal from any
    pre-governance stage; everything from Submitted onward is still strictly one step.
    """
    gov = [s for s in PIPELINE_STAGES if s in GOVERNANCE_STAGES]
    checked = 0
    for i, current in enumerate(gov):
        for j in range(i + 2, len(gov)):
            attempted = gov[j]
            assert not is_lifecycle_transition_legal(current, attempted), (
                f"{current.value} -> {attempted.value} skips "
                f"{j - i - 1} governance gate(s) and must be refused"
            )
            checked += 1
    # 9 governance stages -> 28 forward-skipping pairs. Pinned so a shrunken band cannot
    # make this test vacuous.
    assert checked == 28


def test_an_idea_moves_freely_inside_the_pre_governance_band():
    """Both directions, any distance - the board must be draggable where nothing is attested."""
    pre = [s for s in PIPELINE_STAGES if s in PRE_GOVERNANCE_STAGES]
    assert len(pre) == 3
    pairs = 0
    for a in pre:
        for b in pre:
            if a == b:
                # A no-op is still not a transition, even for an idea.
                assert not is_lifecycle_transition_legal(a, b)
                continue
            assert is_lifecycle_transition_legal(a, b), (
                f"{a.value} -> {b.value} is inside the pre-governance band and must be free"
            )
            pairs += 1
    assert pairs == 6, "3 stages -> 6 ordered pairs, both directions"


def test_promotion_is_legal_from_every_pre_governance_stage_and_nowhere_else():
    """An idea captured at Ideation is promoted without being walked through two stages it
    never occupied. And promotion is the ONLY jump: nothing outside the band can reach
    Submitted, so a governed card cannot be dragged back to the band boundary."""
    for s in PRE_GOVERNANCE_STAGES:
        assert is_lifecycle_transition_legal(s, PROMOTION_TARGET), (
            f"promotion from {s.value} must be legal"
        )
    for s in LIFECYCLE_STAGES:
        if s in PRE_GOVERNANCE_STAGES or s == PROMOTION_TARGET:
            continue
        assert not is_lifecycle_transition_legal(s, PROMOTION_TARGET), (
            f"{s.value} -> {PROMOTION_TARGET.value} is not a promotion and must be refused"
        )


def test_the_promoted_flag_is_derived_not_declared():
    """A caller must not be able to label an ordinary step a promotion, and entering the
    lifecycle directly at Submitted is NOT one - there was no idea to promote."""
    assert is_promotion(S.IDEATION, S.SUBMITTED) is True
    assert is_promotion(S.PROVE_VALUE, S.SUBMITTED) is True
    # No origin: governed from the start, not promoted.
    assert is_promotion(None, S.SUBMITTED) is False
    # Right origin, wrong destination.
    assert is_promotion(S.IDEATION, S.PROTOTYPE) is False
    # Wrong origin, right destination.
    assert is_promotion(S.DEPLOYED, S.SUBMITTED) is False
    # And `promoted` is not settable through the request model.
    assert "promoted" not in LifecycleTransitionRequest.model_fields


def test_a_no_op_transition_is_illegal_for_every_stage():
    """A no-op would append a history entry claiming a change that did not happen, and
    time-in-stage is computed from those entries - so it would reset the clock on a stage
    the use case never left."""
    for stage in LIFECYCLE_STAGES:
        assert not is_lifecycle_transition_legal(stage, stage), f"{stage.value} -> itself"


def test_backward_transitions_are_illegal_inside_the_governance_band():
    """A passed gate is an attestation and must not be undoable by dragging a card.

    SCOPED TO THE GOVERNANCE BAND ON 2026-11-24 for the same reason as the skip test: an
    idea moving back from Prove Value to Ideation reverses no attestation. Backward moves
    OUT of the governance band into it are covered separately by the promotion test, which
    asserts nothing outside the band can reach Submitted.
    """
    exceptions = {(S.REVALIDATED, S.DEPLOYED)}
    gov = [s for s in PIPELINE_STAGES if s in GOVERNANCE_STAGES]
    checked = 0
    for i, current in enumerate(gov):
        for j in range(0, i):
            attempted = gov[j]
            legal = is_lifecycle_transition_legal(current, attempted)
            if (current, attempted) in exceptions:
                assert legal, "Revalidated -> Deployed is a cycle and must stay legal"
            else:
                assert not legal, f"{current.value} -> {attempted.value} is backward"
            checked += 1
    # 9 governance stages -> 36 backward pairs.
    assert checked == 36


def test_revalidated_is_a_cycle_not_an_end():
    """Otherwise the last pipeline stage is a trap, every live use case parks there, and
    'how many are in production' reads as zero."""
    assert is_lifecycle_transition_legal(S.REVALIDATED, S.DEPLOYED)
    assert is_lifecycle_transition_legal(S.DEPLOYED, S.REVALIDATED)
    # The cycle is UNIONED onto the terminal set, not substituted for it.
    assert LIFECYCLE_TRANSITIONS[S.REVALIDATED] == frozenset(
        {S.DEPLOYED, S.SUSPENDED, S.DECOMMISSIONED}
    )


def test_both_terminal_stages_are_reachable_from_every_live_stage():
    """The ported platform left these unreachable, which made 'how many did we abandon'
    permanently unanswerable."""
    for stage in PIPELINE_STAGES:
        assert is_lifecycle_transition_legal(stage, S.SUSPENDED), stage.value
        assert is_lifecycle_transition_legal(stage, S.DECOMMISSIONED), stage.value


def test_terminal_stages_have_no_outgoing_transitions_at_all():
    """A suspended use case must stay in the abandonment count; walking back out would
    make that count a measure of what is currently broken rather than of what ever broke."""
    for terminal in TERMINAL_STAGES:
        assert LIFECYCLE_TRANSITIONS[terminal] == frozenset()
        for attempted in LIFECYCLE_STAGES:
            assert not is_lifecycle_transition_legal(terminal, attempted), (
                f"{terminal.value} -> {attempted.value} must be refused"
            )


def test_the_transition_table_covers_the_whole_axis_and_nothing_else():
    assert set(LIFECYCLE_TRANSITIONS) == set(LIFECYCLE_STAGES)
    for current, allowed in LIFECYCLE_TRANSITIONS.items():
        assert allowed <= frozenset(LIFECYCLE_STAGES), f"{current.value} names a stage off-axis"


# ════════════════════════ 3. position_of ════════════════════════


def test_position_is_null_for_terminal_stages():
    """A terminal stage is not the 13th step of a 13-step funnel. Giving it a position is
    what drew it as one in the platform this was ported from."""
    for terminal in TERMINAL_STAGES:
        assert position_of(terminal) is None, terminal.value


def test_pipeline_positions_are_exactly_one_through_twelve_with_no_gaps():
    positions = [position_of(s) for s in PIPELINE_STAGES]
    assert positions == list(range(1, 13))
    assert sorted(p for p in positions if p is not None) == list(range(1, 13))
    assert len(set(positions)) == 12, "two stages must not share a position"
    assert min(positions) == 1, "positions are 1-based, not 0-based"


# ════════════════════════ 4. a reason is required for the terminal stages ════════════════════════


def test_only_the_two_terminal_stages_require_a_reason():
    assert STAGES_REQUIRING_REASON == TERMINAL_STAGES
    assert STAGES_REQUIRING_REASON == frozenset({S.SUSPENDED, S.DECOMMISSIONED})


@pytest.mark.parametrize("terminal", sorted(TERMINAL_STAGES, key=lambda s: s.value))
@pytest.mark.parametrize("reason", [None, "", " ", "   ", "\t\n "])
def test_a_missing_or_whitespace_only_reason_is_refused_for_both_terminal_stages(
    terminal, reason
):
    """`.strip()` is the gate, not `if reason`. A space is not an explanation."""
    svc = _mem_service()
    uc = _uc(1)
    svc.transition(uc, _req(S.IDEATION))

    with pytest.raises(ValueError) as exc:
        svc.transition(uc, _req(terminal, reason=reason))
    assert type(exc.value) is ValueError, (
        "a missing reason is a plain ValueError (400), not a transition error and not a "
        f"conflict; got {type(exc.value).__name__}"
    )
    assert "requires a reason" in str(exc.value)
    # And the refusal did not half-apply: the stage is untouched.
    assert svc.get_lifecycle(uc).stage == S.IDEATION


@pytest.mark.parametrize("terminal", sorted(TERMINAL_STAGES, key=lambda s: s.value))
def test_a_real_reason_is_accepted_for_both_terminal_stages(terminal):
    svc = _mem_service()
    uc = _uc(2)
    svc.transition(uc, _req(S.IDEATION))
    resp = svc.transition(uc, _req(terminal, reason="vendor withdrew the model"))
    assert resp.stage == terminal
    assert resp.history[-1].reason == "vendor withdrew the model"
    assert resp.history[-1].from_stage == S.IDEATION


def test_a_reason_is_optional_everywhere_else():
    svc = _mem_service()
    uc = _uc(3)
    resp = svc.transition(uc, _req(S.IDEATION, reason=None))
    assert resp.stage == S.IDEATION
    resp = svc.transition(uc, _req(S.PROTOTYPE, reason=None))
    assert resp.stage == S.PROTOTYPE
    assert resp.history[-1].reason is None


# ════════════════════════ 5. four refusals, four distinct types ════════════════════════


def test_the_four_refusal_types_are_distinct_and_not_siblings():
    """The route maps these to 400 / 409 / 503 / 400 and catches them in that order, so
    the subclass relationships are load-bearing, not incidental."""
    assert LifecycleTransitionError is not LifecycleConflictError
    assert issubclass(LifecycleTransitionError, ValueError)
    assert issubclass(LifecycleConflictError, ValueError)
    assert not issubclass(LifecycleConflictError, LifecycleTransitionError)
    assert not issubclass(LifecycleTransitionError, LifecycleConflictError)
    # 503 arm: nothing about the REQUEST is invalid, so it must NOT be a ValueError or the
    # route's `except ValueError` would turn an infrastructure failure into a 400.
    assert issubclass(LifecycleStoreUnavailableError, RuntimeError)
    assert not issubclass(LifecycleStoreUnavailableError, ValueError)


def test_the_route_maps_each_refusal_to_its_own_status_code_in_a_safe_order():
    """The four refusals are only four status codes if the route's except clauses are
    ORDERED correctly: both the conflict and the transition error subclass ValueError, so a
    bare `except ValueError` placed first would collapse 409 and 400-illegal into one code
    and the service's distinctions would never reach the operator.

    Parsed from the route FILE with `ast`, not imported (that would drag in the FastAPI
    dependency graph) and not grepped (a substring assertion here is satisfied by the
    module docstring, which names all four codes in prose).
    """
    route_file = (
        Path(lifecycle_models.__file__).resolve().parents[1]
        / "api"
        / "routes"
        / "govern_use_case_portfolio.py"
    )
    assert route_file.is_file(), route_file
    tree = ast.parse(route_file.read_text(encoding="utf-8"))

    handler = next(
        (
            n
            for n in ast.walk(tree)
            if isinstance(n, ast.FunctionDef) and n.name == "transition"
        ),
        None,
    )
    assert handler is not None, "the route file no longer defines a `transition` handler"
    tries = [n for n in ast.walk(handler) if isinstance(n, ast.Try)]
    assert len(tries) == 1

    mapping = []
    for clause in tries[0].handlers:
        exc = getattr(clause.type, "id", None)
        codes = [
            kw.value.value
            for raise_node in ast.walk(clause)
            if isinstance(raise_node, ast.Call)
            for kw in raise_node.keywords
            if kw.arg == "status_code" and isinstance(kw.value, ast.Constant)
        ]
        assert len(codes) == 1, f"{exc} must raise exactly one HTTPException; got {codes}"
        mapping.append((exc, codes[0]))

    assert mapping == [
        ("LifecycleConflictError", 409),
        ("LifecycleStoreUnavailableError", 503),
        # ADDED 2026-12-01 when promotion enforcement was enabled on the Submitted gate.
        # ITS POSITION IS THE WHOLE POINT, which is why this gate pins ORDER and not just
        # membership: `PromotionNotReadyError` subclasses ValueError, so placed after the
        # generic clause below it would be unreachable and a readiness REFUSAL would be
        # served as the 400 that means "a missing reason or a malformed anchor" - telling an
        # operator to check a payload that is perfectly correct.
        #
        # 422 rather than 409 or 400: the request is well formed and the GOVERNED STATE does
        # not satisfy the policy. 409 already means "the stage moved underneath you", and
        # sending someone to reload a board does not help when the board is right.
        ("PromotionNotReadyError", 422),
        ("LifecycleTransitionError", 400),
        ("ValueError", 400),
    ], f"wrong refusal mapping or order: {mapping}"

    # THE SUBCLASS ORDERING MADE EXPLICIT, so a future reorder fails on the REASON rather
    # than on a list comparison somebody might "fix" by sorting it. Both of these are
    # ValueError subclasses and both MUST precede the bare `ValueError` clause.
    names = [exc for exc, _code in mapping]
    for subclass in ("PromotionNotReadyError", "LifecycleTransitionError"):
        assert names.index(subclass) < names.index("ValueError"), (
            f"{subclass} subclasses ValueError, so placing it after the bare `ValueError` "
            f"clause makes it unreachable and collapses its status code into 400"
        )

    # The ordering property, asserted independently of the exact list above: every
    # ValueError SUBCLASS must be caught before the bare ValueError.
    names = [exc for exc, _code in mapping]
    assert names.index("ValueError") == len(names) - 1
    for subclass in ("LifecycleConflictError", "LifecycleTransitionError"):
        assert names.index(subclass) < names.index("ValueError"), (
            f"{subclass} subclasses ValueError and must be caught first"
        )


def test_an_illegal_transition_raises_the_transition_error_and_not_the_conflict_error():
    svc = _mem_service()
    uc = _uc(4)
    svc.transition(uc, _req(S.IDEATION))

    with pytest.raises(LifecycleTransitionError) as exc:
        svc.transition(uc, _req(S.DEPLOYED))
    assert type(exc.value) is LifecycleTransitionError
    assert not isinstance(exc.value, LifecycleConflictError)
    assert not isinstance(exc.value, LifecycleStoreUnavailableError)
    assert exc.value.current == S.IDEATION
    assert exc.value.attempted == S.DEPLOYED
    assert "Legal transitions from 'Ideation'" in str(exc.value)


def test_a_stale_expected_stage_raises_the_conflict_error_and_not_the_transition_error():
    svc = _mem_service()
    uc = _uc(5)
    svc.transition(uc, _req(S.IDEATION))
    svc.transition(uc, _req(S.PROTOTYPE))

    with pytest.raises(LifecycleConflictError) as exc:
        # A legal move from the stage the caller BELIEVED it was in, refused because it
        # is no longer in that stage.
        svc.transition(uc, _req(S.PROTOTYPE, expected=S.IDEATION))
    assert type(exc.value) is LifecycleConflictError
    assert not isinstance(exc.value, LifecycleTransitionError)
    assert exc.value.expected == S.IDEATION
    assert exc.value.actual == S.PROTOTYPE
    assert "Someone else has moved it" in str(exc.value)
    # Nothing was applied.
    assert svc.get_lifecycle(uc).stage == S.PROTOTYPE


def test_the_conflict_check_runs_before_the_legality_check():
    """When both are true the conflict is the more useful message: telling someone their
    move is illegal, when the stage moved underneath them, sends them to the transition
    table instead of to the board."""
    svc = _mem_service()
    uc = _uc(6)
    svc.transition(uc, _req(S.IDEATION))
    svc.transition(uc, _req(S.PROTOTYPE))

    with pytest.raises(LifecycleConflictError) as exc:
        # Backward AND stale at once.
        svc.transition(uc, _req(S.IDEATION, expected=S.IDEATION))
    assert type(exc.value) is LifecycleConflictError


def test_an_expected_stage_on_an_ungoverned_use_case_is_a_conflict_not_a_creation():
    svc = _mem_service()
    with pytest.raises(LifecycleConflictError) as exc:
        svc.transition(_uc(7), _req(S.PROTOTYPE, expected=S.IDEATION))
    assert exc.value.actual is None
    assert "ungoverned" in str(exc.value)


def test_an_unreadable_store_raises_the_store_unavailable_error_and_nothing_else():
    """A write computed from an unreadable current state would overwrite a stage this
    process never saw and assert a `from_stage` that may be false."""
    table = _FakeTable(query_error=_client_error())
    svc = _table_service(table, "fake-unavailable-transition")

    with pytest.raises(LifecycleStoreUnavailableError) as exc:
        svc.transition(_uc(8), _req(S.IDEATION))
    assert type(exc.value) is LifecycleStoreUnavailableError
    assert not isinstance(exc.value, LifecycleConflictError)
    assert not isinstance(exc.value, ValueError)
    assert table.put_calls == [], "a refused transition must not write"


def test_a_malformed_anchor_raises_a_plain_value_error():
    svc = _mem_service()
    for bad in ["", "uc-123", "uc-0123456789a", "UC-ZZZZZZZZZZ", "not-an-anchor"]:
        with pytest.raises(ValueError) as exc:
            svc.transition(bad, _req(S.IDEATION))
        assert type(exc.value) is ValueError, f"{bad!r} -> {type(exc.value).__name__}"
        assert "is not a use-case anchor" in str(exc.value)


# ════════════════════════ 6. an absent record is NOT stage one ════════════════════════


def test_an_absent_lifecycle_record_is_not_stage_one():
    """The single most important honesty property in the module: 'never entered the
    lifecycle' and 'at the first stage of it' are different facts, and the second is a
    claim nobody made."""
    svc = _mem_service()
    resp = svc.get_lifecycle(_uc(10))

    assert resp.governed is False
    assert resp.stage is None
    assert resp.stage != S.IDEATION
    assert resp.history == []
    assert resp.days_in_stage is None
    assert resp.note is not None and "never entered the governed lifecycle" in resp.note
    assert "Ideation" in resp.note, "the note must say what it is deliberately NOT claiming"


def test_an_absent_record_in_a_readable_table_is_ungoverned_and_live():
    table = _FakeTable(items=[])
    svc = _table_service(table, "fake-empty-table")
    resp = svc.get_lifecycle(_uc(11))
    assert resp.governed is False
    assert resp.stage is None
    assert resp.live is True, "a table that answered 'no row' is a measured absence"
    assert resp.source == "dynamodb"


def test_an_ungoverned_use_case_on_the_board_carries_a_null_stage():
    uc = _uc(12)
    svc = _portfolio(registry=_registry(uc))
    resp = svc.get_portfolio()
    assert len(resp.rows) == 1
    assert resp.rows[0].stage is None
    assert resp.rows[0].governed is False
    assert resp.rows[0].days_in_stage is None


# ════════════════════════ 7. entering the lifecycle at a late stage ════════════════════════


def test_entering_the_lifecycle_at_a_late_stage_is_legal():
    """A use case already in production being governed retroactively must be recordable at
    Deployed rather than walked through eleven fictional transitions."""
    svc = _mem_service()
    uc = _uc(20)
    resp = svc.transition(uc, _req(S.DEPLOYED))
    assert resp.stage == S.DEPLOYED
    assert resp.governed is True


def test_a_late_entry_has_one_history_entry_whose_from_stage_is_none():
    """So it is never mistaken for a journey through the earlier stages."""
    svc = _mem_service()
    uc = _uc(21)
    resp = svc.transition(uc, _req(S.REVALIDATED))

    assert len(resp.history) == 1
    only = resp.history[0]
    assert only.stage == S.REVALIDATED
    assert only.from_stage is None
    assert only.actor == ACTOR
    assert {e.stage for e in resp.history} == {S.REVALIDATED}, (
        "no earlier stage may appear in the history of a direct entry"
    )
    # `from_stage` exists as a field, so `is None` above is a value and not an absence.
    assert "from_stage" in StageHistoryEntry.model_fields


def test_every_stage_is_a_legal_entry_point_including_the_terminal_ones():
    for stage in LIFECYCLE_STAGES:
        svc = _mem_service()
        reason = "fixture reason" if stage in STAGES_REQUIRING_REASON else None
        resp = svc.transition(_uc(22), _req(stage, reason=reason))
        assert resp.stage == stage
        assert resp.history[0].from_stage is None


def test_a_transition_records_the_stage_it_left_behind():
    svc = _mem_service()
    uc = _uc(23)
    _walk(svc, uc, [S.IDEATION, S.PROTOTYPE, S.PROVE_VALUE])
    resp = svc.get_lifecycle(uc)
    assert [e.stage for e in resp.history] == [S.IDEATION, S.PROTOTYPE, S.PROVE_VALUE]
    assert [e.from_stage for e in resp.history] == [None, S.IDEATION, S.PROTOTYPE]


def test_legal_next_stages_are_published_from_the_one_table():
    svc = _mem_service()
    uc = _uc(24)
    svc.transition(uc, _req(S.APPROVED))
    resp = svc.get_lifecycle(uc)
    assert set(resp.legal_next_stages) == LIFECYCLE_TRANSITIONS[S.APPROVED]
    assert resp.legal_next_stages == sorted(
        LIFECYCLE_TRANSITIONS[S.APPROVED], key=lambda s: s.value
    )
    # A terminal stage offers nothing, so a UI cannot render a move the store will refuse.
    svc2 = _mem_service()
    uc2 = _uc(25)
    svc2.transition(uc2, _req(S.SUSPENDED, reason="paused pending review"))
    assert svc2.get_lifecycle(uc2).legal_next_stages == []


# ════════════════════════ 8. days_in_stage / entered_stage_at ════════════════════════


def test_days_in_stage_is_none_when_no_history_records_the_current_stage():
    """And is NOT substituted with `created_at`: a record seeded without history has no
    MEASURED entry time, and substituting one publishes a duration nobody observed."""
    created = datetime.utcnow() - timedelta(days=10)
    lc = UseCaseLifecycle(
        use_case_id=_uc(30), stage=S.DEPLOYED, history=[], created_at=created, updated_at=created
    )
    assert lc.entered_stage_at is None
    assert lc.days_in_stage is None


def test_days_in_stage_is_none_when_the_history_records_a_different_stage():
    lc = UseCaseLifecycle(
        use_case_id=_uc(31),
        stage=S.DEPLOYED,
        history=[
            StageHistoryEntry(
                stage=S.APPROVED, at=datetime.utcnow() - timedelta(days=4), actor=ACTOR
            )
        ],
    )
    assert lc.entered_stage_at is None
    assert lc.days_in_stage is None


def test_days_in_stage_is_measured_from_the_latest_entry_for_the_current_stage():
    now = datetime.utcnow()
    lc = UseCaseLifecycle(
        use_case_id=_uc(32),
        stage=S.DEPLOYED,
        history=[
            StageHistoryEntry(stage=S.DEPLOYED, at=now - timedelta(days=9), actor=ACTOR),
            StageHistoryEntry(stage=S.REVALIDATED, at=now - timedelta(days=5), actor=ACTOR),
            StageHistoryEntry(
                stage=S.DEPLOYED, at=now - timedelta(days=2), actor=ACTOR, from_stage=S.REVALIDATED
            ),
        ],
    )
    assert lc.entered_stage_at == now - timedelta(days=2)
    assert lc.days_in_stage == pytest.approx(2.0, abs=0.01), (
        "the LATEST entry for the current stage wins - a revalidation cycle re-enters "
        "Deployed and the clock restarts"
    )


def test_days_in_stage_is_floored_at_zero_for_a_clock_skewed_future_entry():
    lc = UseCaseLifecycle(
        use_case_id=_uc(33),
        stage=S.DEPLOYED,
        history=[
            StageHistoryEntry(
                stage=S.DEPLOYED, at=datetime.utcnow() + timedelta(hours=2), actor=ACTOR
            )
        ],
    )
    assert lc.days_in_stage == 0.0, "a negative age must never be published"


def test_a_freshly_created_lifecycle_has_a_measured_zero_not_a_null():
    lc = new_lifecycle(_uc(34), S.SUBMITTED, ACTOR)
    assert lc.entered_stage_at is not None
    assert lc.days_in_stage is not None
    assert lc.days_in_stage == pytest.approx(0.0, abs=0.01)


# ════════════════════════ 9. the funnel's accounting identity ════════════════════════


def test_governed_plus_ungoverned_equals_total_and_no_row_is_dropped():
    """The property that stops a use case being silently dropped from the board."""
    registry = _registry(*[_uc(40 + i) for i in range(5)])
    lifecycle = _mem_service()
    _walk(lifecycle, _uc(40), [S.IDEATION])
    _walk(lifecycle, _uc(41), [S.IDEATION, S.PROTOTYPE])
    _walk(lifecycle, _uc(42), [S.DEPLOYED])

    resp = _portfolio(lifecycle_service=lifecycle, registry=registry).get_portfolio()

    assert {r.use_case_id for r in resp.rows} == set(registry), (
        "every registered use case must appear exactly once"
    )
    assert len(resp.rows) == 5
    assert resp.total_use_cases == 5
    assert resp.governed_count == 3
    assert resp.ungoverned_count == 2
    assert resp.governed_count + resp.ungoverned_count == resp.total_use_cases
    # And the funnel reconciles with the governed count: each governed row is classified
    # into exactly one stage bucket.
    assert sum(b.count for b in resp.funnel) == resp.governed_count == 3


def test_the_identity_holds_when_nothing_is_governed_and_when_everything_is():
    registry = _registry(_uc(45), _uc(46))

    none_governed = _portfolio(registry=registry).get_portfolio()
    assert none_governed.governed_count == 0
    assert none_governed.ungoverned_count == 2
    assert none_governed.governed_count + none_governed.ungoverned_count == 2
    assert sum(b.count for b in none_governed.funnel) == 0

    lifecycle = _mem_service()
    _walk(lifecycle, _uc(45), [S.IDEATION])
    _walk(lifecycle, _uc(46), [S.DEPLOYED])
    all_governed = _portfolio(lifecycle_service=lifecycle, registry=registry).get_portfolio()
    assert all_governed.governed_count == 2
    assert all_governed.ungoverned_count == 0
    assert all_governed.governed_count + all_governed.ungoverned_count == 2
    assert sum(b.count for b in all_governed.funnel) == 2


# ════════════════════════ 10. all 14 buckets, and no drop_from_previous ════════════════════════


def test_the_funnel_emits_all_fourteen_buckets_including_the_empty_ones():
    """A funnel that omits empty stages silently reshapes itself as the portfolio moves,
    so a stage with nobody in it looks like a stage that does not exist."""
    rows = [_row(_uc(50), S.DEPLOYED)]
    lifecycles = {_uc(50): new_lifecycle(_uc(50), S.DEPLOYED, ACTOR)}
    funnel = _funnel(rows, lifecycles)

    assert len(funnel) == 14
    assert [b.stage for b in funnel] == list(LIFECYCLE_STAGES), "order must follow the axis"
    empty = [b for b in funnel if b.count == 0]
    assert len(empty) == 13, "thirteen stages are empty here and all thirteen must be emitted"
    assert _bucket(funnel, S.DEPLOYED).count == 1
    assert _bucket(funnel, S.SUBMITTED).count == 0
    # Band and position travel with every bucket, terminal ones included.
    assert _bucket(funnel, S.SUSPENDED).position is None
    assert _bucket(funnel, S.SUSPENDED).band == "terminal"
    assert _bucket(funnel, S.IDEATION).position == 1
    assert _bucket(funnel, S.REVALIDATED).position == 12


def test_the_bucket_model_has_no_drop_from_previous_field():
    """It existed, produced -1 on real data, and was removed: a stage count says where use
    cases are NOW, so adjacent counts have no subtraction relationship. Asserted by NAME
    over `model_fields`, because an absent attribute reads as None and a `!=` assertion
    would pass over a deletion either way."""
    fields = set(UseCaseStageBucket.model_fields)
    assert "drop_from_previous" not in fields
    assert not [f for f in fields if "drop" in f.lower()], (
        f"no drop-off field may be published; found {sorted(fields)}"
    )
    assert fields == {"stage", "band", "position", "count", "ever_reached", "entered_directly"}

    # And it is absent from the serialised wire shape, not merely from the class.
    dumped = _funnel([_row(_uc(51), S.DEPLOYED)], {})[0].model_dump()
    assert "drop_from_previous" not in dumped
    assert set(dumped) == fields


def test_the_funnel_publishes_three_numbers_and_all_three_are_populated():
    rows = [_row(_uc(52), S.PROTOTYPE)]
    lifecycle = _mem_service()
    _walk(lifecycle, _uc(52), [S.IDEATION, S.PROTOTYPE])
    lifecycles, _unparseable, source = lifecycle.all_lifecycles()
    assert source == "memory"

    bucket = _bucket(_funnel(rows, lifecycles), S.IDEATION)
    assert bucket.count == 0, "nobody is at Ideation now"
    assert bucket.ever_reached == 1, "but one use case passed through it"
    assert bucket.entered_directly == 1, "and entered the lifecycle there"


# ════════════════════════ 11. ever_reached is read from history ════════════════════════


def test_ever_reached_is_read_from_history_and_not_inferred_from_the_current_stage():
    """One use case walks three stages; another enters directly at Deployed. The earlier
    stages must show 0 for the second one - inferring 'reached' from the current position
    would credit it with eleven stages it never visited."""
    walker, direct = _uc(60), _uc(61)
    lifecycle = _mem_service()
    _walk(lifecycle, walker, [S.IDEATION, S.PROTOTYPE, S.PROVE_VALUE])
    _walk(lifecycle, direct, [S.DEPLOYED])

    resp = _portfolio(
        lifecycle_service=lifecycle, registry=_registry(walker, direct)
    ).get_portfolio()
    funnel = resp.funnel

    assert _bucket(funnel, S.IDEATION).ever_reached == 1
    assert _bucket(funnel, S.PROTOTYPE).ever_reached == 1
    assert _bucket(funnel, S.PROVE_VALUE).ever_reached == 1
    assert _bucket(funnel, S.DEPLOYED).ever_reached == 1

    # The direct entrant reached NONE of the stages before Deployed.
    for stage in (S.SUBMITTED, S.RISK_ASSESSED, S.THREAT_MODELED, S.EVALUATED, S.REVIEWED,
                  S.APPROVED, S.ONBOARDING):
        assert _bucket(funnel, stage).ever_reached == 0, (
            f"{stage.value} was never recorded in any history and must read 0"
        )

    # Current positions, for contrast.
    assert _bucket(funnel, S.PROVE_VALUE).count == 1
    assert _bucket(funnel, S.DEPLOYED).count == 1
    assert _bucket(funnel, S.IDEATION).count == 0


def test_entered_directly_counts_first_history_entries_only():
    walker, direct = _uc(62), _uc(63)
    lifecycle = _mem_service()
    _walk(lifecycle, walker, [S.IDEATION, S.PROTOTYPE, S.PROVE_VALUE])
    _walk(lifecycle, direct, [S.DEPLOYED])
    lifecycles, _u, _s = lifecycle.all_lifecycles()
    funnel = _funnel([_row(walker, S.PROVE_VALUE), _row(direct, S.DEPLOYED)], lifecycles)

    assert _bucket(funnel, S.IDEATION).entered_directly == 1, "the walker started here"
    assert _bucket(funnel, S.PROTOTYPE).entered_directly == 0, "arrived by transition"
    assert _bucket(funnel, S.PROVE_VALUE).entered_directly == 0, "arrived by transition"
    assert _bucket(funnel, S.DEPLOYED).entered_directly == 1, "the direct entrant started here"
    assert sum(b.entered_directly for b in funnel) == 2, "one per lifecycle record, exactly"


def test_a_record_with_no_history_counts_as_current_but_reaches_nothing():
    """The mutation killer for 'inferred from the current stage': this record IS at
    Deployed and its history records nothing, so ever_reached must be 0 there."""
    uc = _uc(64)
    lifecycles = {uc: UseCaseLifecycle(use_case_id=uc, stage=S.DEPLOYED, history=[])}
    funnel = _funnel([_row(uc, S.DEPLOYED)], lifecycles)

    assert _bucket(funnel, S.DEPLOYED).count == 1
    assert _bucket(funnel, S.DEPLOYED).ever_reached == 0
    assert _bucket(funnel, S.DEPLOYED).entered_directly == 0
    assert sum(b.ever_reached for b in funnel) == 0


def test_an_ungoverned_row_contributes_to_neither_ever_reached_nor_entered_directly():
    governed, ungoverned = _uc(65), _uc(66)
    lifecycle = _mem_service()
    _walk(lifecycle, governed, [S.IDEATION])
    lifecycles, _u, _s = lifecycle.all_lifecycles()
    funnel = _funnel([_row(governed, S.IDEATION), _row(ungoverned, None)], lifecycles)

    assert _bucket(funnel, S.IDEATION).count == 1
    assert _bucket(funnel, S.IDEATION).ever_reached == 1
    assert sum(b.count for b in funnel) == 1
    assert sum(b.ever_reached for b in funnel) == 1


# ════════════════════════ 12. orphan lifecycle records ════════════════════════


def test_an_orphan_lifecycle_is_counted_in_the_note_and_excluded_from_rows_and_funnel():
    """A lifecycle row whose use case the registry does not list is a real finding, and the
    kind of thing a `.filter()` hides.

    This docstring used to say it "means a use case was deleted from Plan while its
    governance history remained". That is ONE possible cause and measured 2026-12-02 it is
    not the live one - see `test_the_orphan_note_does_NOT_assert_a_CAUSE` below.
    """
    registered, orphan = _uc(70), _uc(71)
    lifecycle = _mem_service()
    _walk(lifecycle, registered, [S.IDEATION])
    _walk(lifecycle, orphan, [S.DEPLOYED, S.REVALIDATED])

    resp = _portfolio(lifecycle_service=lifecycle, registry=_registry(registered)).get_portfolio()

    assert [r.use_case_id for r in resp.rows] == [registered]
    assert resp.total_use_cases == 1
    assert resp.governed_count == 1
    assert resp.ungoverned_count == 0
    # Excluded from the funnel too, or the funnel would disagree with the row count.
    assert _bucket(resp.funnel, S.REVALIDATED).count == 0
    assert _bucket(resp.funnel, S.REVALIDATED).ever_reached == 0
    assert _bucket(resp.funnel, S.DEPLOYED).ever_reached == 0
    # Counted, never dropped: the note names it.
    assert resp.note is not None
    assert "1 lifecycle record(s) reference a use case the registry does not list" in resp.note


def test_the_orphan_note_does_NOT_assert_a_CAUSE():
    """THE ORPHAN COUNT IS MEASURED; ITS CAUSE IS NOT, AND THE TWO HAVE OPPOSITE REMEDIES.

    Measured 2026-12-02 against us-east-1. The deployed task definition (rev 28) sets
    `PRIORITIZATION_TABLE_NAME` to an `ava-cp-dev-*` table but sets NO
    `GOVERN_OPERATIONS_TABLE_NAME`, so the lifecycle store falls back to the code default
    `fsi-control-plane-govern-operations` - the same table a local dev process writes to,
    because local overrides neither name. That table's `USECASE_LIFECYCLE` partition held:

        deployed registry ids                      14
        local-default registry ids                 11
        overlap between the two registries          0
        USECASE_LIFECYCLE rows                     25   ( = 14 + 11 exactly )
        rows resolvable in neither registry         0

    14 + 11 = 25 with zero overlap and zero rows outside the union, so every orphan the
    deployed board reports is ANOTHER ENVIRONMENT'S ROW - not a deletion from Plan.

    "Deleted from Plan" would send an operator hunting data loss that never happened;
    "another environment shares this namespace" is a task-definition fix. This service cannot
    see the other registry, so it must assert NEITHER. Publishing the count without a cause
    is the honest shape, and this test keeps it that way - the surrounding comment and this
    file's own docstring both asserted the wrong cause until 2026-12-02, so a comment is
    demonstrably not enough to hold this property.
    """
    registered, orphan = _uc(72), _uc(73)
    lifecycle = _mem_service()
    _walk(lifecycle, registered, [S.IDEATION])
    _walk(lifecycle, orphan, [S.DEPLOYED])

    resp = _portfolio(lifecycle_service=lifecycle, registry=_registry(registered)).get_portfolio()

    assert resp.note is not None
    assert "1 lifecycle record(s) reference a use case the registry does not list" in resp.note

    # The count and the identifier are measured, so they must be present.
    assert orphan in resp.note, "the note must name WHICH row, or it cannot be investigated"

    # The cause is NOT measured, so no causal claim may appear.
    forbidden = ("deleted", "deletion", "removed from plan", "data loss", "another environment")
    lowered = resp.note.lower()
    for phrase in forbidden:
        assert phrase not in lowered, (
            f"the orphan note asserts a cause ({phrase!r}) that this service cannot measure. "
            "Deletion from Plan and a shared lifecycle namespace produce an identical orphan "
            "count and need opposite remedies, so naming either one guesses."
        )
    assert orphan in resp.note, "the orphan's id must be published, not just its count"


def test_two_orphans_are_both_counted():
    lifecycle = _mem_service()
    _walk(lifecycle, _uc(72), [S.IDEATION])
    _walk(lifecycle, _uc(73), [S.IDEATION])
    resp = _portfolio(lifecycle_service=lifecycle, registry=_registry(_uc(74))).get_portfolio()
    assert resp.rows[0].use_case_id == _uc(74)
    assert "2 lifecycle record(s) reference a use case" in (resp.note or "")
    assert _uc(72) in resp.note and _uc(73) in resp.note


# ════════════════════════ 13. _score_leaves walks NESTED scores ════════════════════════


def test_score_leaves_walks_the_two_level_nested_shape():
    """The real shape is two levels deep: six dimensions each holding sub-criteria, 26
    numeric leaves on the reference estate. A one-level `.values()` yields dicts, and
    `set(values) == {3}` then raises `TypeError: unhashable type: 'dict'`."""
    nested = _nested_scores()
    leaves = list(_score_leaves(nested))

    assert len(leaves) == 26, "every sub-criterion is a leaf, not every dimension"
    assert set(leaves) == {3}
    # The structure really is two levels: proof that this fixture crosses the branch.
    assert all(isinstance(v, dict) for v in nested.values())
    with pytest.raises(TypeError):
        set(nested.values())


def test_score_leaves_walks_arbitrary_depth_and_skips_non_numeric_values():
    deep = {"a": {"b": {"c": {"d": 4}}}, "e": 5}
    assert sorted(_score_leaves(deep)) == [4, 5]
    mixed = {"notes": "unscored", "owner": None, "tags": [], "v": 2}
    assert list(_score_leaves(mixed)) == [2]
    assert list(_score_leaves({})) == []


def test_a_bool_is_not_counted_as_a_score():
    """`bool` is an `int` subclass, so an unguarded isinstance check would count a flag as
    a score of 1 or 0 - and one stray flag makes an all-defaults use case look scored."""
    assert list(_score_leaves({"reviewed": True, "approved": False})) == []
    assert list(_score_leaves({"reviewed": True, "revenue": 3})) == [3]
    # The defect this guards: with True counted, the all-defaults check would break.
    with_flag = _nested_scores()
    with_flag["metadata"] = {"complete": True}
    assert set(_score_leaves(with_flag)) == {3}
    assert len(list(_score_leaves(with_flag))) == 26


def test_floats_are_coerced_to_int_leaves():
    assert list(_score_leaves({"v": 3.0})) == [3]
    assert set(_score_leaves(_nested_scores())) == {3}


# ════════════════════════ 14. the unscored check is EXACT ════════════════════════


def test_the_services_score_default_still_matches_the_models_actual_default():
    """`_SCORE_DEFAULT`'s own docstring says it is "the one place that has to move with"
    the model's default. Nothing enforced that, so this does: the constant is compared
    against every real sub-score default, and the leaf count is pinned at the measured 26.
    """
    real = Scores().model_dump()
    leaves = [v for sub in real.values() for v in sub.values()]
    assert len(leaves) == 26, f"the scoring model now has {len(leaves)} leaves, not 26"
    assert set(leaves) == {GovernUseCasePortfolioService._SCORE_DEFAULT}, (
        "every sub-score default must equal _SCORE_DEFAULT, or the unscored check compares "
        f"against the wrong number: defaults={sorted(set(leaves))}, "
        f"constant={GovernUseCasePortfolioService._SCORE_DEFAULT}"
    )
    assert len(real) == 6, "six dimensions, each holding its sub-criteria - the nested shape"
    assert all(isinstance(sub, dict) for sub in real.values())
    # And the fixture really does reproduce that shape.
    assert _nested_scores() == real


def test_a_use_case_with_every_sub_score_at_the_default_is_flagged_unscored():
    uc = _uc(80)
    table = _FakeScoreTable([_score_item(uc, _nested_scores())])
    svc = _portfolio(registry=_registry(uc), prioritization_table=table)

    mapping, reason = svc._unscored_use_cases()
    assert reason is None
    assert mapping == {uc: True}

    resp = svc.get_portfolio()
    assert resp.rows[0].scoring_is_default is True
    assert resp.unscored_count == 1


def test_the_board_and_the_detail_agree_about_whether_a_use_case_was_scored():
    """THE ACCOUNTING IDENTITY THAT WOULD HAVE CAUGHT A LIVE DEFECT AT ITS SOURCE.

    Until 2026-11-25 `UseCasePlanJoin` carried no `scoring_is_default`, so the BOARD
    published the flag and the DETAIL did not - and the same use case rendered "not
    assessed" on its pipeline card while its own page showed a bold risk 9 with
    "Self-assessed CONDITIONAL GO" beneath it. Both numbers came from this one service, off
    the same scan, so the disagreement was never about data: one surface simply did not
    publish the qualifier.

    One fact published on one of two surfaces is worse than publishing it on neither,
    because a reader learns to trust the surface that is wrong. This asserts the pair, in
    all three states.
    """
    unscored, scored, unreadable = _uc(85), _uc(86), _uc(87)
    table = _FakeScoreTable(
        [
            _score_item(unscored, _nested_scores()),
            _score_item(
                scored,
                _nested_scores(override=("risk_governance", "data_privacy_security", 5)),
            ),
            # No `scores` key at all: the record exists and the check cannot parse it, which
            # is the third state - UNKNOWN, not "has been scored".
            _score_item(unreadable, None),
        ]
    )
    svc = _portfolio(
        registry=_registry(unscored, scored, unreadable), prioritization_table=table
    )

    board = {r.use_case_id: r.scoring_is_default for r in svc.get_portfolio().rows}
    assert board == {unscored: True, scored: False, unreadable: None}, board

    for uc_id, expected in board.items():
        detail = svc.get_detail(uc_id)
        assert detail is not None
        assert detail.plan.scoring_is_default is expected, (
            f"{uc_id}: the board says {expected!r} and the detail says "
            f"{detail.plan.scoring_is_default!r} - two surfaces, one scan, one fact"
        )

    # And the three states really are three distinct values, or the identity above is
    # satisfied by a constant.
    assert len(set(map(repr, board.values()))) == 3


def test_changing_one_leaf_of_twenty_six_flips_it_to_scored():
    """EXACT, not a heuristic. One deliberate sub-score is an assessment."""
    uc = _uc(81)
    scores = _nested_scores(override=("risk_governance", "data_privacy_security", 4))
    table = _FakeScoreTable([_score_item(uc, scores)])
    svc = _portfolio(registry=_registry(uc), prioritization_table=table)

    mapping, reason = svc._unscored_use_cases()
    assert reason is None
    assert mapping == {uc: False}

    resp = svc.get_portfolio()
    assert resp.rows[0].scoring_is_default is False
    assert resp.unscored_count == 0
    # The leaf really did change, so the fixture crosses the branch.
    assert sorted(set(_score_leaves(scores))) == [3, 4]


def test_the_check_does_not_merely_test_risk_score_equals_nine():
    """`(6 - min) * (6 - min)` puts an all-defaults use case on 9 - but so could a
    genuinely scored one, and labelling a real assessment 'not assessed' is the same class
    of error in the opposite direction. Two rows, both risk_score 9, opposite verdicts."""
    scored, unscored = _uc(82), _uc(83)
    table = _FakeScoreTable(
        [
            _score_item(
                scored,
                _nested_scores(override=("cost_efficiency", "roi_timeline", 4)),
                computed={"risk_score": 9, "go_no_go": "CONDITIONAL GO"},
            ),
            _score_item(
                unscored,
                _nested_scores(),
                computed={"risk_score": 9, "go_no_go": "CONDITIONAL GO"},
            ),
        ]
    )
    registry = {
        scored: _declared(scored, risk_score=9),
        unscored: _declared(unscored, risk_score=9),
    }
    svc = _portfolio(registry=registry, prioritization_table=table)
    resp = svc.get_portfolio()
    by_id = {r.use_case_id: r for r in resp.rows}

    assert by_id[scored].risk_score == 9
    assert by_id[unscored].risk_score == 9, "both carry the identical computed risk"
    assert by_id[scored].scoring_is_default is False
    assert by_id[unscored].scoring_is_default is True, (
        "the verdict must come from the stored sub-scores, not from risk_score"
    )
    assert resp.unscored_count == 1


def test_an_all_defaults_portfolio_says_so_in_the_note():
    ucs = [_uc(84), _uc(85)]
    table = _FakeScoreTable([_score_item(u, _nested_scores()) for u in ucs])
    resp = _portfolio(registry=_registry(*ucs), prioritization_table=table).get_portfolio()
    assert resp.unscored_count == 2
    assert resp.note is not None
    # The wording carries the DENOMINATOR deliberately: "whose scores could be read"
    # distinguishes the measured subset from the row count, because a row whose scores
    # could not be read is neither scored nor unscored.
    assert "All 2 use cases whose scores could be read still carry the default" in resp.note
    assert "do not read the risk distribution as a finding" in resp.note


def test_a_partly_scored_portfolio_names_the_fraction():
    scored, unscored = _uc(86), _uc(87)
    table = _FakeScoreTable(
        [
            _score_item(scored, _nested_scores(override=("risk_governance", "model_reliability", 5))),
            _score_item(unscored, _nested_scores()),
        ]
    )
    resp = _portfolio(
        registry=_registry(scored, unscored), prioritization_table=table
    ).get_portfolio()
    assert resp.unscored_count == 1
    assert "1 of the 2 use cases whose scores could be read have never been scored" in (resp.note or "")


def test_a_record_with_no_scores_subtree_is_unknown_not_scored():
    """A record this check cannot parse is UNKNOWN, never "has been scored".

    THIS TEST PINNED THE OPPOSITE UNTIL 2026-11-24, on purpose, as a reported divergence:
    `_unscored_use_cases` ended `out[uc_id] = bool(values) and set(values) == {default}`,
    which evaluates to `False` on an empty scores subtree - and `False` is documented on the
    model as "this HAS been scored". The comment immediately above that line already claimed
    such a record "stays unknown", so the code contradicted its own stated intent and
    published an unreadable record as an assessed one.

    Fixed by omitting the id instead, so the caller's `.get()` yields None. The id must be
    ABSENT rather than present-with-None, because the map is also used to size the measured
    denominator - a present key would put an unread record into it.
    """
    uc = _uc(88)
    table = _FakeScoreTable([_score_item(uc, None)])
    mapping, reason = _portfolio(
        registry=_registry(uc), prioritization_table=table
    )._unscored_use_cases()
    assert reason is None
    assert mapping == {}, "a record with no parseable scores must not appear in the map"
    assert mapping.get(uc) is None


# ════════════════════════ 15. a failed read is unknown, never False ════════════════════════


def test_an_absent_scores_table_yields_none_not_false():
    """'unknown' and 'has been scored' are different claims."""
    uc = _uc(90)
    svc = _portfolio(registry=_registry(uc), prioritization_table=None)

    mapping, reason = svc._unscored_use_cases()
    assert mapping is None
    assert reason is not None and "unknown" in reason

    resp = svc.get_portfolio()
    assert resp.rows[0].scoring_is_default is None
    assert resp.rows[0].scoring_is_default is not False
    assert resp.unscored_count is None, (
        "a null-per-row with a 0 total would publish 'nothing is unscored' from no data"
    )
    assert resp.note is not None and reason in resp.note


def test_a_failed_scores_read_yields_none_not_false():
    uc = _uc(91)
    table = _FakeScoreTable(error=_client_error("AccessDeniedException"))
    svc = _portfolio(registry=_registry(uc), prioritization_table=table)

    mapping, reason = svc._unscored_use_cases()
    assert mapping is None
    assert reason is not None
    assert "unknown rather than false" in reason

    resp = svc.get_portfolio()
    assert resp.rows[0].scoring_is_default is None
    assert resp.unscored_count is None
    assert table.scan_calls, "the read really was attempted"


def test_a_use_case_missing_from_a_readable_scores_read_is_none_not_false():
    present, absent = _uc(92), _uc(93)
    table = _FakeScoreTable([_score_item(present, _nested_scores())])
    resp = _portfolio(
        registry=_registry(present, absent), prioritization_table=table
    ).get_portfolio()
    by_id = {r.use_case_id: r for r in resp.rows}
    assert by_id[present].scoring_is_default is True
    assert by_id[absent].scoring_is_default is None, (
        "an id the scan did not return is unknown, not scored and not unscored"
    )
    assert resp.unscored_count == 1


def test_the_scores_projection_aliases_the_reserved_word_data():
    """An unaliased `data` raises ValidationException rather than returning nothing, which
    would present as unknown for every use case."""
    uc = _uc(94)
    table = _FakeScoreTable([_score_item(uc, _nested_scores())])
    _portfolio(registry=_registry(uc), prioritization_table=table)._unscored_use_cases()
    assert len(table.scan_calls) == 1
    kwargs = table.scan_calls[0]
    assert kwargs["ProjectionExpression"] == "use_case_id, #d"
    assert kwargs["ExpressionAttributeNames"] == {"#d": "data"}


# ════════════════════════ 16. _agent_rows degrades, never raises ════════════════════════


@pytest.mark.parametrize(
    "inventory",
    [
        types.SimpleNamespace(runtimes=[{"agent_name": "a"}]),  # the field was RENAMED
        types.SimpleNamespace(agents="not-a-list"),
        types.SimpleNamespace(),
        {"runtimes": [{"agent_name": "a"}]},
        {},
        object(),
        None,
        "a string",
        42,
    ],
)
def test_agent_rows_degrades_to_none_on_an_unrecognised_shape(inventory):
    """A renamed fleet field must not take out the portfolio - and must not read as zero.

    RETURNS None, NOT []. This asserted `== []` until 2026-11-24 and the empty list was the
    defect: it is indistinguishable from "the fleet has no agents", and the caller turned it
    into `measured=0, unmeasured=0, complete=True, note=None` - a not-measured zero wearing
    a complete-coverage badge, which is the exact failure this module exists to prevent.
    None gives the caller something it can report as unknown.
    """
    assert _agent_rows(inventory) is None


def test_agent_rows_reads_each_recognised_attribute_name():
    row = {"agent_name": "alpha", "scope_live": True}
    for attr in ("agents", "items", "rows", "inventory"):
        assert _agent_rows(types.SimpleNamespace(**{attr: [row]})) == [row]
    for key in ("agents", "items", "rows", "inventory"):
        assert _agent_rows({key: [row]}) == [row]


def test_agent_rows_dumps_pydantic_rows():
    class _Agent(BaseModel):
        agent_name: str
        scope_live: bool

    out = _agent_rows(types.SimpleNamespace(agents=[_Agent(agent_name="alpha", scope_live=True)]))
    assert out == [{"agent_name": "alpha", "scope_live": True}]


def test_a_fleet_read_failure_is_unknown_not_empty():
    uc = _uc(100)
    fleet = _FakeFleet(error=RuntimeError("fleet exploded"))
    svc = _portfolio(registry=_registry(uc), fleet=fleet)

    agents, coverage = svc._agents_by_use_case()
    assert agents == {}
    assert coverage.source == "unavailable"
    assert coverage.complete is False
    assert coverage.measured == 0
    assert coverage.note is not None and "Do not render zero agents" in coverage.note


def test_an_unrecognised_fleet_shape_degrades_the_board_rather_than_raising():
    """A renamed fleet field degrades to UNKNOWN coverage with a note - not to zero agents.

    THIS PINNED THE DIVERGENCE UNTIL 2026-11-24. `_agent_rows` returned `[]` on a shape it
    did not recognise, so `complete = unmeasured == 0` came out True and the response
    published `complete=True, measured=0, note=None`. The docstring claimed the empty list
    "surfaces as measured=0 with the coverage note"; there was no note. Now the source is
    `unparsed`, `complete` is False, and the note says the count is unknown rather than zero.
    """
    uc = _uc(101)
    fleet = _FakeFleet(inventory=types.SimpleNamespace(renamed_field=[{"agent_name": "a"}]))
    svc = _portfolio(registry=_registry(uc), fleet=fleet)
    _agents, coverage = svc._agents_by_use_case()
    assert coverage.source == "unparsed"
    assert coverage.measured == 0
    assert coverage.unmeasured == 0
    assert coverage.complete is False, (
        "an unparsed inventory must not read as complete coverage of 0 agents"
    )
    assert coverage.note is not None, "the model makes the note mandatory when incomplete"
    assert "unknown" in coverage.note.lower()

    fleet2 = _FakeFleet(inventory=types.SimpleNamespace(renamed_field=[{"agent_name": "a"}]))
    resp = _portfolio(registry=_registry(uc), fleet=fleet2).get_portfolio(include_build=True)
    assert resp.rows[0].agent_count == 0
    # False, not True: the fleet shape was unparsed, so coverage is incomplete and the
    # row must say so rather than presenting an unmeasured 0 as a complete count.
    assert resp.rows[0].agents_complete is False
    assert fleet2.calls == 1, "it read the fleet and degraded, rather than raising"


# ════════════════════════ 17. scope_live is read BEFORE scope_use_case_id ════════════════════════


def test_an_unreadable_tag_is_unmeasured_and_contributes_to_no_use_case():
    """THE ORDERING GATE. The denied agent carries a well-formed id, so reading the id
    first would attribute it - publishing an IAM problem as an attribution fact. The fleet
    service already makes the distinction; this method's only job is not to throw it away.
    """
    uc = _uc(110)
    fleet = _FakeFleet(
        inventory=_inventory(
            {"agent_name": "readable", "scope_live": True, "scope_use_case_id": uc},
            # Denied read that nonetheless carries a stale id for the SAME use case.
            {"agent_name": "denied", "scope_live": False, "scope_use_case_id": uc},
            # Measured absence: the tag genuinely is not there.
            {"agent_name": "untagged", "scope_live": True, "scope_use_case_id": None},
        )
    )
    svc = _portfolio(registry=_registry(uc), fleet=fleet)

    agents, coverage = svc._agents_by_use_case()
    assert agents == {uc: ["readable"]}, (
        "the denied agent must not be attributed even though its id parses"
    )
    assert coverage.measured == 2, "the readable one and the measured absence"
    assert coverage.unmeasured == 1, "the denied one"
    assert coverage.complete is False
    assert coverage.note is not None, "the model says the note is mandatory when incomplete"
    assert "1 of 3 agents had an unreadable" in coverage.note
    assert "FLOOR" in coverage.note
    assert coverage.source.startswith("aws-resource-tag:")

    resp = svc.get_portfolio(include_build=True)
    assert resp.rows[0].agent_count == 1
    assert resp.rows[0].agents_complete is False, "an incomplete read makes the count a floor"


def test_a_measured_absence_counts_as_measured_and_contributes_to_no_row():
    uc = _uc(111)
    fleet = _FakeFleet(
        inventory=_inventory(
            {"agent_name": "tagged", "scope_live": True, "scope_use_case_id": uc},
            {"agent_name": "untagged", "scope_live": True},
        )
    )
    agents, coverage = _portfolio(registry=_registry(uc), fleet=fleet)._agents_by_use_case()
    assert agents == {uc: ["tagged"]}
    assert coverage.measured == 2
    assert coverage.unmeasured == 0
    assert coverage.complete is True, "every tag was readable; one was simply absent"
    assert coverage.note is None, "a complete read has nothing to caveat"


def test_coverage_is_complete_only_when_no_agent_is_unmeasured():
    uc = _uc(112)
    all_live = _FakeFleet(
        inventory=_inventory(
            {"agent_name": "a", "scope_live": True, "scope_use_case_id": uc},
            {"agent_name": "b", "scope_live": True, "scope_use_case_id": uc},
        )
    )
    _agents, coverage = _portfolio(registry=_registry(uc), fleet=all_live)._agents_by_use_case()
    assert coverage.complete is True
    assert coverage.unmeasured == 0
    assert coverage.note is None

    one_denied = _FakeFleet(
        inventory=_inventory(
            {"agent_name": "a", "scope_live": True, "scope_use_case_id": uc},
            {"agent_name": "b", "scope_live": False},
        )
    )
    _agents2, coverage2 = _portfolio(
        registry=_registry(uc), fleet=one_denied
    )._agents_by_use_case()
    assert coverage2.complete is False
    assert coverage2.unmeasured == 1
    assert coverage2.note is not None


def test_a_malformed_tag_value_is_not_attributed_to_a_guessed_use_case():
    uc = _uc(113)
    fleet = _FakeFleet(
        inventory=_inventory(
            {"agent_name": "good", "scope_live": True, "scope_use_case_id": uc},
            {"agent_name": "junk", "scope_live": True, "scope_use_case_id": "kyc_banking"},
        )
    )
    agents, coverage = _portfolio(registry=_registry(uc), fleet=fleet)._agents_by_use_case()
    assert agents == {uc: ["good"]}
    assert coverage.measured == 2, "the tag WAS read; it just is not an anchor"


def test_an_agent_name_falls_back_through_the_known_keys_and_never_to_blank():
    uc = _uc(114)
    fleet = _FakeFleet(
        inventory=_inventory(
            {"name": "by-name", "scope_live": True, "scope_use_case_id": uc},
            {"agent_id": "by-id", "scope_live": True, "scope_use_case_id": uc},
            {"scope_live": True, "scope_use_case_id": uc},
        )
    )
    agents, _coverage = _portfolio(registry=_registry(uc), fleet=fleet)._agents_by_use_case()
    assert sorted(agents[uc]) == ["by-id", "by-name", "unnamed"]
    assert "" not in agents[uc]


# ════════════════════════ 18. include_build=False is a NOT-ASKED ════════════════════════


def test_include_build_false_reports_zero_agents_and_says_the_zero_is_a_not_asked():
    """A zero with no explanation is the defect. The fleet read is ~66s cold, so the board
    omits it - but it must never publish the omission as a measurement."""
    uc = _uc(120)
    fleet = _FakeFleet(
        inventory=_inventory({"agent_name": "a", "scope_live": True, "scope_use_case_id": uc})
    )
    resp = _portfolio(registry=_registry(uc), fleet=fleet).get_portfolio(include_build=False)

    assert resp.rows[0].agent_count == 0
    assert resp.rows[0].agents_complete is False
    assert resp.note is not None
    assert "That zero is a NOT-ASKED, not a measurement" in resp.note
    assert "include_build=true" in resp.note
    assert fleet.calls == 0, "the ~66s read must not be paid when it was not requested"
    assert "not-requested" not in resp.source


def test_include_build_true_measures_the_same_fixture_and_drops_the_not_asked_note():
    """Both directions, so the test cannot pass against a board hardwired to 0 agents."""
    uc = _uc(121)
    fleet = _FakeFleet(
        inventory=_inventory(
            {"agent_name": "alpha", "scope_live": True, "scope_use_case_id": uc},
            {"agent_name": "beta", "scope_live": True, "scope_use_case_id": uc},
        )
    )
    resp = _portfolio(registry=_registry(uc), fleet=fleet).get_portfolio(include_build=True)

    assert resp.rows[0].agent_count == 2
    assert resp.rows[0].agents_complete is True
    assert "NOT-ASKED" not in (resp.note or "")
    assert fleet.calls == 1
    assert resp.source.endswith("aws-resource-tag:ava:use-case-id")


def test_a_detail_view_with_no_fleet_service_reports_not_requested_rather_than_zero():
    uc = _uc(122)
    lifecycle = _mem_service()
    _walk(lifecycle, uc, [S.IDEATION])
    detail = _portfolio(
        lifecycle_service=lifecycle, registry=_registry(uc), fleet=None
    ).get_detail(uc)

    assert detail is not None
    assert detail.build.agent_count == 0
    assert detail.build.agent_names == []
    assert detail.build.coverage.source == "not-requested"
    assert detail.build.coverage.complete is False
    assert detail.build.coverage.note is not None
    assert "This is NOT zero agents" in detail.build.coverage.note


# ════════════════════════ store states: memory, unavailable, unparseable ════════════════════════


def test_the_in_memory_path_reports_source_memory_and_is_not_live():
    svc = _mem_service()
    uc = _uc(130)
    written = svc.transition(uc, _req(S.IDEATION))
    assert written.source == "memory"
    assert written.live is False
    assert written.note is not None and "applied in this process only" in written.note

    read = svc.get_lifecycle(uc)
    assert read.source == "memory"
    assert read.live is False
    assert read.governed is True
    assert read.stage == S.IDEATION
    assert read.note is not None and "in-memory store" in read.note

    records, unparseable, source = svc.all_lifecycles()
    assert source == "memory"
    assert unparseable == 0
    assert set(records) == {uc}


def test_an_unreadable_store_is_not_reported_as_ungoverned():
    table = _FakeTable(query_error=_client_error())
    svc = _table_service(table, "fake-unavailable-read")
    resp = svc.get_lifecycle(_uc(131))

    assert resp.live is False
    assert resp.source == "unavailable"
    assert resp.governed is False
    assert resp.stage is None
    assert resp.note is not None
    assert "NOT the same as ungoverned" in resp.note
    assert "do not render it as 'not started'" in resp.note


def test_an_unavailable_read_is_never_cached():
    """One transient DynamoDB failure must not pin the portfolio to 'unreadable' for a
    whole TTL window."""
    table = _FakeTable(query_error=_client_error())
    svc = _table_service(table, "fake-no-cache-on-failure")
    assert svc.all_lifecycles()[2] == "unavailable"
    assert svc.all_lifecycles()[2] == "unavailable"
    assert len(table.query_calls) == 2, "a failed read must be retried, not served from cache"


def test_a_successful_read_is_cached_and_invalidated_by_a_write():
    uc = _uc(132)
    lc = new_lifecycle(uc, S.IDEATION, ACTOR)
    item = GovernUseCaseLifecycleService(table_name="x")._to_item(lc)
    table = _FakeTable(items=[item])
    svc = _table_service(table, "fake-cached")

    assert svc.all_lifecycles()[2] == "dynamodb"
    assert svc.all_lifecycles()[2] == "dynamodb"
    assert len(table.query_calls) == 1, "a table result is cached"

    svc.transition(uc, _req(S.PROTOTYPE))
    svc.all_lifecycles()
    assert len(table.query_calls) >= 2, "a write must invalidate the cached read"


def test_an_unparseable_row_is_counted_and_published_rather_than_swallowed():
    uc = _uc(133)
    good = GovernUseCaseLifecycleService(table_name="x")._to_item(
        new_lifecycle(uc, S.IDEATION, ACTOR)
    )
    table = _FakeTable(
        items=[good, {"pk": "USECASE_LIFECYCLE", "sk": "uc-bad", "data": "{not json"}]
    )
    svc = _table_service(table, "fake-unparseable")

    records, unparseable, source = svc.all_lifecycles()
    assert source == "dynamodb"
    assert unparseable == 1
    assert set(records) == {uc}

    resp = _portfolio(lifecycle_service=svc, registry=_registry(uc)).get_portfolio()
    assert resp.unparseable_lifecycle_rows == 1
    assert "1 lifecycle row(s) could not be parsed" in (resp.note or "")
    assert "Their real stage is unknown" in resp.note


def test_a_row_with_no_data_blob_is_unparseable_rather_than_an_exception():
    table = _FakeTable(items=[{"pk": "USECASE_LIFECYCLE", "sk": _uc(134)}])
    svc = _table_service(table, "fake-no-data-blob")
    records, unparseable, source = svc.all_lifecycles()
    assert records == {}
    assert unparseable == 1
    assert source == "dynamodb"


def test_the_record_rehydrates_from_the_data_blob_alone():
    """The promoted attributes are WRITE-ONLY, so a promoted copy can never become a
    second, divergent source of truth for the stage."""
    uc = _uc(135)
    lc = new_lifecycle(uc, S.DEPLOYED, ACTOR, reason="retroactive governance")
    svc = GovernUseCaseLifecycleService(table_name="x")
    item = svc._to_item(lc)

    assert item["pk"] == "USECASE_LIFECYCLE"
    assert item["sk"] == uc
    assert item["stage"] == "Deployed"

    # A LYING promoted attribute must not win over `data`.
    item["stage"] = "Ideation"
    back = svc._from_item(item)
    assert back is not None
    assert back.stage == S.DEPLOYED
    assert back.use_case_id == uc
    assert [e.from_stage for e in back.history] == [None]
    assert back.history[0].reason == "retroactive governance"


def test_a_write_failure_falls_back_to_memory_and_says_so():
    uc = _uc(136)
    table = _FakeTable(items=[], put_error=_client_error("ThrottlingException"))
    svc = _table_service(table, "fake-write-fails")

    resp = svc.transition(uc, _req(S.IDEATION))
    assert resp.stage == S.IDEATION
    assert resp.live is False
    assert resp.source == "memory"
    assert resp.note is not None and "did not accept the write" in resp.note
    assert table.put_calls, "the write really was attempted"


def test_a_successful_write_reports_dynamodb_and_live():
    uc = _uc(137)
    table = _FakeTable(items=[])
    svc = _table_service(table, "fake-write-ok")
    resp = svc.transition(uc, _req(S.IDEATION))
    assert resp.live is True
    assert resp.source == "dynamodb"
    assert resp.note is None
    assert len(table.put_calls) == 1
    assert table.put_calls[0]["Item"]["sk"] == uc


def test_a_paged_query_reads_every_page():
    a, b = _uc(138), _uc(139)
    svc_for_items = GovernUseCaseLifecycleService(table_name="x")
    table = _FakeTable(
        pages=[
            {
                "Items": [svc_for_items._to_item(new_lifecycle(a, S.IDEATION, ACTOR))],
                "LastEvaluatedKey": {"pk": "USECASE_LIFECYCLE", "sk": a},
            },
            {"Items": [svc_for_items._to_item(new_lifecycle(b, S.DEPLOYED, ACTOR))]},
        ]
    )
    svc = _table_service(table, "fake-paged")
    records, _unparseable, source = svc.all_lifecycles()
    assert source == "dynamodb"
    assert set(records) == {a, b}
    assert len(table.query_calls) == 2
    assert table.query_calls[1]["ExclusiveStartKey"] == {"pk": "USECASE_LIFECYCLE", "sk": a}


def test_a_malformed_anchor_is_reported_without_a_lookup():
    svc = _mem_service()
    resp = svc.get_lifecycle("kyc_banking")
    assert resp.source == "invalid-id"
    assert resp.live is False
    assert resp.governed is False
    assert resp.stage is None
    assert resp.note is not None
    assert "not a statement about whether the use case exists" in resp.note


def test_an_unreadable_lifecycle_store_does_not_read_as_nothing_is_governed():
    uc = _uc(140)
    table = _FakeTable(query_error=_client_error())
    svc = _table_service(table, "fake-board-unavailable")
    resp = _portfolio(lifecycle_service=svc, registry=_registry(uc)).get_portfolio()

    assert resp.live is False
    assert resp.governed_count == 0
    assert resp.note is not None
    assert "Do not read this as 'nothing is governed'" in resp.note
    assert "prioritization+unavailable" in resp.source


def test_a_memory_backed_board_says_the_stages_are_process_local():
    uc = _uc(141)
    lifecycle = _mem_service()
    _walk(lifecycle, uc, [S.IDEATION])
    resp = _portfolio(lifecycle_service=lifecycle, registry=_registry(uc)).get_portfolio()
    assert resp.live is False, "a memory-backed stage is not a live read"
    assert resp.governed_count == 1
    assert "do not survive a restart" in (resp.note or "")


def test_an_unreadable_registry_makes_the_board_say_it_may_be_missing_rows():
    resp = _portfolio(registry={}, gov_live=False, gov_note="Scan denied.").get_portfolio()
    assert resp.live is False
    assert resp.rows == []
    assert resp.total_use_cases == 0
    assert resp.note is not None
    assert "it is not a complete portfolio" in resp.note
    assert "Scan denied." in resp.note


# ════════════════════════ detail joins ════════════════════════


def test_the_detail_view_publishes_both_axes_side_by_side():
    uc = _uc(150)
    lifecycle = _mem_service()
    _walk(lifecycle, uc, [S.IDEATION, S.PROTOTYPE])
    registry = {uc: _declared(uc, status="Production", risk_score=9, go_no_go="CONDITIONAL GO")}
    detail = _portfolio(lifecycle_service=lifecycle, registry=registry).get_detail(uc)

    assert detail is not None
    assert detail.stage == S.PROTOTYPE, "the GOVERNED position"
    assert detail.plan.declared_status == "Production", "the DECLARED disposition"
    assert detail.governed is True
    assert detail.plan.risk_score == 9
    assert detail.plan.go_no_go == "CONDITIONAL GO"


def test_the_detail_view_reports_structurally_absent_joins_rather_than_zeroes():
    uc = _uc(151)
    detail = _portfolio(registry=_registry(uc)).get_detail(uc)
    assert detail is not None

    assert [e.entity for e in detail.plan.out_of_scope] == [
        "Maturity Assessment",
        "Operating Model",
        "Organization Design",
    ]
    assert [e.entity for e in PLAN_OUT_OF_SCOPE] == [e.entity for e in detail.plan.out_of_scope]
    for entry in detail.plan.out_of_scope:
        assert entry.reason.strip(), f"{entry.entity} must carry a reason, not an empty string"

    assert detail.build.deployments.entity == "Deployments"
    # RE-POINTED 2026-11-29. These three assertions were:
    #
    #     assert "no UI path can set it" in detail.build.deployments.reason
    #     assert detail.plan.business_case_count == 0
    #     assert detail.note is not None and "no UI path sets it" in detail.note
    #
    # and the first and third PINNED A FALSE CLAIM: both strings asserted that no UI path
    # could send `scope_use_case_id`, which stopped being true in `b47695a6` (deployments)
    # and `65470b9a` (business cases). A gate that fails when somebody fixes the thing it
    # describes is worse than no gate - it either blocks the fix or gets deleted by whoever
    # hits it. What is pinned instead is the PROPERTY the test is named for: a join with
    # nothing in it is reported as structurally absent WITH A REASON, never as a bare zero.
    assert "no UI path can set it" not in detail.build.deployments.reason, (
        "the deploy wizard has sent this since b47695a6; see DeploymentCreate.tsx"
    )
    assert "structurally" not in detail.build.deployments.reason.lower()
    assert len(detail.build.deployments.reason) > 80, (
        "a structurally-absent entity must explain itself, not shrug"
    )
    # Still 0 here, and now for a stated reason rather than by hardcoded literal: this
    # fixture wires no business-case service, so the read did not answer.
    assert detail.plan.business_case_count == 0
    assert detail.value.coverage.complete is False, (
        "no business-case service is wired in this fixture, so the count above is an "
        "UNMEASURED fallback - if this ever reads True the zero became a measurement and "
        "the assertion above is testing something else"
    )
    assert detail.note is not None and "value.coverage.complete" in detail.note, (
        "the response-level note must tell a reader which flag licenses the count"
    )


def test_the_business_case_count_is_the_read_and_never_a_hardcoded_zero():
    """THE POSITIVE CONTROL THE FILE DID NOT HAVE.

    `business_case_count` was the literal `0` until 2026-11-29, justified by a comment
    saying the field "is never populated by the product" - true when written, false once
    `65470b9a` added the use-case picker to `BusinessCaseDrawer.tsx` (measured live after
    it landed: 7 business cases, 1 attributed). The literal is now derived from the
    business-case read the SAME response already makes for the value join.

    Without this test the derive is unguarded: every other fixture here leaves the service
    None, so `complete` is False and `measured` is 0, and `measured if complete else 0`
    returns 0 either way - inverting the condition passed 211 tests. Mutation-checked in
    both directions.

    It also pins the two rows that must NOT be counted, because a count over the whole
    store rather than over the matches is the easy wrong implementation and it would report
    every use case as having every business case.
    """
    mine, theirs = _uc(160), _uc(161)
    store = _FakeBusinessCaseStore([
        _FakeBusinessCase("BC#1", mine),
        _FakeBusinessCase("BC#2", theirs),
        # SPARSE by contract: an unattributed case carries no anchor at all.
        _FakeBusinessCase("BC#3", None),
    ])
    detail = _portfolio(registry=_registry(mine), business_cases=store).get_detail(mine)
    assert detail is not None

    assert detail.value.coverage.complete is True, (
        "the store answered, so this is a measurement and not a fallback"
    )
    assert detail.plan.business_case_count == 1, (
        "one of the three stored cases names this use case; counting the store would give "
        "3 and a hardcoded literal would give 0"
    )

    # And the complement, on the SAME store: a use case nobody attributed anything to gets
    # a MEASURED zero, which is a different fact from the unmeasured zero above.
    other = _portfolio(registry=_registry(theirs), business_cases=store).get_detail(theirs)
    assert other is not None and other.plan.business_case_count == 1


def test_two_business_cases_on_one_use_case_are_both_counted():
    """`measured=1` was a literal in the matched branch, so a second attributed case would
    have been published as one. Nothing enforces one-to-one, so the undercount was
    reachable - and an undercount under `complete=True` reads as a complete read."""
    mine = _uc(162)
    store = _FakeBusinessCaseStore([
        _FakeBusinessCase("BC#1", mine),
        _FakeBusinessCase("BC#2", mine),
    ])
    detail = _portfolio(registry=_registry(mine), business_cases=store).get_detail(mine)
    assert detail is not None
    assert detail.plan.business_case_count == 2
    assert detail.value.coverage.measured == 2


def test_an_unreadable_business_case_store_is_unknown_and_not_a_zero_measurement():
    """A raising store must not publish `complete=True` with a 0 - that would assert the
    use case has no business case on the strength of an outage."""
    mine = _uc(163)
    store = _FakeBusinessCaseStore([], error=RuntimeError("scan denied"))
    detail = _portfolio(registry=_registry(mine), business_cases=store).get_detail(mine)
    assert detail is not None
    assert detail.value.coverage.complete is False
    assert detail.plan.business_case_count == 0
    assert detail.value.coverage.note and "unknown" in detail.value.coverage.note.lower()


def test_the_business_case_store_is_read_once_per_detail_response():
    """`business_case_count` and `value` must come from ONE read. Two calls would be two
    scans of one store inside one response, and they could disagree."""
    mine = _uc(164)
    store = _FakeBusinessCaseStore([_FakeBusinessCase("BC#1", mine)])
    _portfolio(registry=_registry(mine), business_cases=store).get_detail(mine)
    assert store.calls == 1, f"the store was read {store.calls} times, not once"


def test_an_unknown_use_case_is_a_404_only_when_the_registry_answered():
    present = _uc(152)
    svc_live = _portfolio(registry=_registry(present))
    assert svc_live.get_detail(_uc(153)) is None, "the registry answered and does not have it"
    assert svc_live.get_detail("not-an-anchor") is None

    # An UNREADABLE registry must not 404: that would report an outage as a deletion.
    svc_dead = _portfolio(registry={}, gov_live=False, gov_note="Scan denied.")
    detail = svc_dead.get_detail(_uc(154))
    assert detail is not None
    assert detail.plan.coverage.complete is False
    assert detail.plan.coverage.source == "unavailable"
    assert detail.plan.coverage.unmeasured == 1
    assert detail.plan.coverage.note is not None
    assert "unknown rather than absent" in detail.plan.coverage.note
    assert detail.live is False


# ═════════════ the risk tier on the board, which is not the risk SCORE ═════════════


def _row_of(board, uc_id: str) -> UseCasePortfolioRow:
    matches = [r for r in board.rows if r.use_case_id == uc_id]
    assert len(matches) == 1, f"{uc_id} appears {len(matches)} times on the board"
    return matches[0]


#: Submitted through Deployed, DERIVED from the axis rather than typed out, so a stage
#: inserted into the governance band is walked without anyone editing this list. Starts at
#: Submitted because a direct entry there is legal and is not a promotion.
_WALK_TO_DEPLOYED = [
    s
    for s in PIPELINE_STAGES[
        PIPELINE_STAGES.index(S.SUBMITTED) : PIPELINE_STAGES.index(S.DEPLOYED) + 1
    ]
]


def test_the_board_carries_the_recorded_tier_and_its_revalidation_state():
    """The pipeline is read as a table, so a tier an operator has signed belongs beside the
    stage rather than two clicks away. Deployed 18 months ago on an annual cadence is
    overdue, and the board must say so."""
    uc = _uc(300)
    lifecycle = _mem_service()
    svc = _portfolio(
        lifecycle_service=lifecycle,
        registry=_registry(uc),
        tiering=_FakeTiering({uc: _FakeTierRecord(3, label="Tier 3 High")}),
    )
    _walk(lifecycle, uc, _WALK_TO_DEPLOYED)
    # Backdate the Deployed entry so the cadence has actually elapsed. Written through the
    # real history the code produced, then the one timestamp moved - the shape stays the
    # service's own.
    stored = lifecycle._mem[uc]
    for entry in stored.history:
        if entry.stage is S.DEPLOYED:
            entry.at = datetime.utcnow() - timedelta(days=550)
    ttl_cache.clear_all()

    row = _row_of(svc.get_portfolio(), uc)
    assert row.risk_tier == 3
    assert row.risk_tier_label == "Tier 3 High"
    assert row.tier_is_signed is True
    assert row.revalidation_status == "overdue", row.revalidation_status
    assert row.revalidation_due_at is not None
    assert row.tier_coverage is not None and row.tier_coverage.complete is True


def test_the_board_takes_the_cadence_from_THIS_rows_tier():
    """TWO ROWS, ONE DEPLOYMENT DATE, DIFFERENT ANSWERS - which is the whole reason the
    board computes a cadence per row instead of applying one interval.

    ADDED BECAUSE MUTATION FOUND THE HOLE: the test above uses a Tier 3 record, and Tier 3's
    cadence is the SAME 12 months as Tier 1 - so hard-coding Tier 1's cadence in the board
    join was undetectable. Only a Tier 4 row crosses it, since Tier 4 replaces annually with
    6-monthly. 250 days is overdue at Tier 4 and current at Tier 1.
    """
    uc_t4, uc_t1 = _uc(305), _uc(306)
    lifecycle = _mem_service()
    svc = _portfolio(
        lifecycle_service=lifecycle,
        registry=_registry(uc_t4, uc_t1),
        tiering=_FakeTiering(
            {
                uc_t4: _FakeTierRecord(4, label="Tier 4 Critical"),
                uc_t1: _FakeTierRecord(1, label="Tier 1 Low"),
            }
        ),
    )
    for uc in (uc_t4, uc_t1):
        _walk(lifecycle, uc, _WALK_TO_DEPLOYED)
        for entry in lifecycle._mem[uc].history:
            if entry.stage is S.DEPLOYED:
                entry.at = datetime.utcnow() - timedelta(days=250)
    ttl_cache.clear_all()

    board = svc.get_portfolio()
    t4, t1 = _row_of(board, uc_t4), _row_of(board, uc_t1)

    assert t4.revalidation_status == "overdue", (
        "a Tier 4 row 250 days past deployment is past its 6-monthly cadence"
    )
    assert t1.revalidation_status == "current", (
        "the SAME date at Tier 1 is inside an annual cadence"
    )
    # And the due dates differ, which is the arithmetic behind the two statuses.
    assert t4.revalidation_due_at is not None and t1.revalidation_due_at is not None
    assert t4.revalidation_due_at < t1.revalidation_due_at


def test_an_untiered_row_is_null_and_NEVER_tier_1():
    """THE CHEAPEST WRONG ANSWER, refused on the board as well as in the engine. An
    unassessed use case is not a low-risk one, and a portfolio rendering ten untiered rows
    as Tier 1 would hand every one of them the lightest control set."""
    uc = _uc(301)
    svc = _portfolio(registry=_registry(uc), tiering=_FakeTiering({}))

    row = _row_of(svc.get_portfolio(), uc)
    assert row.risk_tier is None
    assert row.risk_tier_label is None
    assert row.tier_is_signed is None
    # The STORE answered, so the revalidation status is a real `unknown` rather than null.
    assert row.revalidation_status == "unknown"
    assert row.revalidation_due_at is None
    assert row.tier_coverage is not None and row.tier_coverage.complete is True


def test_an_unreadable_tier_store_is_distinguishable_from_an_untiered_portfolio():
    """THE PAIR THAT MATTERS. Both render as an empty tier cell, and conflating them turns
    an outage into a claim that nobody has tiered anything. The status is NULL when nothing
    was computed, and a real `unknown` when the store answered and holds no record."""
    uc = _uc(302)
    answered = _row_of(
        _portfolio(registry=_registry(uc), tiering=_FakeTiering({})).get_portfolio(), uc
    )
    ttl_cache.clear_all()
    unreadable = _row_of(
        _portfolio(registry=_registry(uc), tiering=_FakeTiering(raises=True)).get_portfolio(),
        uc,
    )

    assert answered.risk_tier is None and unreadable.risk_tier is None
    # ...and yet they are different answers.
    assert answered.revalidation_status == "unknown"
    assert unreadable.revalidation_status is None, (
        "an unreadable store must not publish a computed status"
    )
    assert answered.tier_coverage.complete is True
    assert unreadable.tier_coverage.complete is False
    assert unreadable.tier_coverage.source == "unavailable"
    assert "NOT an untiered portfolio" in (unreadable.tier_coverage.note or "")


def test_an_unrecognised_tier_snapshot_is_unknown_rather_than_an_empty_store():
    """A shape change in the tiering module must not publish a whole portfolio as untiered
    - the same refusal the gate engine's tier read makes."""
    uc = _uc(303)
    svc = _portfolio(registry=_registry(uc), tiering=_FakeTiering(unrecognised=True))

    row = _row_of(svc.get_portfolio(), uc)
    assert row.revalidation_status is None
    assert row.tier_coverage.source == "unrecognised"
    assert row.tier_coverage.complete is False


def test_no_tiering_service_costs_the_tier_columns_and_no_row():
    """Every join on this board is optional. A board built without the tiering service still
    lists every use case, with coverage saying the tier was not read."""
    uc = _uc(304)
    svc = _portfolio(registry=_registry(uc), tiering=None)

    board = svc.get_portfolio()
    row = _row_of(board, uc)
    assert len(board.rows) == 1, "a missing tier read must not drop a row"
    assert row.risk_tier is None
    assert row.revalidation_status is None
    assert row.tier_coverage.source == "not-wired"
    assert "UNKNOWN, not absent" in (row.tier_coverage.note or "")


def test_the_tier_store_is_read_ONCE_for_the_whole_board():
    """`all_tier_records()` returns every record in one query. A per-row read would be N
    queries AND would compute a tier per row, which this surface refuses."""
    ucs = [_uc(310), _uc(311), _uc(312)]
    tiering = _FakeTiering({ucs[0]: _FakeTierRecord(4)})
    svc = _portfolio(registry=_registry(*ucs), tiering=tiering)

    board = svc.get_portfolio()
    assert len(board.rows) == 3
    assert tiering.calls == 1, f"the tier store was read {tiering.calls} times for 3 rows"


def test_the_tier_is_not_derived_from_the_risk_score():
    """THE TWO NUMBERS ON ONE ROW. `risk_score` is Plan's 1-25 arithmetic and is 9 for every
    use case in this estate because nothing has been scored; `risk_tier` is Govern's 1-4
    assignment and exists only when somebody recorded one. A row showing a tier it was never
    given - inferred from a default score - would be the worst of both.
    """
    uc = _uc(320)
    svc = _portfolio(registry=_registry(uc), tiering=_FakeTiering({}))
    row = _row_of(svc.get_portfolio(), uc)

    # A risk score IS present (the registry default) and the tier is still null.
    assert row.risk_tier is None, "a tier was inferred from the risk score"
    # And the converse: a recorded Tier 4 does not move the score.
    ttl_cache.clear_all()
    svc4 = _portfolio(registry=_registry(uc), tiering=_FakeTiering({uc: _FakeTierRecord(4)}))
    row4 = _row_of(svc4.get_portfolio(), uc)
    assert row4.risk_tier == 4
    assert row4.risk_score == row.risk_score, "the tier changed the score"
