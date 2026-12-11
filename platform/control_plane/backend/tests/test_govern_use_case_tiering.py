"""Gates for the use-case RISK TIERING engine: the two rules, the controls, the record.

WHAT THESE TESTS ARE FOR
------------------------
Every assertion here defends one claim the methodology makes, and for every one of them a
cheap wrong answer is available and is already implemented SOMEWHERE in this repository:

  * the max rule computed as a MEAN or a weighted composite - `UseCase.computed.composite`
    is a weighted mean and `computed.risk_score` is `likelihood x impact`, so both wrong
    shapes exist a few modules away and both would look plausible in review,
  * Tier 4 collapsed into a score threshold, which destroys rule 2 in both directions at
    once (over-tiers a sensitive read-only assistant, under-tiers a payment agent),
  * the cumulative dimensions read as independent rows, publishing a Tier 4 use case as
    needing one test,
  * an unscored factor read as 0 or as the scale minimum, which hands an untouched form a
    confident tier - measured hazard: all 10 use cases on this estate have every one of
    their 26 existing sub-scores still at the prioritization model's default of 3,
  * a tier record stored without an approver or without a date, which is not evidence,
  * a client-supplied tier honoured, which lets a caller pick the control set, the approver
    and the revalidation cadence by naming a number.

Each of those is mutated in the harness report that accompanies this file, and each mutation
turns at least one test here red. A gate nobody has mutated is a memo.

NO AWS. Every service is constructed with `table_name=''` (the in-memory path, which reports
`source="memory"`) or has `_table` set to a fake object - which is the attribute `_get_table`
actually consults, checked by reading the service rather than guessed. Nothing constructs a
boto3 client, so `conftest._DynamoDBWriteBlocked` never has anything to fire on. That guard
exists because a test run once wrote 251 rows into a live table by patching an attribute
name that did not exist.
"""

from __future__ import annotations

import ast
import inspect
import json
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from core import ttl_cache
from core.rbac import Role, require_role
import models.govern_use_case_tiering as tiering_models
from models.govern_use_case_lifecycle import LifecycleStage as S
from models.govern_use_case_lifecycle import StageHistoryEntry, UseCaseLifecycle
from models.govern_use_case_tiering import (
    ALL_TIERS,
    CLIENT_SUPPLIED_TIER_KEYS,
    CONTROL_DIMENSION_SPECS,
    CUMULATIVE_DIMENSIONS,
    FACTOR_IDS,
    FACTOR_SCORE_MAX,
    FACTOR_SCORE_MIN,
    FACTOR_SET_FINGERPRINT,
    FACTOR_SET_STATUS,
    FACTORS_BY_ID,
    FACTORS_CONSIDERED_AND_NOT_SEEDED,
    RISK_FACTORS,
    TIER_4_PREDICATE,
    TIER_4_PREDICATE_SOURCE,
    TIER_LABELS,
    TIERING_RULES,
    TIERS_REACHABLE_BY_SCORE,
    ControlDimension,
    RiskTier,
    TierAssignmentRequest,
    UseCaseTierRecord,
    DUE_SOON_DAYS,
    RevalidationStatus,
    add_months,
    cadence_for,
    compute_tier,
    effective_controls,
    evaluate_tier_4_predicate,
    revalidation_anchor,
    revalidation_due,
    tier_from_max_score,
)
from services.govern_use_case_tiering_service import GovernUseCaseTieringService

T = RiskTier
PREDICATE_IDS = tuple(c.factor_id for c in TIER_4_PREDICATE)
NON_PREDICATE_IDS = tuple(f for f in FACTOR_IDS if f not in PREDICATE_IDS)
APPROVER = "AI governance committee"
ACTOR = "operator@example.test"


# ───────────────────────────── fixtures and fakes ─────────────────────────────


@pytest.fixture(autouse=True)
def _clean_cache():
    """`core.ttl_cache` is process-global and keyed by table name.

    `all_tier_records()` caches only a `live` snapshot, so the memory path cannot leak - but
    the fake-table tests DO cache, and pytest-randomly varies order deliberately.
    """
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _uc(n: int) -> str:
    """A well-formed anchor: `uc-` plus exactly 10 lowercase hex characters."""
    return f"uc-{n:010x}"


UC = _uc(1)
UC2 = _uc(2)


def _scores(**overrides: Optional[int]) -> Dict[str, Optional[int]]:
    """A full ten-factor map at a given baseline, with named overrides.

    `base` keyword sets every factor; anything else names a factor id. Used so a fixture can
    CROSS the branch under test - a map where every factor carries the same score cannot
    distinguish a max from a mean, which is the single most important property of these
    tests.
    """
    base = overrides.pop("base", None)
    out: Dict[str, Optional[int]] = {fid: base for fid in FACTOR_IDS}
    unknown = set(overrides) - set(FACTOR_IDS)
    assert not unknown, f"test used unknown factor id(s): {sorted(unknown)}"
    out.update(overrides)
    return out


def _request(**kwargs: Any) -> TierAssignmentRequest:
    kwargs.setdefault("approver", APPROVER)
    kwargs.setdefault("actor", ACTOR)
    return TierAssignmentRequest(**kwargs)


class _FakeTable:
    """Stands in for a boto3 Table. Records every call so paging and caching are testable."""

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
            start = kwargs.get("ExclusiveStartKey")
            idx = 0 if start is None else start["page"]
            page = self.pages[idx]
            out: Dict[str, Any] = {"Items": page}
            if idx + 1 < len(self.pages):
                out["LastEvaluatedKey"] = {"page": idx + 1}
            return out
        return {"Items": list(self.items)}

    def put_item(self, **kwargs):
        self.put_calls.append(kwargs)
        if self.put_error is not None:
            raise self.put_error
        self.items.append(kwargs["Item"])
        return {}


def _client_error(code="ProvisionedThroughputExceededException"):
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "Query")


def _svc(table: Optional[_FakeTable] = None) -> GovernUseCaseTieringService:
    """A service with no boto3 anywhere.

    `_table` is set directly because that is the attribute `_get_table` consults - verified
    by reading the service, not guessed. A patch on a plausible-but-absent name
    (`_ddb`, `_dynamo`) is a no-op that reads as a precaution, which is how a test run once
    reached a live table.
    """
    svc = GovernUseCaseTieringService(table_name="tbl" if table is not None else "")
    assert "self._table" in inspect.getsource(
        GovernUseCaseTieringService._get_table
    ), "_get_table no longer consults `_table`; this fixture would be patching nothing"
    if table is not None:
        svc._table = table
    return svc


def _record(
    uc_id: str = UC,
    tier: Optional[RiskTier] = T.TIER_3_HIGH,
    scores: Optional[Dict[str, Optional[int]]] = None,
    approver: str = APPROVER,
    recorded_at: Optional[datetime] = None,
    fingerprint: str = FACTOR_SET_FINGERPRINT,
) -> UseCaseTierRecord:
    return UseCaseTierRecord(
        use_case_id=uc_id,
        tier=tier,
        tier_label=TIER_LABELS[tier] if tier is not None else None,
        factor_scores=scores if scores is not None else _scores(base=None, data_sensitivity=3),
        approver=approver,
        recorded_at=recorded_at or datetime(2026, 11, 24, 12, 0, 0),
        recorded_by=ACTOR,
        determined_by="max-of-factors",
        provisional=True,
        unscored_factors=list(NON_PREDICATE_IDS),
        factor_set_fingerprint=fingerprint,
        factor_set_status=FACTOR_SET_STATUS,
    )


# ═════════════════ 1. RULE 1 is a MAX, and it is not anything else ═════════════════


def test_the_tier_is_the_max_of_the_factor_scores_and_not_their_mean():
    """THE CORE RULE. Nine factors at 1 and one at 3 is Tier 3, not Tier 1.

    THE FIXTURE CROSSES THE BRANCH ON PURPOSE. The mean of these ten scores is 1.2, which
    rounds to 1 and truncates to 1, so a mean-based implementation reports Tier 1 Low for a
    use case with a factor at the top of its scale. A fixture where every factor carries the
    same score could not tell the two apart - `max([3,3,3]) == mean([3,3,3])` - and that is
    precisely the shape of unfailable gate this repo has been bitten by five times.
    """
    computed = compute_tier(_scores(base=1, data_sensitivity=3))

    assert computed.tier == T.TIER_3_HIGH
    assert computed.max_factor_score == 3
    assert computed.determined_by == "max-of-factors"
    assert computed.driving_factors == ["data_sensitivity"]
    # The arithmetic a mean would have produced, asserted as a value so the difference is
    # visible in the failure message rather than inferred from a tier label.
    scored = [s for s in _scores(base=1, data_sensitivity=3).values() if s is not None]
    assert round(sum(scored) / len(scored)) == 1
    assert computed.tier != T.TIER_1_LOW


@pytest.mark.parametrize("factor_id", FACTOR_IDS)
def test_any_single_factor_at_the_top_sets_tier_3_on_its_own(factor_id):
    """"Highest factor score sets Tiers 1 to 3" - for EVERY factor, not just the dramatic ones.

    Parametrized over all ten because a weighted implementation would pass for the heavily
    weighted factors and fail for the rest, which is exactly how a composite masquerades as
    a max.
    """
    computed = compute_tier(_scores(base=1, **{factor_id: 3}))
    assert computed.tier == T.TIER_3_HIGH, (
        f"{factor_id} at the top of its scale did not set Tier 3 on its own, so the rule "
        "being applied is not a max over the factor scores"
    )
    assert computed.driving_factors == [factor_id]


def test_the_max_rule_cannot_reach_tier_4_however_high_the_scores():
    """RULE 1 tops out at Tier 3. Tier 4 is the predicate's alone.

    Every factor at the top of its scale, and the Tier 4 predicate deliberately broken by a
    single condition, is Tier 3 High. This is the half of rule 2 a score cutoff destroys:
    under "max >= 3 means critical" this use case would be Tier 4 and would acquire a CRO
    sign-off, a staffed-hours policy and a six-monthly independent revalidation it does not
    need.
    """
    computed = compute_tier(_scores(base=3, no_approval_per_action=1))

    assert computed.max_factor_score == 3
    assert computed.tier == T.TIER_3_HIGH
    assert computed.determined_by == "max-of-factors"
    assert computed.tier_4_predicate.qualifies is False
    assert computed.tier_4_predicate.undetermined is False
    assert T.TIER_4_CRITICAL not in TIERS_REACHABLE_BY_SCORE


@pytest.mark.parametrize("score,expected", [(1, T.TIER_1_LOW), (2, T.TIER_2_MODERATE), (3, T.TIER_3_HIGH)])
def test_tier_from_max_score_is_the_identity_over_the_scale(score, expected):
    """The scale has three levels so the rule needs no mapping table to drift out of."""
    assert tier_from_max_score(score) == expected
    assert tier_from_max_score(score) in TIERS_REACHABLE_BY_SCORE


def test_the_max_is_taken_over_scored_factors_only_and_ties_are_all_named():
    """`driving_factors` is a LIST because the max ties routinely.

    Naming one of three tied factors as "the" driver is a fabrication, and the operator
    reading a tier needs to know which factors put it there - that is the whole argument
    for a max over a composite.
    """
    computed = compute_tier(_scores(base=1, data_sensitivity=3, consumer_impact=3))
    assert computed.driving_factors == ["consumer_impact", "data_sensitivity"]
    assert computed.scored_count == len(FACTOR_IDS)


def test_the_tiering_module_does_not_read_the_prioritization_scoring_model():
    """STRUCTURAL: a default-3 sub-score cannot leak in and become a factor score.

    Measured on the reference estate 2026-11-24 and recorded on
    `UseCasePortfolioRow.scoring_is_default`: 10 of 10 use cases have every one of their 26
    prioritization sub-scores still at the model default of 3, every one reporting
    `risk_score 9, composite 3.0, CONDITIONAL GO`. If this module imported those scores and
    mapped them to factors, every use case on the estate would acquire a confident tier from
    a form nobody has opened.

    Asserted by an AST walk of the imports rather than by behaviour, because the behavioural
    version ("a use case with default scores has no tier") would pass for as long as nobody
    wired the two together, and would say nothing about the day somebody does.
    """
    tree = ast.parse(Path(inspect.getfile(tiering_models)).read_text(encoding="utf-8"))
    imported_from = {
        node.module
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom) and node.module
    }
    assert "models.prioritization" not in imported_from, (
        "the tiering model imports the prioritization scoring model. Every factor must be "
        "scored by a person: all 26 existing sub-scores on all 10 estate use cases sit at "
        "the default of 3, so deriving a factor from them reports an untouched form as "
        "assessed. The repository's own `AutonomyScopeLevel` docstring gives the general "
        "form of this objection - an invented mapping manufactures a level the operator "
        "never chose."
    )
    # And the factors still cite that model as EVIDENCE, which is the distinction being
    # drawn: a citation justifies the dimension, it is not a derivation rule.
    assert sum(
        1 for f in RISK_FACTORS if "models/prioritization.py" in f.evidence
    ) >= 5


# ═════════════════ 2. RULE 2 is a qualifying predicate ═════════════════


def test_tier_4_is_reached_by_the_predicate_even_when_every_other_factor_is_lowest():
    """The three conditions hold, so the tier is 4 REGARDLESS of the factor scores.

    THE FIXTURE CROSSES THE BRANCH: the seven non-predicate factors are at 1, so the max rule
    would have said Tier 3 (the predicate factors are themselves at 3). A score-threshold
    implementation keyed on the max cannot distinguish this case from the one in
    `test_the_max_rule_cannot_reach_tier_4_however_high_the_scores`, and those two cases must
    land on different tiers.
    """
    scores = _scores(base=1, **{fid: 3 for fid in PREDICATE_IDS})
    computed = compute_tier(scores)

    assert computed.tier == T.TIER_4_CRITICAL
    assert computed.determined_by == "tier-4-predicate"
    assert computed.tier_4_predicate.qualifies is True
    # The max is published but did NOT decide, and `driving_factors` is empty rather than
    # listing the predicate factors - the predicate does not use the max at all.
    assert computed.max_factor_score == 3
    assert computed.driving_factors == []
    assert "RULE 2" in computed.rule_note


def test_tier_4_qualifies_even_with_the_other_seven_factors_unscored():
    """A payment agent is Tier 4 before anybody fills in the rest of the form.

    This is the strongest statement of "regardless of its factor scores": the max over scored
    factors is 3, seven factors are unscored, and the tier is still 4. A threshold on a
    partially-scored max could not produce this.
    """
    scores = {fid: 3 for fid in PREDICATE_IDS}
    computed = compute_tier(scores)

    assert computed.tier == T.TIER_4_CRITICAL
    assert computed.determined_by == "tier-4-predicate"
    assert computed.provisional is True
    assert sorted(computed.unscored_factors) == sorted(NON_PREDICATE_IDS)


@pytest.mark.parametrize("broken", PREDICATE_IDS)
def test_breaking_any_one_condition_removes_tier_4(broken):
    """A CONJUNCTION. Two of three is not Tier 4 - that is what `all` means and `any` does not.

    Parametrized over all three conditions because an `any`-shaped implementation passes for
    whichever condition the single-case test happened to break.
    """
    scores = _scores(base=3, **{broken: 1})
    computed = compute_tier(scores)

    assert computed.tier == T.TIER_3_HIGH
    assert computed.tier_4_predicate.qualifies is False
    met = [c.factor_id for c in computed.tier_4_predicate.conditions if c.met]
    assert len(met) == 2, "two conditions still hold, and two of three is not Tier 4"


def test_an_unscored_condition_makes_the_predicate_undetermined_not_failed():
    """`met=None` is not `met=False`, and `qualifies=False` here is not a measured negative.

    "We have not asked whether this moves money" and "this does not move money" licence
    completely different control sets. Reporting the first as the second is the single
    cheapest way to under-tier a Tier 4 use case.
    """
    scores = _scores(base=3)
    scores["acts_on_money_credit_or_accounts"] = None
    predicate = evaluate_tier_4_predicate(scores)

    assert predicate.qualifies is False
    assert predicate.undetermined is True
    unknown = [c for c in predicate.conditions if c.met is None]
    assert [c.factor_id for c in unknown] == ["acts_on_money_credit_or_accounts"]
    assert "UNDETERMINED" in predicate.note
    assert "still" in predicate.note

    # And a MEASURED negative is reported as one, with the failing clause named.
    scores["acts_on_money_credit_or_accounts"] = 1
    measured = evaluate_tier_4_predicate(scores)
    assert measured.qualifies is False
    assert measured.undetermined is False
    assert "acts on money, credit or accounts" in measured.note


def test_the_predicate_is_modelled_from_the_operators_own_sentence():
    """Three conditions, carried verbatim, published beside the sentence they model."""
    assert TIER_4_PREDICATE_SOURCE == (
        "Tier 4: acts on money, credit or accounts, hard to undo, no approval per action."
    )
    assert len(TIER_4_PREDICATE) == 3
    for cond in TIER_4_PREDICATE:
        assert cond.condition in TIER_4_PREDICATE_SOURCE, (
            f"{cond.condition!r} is not a clause of the source sentence, so the model has "
            "drifted from the methodology it claims to implement"
        )
        assert cond.factor_id in FACTORS_BY_ID
        assert FACTORS_BY_ID[cond.factor_id].tier_4_component is True

    # Exactly three factors are predicate components - no more, so a fourth condition cannot
    # be smuggled in through a descriptor flag without this failing.
    assert sum(1 for f in RISK_FACTORS if f.tier_4_component) == 3


def test_both_rules_publish_what_they_are_not():
    """The two wrong forms both exist in this repo, so both are named and refused."""
    rule_1, rule_2 = TIERING_RULES
    assert "Highest factor score sets Tiers 1 to 3." == rule_1.statement
    joined = " ".join(rule_1.is_not).lower()
    assert "mean" in joined and "composite" in joined and "likelihood x impact" in joined
    assert "tier 4" in joined  # rule 1 cannot reach it

    assert rule_2.statement == TIER_4_PREDICATE_SOURCE
    joined_2 = " ".join(rule_2.is_not).lower()
    assert "threshold" in joined_2 or "cutoff" in joined_2


# ═════════════════ 3. the five control dimensions ═════════════════


def test_policies_and_testing_are_cumulative_and_the_others_replace():
    """The source's leading `+` on tiers 2-4, modelled rather than copied into a string."""
    assert CUMULATIVE_DIMENSIONS == frozenset(
        {ControlDimension.POLICIES, ControlDimension.TESTING}
    )
    specs = {s.dimension: s.cumulative for s in CONTROL_DIMENSION_SPECS}
    # ACCOUNTING IDENTITY: the published spec list and the frozenset are two statements of
    # one fact, so they are asserted against each other rather than each against a literal.
    assert specs == {
        d.value: (d in CUMULATIVE_DIMENSIONS) for d in ControlDimension
    }
    assert len(CONTROL_DIMENSION_SPECS) == 5


def test_the_effective_policy_set_accumulates_from_tier_1_up():
    """Tier N's effective set is tiers 1..N. A strict chain, with the counts pinned.

    The counts are pinned by VALUE because a non-cumulative implementation returns 1, 3, 4, 3
    - which is not monotonic and would be visible here - while a half-cumulative one (say,
    tiers 2..N) returns 1, 3, 7, 10 and would pass a monotonicity check alone.
    """
    sets = {tier: [c.item for c in effective_controls(tier).policies] for tier in ALL_TIERS}

    assert [len(sets[t]) for t in ALL_TIERS] == [1, 4, 8, 11]
    for lower, higher in zip(ALL_TIERS, ALL_TIERS[1:]):
        assert set(sets[lower]) < set(sets[higher]), (
            f"Tier {int(higher)}'s policy set is not a strict superset of Tier "
            f"{int(lower)}'s, so the dimension is not cumulative"
        )
    # The Tier 1 allow-list survives all the way up: a Tier 4 use case still denies
    # everything outside it.
    assert "Read-only allow-list; all else denied" in sets[T.TIER_4_CRITICAL]
    assert "One approval per action" in sets[T.TIER_4_CRITICAL]


def test_the_effective_testing_set_accumulates_from_tier_1_up():
    """Tier 4 ADDS one test and REQUIRES five. A non-cumulative read publishes one."""
    sets = {tier: [c.item for c in effective_controls(tier).testing] for tier in ALL_TIERS}

    assert [len(sets[t]) for t in ALL_TIERS] == [1, 3, 4, 5]
    for lower, higher in zip(ALL_TIERS, ALL_TIERS[1:]):
        assert set(sets[lower]) < set(sets[higher])

    t4 = effective_controls(T.TIER_4_CRITICAL)
    assert t4.testing_added_at_this_tier == ["Rehearsed containment"]
    assert len(t4.testing) == 5, (
        "Tier 4's only ADDITION is rehearsed containment; its effective set is that plus "
        "evaluations, repeated runs, red team and independent validation"
    )
    assert "Evaluations with thresholds" in sets[T.TIER_4_CRITICAL]


def test_every_control_carries_the_tier_that_introduced_it():
    """So a renderer can show inherited beside new - and a non-cumulative one is visibly wrong."""
    t4 = effective_controls(T.TIER_4_CRITICAL)
    by_item = {c.item: c.introduced_at_tier for c in t4.policies}
    assert by_item["Read-only allow-list; all else denied"] == T.TIER_1_LOW
    assert by_item["Recorded approval"] == T.TIER_2_MODERATE
    assert by_item["Stop-all"] == T.TIER_3_HIGH
    assert by_item["Staffed hours"] == T.TIER_4_CRITICAL
    # Monotonic by construction: the items arrive in tier order.
    assert [int(c.introduced_at_tier) for c in t4.policies] == sorted(
        int(c.introduced_at_tier) for c in t4.policies
    )


@pytest.mark.parametrize("tier", ALL_TIERS)
def test_the_three_replacing_dimensions_carry_exactly_the_tier_table_cell(tier):
    """APPROVER, OVERSIGHT and REVALIDATION replace, so each is one value from the table."""
    expected = {
        T.TIER_1_LOW: ("Business owner", "A person reviews output", "Owner, annually"),
        T.TIER_2_MODERATE: (
            "AI risk (2nd line)",
            "Approval of consequential actions",
            "AI risk, annually",
        ),
        T.TIER_3_HIGH: (
            "AI governance committee",
            "Named overseers can override or stop it",
            "Independent, annually",
        ),
        T.TIER_4_CRITICAL: (
            "Committee, CRO signs off",
            "Overseer on duty halts it live",
            "Independent, 6-monthly",
        ),
    }[tier]
    controls = effective_controls(tier)
    assert (controls.approver, controls.oversight, controls.revalidation) == expected
    assert controls.tier_label == TIER_LABELS[tier]


def test_the_source_tables_plus_sign_is_never_copied_into_a_published_string():
    """The `+` means "adds to the tier below". It is a NOTE TO A HUMAN, not a control.

    Carrying it into the text would both read as part of the control name and let a renderer
    show "+ Red team" while listing only that tier's additions - the string would be doing
    the job the cumulative resolution is supposed to do, and doing it unreliably.
    """
    for tier in ALL_TIERS:
        controls = effective_controls(tier)
        for item in [c.item for c in controls.policies] + [c.item for c in controls.testing]:
            assert not item.strip().startswith("+"), f"{item!r} carries the source's `+`"
        assert controls.cumulative_dimensions == ["policies", "testing"]


def test_the_calibration_examples_are_carried_for_all_four_tiers():
    """"High" is unfalsifiable; "credit decisions an officer signs" is how a tier is checked."""
    examples = {t: effective_controls(t).calibration_examples for t in ALL_TIERS}
    assert examples[T.TIER_1_LOW] == ["Policy Q&A for one team"]
    assert examples[T.TIER_2_MODERATE] == ["Research copilot", "Credit memo summaries"]
    assert examples[T.TIER_3_HIGH] == [
        "Credit decisions an officer signs",
        "Customer messages",
    ]
    assert examples[T.TIER_4_CRITICAL] == [
        "Payment and credit agents, no approval per action"
    ]
    # The Tier 4 example restates the predicate, which is the point of it.
    assert "no approval per action" in examples[T.TIER_4_CRITICAL][0]


def test_every_tier_is_covered_exactly_once_by_every_dimension():
    """ACCOUNTING IDENTITY over the five dimension tables.

    The failure this prevents is the one the lifecycle axis was ported away from: a stage
    list redeclared in six files at three different lengths. A fifth tier added to one table
    and forgotten in another would make `effective_controls` raise a KeyError at runtime for
    one tier only, which is the hardest version of this bug to see.
    """
    tables = {
        "approver": tiering_models._APPROVER,
        "oversight": tiering_models._OVERSIGHT,
        "policies": tiering_models._POLICY_ADDITIONS,
        "testing": tiering_models._TESTING_ADDITIONS,
        # Renamed from `_REVALIDATION` on 2026-11-25 when the cadence became structured
        # (reviewer, interval_months) with the operator's prose DERIVED from it - see
        # `test_the_derived_prose_is_byte_identical_to_the_operators_table`. The identity
        # below is unchanged: whatever shape the value has, every tier must appear once.
        "revalidation": tiering_models._REVALIDATION_PARTS,
        "calibration": tiering_models._CALIBRATION_EXAMPLES,
    }
    for name, table in tables.items():
        assert set(table) == set(ALL_TIERS), f"{name} does not cover every tier exactly once"
    assert set(TIER_LABELS) == set(ALL_TIERS)
    assert len(ALL_TIERS) == 4
    assert [int(t) for t in ALL_TIERS] == [1, 2, 3, 4]
    # And the interval phrasing table must cover every interval the parts table uses, or
    # `_revalidation_statement` raises for one tier only - the same one-tier-shaped failure
    # this identity exists to catch.
    used_intervals = {months for _reviewer, months in tiering_models._REVALIDATION_PARTS.values()}
    unphrased = used_intervals - set(tiering_models._INTERVAL_PROSE)
    assert not unphrased, f"no agreed phrasing for interval(s) {sorted(unphrased)}"


# ═════════════════ 4. unscored is unscored ═════════════════


def test_nothing_scored_is_no_tier_and_never_tier_1():
    """THE CHEAPEST WRONG ANSWER ON THIS SURFACE, refused.

    An unscored assessment is not a low-risk assessment. `tier` is None, `determined_by` says
    `unscored`, and no control set is published - because publishing Tier 1's controls for an
    unscored use case would be a control set nobody is entitled to rely on.
    """
    computed = compute_tier({})

    assert computed.tier is None
    assert computed.tier_label is None
    assert computed.determined_by == "unscored"
    assert computed.max_factor_score is None
    assert computed.scored_count == 0
    assert sorted(computed.unscored_factors) == sorted(FACTOR_IDS)
    assert computed.provisional is True
    assert computed.controls is None
    assert computed.tier_4_predicate.undetermined is True


def test_an_explicit_null_and_an_omitted_factor_are_the_same_fact():
    """Both mean unscored, so a client cannot change the tier by how it spells "not scored"."""
    omitted = compute_tier({"data_sensitivity": 2})
    explicit = compute_tier(_scores(base=None, data_sensitivity=2))

    assert omitted.model_dump() == explicit.model_dump()
    assert omitted.tier == T.TIER_2_MODERATE
    assert len(omitted.unscored_factors) == 9


def test_an_unscored_factor_is_not_zero_and_not_the_scale_minimum():
    """Defaulting an unscored factor is how an untouched form gets a confident Tier 1.

    The discriminating case: ONE factor scored at the top, nine unscored. Under "unscored
    means 0" or "unscored means 1" the max is still 3 and this test would pass - so the
    second half asserts the complementary case, where one factor is scored at the BOTTOM.
    A defaulting implementation reports the same Tier 1 for that as for a fully-scored
    all-ones assessment, and the only thing that tells them apart is `provisional` plus the
    named missing factors.
    """
    high = compute_tier({"data_sensitivity": 3})
    assert high.tier == T.TIER_3_HIGH
    assert high.provisional is True

    low = compute_tier({"data_sensitivity": 1})
    assert low.tier == T.TIER_1_LOW
    assert low.provisional is True
    assert len(low.unscored_factors) == 9
    assert low.scored_count == 1
    assert "FLOOR" in low.rule_note

    # A FULLY scored all-ones assessment is the same tier and is NOT provisional. The tier
    # alone cannot distinguish them; `provisional` and `scored_count` must.
    full = compute_tier(_scores(base=1))
    assert full.tier == T.TIER_1_LOW
    assert full.provisional is False
    assert full.unscored_factors == []
    assert full.scored_count == len(FACTOR_IDS)
    assert "FLOOR" not in full.rule_note


def test_a_provisional_tier_is_published_as_a_floor_with_the_missing_factors_named():
    """"Provisional" alone is not actionable; WHICH factors are missing is."""
    computed = compute_tier(_scores(base=2, data_sensitivity=None, consumer_impact=None))

    assert computed.tier == T.TIER_2_MODERATE
    assert computed.provisional is True
    assert sorted(computed.unscored_factors) == ["consumer_impact", "data_sensitivity"]
    assert "data_sensitivity" in computed.rule_note
    assert "consumer_impact" in computed.rule_note
    assert "FLOOR" in computed.rule_note
    assert "only raise it" in computed.rule_note


def test_an_out_of_range_or_unknown_factor_is_refused_rather_than_dropped():
    """A dropped score is an unscored factor presented as a scored one."""
    with pytest.raises(ValueError) as exc:
        compute_tier({"not_a_factor": 3})
    assert "unknown factor id" in str(exc.value)

    for bad in (0, FACTOR_SCORE_MAX + 1, -1):
        with pytest.raises(ValueError) as exc:
            compute_tier({"data_sensitivity": bad})
        assert "scale" in str(exc.value)

    assert (FACTOR_SCORE_MIN, FACTOR_SCORE_MAX) == (1, 3)


# ═════════════════ 5. the factor set is data, and provisional ═════════════════


def test_there_are_ten_factors_and_each_one_cites_its_evidence():
    """A seeded factor that cannot name where it came from is an invented factor."""
    assert len(RISK_FACTORS) == 10
    assert len(set(FACTOR_IDS)) == 10, "factor ids must be unique - they are stored keys"
    for factor in RISK_FACTORS:
        assert factor.evidence.strip(), f"{factor.id} cites no evidence"
        assert len(factor.scale) == 3
        assert [lv.score for lv in factor.scale] == [1, 2, 3]
        for level in factor.scale:
            assert level.anchor.strip(), f"{factor.id} level {level.score} has no anchor"
        # Anchors must differ from each other, or the scale is unscoreable.
        assert len({lv.anchor for lv in factor.scale}) == 3


def test_the_three_predicate_components_cite_the_source_table_itself():
    """Those three have a different standing from the seven, and say so."""
    for cond in TIER_4_PREDICATE:
        evidence = FACTORS_BY_ID[cond.factor_id].evidence
        assert "verbatim" in evidence.lower(), (
            f"{cond.factor_id} is a Tier 4 predicate component named by the source itself; "
            "its evidence must say so rather than citing a repository field"
        )


def test_the_factor_set_is_published_as_provisional_and_unconfirmed():
    """A tier derived from an unconfirmed factor set must not look like a signed one."""
    provenance = tiering_models.FACTOR_SET_PROVENANCE
    assert provenance.confirmed_by_operator is False
    assert "PROVISIONAL" in provenance.status
    assert provenance.factor_count == 10
    assert provenance.factor_set_fingerprint == FACTOR_SET_FINGERPRINT
    # What IS the operator's and what is NOT are both enumerated, non-empty, and disjoint in
    # substance - the tiers and rules on one side, the factor names on the other.
    assert len(provenance.confirmed) >= 5
    assert len(provenance.not_confirmed) >= 3
    assert any("factor NAMES" in item for item in provenance.not_confirmed)
    assert any("RULE 1" in item for item in provenance.confirmed)
    assert any("RULE 2" in item for item in provenance.confirmed)
    assert provenance.calibration_invitation == (
        "GRC team starting point: calibrate factors, tiers and controls to your risk "
        "appetite and policy."
    )


def test_the_candidates_not_seeded_are_named_with_reasons():
    """A ten-item set with no stated exclusions cannot be told apart from one that stopped at ten."""
    assert len(FACTORS_CONSIDERED_AND_NOT_SEEDED) >= 2
    names = {c.candidate for c in FACTORS_CONSIDERED_AND_NOT_SEEDED}
    assert {"ai_type", "complexity"} <= names
    for candidate in FACTORS_CONSIDERED_AND_NOT_SEEDED:
        assert candidate.candidate not in FACTOR_IDS, (
            f"{candidate.candidate} is listed as not seeded and IS a factor"
        )
        assert candidate.why_not_seeded.strip()
        assert candidate.evidence.strip()


def test_the_fingerprint_changes_when_an_anchor_moves_not_only_when_a_name_does():
    """A recalibration that renames nothing but moves an anchor changes what a 2 MEANS.

    That is the drift the fingerprint exists to catch, and a digest over ids alone would
    miss it entirely - which is the version of this field that would have been written if
    nobody asked what recalibration actually looks like.
    """
    original = tiering_models._fingerprint()
    factor = RISK_FACTORS[6]
    moved = factor.model_copy(
        update={
            "scale": (
                factor.scale[0],
                factor.scale[1].model_copy(update={"anchor": "something else entirely"}),
                factor.scale[2],
            )
        }
    )
    patched = tuple(moved if f.id == factor.id else f for f in RISK_FACTORS)
    try:
        tiering_models.RISK_FACTORS = patched
        assert tiering_models._fingerprint() != original
    finally:
        tiering_models.RISK_FACTORS = RISK_FACTORS
    assert tiering_models._fingerprint() == original


# ═════════════════ 6. the record is an evidence artifact ═════════════════


def test_a_record_requires_an_approver_and_a_date_with_no_defaults():
    """"A tier that cannot be shown with the scores that produced it and who signed it is
    not evidence." Both fields are required; neither has a default a write could lean on."""
    assert UseCaseTierRecord.model_fields["approver"].is_required()
    assert UseCaseTierRecord.model_fields["recorded_at"].is_required()
    assert UseCaseTierRecord.model_fields["factor_scores"].is_required()

    base = _record().model_dump()
    for dropped in ("approver", "recorded_at", "factor_scores"):
        payload = dict(base)
        payload.pop(dropped)
        with pytest.raises(ValidationError) as exc:
            UseCaseTierRecord(**payload)
        assert dropped in str(exc.value)


@pytest.mark.parametrize("blank", ["", "   ", "\t\n"])
def test_a_blank_approver_is_refused(blank):
    """A whitespace approver satisfies `min_length` and is not an approver."""
    with pytest.raises(ValidationError):
        _record(approver=blank)
    with pytest.raises(ValidationError):
        _request(approver=blank)


def test_a_record_must_carry_every_factor_id_as_a_key():
    """ALL TEN SCORES. An omitted key cannot be told apart from a factor that never existed.

    The failure this prevents is a record written with the three predicate factors alone: it
    would look complete, and the honest signal - null for unscored - would be missing
    entirely rather than visibly empty.
    """
    full = _record()
    assert set(full.factor_scores) == set(FACTOR_IDS)
    assert len(full.factor_scores) == 10

    for bad in (
        {fid: 2 for fid in PREDICATE_IDS},
        {},
        {**{fid: 2 for fid in FACTOR_IDS}, "extra_factor": 2},
    ):
        with pytest.raises(ValidationError) as exc:
            _record(scores=bad)
        assert "every factor id" in str(exc.value) or "unknown" in str(exc.value)


def test_a_record_stores_the_factor_set_it_was_signed_under():
    """A record signed under a different factor set is not evidence about today's methodology."""
    record = _record()
    assert record.factor_set_fingerprint == FACTOR_SET_FINGERPRINT
    assert "PROVISIONAL" in record.factor_set_status


def test_a_client_supplied_tier_is_refused_by_name_and_the_field_does_not_exist():
    """A caller who could name the tier would be naming the approver, the controls and the
    revalidation cadence with it - all three follow from the tier.

    Shut at both ends: the field does not exist on the request model, and a body carrying any
    of five tier-shaped keys is refused with a message that says why. Pydantic's own
    "Extra inputs are not permitted" does not, and an uninterpretable 422 gets worked around
    rather than fixed.
    """
    for field in CLIENT_SUPPLIED_TIER_KEYS:
        assert field not in TierAssignmentRequest.model_fields, (
            f"{field!r} is a field on the request model, so a caller can supply a tier"
        )

    for field in CLIENT_SUPPLIED_TIER_KEYS:
        with pytest.raises(ValidationError) as exc:
            TierAssignmentRequest(approver=APPROVER, **{field: 1})
        assert "DERIVED" in str(exc.value), (
            f"a body carrying {field!r} was refused without explaining why"
        )

    # And ANY unexpected field is refused, so a sixth spelling cannot slip through.
    with pytest.raises(ValidationError):
        TierAssignmentRequest(approver=APPROVER, assigned_level=4)
    assert TierAssignmentRequest.model_config.get("extra") == "forbid"


def test_the_request_validates_scores_with_the_same_function_as_the_derive():
    """One definition of a valid score set, so a 422 and a 400 cannot disagree."""
    with pytest.raises(ValidationError):
        TierAssignmentRequest(approver=APPROVER, factor_scores={"nope": 1})
    with pytest.raises(ValidationError):
        TierAssignmentRequest(approver=APPROVER, factor_scores={"data_sensitivity": 9})
    # A valid partial map is accepted - that is the provisional path, not an error.
    assert _request(factor_scores={"data_sensitivity": 3}).factor_scores == {
        "data_sensitivity": 3
    }


# ═════════════════ 7. the store ═════════════════


def test_the_write_derives_the_tier_and_stamps_the_date():
    """Neither comes from the request. The date is observed, not asserted by a caller."""
    svc = _svc()
    before = datetime.utcnow() - timedelta(seconds=2)
    resp = svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))
    after = datetime.utcnow() + timedelta(seconds=2)

    assert resp.recorded is not None
    assert resp.recorded.tier == T.TIER_3_HIGH
    assert resp.recorded_tier == T.TIER_3_HIGH
    assert resp.computed_tier == T.TIER_3_HIGH
    assert resp.recorded.determined_by == "max-of-factors"
    assert before <= resp.recorded.recorded_at <= after
    assert resp.recorded.approver == APPROVER
    assert resp.recorded.recorded_by == ACTOR
    assert set(resp.recorded.factor_scores) == set(FACTOR_IDS)
    assert resp.approved is True


def test_the_record_is_read_back_rather_than_recomputed():
    """An evidence artifact says what was decided at the time.

    Proven by MUTATING THE STORED ROW's tier to something the scores do not produce and
    reading it back: a read that recomputed would silently return Tier 3 and the delta would
    be `agree=True`. This also exercises the delta's disagreement arm, which is the only
    thing that would surface such a row to an operator.
    """
    table = _FakeTable()
    svc = _svc(table)
    svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))

    stored = json.loads(table.items[0]["data"])
    assert stored["tier"] == int(T.TIER_3_HIGH)
    stored["tier"] = int(T.TIER_1_LOW)
    stored["tier_label"] = TIER_LABELS[T.TIER_1_LOW]
    table.items[0]["data"] = json.dumps(stored)
    ttl_cache.clear_all()

    resp = svc.get_tier(UC)
    assert resp.recorded_tier == T.TIER_1_LOW, "the recorded tier was recomputed on read"
    assert resp.computed_tier == T.TIER_3_HIGH
    assert resp.delta.agree is False
    assert "BELOW" in resp.delta.reason
    assert "lighter control set" in resp.delta.reason


def test_the_item_carries_its_own_partition_key_and_the_record_in_data():
    """The operations-table convention: `pk` is the entity type, `sk` is the row id."""
    table = _FakeTable()
    svc = _svc(table)
    svc.record_tier(UC, _request(factor_scores={"data_sensitivity": 2}))

    item = table.put_calls[0]["Item"]
    assert item["pk"] == "USECASE_TIER" == GovernUseCaseTieringService.PK_USE_CASE_TIER
    assert item["sk"] == UC
    assert item["approver"] == APPROVER
    # Promoted attributes are WRITE-ONLY: the rehydrate reads `data` alone, so a promoted
    # copy cannot become a second source of truth for the tier.
    assert "record.model_dump" in inspect.getsource(GovernUseCaseTieringService._to_item)
    assert "item.get(\"data\")" in inspect.getsource(
        GovernUseCaseTieringService._from_item
    )
    item["tier"] = "1"  # a divergent promoted copy
    ttl_cache.clear_all()
    assert svc.get_tier(UC).recorded_tier == T.TIER_2_MODERATE


def test_the_query_pages_and_an_unparseable_row_is_counted_not_fatal():
    """One corrupt row is a visible gap, not an outage."""
    good = _FakeTable()
    svc_write = _svc(good)
    svc_write.record_tier(UC, _request(factor_scores={"data_sensitivity": 2}))
    row = good.items[0]

    table = _FakeTable(
        pages=[
            [row],
            [{"pk": "USECASE_TIER", "sk": UC2, "data": "{not json"}],
            [{"pk": "USECASE_TIER", "sk": _uc(3)}],
        ]
    )
    svc = _svc(table)
    snapshot = svc.all_tier_records()

    assert set(snapshot.records) == {UC}
    assert snapshot.unparseable == 2
    assert snapshot.source == "dynamodb"
    assert snapshot.live is True
    assert len(table.query_calls) == 3


def test_a_fallback_write_is_visible_to_the_very_next_read_in_the_same_process():
    """THE DEFECT `_load_all`'S MERGE COMMENT EXISTS TO PREVENT, reintroduced one layer up
    and fixed 2026-11-25.

    `get_tier` short-circuited on `snapshot.source == "unavailable"` and DISCARDED the
    record it had fetched one line earlier - so a tier written to the in-memory fallback
    (because the durable write failed) came back null on the immediate next read.
    Reproduced before fixing: POST returned `recorded_tier: 3`, the GET returned null, and
    `snapshot.records` held the row the whole time. The merge was working; the short-circuit
    threw its result away. A process contradicting the response it just returned is the
    worst version of this, because the operator watched it happen.

    Both facts must survive: the tier is REAL and it is NOT DURABLE.
    """
    table = _FakeTable(query_error=_client_error(), put_error=_client_error("Validation"))
    svc = _svc(table)

    written = svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))
    assert written.recorded_tier is T.TIER_3_HIGH
    ttl_cache.clear_all()

    read_back = svc.get_tier(UC)
    assert read_back.recorded_tier == written.recorded_tier, (
        "the read contradicted the write response in the same process"
    )
    assert read_back.recorded is not None
    assert read_back.approved is True
    # ...and it must NOT claim durability.
    assert read_back.live is False
    assert read_back.source == "memory"
    assert "not survive a restart" in (read_back.note or "")
    assert "not evidence" in (read_back.note or "")

    # A use case this process holds NOTHING for is still UNKNOWN, not un-tiered. Without
    # this half the fix could have been "always serve something", which is worse.
    other = svc.get_tier(UC2)
    assert other.recorded is None
    assert other.source == "unavailable"
    assert "UNKNOWN" in (other.note or "")


def test_an_unreadable_store_is_unknown_and_is_never_cached():
    """`should_cache=lambda r: r.live`, so one transient failure cannot pin a TTL window."""
    table = _FakeTable(query_error=_client_error())
    svc = _svc(table)

    first = svc.get_tier(UC)
    assert first.live is False
    assert first.source == "unavailable"
    assert first.approved is False
    assert first.recorded is None
    assert "UNKNOWN" in (first.note or "")
    assert "not assessed" in first.delta.reason
    assert first.delta.agree is None

    # Three reads, three table calls: `get_tier` above plus these two. A cached unavailable
    # snapshot would make this 1.
    svc.all_tier_records()
    svc.all_tier_records()
    assert len(table.query_calls) == 3, (
        "an unavailable snapshot was cached, so a transient DynamoDB failure would pin this "
        "surface to unreadable for the whole TTL window"
    )

    # A LIVE snapshot IS cached - the complementary half, without which the assertion above
    # is satisfied by a cache that never caches anything.
    table.query_error = None
    ttl_cache.clear_all()
    svc.all_tier_records()
    calls = len(table.query_calls)
    svc.all_tier_records()
    assert len(table.query_calls) == calls


def test_the_memory_path_is_honest_about_not_being_durable():
    """No table CONFIGURED is a different fact from a table that FAILED."""
    svc = _svc()
    resp = svc.record_tier(UC, _request(factor_scores={"data_sensitivity": 3}))

    assert resp.live is False
    assert resp.source == "memory"
    assert "NOT PERSISTED" in (resp.note or "")
    assert "not durable evidence" in (resp.note or "")
    assert svc.all_tier_records().source == "memory"
    assert svc.get_tier(UC).recorded_tier == T.TIER_3_HIGH


def test_a_failed_write_falls_back_to_memory_and_says_the_record_is_not_evidence_yet():
    """The process that made the write can still see it - and is told it did not land."""
    table = _FakeTable(put_error=_client_error("ValidationException"))
    svc = _svc(table)
    resp = svc.record_tier(UC, _request(factor_scores={"data_sensitivity": 3}))

    assert resp.live is False
    assert resp.source == "memory"
    assert "NOT PERSISTED" in (resp.note or "")
    assert "Re-record it" in (resp.note or "")
    assert table.put_calls, "the write was never attempted"
    # The read path merges the fallback, so this process is not blind to its own state.
    ttl_cache.clear_all()
    assert svc.get_tier(UC).recorded_tier == T.TIER_3_HIGH


def test_a_newer_stored_row_wins_over_an_older_fallback_and_the_reverse():
    """Merged BY RECENCY, both directions asserted, and each direction expects a DIFFERENT
    tier - so a rule of "whatever reached DynamoDB wins" (or its opposite) fails one of them.

    The lifecycle store records at length why the one-way rule is wrong: it makes a failed
    write invisible even to the process that made it, so the very next read in the same
    process contradicts the response it just returned.
    """
    table = _FakeTable()
    svc = _svc(table)

    # Stored row is NEWER -> it wins, even though a fallback copy exists.
    svc._mem[UC] = _record(recorded_at=datetime(2026, 1, 1), tier=T.TIER_1_LOW)
    table.items = [
        svc._to_item(_record(recorded_at=datetime(2026, 6, 1), tier=T.TIER_3_HIGH))
    ]
    assert svc.all_tier_records().records[UC].tier == T.TIER_3_HIGH

    # Fallback row is NEWER -> it wins, so a process is not blind to its own unwritten state.
    ttl_cache.clear_all()
    svc._mem[UC] = _record(recorded_at=datetime(2026, 6, 1), tier=T.TIER_1_LOW)
    table.items = [
        svc._to_item(_record(recorded_at=datetime(2026, 1, 1), tier=T.TIER_3_HIGH))
    ]
    assert svc.all_tier_records().records[UC].tier == T.TIER_1_LOW


def test_an_untiered_use_case_is_not_tier_1_and_is_not_a_404():
    """"Never assessed" is an answer, and the most important one on this surface."""
    svc = _svc(_FakeTable())
    resp = svc.get_tier(UC)

    assert resp.recorded is None
    assert resp.recorded_tier is None
    assert resp.approved is False
    assert resp.computed_tier is None
    assert resp.computed.tier is None
    assert resp.computed.controls is None
    assert resp.delta.agree is None
    assert "never been tiered" in resp.delta.reason
    assert "NOT reported as Tier 1 Low" in resp.delta.reason
    assert resp.live is True  # the READ succeeded; there is simply no record


def test_a_malformed_anchor_is_answered_without_a_lookup():
    """Not a statement about whether the use case exists."""
    table = _FakeTable()
    svc = _svc(table)
    resp = svc.get_tier("readiness")

    assert resp.source == "invalid-id"
    assert resp.live is False
    assert resp.approved is False
    assert "anchor" in (resp.note or "")
    assert table.query_calls == [], "a malformed anchor triggered a table read"

    with pytest.raises(ValueError) as exc:
        svc.record_tier("not-an-anchor", _request(factor_scores={}))
    assert "anchor" in str(exc.value)
    assert table.put_calls == []


def test_a_factor_set_change_since_signing_is_reported_rather_than_papered_over():
    """The record stays evidence of what was SIGNED; it stops being evidence about today."""
    table = _FakeTable()
    svc = _svc(table)
    record = _record(
        scores=_scores(base=1, consumer_impact=3), fingerprint="deadbeef1234"
    )
    table.items = [svc._to_item(record)]

    resp = svc.get_tier(UC)
    assert resp.recorded_tier == T.TIER_3_HIGH
    assert resp.computed_tier == T.TIER_3_HIGH
    assert resp.delta.agree is True
    assert resp.delta.factor_set_changed_since_signing is True
    assert "coincidence of numbers" in resp.delta.reason
    assert "Re-sign it" in resp.delta.reason

    # Same record under the CURRENT fingerprint: agreement with no drift warning.
    ttl_cache.clear_all()
    table.items = [svc._to_item(_record(scores=_scores(base=1, consumer_impact=3)))]
    clean = svc.get_tier(UC)
    assert clean.delta.factor_set_changed_since_signing is False
    assert "coincidence" not in clean.delta.reason


def test_a_provisional_write_says_so_and_names_what_is_missing():
    svc = _svc(_FakeTable())
    resp = svc.record_tier(UC, _request(factor_scores={"acts_on_money_credit_or_accounts": 2}))

    assert resp.recorded is not None
    assert resp.recorded.provisional is True
    assert len(resp.recorded.unscored_factors) == 9
    assert "PROVISIONAL TIER" in (resp.note or "")
    assert "FLOOR" in (resp.note or "")
    assert "data_sensitivity" in (resp.note or "")


def test_every_response_carries_the_methodology_provenance():
    """A tier cannot travel without the statement that its factor set is unconfirmed."""
    svc = _svc(_FakeTable())
    for resp in (
        svc.get_tier(UC),
        svc.record_tier(UC, _request(factor_scores={"data_sensitivity": 1})),
        svc.get_tier(UC),
    ):
        assert resp.methodology.confirmed_by_operator is False
        assert "PROVISIONAL" in resp.methodology.status


def test_the_service_publishes_the_methodology_with_cumulative_control_sets():
    doc = _svc().get_methodology()

    assert [t.tier for t in doc.tiers] == list(ALL_TIERS)
    assert len(doc.factors) == 10
    assert doc.live is True
    assert doc.source == "static"
    assert doc.provenance.confirmed_by_operator is False
    assert len(doc.tiers[3].policies) == 11
    assert len(doc.tiers[3].testing) == 5
    assert doc.tier_4_predicate.conjunction == "ALL"
    assert len(doc.tier_4_predicate.conditions) == 3
    assert "ten factor scores, approver and date" in doc.evidence_requirement


# ═════════════════ 8. the routes ═════════════════


@pytest.fixture
def client(monkeypatch):
    """The REAL router, mounted on a bare app, with the tiering service replaced by a fake.

    The router is the real one, so route ORDER - the thing
    `test_the_tiering_routes_are_reachable_and_not_shadowed` is about - is the shipped order
    rather than a copy of it.

    Patched by overriding the ROUTE MODULE's `get_tiering_service`, which is a real attribute
    of a real module, with `raising=True`. The standing failure in this repo is a test that
    patches a GUESSED attribute name, silently patches nothing, and reaches a live table; a
    rename of `get_tiering_service` fails this fixture loudly instead.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    svc = _svc(_FakeTable())
    monkeypatch.setattr(route_mod, "get_tiering_service", lambda: svc, raising=True)

    app = FastAPI()
    app.include_router(route_mod.router)
    for role in (Role.VIEWER, Role.OPERATOR, Role.ADMIN):
        app.dependency_overrides[require_role(role)] = lambda: Role.ADMIN
    for route in route_mod.router.routes:
        for dep in getattr(getattr(route, "dependant", None), "dependencies", []) or []:
            if dep.call is not None:
                app.dependency_overrides[dep.call] = lambda: Role.ADMIN
    with TestClient(app) as c:
        c.service = svc  # type: ignore[attr-defined]
        yield c


B = "/govern/use-case-portfolio"


def test_the_tiering_routes_are_reachable_and_not_shadowed(client):
    """`/tiering/methodology` must not bind as `/{use_case_id}`.

    The symptom of getting this wrong is a 404 whose message talks about anchor format, which
    reads like a client error rather than a routing bug. `/{use_case_id}` is one segment deep
    so it cannot bind a two-segment path - this asserts that, rather than assuming it.

    NOTE the negative assertion is on the 404's PHRASE and not on the word "anchor": the
    factor descriptors publish a `scale` whose levels each carry an `anchor`, so `"anchor"
    not in resp.text` would be red on a perfectly correct response. That is the shape of
    assertion this repo keeps getting bitten by - a substring satisfied (or broken) by text
    that has nothing to do with the property under test.
    """
    resp = client.get(f"{B}/tiering/methodology")
    assert resp.status_code == 200, resp.text
    assert "not a use-case anchor" not in resp.text
    body = resp.json()
    assert len(body["tiers"]) == 4 and len(body["factors"]) == 10


def test_the_methodology_route_publishes_everything_a_ui_would_otherwise_restate(client):
    body = client.get(f"{B}/tiering/methodology").json()

    t4 = body["tiers"][3]
    assert t4["tier_label"] == "Tier 4 Critical"
    assert t4["approver"] == "Committee, CRO signs off"
    assert [c["item"] for c in t4["testing"]][0] == "Evaluations with thresholds"
    assert len(t4["policies"]) == 11
    assert t4["cumulative_dimensions"] == ["policies", "testing"]
    assert t4["calibration_examples"] == [
        "Payment and credit agents, no approval per action"
    ]

    assert body["tier_4_predicate"]["source_statement"] == TIER_4_PREDICATE_SOURCE
    assert [c["factor_id"] for c in body["tier_4_predicate"]["conditions"]] == list(
        PREDICATE_IDS
    )
    assert len(body["rules"]) == 2
    assert body["provenance"]["confirmed_by_operator"] is False
    assert body["factor_score_scale"] == {"min": 1, "max": 3}
    assert body["live"] is True and body["source"] == "static"
    # The factor descriptors reach the wire with their evidence and anchors.
    first = body["factors"][0]
    assert first["evidence"] and len(first["scale"]) == 3


def test_the_get_route_reports_an_untiered_use_case_as_untiered(client):
    body = client.get(f"{B}/{UC}/tier").json()
    assert body["approved"] is False
    assert body["recorded"] is None
    assert body["recorded_tier"] is None
    assert body["computed_tier"] is None
    assert body["methodology"]["confirmed_by_operator"] is False


def test_the_post_route_refuses_a_client_supplied_tier_with_422(client):
    resp = client.post(
        f"{B}/{UC}/tier",
        json={"approver": APPROVER, "tier": 1, "factor_scores": {"data_sensitivity": 3}},
    )
    assert resp.status_code == 422
    assert "DERIVED" in resp.text
    assert client.service.all_tier_records().records == {}, (
        "a refused request still wrote a record"
    )


def test_the_post_route_records_and_the_get_route_reads_it_back(client):
    resp = client.post(
        f"{B}/{UC}/tier",
        json={
            "approver": APPROVER,
            "rationale": "Reads customer PII; drafts messages a human sends.",
            "factor_scores": {"data_sensitivity": 3, "consumer_impact": 2},
        },
        headers={"x-user-email": "greg@example.test"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["recorded_tier"] == 3
    assert body["computed_tier"] == 3
    assert body["recorded"]["approver"] == APPROVER
    assert body["recorded"]["recorded_by"] == "greg@example.test"
    assert body["recorded"]["rationale"].startswith("Reads customer PII")
    assert len(body["recorded"]["factor_scores"]) == 10
    assert body["recorded"]["provisional"] is True

    again = client.get(f"{B}/{UC}/tier").json()
    assert again["approved"] is True
    assert again["recorded_tier"] == 3
    assert again["delta"]["agree"] is True


def test_the_post_route_reaches_tier_4_only_through_the_predicate(client):
    """End to end, both directions, because this is the rule a cutoff would break."""
    qualifies = client.post(
        f"{B}/{UC}/tier",
        json={"approver": "CRO", "factor_scores": {fid: 3 for fid in PREDICATE_IDS}},
    ).json()
    assert qualifies["recorded_tier"] == 4
    assert qualifies["computed"]["determined_by"] == "tier-4-predicate"
    assert len(qualifies["computed"]["controls"]["testing"]) == 5
    assert qualifies["computed"]["controls"]["approver"] == "Committee, CRO signs off"

    everything_high = client.post(
        f"{B}/{UC2}/tier",
        json={
            "approver": APPROVER,
            "factor_scores": {**_scores(base=3), "no_approval_per_action": 1},
        },
    ).json()
    assert everything_high["recorded_tier"] == 3, (
        "a use case at the top of every factor reached Tier 4 without meeting the predicate"
    )


def test_the_actor_is_taken_from_the_request_and_only_overrides_a_real_identity(client):
    """`audit_actor` returns the literal "unknown", which is TRUTHY.

    So `if actor` would overwrite a usable body actor with the placeholder - the attribution
    defect the x-user-email header was added to fix elsewhere in this module ("a table full
    of incidents authored by 'unknown'").
    """
    with_header = client.post(
        f"{B}/{UC}/tier",
        json={"approver": APPROVER, "actor": "body@example.test", "factor_scores": {}},
        headers={"x-user-email": "header@example.test"},
    ).json()
    assert with_header["recorded"]["recorded_by"] == "header@example.test"

    without = client.post(
        f"{B}/{UC2}/tier",
        json={"approver": APPROVER, "actor": "body@example.test", "factor_scores": {}},
    ).json()
    assert without["recorded"]["recorded_by"] == "body@example.test", (
        "a caller-supplied actor was overwritten with the 'unknown' placeholder"
    )

    anonymous = client.post(
        f"{B}/{_uc(9)}/tier",
        json={"approver": APPROVER, "factor_scores": {}},
    ).json()
    assert anonymous["recorded"]["recorded_by"] == "unknown"
    # A record with nothing scored is still stored, and says it decided nothing.
    assert anonymous["recorded_tier"] is None
    assert anonymous["computed"]["determined_by"] == "unscored"


def test_a_malformed_anchor_is_400_on_the_write_and_a_200_invalid_id_on_the_read(client):
    """Different answers because they are different facts: a refused write, and a read that
    attempted no lookup."""
    assert client.post(f"{B}/nope/tier", json={"approver": APPROVER}).status_code == 400
    read = client.get(f"{B}/nope/tier")
    assert read.status_code == 200
    assert read.json()["source"] == "invalid-id"


def test_an_unknown_factor_id_is_422_at_the_boundary_not_a_500(client):
    resp = client.post(
        f"{B}/{UC}/tier",
        json={"approver": APPROVER, "factor_scores": {"made_up_factor": 2}},
    )
    assert resp.status_code == 422
    assert "unknown factor id" in resp.text


def test_the_three_tiering_handlers_are_plain_def():
    """All three run in the threadpool; two do blocking DynamoDB.

    `test_api_route_handlers_are_sync.py` is the module-wide gate; this pins the three added
    here at the point they were added, and `test_route_handler_census_is_current.py` pins the
    census those three moved (670 of 727 -> 673 of 730).
    """
    from api.routes import govern_use_case_portfolio as route_mod

    for fn in (
        route_mod.get_tiering_methodology,
        route_mod.get_tier,
        route_mod.record_tier,
    ):
        assert not inspect.iscoroutinefunction(fn), f"{fn.__name__} must be a plain def"
    assert "SYNC ON PURPOSE" in inspect.getsource(route_mod)


def test_the_write_is_operator_gated_and_the_reads_are_viewer_gated():
    """A mutating endpoint at `require_role(Role.VIEWER)` authenticates and authorizes
    nothing - `Role.VIEWER` is 0 and the check is `user_role < min_role`.

    Read off the SOURCE by an AST walk rather than off the live dependency, because the route
    fixture overrides every dependency with ADMIN and would therefore prove nothing about the
    declared level.
    """
    from api.routes import govern_use_case_portfolio as route_mod

    tree = ast.parse(Path(inspect.getfile(route_mod)).read_text(encoding="utf-8"))
    roles: Dict[str, List[str]] = {}
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        found = []
        for call in ast.walk(node.args):
            if (
                isinstance(call, ast.Call)
                and isinstance(call.func, ast.Name)
                and call.func.id == "require_role"
                and call.args
                and isinstance(call.args[0], ast.Attribute)
            ):
                found.append(call.args[0].attr)
        if found:
            roles[node.name] = found

    assert roles["record_tier"] == ["OPERATOR"], (
        "the tier write must distinguish the platform's three roles; VIEWER draws no line"
    )
    assert roles["get_tier"] == ["VIEWER"]
    assert roles["get_tiering_methodology"] == ["VIEWER"]


# ═════════════════ 10. the revalidation cadence the tier sets ═════════════════


def test_the_derived_prose_is_byte_identical_to_the_operators_table():
    """THE WHOLE POINT OF DERIVING IT. The cadence is structured so a due date can be
    computed, and the operator's own phrasing is derived from the parts rather than stored
    beside them - two copies with nothing making them agree is the duplicated-registry shape
    this repo keeps getting burned by. But a derivation that REWORDS the table is its own
    defect: the operator reads "Independent, 6-monthly" on their methodology and must read
    the same words here. Pinned verbatim, all four.
    """
    expected = {
        1: "Owner, annually",
        2: "AI risk, annually",
        3: "Independent, annually",
        4: "Independent, 6-monthly",
    }
    for tier in ALL_TIERS:
        controls = effective_controls(tier)
        assert controls.revalidation == expected[int(tier)], (
            f"Tier {int(tier)} prose drifted from the operator's table"
        )
        # And the two copies on the response are the SAME string, not two renderings.
        assert controls.revalidation == controls.revalidation_cadence.statement


def test_the_cadence_carries_an_interval_a_due_date_can_be_computed_from():
    """A phrase cannot answer "when is this next due", which is the question a cadence
    exists to answer. Tier 4 replaces rather than accumulates: six-monthly INSTEAD of
    annually, never both."""
    assert cadence_for(T.TIER_1_LOW).interval_months == 12
    assert cadence_for(T.TIER_4_CRITICAL).interval_months == 6
    assert cadence_for(T.TIER_4_CRITICAL).reviewer == "Independent"
    assert cadence_for(T.TIER_1_LOW).reviewer == "Owner"


def test_add_months_is_calendar_arithmetic_and_clamps_the_day():
    """NOT `timedelta(days=months * 30)`.

    A 30-day approximation puts a 12-month cadence five days early every year, silently
    turning an annual control into a 360-day one and making a use case read OVERDUE before
    it is. And the clamp is not pedantry: 31 August plus six months has no 31 February, so
    a naive `replace(month=...)` raises on exactly the dates most likely to be real.
    """
    # A year is a year, not 360 days.
    assert add_months(datetime(2026, 1, 1), 12) == datetime(2027, 1, 1)
    assert add_months(datetime(2026, 1, 1), 12) != datetime(2026, 1, 1) + timedelta(days=360)
    # The clamp, in the three shapes that break naive arithmetic.
    assert add_months(datetime(2026, 8, 31), 6) == datetime(2027, 2, 28)
    assert add_months(datetime(2026, 1, 31), 1) == datetime(2026, 2, 28)
    assert add_months(datetime(2024, 2, 29), 12) == datetime(2025, 2, 28)
    # A year boundary.
    assert add_months(datetime(2026, 12, 15), 1) == datetime(2027, 1, 15)
    # And a day that needs no clamping is not moved.
    assert add_months(datetime(2026, 3, 31), 12) == datetime(2027, 3, 31)


def test_the_anchor_is_the_last_revalidation_else_the_FIRST_deployment():
    """Deployed <-> Revalidated is a CYCLE, so a use case round the loop three times must
    measure from the third pass. With no revalidation yet the clock starts when the system
    went live - and from the FIRST Deployed entry, because a later one is not a revalidation
    and measuring from it would silently grant a fresh full interval.
    """

    def h(*pairs):
        return [
            StageHistoryEntry(stage=s, at=d, actor="tester") for s, d in pairs
        ]

    assert revalidation_anchor([]) == (None, None)
    # Pre-governance history only: the clock has not started.
    assert revalidation_anchor(
        h((S.IDEATION, datetime(2026, 1, 1)), (S.SUBMITTED, datetime(2026, 2, 1)))
    ) == (None, None)
    # Deployed once.
    assert revalidation_anchor(h((S.DEPLOYED, datetime(2026, 3, 1)))) == (
        datetime(2026, 3, 1),
        "Deployed",
    )
    # A revalidation outranks the deployment.
    assert revalidation_anchor(
        h((S.DEPLOYED, datetime(2025, 1, 1)), (S.REVALIDATED, datetime(2026, 2, 1)))
    ) == (datetime(2026, 2, 1), "Revalidated")
    # Round the loop three times: the MOST RECENT revalidation.
    assert revalidation_anchor(
        h(
            (S.DEPLOYED, datetime(2024, 1, 1)),
            (S.REVALIDATED, datetime(2024, 7, 1)),
            (S.DEPLOYED, datetime(2024, 8, 1)),
            (S.REVALIDATED, datetime(2025, 2, 1)),
            (S.DEPLOYED, datetime(2025, 3, 1)),
            (S.REVALIDATED, datetime(2026, 9, 1)),
        )
    ) == (datetime(2026, 9, 1), "Revalidated")
    # Deployed TWICE with no revalidation between: the FIRST, conservatively.
    assert revalidation_anchor(
        h((S.DEPLOYED, datetime(2024, 1, 1)), (S.DEPLOYED, datetime(2026, 10, 1)))
    ) == (datetime(2024, 1, 1), "Deployed")


def test_the_status_crosses_both_boundaries_on_the_tiers_own_cadence():
    """A Tier 1 and a Tier 4 use case deployed the same day are in DIFFERENT states, which
    is the whole value of taking the cadence from the tier rather than using one interval."""
    now = datetime(2026, 11, 25)
    t4, t1 = cadence_for(T.TIER_4_CRITICAL), cadence_for(T.TIER_1_LOW)
    eight_months_ago = datetime(2026, 3, 25)

    overdue = revalidation_due(t4, eight_months_ago, anchor_stage="Deployed", now=now)
    assert overdue.status is RevalidationStatus.OVERDUE
    assert overdue.days_remaining is not None and overdue.days_remaining < 0
    assert "overdue" in overdue.reason

    # The SAME anchor on a Tier 1 use case is current: 12 months, not 6.
    current = revalidation_due(t1, eight_months_ago, anchor_stage="Deployed", now=now)
    assert current.status is RevalidationStatus.CURRENT
    assert current.days_remaining is not None and current.days_remaining > DUE_SOON_DAYS

    # And the warning band is crossed, not skipped.
    due_at = add_months(eight_months_ago, t1.interval_months)
    soon = revalidation_due(
        t1, eight_months_ago, anchor_stage="Deployed", now=due_at - timedelta(days=5)
    )
    assert soon.status is RevalidationStatus.DUE_SOON
    # Exactly ON the boundary is still due-soon, and one day past it is current.
    on_edge = revalidation_due(
        t1, eight_months_ago, now=due_at - timedelta(days=DUE_SOON_DAYS)
    )
    assert on_edge.status is RevalidationStatus.DUE_SOON
    just_outside = revalidation_due(
        t1, eight_months_ago, now=due_at - timedelta(days=DUE_SOON_DAYS + 1)
    )
    assert just_outside.status is RevalidationStatus.CURRENT


def test_every_unknown_is_named_and_NEVER_defaults_to_current():
    """THE MOST DANGEROUS SHAPE ON THIS SURFACE, refused three ways.

    A governance dashboard that reports a portfolio as up to date because it could not read
    anything is worse than one that reports nothing. So an untiered use case, one that has
    never been deployed, and an unreadable history all produce UNKNOWN with DIFFERENT
    reasons - the three causes need three different fixes, and collapsing them would blame
    an outage on the use case.
    """
    now = datetime(2026, 11, 25)

    no_tier = revalidation_due(None, datetime(2026, 1, 1), anchor_stage="Deployed", now=now)
    assert no_tier.status is RevalidationStatus.UNKNOWN
    assert no_tier.due_at is None
    assert no_tier.days_remaining is None, "a null interval must not read as 'due today'"
    assert "no recorded risk tier" in no_tier.reason
    assert "not defaulted" in no_tier.reason.lower()

    never_live = revalidation_due(cadence_for(T.TIER_4_CRITICAL), None, now=now)
    assert never_live.status is RevalidationStatus.UNKNOWN
    assert "never entered Deployed" in never_live.reason
    assert never_live.cadence is not None, "the cadence is still known - only the anchor is not"

    unreadable = revalidation_due(
        cadence_for(T.TIER_4_CRITICAL),
        datetime(2026, 1, 1),
        now=now,
        history_unreadable_reason="The lifecycle store could not be read.",
    )
    assert unreadable.status is RevalidationStatus.UNKNOWN
    assert unreadable.due_at is None, "an unreadable history must not publish a due date"
    assert unreadable.reason == "The lifecycle store could not be read."

    # The three reasons must be mutually distinguishable, not one generic string.
    assert len({no_tier.reason, never_live.reason, unreadable.reason}) == 3


def test_the_service_reports_unknown_rather_than_current_with_no_lifecycle_service():
    """The tiering service tolerates a missing lifecycle service - it costs the revalidation
    block and nothing else. The tier itself must still be read."""
    svc = GovernUseCaseTieringService(table_name="", region="us-east-1")
    assert svc.lifecycle is None
    resp = svc.get_tier("uc-abcdef0123")
    assert resp.revalidation.status is RevalidationStatus.UNKNOWN
    assert resp.revalidation.due_at is None
    assert "No lifecycle service" in resp.revalidation.reason
    assert "not 'up to date'" in resp.revalidation.reason


def test_an_invalid_anchor_computes_no_due_date_at_all():
    """Nothing was looked up, so nothing may be claimed - including a cadence."""
    svc = GovernUseCaseTieringService(table_name="", region="us-east-1")
    resp = svc.get_tier("not-an-anchor")
    assert resp.source == "invalid-id"
    assert resp.revalidation.status is RevalidationStatus.UNKNOWN
    assert resp.revalidation.cadence is None
    assert "not a use-case anchor" in resp.revalidation.reason


class _FakeLifecycle:
    """Stands in for `GovernUseCaseLifecycleService.all_lifecycles`.

    ADDED BECAUSE MUTATION FOUND THE HOLE: every test above constructed the tiering service
    with NO lifecycle service, so `self.lifecycle = None` and `if source == "unavailable"`
    were both unreachable from the suite - two mutations survived, and the SEAM's happy path
    was never exercised at all. A fake that answers is the only thing that crosses it.
    """

    def __init__(self, histories=None, *, source: str = "dynamodb", raises: bool = False):
        self._histories = histories or {}
        self._source = source
        self._raises = raises
        self.calls = 0

    def all_lifecycles(self):
        self.calls += 1
        if self._raises:
            raise RuntimeError("lifecycle store unreachable")
        records = {
            uc: UseCaseLifecycle(
                use_case_id=uc,
                stage=history[-1].stage if history else S.SUBMITTED,
                history=list(history),
            )
            for uc, history in self._histories.items()
        }
        return records, 0, self._source


def _history(*pairs):
    return [StageHistoryEntry(stage=s, at=d, actor="tester") for s, d in pairs]


def test_a_wired_lifecycle_service_produces_a_real_due_date_from_the_history():
    """THE SEAM'S HAPPY PATH. A Tier 3 use case deployed 18 months ago is overdue on an
    annual cadence, and the response must say so with the date it was measured from."""
    lifecycle = _FakeLifecycle(
        {UC: _history((S.DEPLOYED, datetime.utcnow() - timedelta(days=550)))}
    )
    svc = GovernUseCaseTieringService(
        table_name="", region="us-east-1", lifecycle_service=lifecycle
    )
    svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))

    resp = svc.get_tier(UC)
    assert resp.recorded_tier is T.TIER_3_HIGH
    reval = resp.revalidation
    assert reval.status is RevalidationStatus.OVERDUE, reval.reason
    assert reval.cadence is not None and reval.cadence.interval_months == 12
    assert reval.anchor_stage == "Deployed"
    assert reval.due_at is not None
    assert reval.days_remaining is not None and reval.days_remaining < 0
    assert lifecycle.calls >= 1, "the history was never read"


def test_the_same_history_gives_different_answers_on_different_tiers():
    """The cadence comes from the TIER, which is the whole reason it is not one global
    interval. Nine months since deployment is overdue at Tier 4 and current at Tier 1."""
    anchor = datetime.utcnow() - timedelta(days=275)
    answers = {}
    # TIER 4 IS THE QUALIFYING PREDICATE, NOT A MAX SCORE OF 3. My first version of this
    # test used `consumer_impact=3` and got Tier 3 - correctly, since the methodology says
    # the highest factor sets Tiers 1 to 3 and Tier 4 is reached only by acting on money,
    # credit or accounts, being hard to undo, and taking no approval per action. The code
    # refused the shortcut; the test was wrong.
    tier_4_scores = _scores(base=1)
    for factor_id in PREDICATE_IDS:
        tier_4_scores[factor_id] = 3
    for label, scores in (
        ("tier1", _scores(base=1)),
        ("tier4", tier_4_scores),
    ):
        lifecycle = _FakeLifecycle({UC: _history((S.DEPLOYED, anchor))})
        svc = GovernUseCaseTieringService(
            table_name="", region="us-east-1", lifecycle_service=lifecycle
        )
        svc.record_tier(UC, _request(factor_scores=scores))
        answers[label] = svc.get_tier(UC).revalidation

    assert answers["tier1"].cadence.interval_months == 12
    assert answers["tier1"].status is RevalidationStatus.CURRENT
    assert answers["tier4"].cadence.interval_months == 6
    assert answers["tier4"].status is RevalidationStatus.OVERDUE
    assert answers["tier1"].due_at != answers["tier4"].due_at


def test_an_unavailable_lifecycle_store_is_unknown_not_never_deployed():
    """"We cannot read the history" and "this use case has never been deployed" are
    different claims, and the second one renders as a reassuring "the clock has not
    started" for a portfolio that is in fact live and possibly overdue."""
    lifecycle = _FakeLifecycle(source="unavailable")
    svc = GovernUseCaseTieringService(
        table_name="", region="us-east-1", lifecycle_service=lifecycle
    )
    svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))

    reval = svc.get_tier(UC).revalidation
    assert reval.status is RevalidationStatus.UNKNOWN
    assert reval.due_at is None
    assert "could not be read" in reval.reason
    assert "never entered Deployed" not in reval.reason, (
        "an unreadable store must not be reported as a fact about the use case"
    )
    # The cadence is still known - only the anchor is not.
    assert reval.cadence is not None


def test_a_raising_lifecycle_service_degrades_rather_than_propagating():
    """A tier read must not fail because the history read did. The tier is this service's
    own data; the history is a join."""
    lifecycle = _FakeLifecycle(raises=True)
    svc = GovernUseCaseTieringService(
        table_name="", region="us-east-1", lifecycle_service=lifecycle
    )
    svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))

    resp = svc.get_tier(UC)
    assert resp.recorded_tier is T.TIER_3_HIGH, "the tier itself must still be read"
    assert resp.revalidation.status is RevalidationStatus.UNKNOWN
    assert "could not be read" in resp.revalidation.reason


def test_a_use_case_with_no_history_row_is_never_deployed_not_unreadable():
    """The store answered and holds no row for this use case. That IS a fact about the use
    case - distinct from the unavailable arm above - and must read as such."""
    lifecycle = _FakeLifecycle({})  # the store answered; nothing recorded
    svc = GovernUseCaseTieringService(
        table_name="", region="us-east-1", lifecycle_service=lifecycle
    )
    svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))

    reval = svc.get_tier(UC).revalidation
    assert reval.status is RevalidationStatus.UNKNOWN
    assert "never entered Deployed" in reval.reason
    assert "could not be read" not in reval.reason


def test_the_write_response_carries_the_due_date_it_just_created():
    """A tier assignment creates a review obligation. A write that returned no cadence would
    make the operator reload to see the consequence of their own action."""
    lifecycle = _FakeLifecycle(
        {UC: _history((S.DEPLOYED, datetime.utcnow() - timedelta(days=30)))}
    )
    svc = GovernUseCaseTieringService(
        table_name="", region="us-east-1", lifecycle_service=lifecycle
    )
    resp = svc.record_tier(UC, _request(factor_scores=_scores(base=1, consumer_impact=3)))

    assert resp.revalidation.status is RevalidationStatus.CURRENT
    assert resp.revalidation.due_at is not None
    assert resp.revalidation.anchor_stage == "Deployed"
    assert resp.revalidation.cadence.interval_months == 12
