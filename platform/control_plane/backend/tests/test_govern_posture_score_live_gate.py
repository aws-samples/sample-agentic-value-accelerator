"""Tests for the posture score's live gate: an UNMEASURED dimension is EXCLUDED from
the score, not scored into it.

THE DEFECT UNDER TEST
---------------------
`_calculate_posture_impl` computed `overall_score` as a weight-renormalised mean over
every dimension with `score is not None`, regardless of whether anything had read that
dimension's input. `measured_weight_pct` counted the same population. So a dimension
whose own `source` was the literal string `"mock"` contributed a perfect 100.0 to a
graded A-F posture score and counted as measured weight, and only `live_weight_pct` — a
secondary field a reader may never see — said otherwise. The code's own comment admitted
it: "a detection_breadth computed off a mock harness inventory passed as measured".

Measured on the reference account, `GET /govern/posture-score/score` returned:

    policy_coverage     100.0  w=0.25  live=False  source="harness-policy,aidlc"
    killswitch_ready     75.0  w=0.15  live=True
    audit_completeness   None  w=0.20  live=True   nothing_assessed
    incident_response    66.7  w=0.15  live=True
    validation_coverage  None  w=0.15  live=True   nothing_assessed
    detection_breadth   100.0  w=0.10  live=False  source="mock"

    overall_score 86.5 (B), measured_weight_pct 65.0, live_weight_pct 30.0

(0.25*100 + 0.15*75 + 0.15*66.7 + 0.10*100) / 0.65 = 86.5 reproduces it exactly. Two of
the four contributing dimensions — 35 of the 65 points of "measured" weight, including a
perfect 100 off `source="mock"` — had never been read from AWS. `GET
/dimensions/detection_breadth` reported `score: 100.0, live: false, source: "mock"`; the
dimension was already honest, the aggregate above it was not.

THE DOCTRINE THIS RESTORES
--------------------------
Settled on the frontend first and cited here because it is the reference implementation:
`data/useDataReadiness.ts` gives every readiness dimension a `scored` gate set from its
feed's `live` flag, and `data/dataReadinessEngine.ts::pooledScore` is called over the
filtered list — "a source nobody could read is not a source that scored badly; it is
excluded". Applying it moved data readiness from 67/100 over 6 dimensions to 60/100 over
5, deliberately. These tests assert the same gate on the backend: after it,
(0.15*75.0 + 0.15*66.7) / 0.30 = 70.9 (C) on 30% of the weight.

WHAT THESE TESTS ASSERT
-----------------------
The gate and the four distinguishable states, not any particular score. In particular a
measured zero must stay distinguishable from an unread source and from nothing_assessed,
because those three demand different fixes.
"""

import pytest

from core import ttl_cache
from models.govern_posture_score import (
    DIMENSION_CONFIG,
    DimensionRecommendation,
    DimensionScore,
    PostureDimension,
    PostureGrade,
    UnscoredReason,
)
from services.govern_posture_score_service import GovernPostureScoreService


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

def _dim(
    dimension: PostureDimension,
    score,
    live: bool,
    source: str = "test-fixture",
    unscored_reason=None,
    recommendations=None,
) -> DimensionScore:
    config = DIMENSION_CONFIG[dimension]
    return DimensionScore(
        dimension=dimension,
        label=config["label"],
        description=config["description"],
        score=score,
        unscored_reason=unscored_reason,
        weight=config["weight"],
        live=live,
        source=source,
        recommendations=recommendations or [],
    )


#: The reference account, exactly as measured. See the module docstring.
REFERENCE_ACCOUNT = {
    PostureDimension.POLICY_COVERAGE: dict(score=100.0, live=False, source="harness-policy,aidlc"),
    PostureDimension.KILLSWITCH_READY: dict(score=75.0, live=True, source="harness-killswitch"),
    PostureDimension.AUDIT_COMPLETENESS: dict(
        score=None, live=True, source="harness-audit",
        unscored_reason=UnscoredReason.NOTHING_ASSESSED,
    ),
    PostureDimension.INCIDENT_RESPONSE: dict(score=66.7, live=True, source="dynamodb"),
    PostureDimension.VALIDATION_COVERAGE: dict(
        score=None, live=True, source="validation-service",
        unscored_reason=UnscoredReason.NOTHING_ASSESSED,
    ),
    PostureDimension.DETECTION_BREADTH: dict(score=100.0, live=False, source="mock"),
}


@pytest.fixture
def svc():
    """A service with an EMPTY history store and an empty TTL cache.

    `_history` is a class attribute, so it leaks between tests and between instances.
    The TTL cache leaks the same way and over a longer window: `calculate_posture`
    caches on `posture-score:{region}` for 5 minutes with `should_cache=lambda r: True`,
    so a test reaching `get_recommendations` (which goes through the cache) would be
    handed the previous test's pinned dimensions and silently assert nothing.
    """
    original = GovernPostureScoreService._history
    GovernPostureScoreService._history = []
    ttl_cache.invalidate_prefix("posture-score:")
    try:
        yield GovernPostureScoreService(region="us-east-1")
    finally:
        GovernPostureScoreService._history = original
        ttl_cache.invalidate_prefix("posture-score:")


def _pin(monkeypatch, spec: dict):
    """Pin every dimension from `spec`, so no backing service is reached."""
    def fake_dimension(self, dimension: PostureDimension) -> DimensionScore:
        return _dim(dimension, **spec[dimension])

    monkeypatch.setattr(
        GovernPostureScoreService, "_calculate_dimension", fake_dimension, raising=True
    )


def _uncached(svc, monkeypatch, spec: dict):
    """Calculate the posture with `spec` pinned, bypassing the 5-minute TTL cache."""
    _pin(monkeypatch, spec)
    return svc._calculate_posture_impl()


# ---------------------------------------------------------------------------
# DimensionScore.scored: the gate, and the four states it separates
# ---------------------------------------------------------------------------

def test_a_live_score_is_scored():
    d = _dim(PostureDimension.INCIDENT_RESPONSE, 66.7, live=True)
    assert d.scored is True


def test_a_mock_sourced_score_is_not_scored():
    """The measured case: score 100.0 with source="mock". The dimension is right to
    report the score — it is a true statement about the input it was given — and the
    aggregate is wrong to average it in."""
    d = _dim(PostureDimension.DETECTION_BREADTH, 100.0, live=False, source="mock")
    assert d.score == 100.0
    assert d.scored is False


def test_nothing_assessed_is_not_scored_but_is_still_live():
    """A measured empty population. Live data, no score, and a governance gap to close —
    not the same thing as an unreadable source."""
    d = _dim(
        PostureDimension.AUDIT_COMPLETENESS, None, live=True,
        unscored_reason=UnscoredReason.NOTHING_ASSESSED,
    )
    assert d.scored is False
    assert d.live is True
    assert d.unscored_reason is UnscoredReason.NOTHING_ASSESSED


def test_calculation_failed_is_not_scored():
    d = _dim(
        PostureDimension.POLICY_COVERAGE, None, live=False, source="fallback",
        unscored_reason=UnscoredReason.CALCULATION_FAILED,
    )
    assert d.scored is False
    assert d.unscored_reason is UnscoredReason.CALCULATION_FAILED


def test_a_measured_zero_is_scored():
    """0.0 off a live read is a finding and must count. This is the assertion that stops
    the gate being "exclude anything inconvenient"."""
    d = _dim(PostureDimension.DETECTION_BREADTH, 0.0, live=True, source="aidlc")
    assert d.scored is True


def test_the_four_states_are_mutually_distinguishable():
    """(score, live, unscored_reason) separates all four. A bare None cannot, which is
    why `unscored_reason` exists, and `live` is what separates the two non-None cases."""
    states = {
        "measured": _dim(PostureDimension.INCIDENT_RESPONSE, 66.7, live=True),
        "unverified": _dim(PostureDimension.DETECTION_BREADTH, 100.0, live=False, source="mock"),
        "nothing_assessed": _dim(
            PostureDimension.AUDIT_COMPLETENESS, None, live=True,
            unscored_reason=UnscoredReason.NOTHING_ASSESSED,
        ),
        "failed": _dim(
            PostureDimension.POLICY_COVERAGE, None, live=False,
            unscored_reason=UnscoredReason.CALCULATION_FAILED,
        ),
    }
    signatures = {
        name: (d.score is None, d.live, d.unscored_reason) for name, d in states.items()
    }
    assert len(set(signatures.values())) == 4, signatures


def test_scored_cannot_be_asserted_by_a_payload():
    """`scored` is computed from (score, live), not stored. A producer cannot declare a
    non-live dimension scored, and the aggregate cannot drift from the flag it reads."""
    d = DimensionScore(
        dimension=PostureDimension.DETECTION_BREADTH,
        label="x", description="y",
        score=100.0, weight=0.10, live=False, source="mock",
        scored=True,  # ignored: there is no such input field
    )
    assert d.scored is False


def test_scored_is_serialised_so_a_consumer_can_gate_on_it():
    """The frontend's own doctrine is a per-dimension `scored` gate; it has to be in the
    payload, not only in the backend's head."""
    dumped = _dim(PostureDimension.DETECTION_BREADTH, 100.0, live=False, source="mock").model_dump()
    assert dumped["scored"] is False
    assert dumped["score"] == 100.0


# ---------------------------------------------------------------------------
# The aggregate: the reference account, before and after
# ---------------------------------------------------------------------------

def test_the_reference_account_scores_70_9_on_30_percent_of_the_weight(svc, monkeypatch):
    """The headline before/after. 86.5 (B) at 65% measured weight was the defect; the two
    live dimensions alone give (0.15*75.0 + 0.15*66.7) / 0.30 = 70.9 (C)."""
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    assert result.overall_score == 70.9
    assert result.grade is PostureGrade.C
    assert result.measured_weight_pct == 30.0
    assert result.live_weight_pct == 30.0


def test_the_defect_era_score_is_no_longer_reachable(svc, monkeypatch):
    """Pinned explicitly rather than left implied: 86.5 at 65% was the published figure,
    and it must not come back. The score moved DOWN by 15.6 points; that is the defect
    being removed."""
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    assert result.overall_score != 86.5
    assert result.measured_weight_pct != 65.0
    assert result.overall_score < 86.5


def test_a_mock_sourced_dimension_cannot_move_the_overall_score(svc, monkeypatch):
    """The property, not the number: the score is identical whether the mock dimension
    reports a perfect 100 or a flat 0. If it can move the score, it is in the score."""
    scores = set()
    for mock_score in (0.0, 50.0, 100.0):
        spec = dict(REFERENCE_ACCOUNT)
        spec[PostureDimension.DETECTION_BREADTH] = dict(
            score=mock_score, live=False, source="mock"
        )
        scores.add(_uncached(svc, monkeypatch, spec).overall_score)
    assert scores == {70.9}


def test_a_non_live_dimension_is_excluded_from_measured_weight(svc, monkeypatch):
    """detection_breadth (0.10) and policy_coverage (0.25) are both non-live here, so
    neither may count toward the weight the grade claims to rest on."""
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    assert result.measured_weight_pct == 30.0  # 0.15 + 0.15 only


def test_measured_weight_never_exceeds_live_weight(svc, monkeypatch):
    """The invariant the gate creates, asserted across varied shapes. measured > live
    would mean a non-live dimension has got back into the mean."""
    variants = [REFERENCE_ACCOUNT]
    for dimension in PostureDimension:
        spec = dict(REFERENCE_ACCOUNT)
        spec[dimension] = dict(score=42.0, live=False, source="mock")
        variants.append(spec)
        spec2 = dict(REFERENCE_ACCOUNT)
        spec2[dimension] = dict(score=42.0, live=True, source="aws")
        variants.append(spec2)
    for spec in variants:
        result = _uncached(svc, monkeypatch, spec)
        assert result.measured_weight_pct == result.live_weight_pct, spec


def test_an_all_live_account_is_graded_on_the_full_weight(svc, monkeypatch):
    """The gate must not be a blanket refusal: a fully-read estate still grades on 100%."""
    spec = {d: dict(score=80.0, live=True, source="aws") for d in PostureDimension}
    result = _uncached(svc, monkeypatch, spec)
    assert result.overall_score == 80.0
    assert result.measured_weight_pct == 100.0
    assert result.live_weight_pct == 100.0


def test_a_measured_zero_still_drags_the_score_down(svc, monkeypatch):
    """Exclusion is for unread sources only. A live 0.0 is a finding and must count,
    otherwise the gate becomes a way to delete bad news."""
    spec = {d: dict(score=100.0, live=True, source="aws") for d in PostureDimension}
    spec[PostureDimension.POLICY_COVERAGE] = dict(score=0.0, live=True, source="aws")
    result = _uncached(svc, monkeypatch, spec)
    assert result.overall_score == 75.0  # 1.00 - 0.25
    assert result.measured_weight_pct == 100.0


# ---------------------------------------------------------------------------
# weighted_contribution and the exclusion lists
# ---------------------------------------------------------------------------

def test_an_excluded_dimension_publishes_no_contribution(svc, monkeypatch):
    """`weighted_contribution` is set from `scored`, so a dimension outside the mean
    cannot publish a contribution to it. The frontend already renders a null here as
    "Excluded from the score." (operations/ControlTrends.tsx), which this makes true."""
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    by_dim = {d.dimension: d for d in result.dimensions}
    mock_dim = by_dim[PostureDimension.DETECTION_BREADTH]
    assert mock_dim.score == 100.0
    assert mock_dim.weighted_contribution is None
    live_dim = by_dim[PostureDimension.KILLSWITCH_READY]
    assert live_dim.weighted_contribution == pytest.approx(75.0 * 0.15)


def test_the_published_contributions_reconcile_to_the_overall_score(svc, monkeypatch):
    """A reader must be able to check the arithmetic from the payload alone. This failed
    before: the contributions summed over a wider population than the divisor implied."""
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    contributions = sum(
        d.weighted_contribution for d in result.dimensions
        if d.weighted_contribution is not None
    )
    weight = sum(d.weight for d in result.dimensions if d.scored)
    assert round(contributions / weight, 1) == result.overall_score


def test_unverified_dimensions_names_the_scored_but_unread_ones(svc, monkeypatch):
    """The population that moved out of the score, published rather than implied. The
    fix for these differs again: connect the integration to real data."""
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    assert set(result.unverified_dimensions) == {"policy_coverage", "detection_breadth"}


def test_the_three_exclusion_reasons_stay_separate(svc, monkeypatch):
    """nothing_assessed, calculation_failed and scored-but-unread each demand a different
    response, so collapsing them into one list would lose the only actionable part."""
    spec = dict(REFERENCE_ACCOUNT)
    spec[PostureDimension.POLICY_COVERAGE] = dict(
        score=None, live=False, source="fallback",
        unscored_reason=UnscoredReason.CALCULATION_FAILED,
    )
    result = _uncached(svc, monkeypatch, spec)
    assert result.failed_dimensions == ["policy_coverage"]
    assert result.unverified_dimensions == ["detection_breadth"]
    assert set(result.unmeasured_dimensions) == {
        "policy_coverage", "audit_completeness", "validation_coverage", "detection_breadth",
    }
    # And unverified is not confused with either of the other two.
    assert "detection_breadth" not in result.failed_dimensions
    assert all(
        d.unscored_reason is None
        for d in result.dimensions
        if d.dimension.value in result.unverified_dimensions
    )


def test_unmeasured_dimensions_is_the_union_of_everything_excluded(svc, monkeypatch):
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    excluded = {d.dimension.value for d in result.dimensions if not d.scored}
    assert set(result.unmeasured_dimensions) == excluded
    assert set(result.unverified_dimensions) <= set(result.unmeasured_dimensions)
    assert set(result.failed_dimensions) <= set(result.unmeasured_dimensions)


def test_the_note_states_the_exclusion_rather_than_caveating_an_inclusion(svc, monkeypatch):
    """The old note said "Only 30% of total weight came from live AWS reads" beside a
    score that had already absorbed the other 35%. It now reports an exclusion."""
    result = _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    assert result.note is not None
    assert "excluded from the score" in result.note
    assert "policy_coverage" in result.note
    assert "detection_breadth" in result.note
    assert "Graded on 30% of the dimension weight" in result.note


# ---------------------------------------------------------------------------
# The degenerate case: nothing live at all
# ---------------------------------------------------------------------------

def test_an_entirely_unread_estate_is_not_a_measurement(svc, monkeypatch):
    """Every dimension scores off seeded data. The old code graded that 100.0 (A) on 100%
    "measured" weight. There is no measurement here at all, and the payload says so."""
    spec = {d: dict(score=100.0, live=False, source="mock") for d in PostureDimension}
    result = _uncached(svc, monkeypatch, spec)
    assert result.overall_score == 0.0
    assert result.grade is PostureGrade.F
    assert result.measured_weight_pct == 0.0
    assert result.note.startswith("NOT A MEASUREMENT")
    assert len(result.unverified_dimensions) == len(list(PostureDimension))


def test_the_placeholder_zero_is_distinguishable_from_a_measured_zero(svc, monkeypatch):
    """Both report overall_score 0.0. `measured_weight_pct` and the note are what make
    "we read everything and it is all broken" readable apart from "we read nothing"."""
    unread = {d: dict(score=100.0, live=False, source="mock") for d in PostureDimension}
    measured = {d: dict(score=0.0, live=True, source="aws") for d in PostureDimension}

    a = _uncached(svc, monkeypatch, unread)
    b = _uncached(svc, monkeypatch, measured)
    assert a.overall_score == b.overall_score == 0.0
    assert a.measured_weight_pct == 0.0
    assert b.measured_weight_pct == 100.0
    assert a.note.startswith("NOT A MEASUREMENT")
    assert not b.note.startswith("NOT A MEASUREMENT")


# ---------------------------------------------------------------------------
# The recorded history point must reconcile with the score recorded beside it
# ---------------------------------------------------------------------------

def test_a_history_point_records_only_the_contributing_dimensions(svc, monkeypatch):
    """A history point carries no per-dimension `live` flag, so a 100.0 recorded for a
    `source="mock"` dimension would read as a measurement over time — and the per-
    dimension series would stop reconciling with the `overall_score` on the same point."""
    _uncached(svc, monkeypatch, REFERENCE_ACCOUNT)
    entry = GovernPostureScoreService._history[0]
    assert entry.overall_score == 70.9
    assert entry.dimensions["killswitch_ready"] == 75.0
    assert entry.dimensions["incident_response"] == 66.7
    assert entry.dimensions["detection_breadth"] is None   # scored 100.0 off "mock"
    assert entry.dimensions["policy_coverage"] is None     # scored 100.0, not live
    assert entry.dimensions["audit_completeness"] is None   # nothing assessed


# ---------------------------------------------------------------------------
# Recommendations must project over the SAME population as the score
# ---------------------------------------------------------------------------

def test_the_projection_population_matches_the_score_population(svc, monkeypatch):
    """`current_score` and `projected_score` are published side by side, so a wider
    projection population measures a change of population rather than of posture. With
    the old gate this account would have projected 95.8 against a current 70.9, 25 of
    those points coming from dimensions the current score excludes."""
    _pin(monkeypatch, REFERENCE_ACCOUNT)
    result = svc.get_recommendations()
    assert result.current_score == 70.9
    assert result.projected_score == pytest.approx(90.9, abs=0.05)
    assert result.projected_score < 95.0


def test_an_unverified_dimension_gets_no_numeric_projection(svc, monkeypatch):
    """Its recommendation is still surfaced — it is the most actionable row on the page —
    but with no baseline, because improving a dimension the score excludes cannot move
    the score."""
    spec = dict(REFERENCE_ACCOUNT)
    spec[PostureDimension.DETECTION_BREADTH] = dict(
        score=100.0, live=False, source="mock",
        recommendations=[DimensionRecommendation(
            action="Enable git_commit detection source",
            impact="+33.3 points", effort="medium", priority=2,
        )],
    )
    _pin(monkeypatch, spec)
    result = svc.get_recommendations()
    rec = next(
        r for r in result.recommendations
        if r.dimension is PostureDimension.DETECTION_BREADTH
    )
    assert rec.current_score is None
    assert rec.projected_score is None
    assert "was not live" in rec.reasoning
    assert "mock" in rec.reasoning


def test_a_live_dimension_still_gets_a_projection(svc, monkeypatch):
    spec = dict(REFERENCE_ACCOUNT)
    spec[PostureDimension.KILLSWITCH_READY] = dict(
        score=75.0, live=True, source="harness-killswitch",
        recommendations=[DimensionRecommendation(
            action="Grant iam:PutRolePolicy on agent execution roles",
            impact="+50 points", effort="low", priority=1,
        )],
    )
    _pin(monkeypatch, spec)
    result = svc.get_recommendations()
    rec = next(
        r for r in result.recommendations
        if r.dimension is PostureDimension.KILLSWITCH_READY
    )
    assert rec.current_score == 75.0
    assert rec.projected_score == 100.0


# ---------------------------------------------------------------------------
# The dimension calculator itself stays honest (it already was)
# ---------------------------------------------------------------------------

def test_detection_breadth_propagates_a_non_live_harness_read(svc, monkeypatch):
    """End-to-end on the real calculator rather than a pinned fixture: a seeded harness
    inventory (`live=False, source="mock"`) must reach the aggregate as not-scored. This
    is the path that produced `score: 100.0, live: false, source: "mock"`."""
    class FakeHarness:
        def __init__(self, harness_type):
            self.harness_type = harness_type

    class FakeDiscovery:
        live = False
        source = "mock"
        sources_used = ["cloudtrail", "config_file", "git_commit"]
        harnesses = [FakeHarness("claude-code")]

    class FakeAidlc:
        def discover_harnesses(self, days=7):
            return FakeDiscovery(), False

    monkeypatch.setattr(
        GovernPostureScoreService, "_get_aidlc_service", lambda self: FakeAidlc(), raising=True
    )
    dim = svc._calc_detection_breadth()
    assert dim.score == 100.0          # all three sources active off the seeded inventory
    assert dim.live is False
    assert dim.source == "mock"
    assert dim.scored is False         # ...and therefore excluded from the score
    assert dim.unscored_reason is None  # it is not "unscored"; it is unverified
