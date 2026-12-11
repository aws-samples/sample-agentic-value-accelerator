"""Gates for control posture: the arithmetic is the deliverable.

WHY THIS MODULE EXISTS AT ALL. The tiering engine answers "what controls does this tier
require"; nothing answered "are they there". The platform this methodology came from did
answer it, with a `securityPct` that **reached 300%** - by summing a CUMULATIVE set against
a REPLACE set and dividing by a denominator belonging to neither. So the tests below are
weighted towards the arithmetic rather than the signals: a posture surface with three honest
observations is useful, and one with nineteen and a wrong denominator is worse than nothing.
"""

from __future__ import annotations

import sys
from datetime import datetime, timedelta
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import ttl_cache  # noqa: E402
from models.govern_use_case_control_posture import (  # noqa: E402
    NO_COMBINED_PERCENTAGE,
    ControlBlock,
    ControlKind,
    ControlObservation,
    ControlPosture,
    ControlState,
    build_block,
)
from models.govern_use_case_lifecycle import (  # noqa: E402
    LifecycleStage,
    StageHistoryEntry,
    UseCaseLifecycle,
)
from models.govern_use_case_tiering import (  # noqa: E402
    ALL_TIERS,
    FACTOR_IDS,
    TIER_4_PREDICATE,
    RiskTier,
    TierAssignmentRequest,
    effective_controls,
)
from services.govern_use_case_control_posture_service import (  # noqa: E402
    GovernUseCaseControlPostureService,
    catalogue_coverage,
)
from services.govern_use_case_tiering_service import (  # noqa: E402
    GovernUseCaseTieringService,
)

UC = "uc-00000000a1"
PREDICATE_IDS = [c.factor_id for c in TIER_4_PREDICATE]


@pytest.fixture(autouse=True)
def _clear_cache():
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


class _FakeLifecycle:
    """Supplies one Deployed entry N days ago, or no history at all."""

    def __init__(self, deployed_days_ago=None, source="dynamodb"):
        self.days = deployed_days_ago
        self.source = source

    def all_lifecycles(self):
        if self.days is None:
            return {}, 0, self.source
        hist = [
            StageHistoryEntry(
                stage=LifecycleStage.DEPLOYED,
                at=datetime.utcnow() - timedelta(days=self.days),
                actor="tester",
            )
        ]
        return (
            {UC: UseCaseLifecycle(use_case_id=UC, stage=LifecycleStage.DEPLOYED, history=hist)},
            0,
            self.source,
        )


def _tiering(deployed_days_ago=None):
    return GovernUseCaseTieringService(
        table_name="",
        region="us-east-1",
        lifecycle_service=_FakeLifecycle(deployed_days_ago),
    )


def _scores(*, tier_4: bool):
    """A full factor map. Tier 4 needs the PREDICATE, not a max of 3 - the methodology says
    the highest factor sets Tiers 1 to 3 and Tier 4 is a qualifying predicate."""
    out = {f: 1 for f in FACTOR_IDS}
    if tier_4:
        for fid in PREDICATE_IDS:
            out[fid] = 3
    else:
        out["consumer_impact"] = 3
    return out


def _posture(*, tier_4=True, approver="Committee, CRO signs off", deployed_days_ago=60):
    tiering = _tiering(deployed_days_ago)
    tiering.record_tier(
        UC,
        TierAssignmentRequest(
            factor_scores=_scores(tier_4=tier_4), approver=approver, actor="op@test"
        ),
    )
    ttl_cache.clear_all()
    return GovernUseCaseControlPostureService(tiering_service=tiering).get_posture(UC)


def _obs(item, state, *, signal=None, dim="policies", kind=ControlKind.CUMULATIVE, tier=1):
    return ControlObservation(
        dimension=dim, kind=kind, item=item, introduced_at_tier=tier,
        state=state, signal=signal, reason="a reason long enough to be real",
    )


# ══════════════════ 1. the arithmetic, which is the whole point ══════════════════


def test_no_percentage_can_exceed_100_on_any_tier_or_any_mix():
    """THE 300% DEFECT, REFUSED STRUCTURALLY.

    The source platform summed a cumulative set against a replace set and divided by a
    denominator belonging to neither. Every percentage here is `in_place / (in_place +
    not_in_place)` over ONE block, so it cannot exceed 100 by construction - and this walks
    every tier and every scenario to say so rather than reasoning about it.
    """
    # NOTE: a BLANK approver is absent from this sweep because the write path refuses it -
    # `TierAssignmentRequest` validates that "a tier recorded with no approver is not
    # evidence of an approval". So `_observe_recorded_approval`'s no-approver arm is
    # defensive against a record written some other way, not a state this API can produce.
    # Worth knowing rather than working around: it means `tier_is_signed` is True for every
    # record created through the product.
    for tier_4 in (True, False):
        for days in (None, 10, 400):
            for approver in ("Committee, CRO signs off", "Business owner", "CRO"):
                ttl_cache.clear_all()
                p = _posture(tier_4=tier_4, approver=approver, deployed_days_ago=days)
                if not p.applies:
                    continue
                for block in (p.cumulative, p.replace):
                    if block.pct_of_observed is not None:
                        assert 0.0 <= block.pct_of_observed <= 100.0, (
                            f"tier_4={tier_4} days={days} {block.kind.value}: "
                            f"{block.pct_of_observed}"
                        )
                    assert 0.0 <= block.coverage_pct <= 100.0


def test_there_is_no_combined_percentage_and_the_model_says_why():
    """A single headline number over both blocks has to pick a denominator, and none is
    defensible: sixteen accumulated obligations and three single-slot dimensions are
    different kinds of thing. The absence is DOCUMENTED, not merely omitted - otherwise the
    next author adds one."""
    assert "posture_pct" not in ControlPosture.model_fields
    assert "overall_pct" not in ControlPosture.model_fields
    assert "score" not in ControlPosture.model_fields
    assert "300" in NO_COMBINED_PERCENTAGE
    assert "denominator" in NO_COMBINED_PERCENTAGE


def test_an_unobservable_control_is_excluded_from_BOTH_SIDES_not_counted_as_a_failure():
    """A control AVA cannot observe is a PLATFORM gap. Counting it as not-in-place would
    report the platform's limits as the use case's failure - and would make a Tier 4 system
    with every observable control in place read as 6% controlled."""
    block = build_block(
        ControlKind.CUMULATIVE,
        [
            _obs("a", ControlState.IN_PLACE, signal="s"),
            _obs("b", ControlState.NOT_OBSERVABLE),
            _obs("c", ControlState.NOT_OBSERVABLE),
        ],
    )
    assert block.total == 3
    assert block.observed_denominator == 1, "the two unobservable items entered a denominator"
    assert block.pct_of_observed == 100.0
    assert block.not_observable == 2
    # Excluded from the NUMERATOR too - 1/3 would be the other error.
    assert block.in_place == 1


def test_nothing_observable_publishes_NULL_not_zero_percent():
    """0 of 0 is not 0%. Rendering it as 0% reports a platform gap as total control
    failure, which is the single most damaging misreading available on this surface."""
    block = build_block(
        ControlKind.REPLACE,
        [_obs("x", ControlState.NOT_OBSERVABLE, dim="oversight", kind=ControlKind.REPLACE, tier=None)],
    )
    assert block.pct_of_observed is None
    assert block.coverage_pct == 0.0
    assert "NOT 0%" in block.basis
    assert "nothing was measured" in block.basis


def test_the_coverage_figure_travels_with_the_score_and_leads_the_basis():
    """`pct_of_observed` reads 100.0 off a denominator of ONE out of sixteen on a Tier 4 use
    case. That is an honest number and a catastrophic chip, so coverage is REQUIRED beside
    it and the prose says how much is visible BEFORE it says how much is in place."""
    assert ControlBlock.model_fields["coverage_pct"].is_required()

    p = _posture(tier_4=True)
    block = p.cumulative
    assert block.pct_of_observed == 100.0
    assert block.coverage_pct < 10.0, "Tier 4 has 16 cumulative obligations and 1 observer"
    # The basis must say what is OBSERVABLE before it says what is in place.
    observe_at = block.basis.index("can observe")
    in_place_at = block.basis.index("in place")
    assert observe_at < in_place_at, (
        "the basis leads with the score; a reader believes '100%' before the qualifier lands"
    )
    assert f"{block.coverage_pct}% coverage" in block.basis


def test_the_counts_partition_the_observations_and_the_guard_fires():
    """An accounting identity, asserted in the model rather than trusted. A posture that
    loses a control between its list and its counts is how an obligation disappears from a
    dashboard while every test stays green."""
    with pytest.raises(ValueError, match="do not match the observations"):
        ControlBlock(
            kind=ControlKind.CUMULATIVE,
            observations=[_obs("a", ControlState.IN_PLACE, signal="s")],
            in_place=0, not_in_place=0, not_observable=0,
            total=1, observed_denominator=0, pct_of_observed=None, coverage_pct=0.0,
            basis="x",
        )
    with pytest.raises(ValueError, match="observed denominator"):
        ControlBlock(
            kind=ControlKind.CUMULATIVE,
            observations=[_obs("a", ControlState.IN_PLACE, signal="s")],
            in_place=1, not_in_place=0, not_observable=0,
            total=1, observed_denominator=0, pct_of_observed=None, coverage_pct=0.0,
            basis="x",
        )
    with pytest.raises(ValueError, match="0 of 0 is not 0%"):
        ControlBlock(
            kind=ControlKind.REPLACE,
            observations=[_obs("a", ControlState.NOT_OBSERVABLE, kind=ControlKind.REPLACE)],
            in_place=0, not_in_place=0, not_observable=1,
            total=1, observed_denominator=0, pct_of_observed=0.0, coverage_pct=0.0,
            basis="x",
        )
    with pytest.raises(ValueError, match="coverage"):
        ControlBlock(
            kind=ControlKind.CUMULATIVE,
            observations=[
                _obs("a", ControlState.IN_PLACE, signal="s"),
                _obs("b", ControlState.NOT_OBSERVABLE),
            ],
            in_place=1, not_in_place=0, not_observable=1,
            total=2, observed_denominator=1, pct_of_observed=100.0,
            coverage_pct=100.0,  # really 50%
            basis="x",
        )


def test_the_two_blocks_are_disjoint_so_no_reader_can_double_count():
    """The cumulative and replace sets are different arithmetics. An item in both would be
    counted twice by any consumer that adds the blocks - and consumers will try."""
    shared = _obs("Recorded approval", ControlState.IN_PLACE, signal="s")
    with pytest.raises(ValueError, match="BOTH the cumulative and replace"):
        ControlPosture(
            use_case_id=UC, tier=4, applies=True,
            cumulative=build_block(ControlKind.CUMULATIVE, [shared]),
            replace=build_block(
                ControlKind.REPLACE,
                [_obs("Recorded approval", ControlState.IN_PLACE, signal="s",
                      kind=ControlKind.REPLACE, tier=None)],
            ),
            reason="r",
        )


# ══════════════════ 2. an observation owes a signal ══════════════════


def test_an_observed_verdict_owes_the_thing_that_observed_it():
    """An IN_PLACE with no signal is indistinguishable from an assumption, which is exactly
    the defect in the ported gate table where nine checks returned true with nothing behind
    them. Enforced in the MODEL, so no observer can skip it."""
    with pytest.raises(ValueError, match="owes the thing that observed it"):
        ControlObservation(
            dimension="policies", kind=ControlKind.CUMULATIVE, item="q",
            state=ControlState.IN_PLACE, signal=None, reason="r",
        )
    with pytest.raises(ValueError, match="owes the thing that observed it"):
        ControlObservation(
            dimension="policies", kind=ControlKind.CUMULATIVE, item="q",
            state=ControlState.NOT_IN_PLACE, signal="   ", reason="r",
        )
    # And the converse: an unobservable control must not CLAIM a signal.
    with pytest.raises(ValueError, match="NOT_OBSERVABLE but names signal"):
        ControlObservation(
            dimension="policies", kind=ControlKind.CUMULATIVE, item="q",
            state=ControlState.NOT_OBSERVABLE, signal="iam:ListRoles", reason="r",
        )


# ══════════════════ 3. the catalogue is total ══════════════════


def test_the_catalogue_is_total_over_every_tier():
    """ACCOUNTING IDENTITY AGAINST `effective_controls`, NOT AGAINST A LIST TYPED HERE.

    An item the operator adds to the tier table and nobody adds to the catalogue would
    otherwise vanish from the posture - the obligation would exist in the methodology and
    not on the screen, which is the quietest possible way to lose a control. This repo has
    the scar: a prose-density ceiling list summed the module total over ITSELF, so deleting
    an entry passed.
    """
    items, missing = catalogue_coverage()
    assert items, "the walk over effective_controls found no items at all"
    assert not missing, (
        f"the tier table requires {missing}, which the posture catalogue does not cover - "
        "neither an observer nor a stated reason"
    )
    # Every tier's whole control set must be reachable, or the walk is narrower than it looks.
    for tier in ALL_TIERS:
        controls = effective_controls(tier)
        for item in list(controls.policies) + list(controls.testing):
            assert item.item in items, f"Tier {int(tier)} item {item.item!r} escaped the walk"


def test_every_unobservable_control_carries_a_remedy_or_an_explicit_none():
    """A gap an operator can price, rather than a blank - asserted STRUCTURALLY.

    The first version of this gate grepped the reason prose for phrases like "Observable
    once", and I chased that marker list across three runs as each new entry was worded
    differently. A test that greps for phrasings checks the author's vocabulary, not the
    property. The remedy is now its own field, so `None` is an explicit and assertable
    "nothing in AWS would answer this" rather than something the test has to infer from an
    absence.
    """
    from services.govern_use_case_control_posture_service import (
        _NOT_OBSERVABLE,
        not_observable_reason,
    )

    for item, entry in _NOT_OBSERVABLE.items():
        assert isinstance(entry, tuple) and len(entry) == 2, (
            f"{item!r} is not a (why, remedy) pair - a bare string here would make the "
            "remedy unassertable again"
        )
        why, remedy = entry
        assert len(why) > 80, f"{item!r} has a stub explanation"
        if remedy is not None:
            assert len(remedy) > 25, f"{item!r} has a stub remedy"

        # And the assembled sentence must carry whichever half applies, so the two cannot
        # drift apart in the rendered string.
        assembled = not_observable_reason(item)
        assert why in assembled
        if remedy is None:
            assert "NOTHING IN AWS WOULD ANSWER THIS" in assembled
            assert "WHAT WOULD MAKE IT OBSERVABLE" not in assembled
        else:
            assert "WHAT WOULD MAKE IT OBSERVABLE" in assembled
            assert remedy in assembled

    # Both arms must be populated, or this test passes vacuously over a uniform catalogue.
    remedies = [r for _w, r in _NOT_OBSERVABLE.values()]
    assert any(r is not None for r in remedies), "no control has a stated route to observability"
    assert any(r is None for r in remedies), "no control is honestly marked unanswerable"


# ══════════════════ 4. the three real observers ══════════════════


def test_a_lapsed_revalidation_is_a_control_NOT_in_place():
    p = _posture(tier_4=True, deployed_days_ago=400)
    reval = [o for o in p.replace.observations if o.dimension == "revalidation"]
    assert len(reval) == 1
    assert reval[0].state is ControlState.NOT_IN_PLACE
    assert reval[0].signal is not None
    assert "overdue" in reval[0].reason


def test_a_review_not_yet_due_is_the_cadence_being_COMPLIED_with():
    """`due-soon` is not a failure. The control IS the cadence, so a review inside it is
    compliance - marking it not-in-place would make every use case fail for a month a year."""
    p = _posture(tier_4=True, deployed_days_ago=60)
    reval = [o for o in p.replace.observations if o.dimension == "revalidation"][0]
    assert reval.state is ControlState.IN_PLACE
    assert "not a gap" in reval.reason


def test_never_deployed_makes_revalidation_UNOBSERVABLE_not_failed():
    p = _posture(tier_4=True, deployed_days_ago=None)
    reval = [o for o in p.replace.observations if o.dimension == "revalidation"][0]
    assert reval.state is ControlState.NOT_OBSERVABLE
    assert reval.signal is None


def test_a_DUE_SOON_review_is_also_in_place_and_is_reached_by_a_fixture():
    """ADDED BECAUSE MUTATION FOUND THE HOLE. Narrowing the in-place arm from
    `(CURRENT, DUE_SOON)` to `(CURRENT,)` survived, because the test above sits at 60 days
    into a six-month cadence and lands on CURRENT - nothing in the suite reached DUE_SOON at
    all. A warning window the code treats as a failure would make every use case fail for
    the last month of every cycle, which is the opposite of what the warning is for.

    182 days minus ~20 puts a Tier 4 use case inside the 30-day warning band.
    """
    p = _posture(tier_4=True, deployed_days_ago=165)
    reval = [o for o in p.replace.observations if o.dimension == "revalidation"][0]
    assert reval.state is ControlState.IN_PLACE, reval.reason
    assert "not a gap" in reval.reason
    # And the fixture really is in the warning band, not merely current - otherwise this
    # test is a duplicate of the one above and proves nothing new.
    from models.govern_use_case_tiering import DUE_SOON_DAYS

    assert "in " in reval.reason
    days = int(reval.reason.split("in ")[1].split(" day")[0])
    assert 0 <= days <= DUE_SOON_DAYS, f"fixture landed {days} days out, not in the band"


def test_an_unrankable_approver_is_UNOBSERVABLE_rather_than_a_gap():
    """An unranked body is not a junior one - the same refusal the effective-approver
    resolution makes. Reading it as a control failure would tell an operator to re-sign a
    tier that is in fact signed by a body nobody has placed on the ladder yet."""
    p = _posture(tier_4=True, approver="Some New Board")
    appr = [o for o in p.replace.observations if o.dimension == "approver"][0]
    assert appr.state is ControlState.NOT_OBSERVABLE, appr.reason
    assert appr.signal is None, "an unobservable control must not claim a signal"
    assert "not on the seniority ladder" in appr.reason
    assert "APPROVER_SENIORITY" in appr.reason


# ── the two arms the write path cannot reach, graded directly ──
#
# `TierAssignmentRequest` refuses a blank approver and the service always stamps
# `recorded_at`, so neither of the observers' degenerate arms is reachable through the API.
# They are still graded here by constructing the context directly: an unreachable arm that
# nothing exercises is an arm that can rot into the wrong answer before the day somebody
# writes a record another way.


class _StubRecord:
    def __init__(self, approver=None, recorded_at=None):
        self.approver = approver
        self.recorded_at = recorded_at


def _observe_recorded(record):
    from services.govern_use_case_control_posture_service import (
        _PostureCtx,
        _observe_recorded_approval,
    )

    return _observe_recorded_approval(
        _PostureCtx(tier_record=record, required_approver="CRO", revalidation=None)
    )


def test_an_approval_with_no_date_is_not_an_audit_record():
    state, signal, reason = _observe_recorded(_StubRecord(approver="CRO", recorded_at=None))
    assert state is ControlState.NOT_IN_PLACE
    assert signal is not None
    assert "no date" in reason
    # ...and with a date it passes, so the test crosses the branch rather than asserting one side.
    ok_state, _s, _r = _observe_recorded(
        _StubRecord(approver="CRO", recorded_at=datetime.utcnow())
    )
    assert ok_state is ControlState.IN_PLACE


def test_an_absent_tier_record_is_UNREAD_not_no_approval_recorded():
    """"Nothing was read" and "no approval exists" are different claims, and the second
    would send an operator to re-record a tier that may already be signed."""
    state, signal, reason = _observe_recorded(None)
    assert state is ControlState.NOT_OBSERVABLE
    assert signal is None
    assert "cannot be read" in reason
    assert "not 'no approval was recorded'" in reason


def test_the_approver_control_compares_SENIORITY_not_equality():
    """A Tier 3 use case signed by the CRO satisfies its approver requirement. An equality
    test would report that as a gap, which inverts the control: the requirement is a FLOOR."""
    p = _posture(tier_4=False, approver="CRO")  # Tier 3 requires AI governance committee
    appr = [o for o in p.replace.observations if o.dimension == "approver"][0]
    assert appr.state is ControlState.IN_PLACE
    assert "at least as senior" in appr.reason

    # ...and a junior signer IS a gap.
    ttl_cache.clear_all()
    p4 = _posture(tier_4=True, approver="Business owner")
    appr4 = [o for o in p4.replace.observations if o.dimension == "approver"][0]
    assert appr4.state is ControlState.NOT_IN_PLACE
    assert "JUNIOR" in appr4.reason


def test_recorded_approval_and_the_approver_dimension_are_different_questions():
    """One asks whether an approval was recorded AT ALL; the other whether the person was
    senior enough. A use case can satisfy the first and fail the second, and collapsing them
    would hide a seniority breach behind a present signature."""
    p = _posture(tier_4=True, approver="Business owner")
    recorded = [o for o in p.cumulative.observations if o.item == "Recorded approval"][0]
    approver = [o for o in p.replace.observations if o.dimension == "approver"][0]

    assert recorded.state is ControlState.IN_PLACE, "an approval WAS recorded"
    assert approver.state is ControlState.NOT_IN_PLACE, "by somebody too junior"
    assert recorded.item != approver.item


# ══════════════════ 5. no tier means no control set ══════════════════


def test_no_recorded_tier_publishes_NO_BLOCKS_rather_than_empty_ones():
    """An empty block reads as "this tier requires no controls", which is false for every
    tier - Tier 1 already owes a read-only allow-list and evaluations with thresholds. And
    the control set checked must never DEFAULT to Tier 1's: that would hand an unassessed
    use case a posture it is not entitled to."""
    svc = GovernUseCaseControlPostureService(tiering_service=_tiering())
    p = svc.get_posture(UC)  # nothing recorded

    assert p.applies is False
    assert p.cumulative is None and p.replace is None, "an empty block is not an absent one"
    assert p.tier is None
    assert "No tier is recorded" in p.reason
    assert "NOT checked against Tier 1" in p.reason


def test_an_unreadable_tier_store_is_not_applicable_rather_than_a_posture_of_zero():
    class Raising:
        def get_tier(self, _uc):
            raise RuntimeError("tier store unreachable")

    p = GovernUseCaseControlPostureService(tiering_service=Raising()).get_posture(UC)
    assert p.applies is False
    assert p.cumulative is None
    assert "could not be read" in p.reason
    assert "not 'no controls required'" in p.reason


def test_no_tiering_service_degrades_rather_than_raising():
    p = GovernUseCaseControlPostureService(tiering_service=None).get_posture(UC)
    assert p.applies is False
    assert "No tiering service" in p.reason


def test_a_published_block_cannot_be_empty_and_an_unapplied_one_cannot_be_published():
    with pytest.raises(ValueError, match="a block is missing"):
        ControlPosture(use_case_id=UC, tier=4, applies=True, reason="r")
    with pytest.raises(ValueError, match="publish null, not an"):
        ControlPosture(
            use_case_id=UC, tier=None, applies=False, reason="r",
            cumulative=build_block(ControlKind.CUMULATIVE, []),
        )


# ══════════════════ 6. the cumulative ladder is honoured ══════════════════


def test_a_higher_tier_owes_strictly_more_cumulative_controls():
    """POLICIES and TESTING accumulate, so the obligation grows with the tier. A
    non-cumulative reading would publish a Tier 4 use case as owing one test."""
    totals = {}
    for tier_4 in (False, True):
        ttl_cache.clear_all()
        p = _posture(tier_4=tier_4)
        totals[4 if tier_4 else 3] = p.cumulative.total
    assert totals[4] > totals[3], totals
    # And the replace block is exactly three at every tier - one slot per dimension.
    for tier_4 in (False, True):
        ttl_cache.clear_all()
        assert _posture(tier_4=tier_4).replace.total == 3


def test_each_cumulative_observation_names_the_tier_that_introduced_it():
    """So a reader can see which obligations are inherited rather than added here - the
    difference between "this tier added one test" and "this tier owes five"."""
    p = _posture(tier_4=True)
    tiers = {o.introduced_at_tier for o in p.cumulative.observations}
    assert None not in tiers, "a cumulative item carries no introducing tier"
    assert tiers == {1, 2, 3, 4}, tiers
    # The REPLACE dimensions have no ladder, so they must carry none.
    assert all(o.introduced_at_tier is None for o in p.replace.observations)
