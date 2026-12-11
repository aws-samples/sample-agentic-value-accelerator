"""Tests for the posture score's trend, which must be ABSENT rather than "stable".

THE DEFECT UNDER TEST
--------------------
`GovernPostureScoreService._calculate_trend` needs at least two previously recorded
calculations to compare the current score against. Below that it returned
`(PostureTrend.STABLE, 0.0)`, and `PostureScore.trend` defaulted to `STABLE` as well — so
`GET /govern/posture-score/score` published a trend direction on a process that had never
recorded a single point, and the card's trend chip rendered "Stable" under the payload's
own badge.

"Stable" is a measurement claim. It says posture was observed over time and did not move.
The honest answer on an empty store is that there is no trend, and why.

It was the normal state rather than an edge case: `_history` is an in-process class-level
list appended to only inside `calculate_posture`, so it is empty after every restart, and
the frontend requests the score and the history concurrently — the first score request
after a restart is guaranteed to hit this.

The sibling defect is what made it survive: the sparkline directly below the chip had
already been taught to render "Not measured" for the same empty store (see
`test_govern_posture_history_honesty.py`). One card asserted both at once, and the chip is
the half a reader quotes.

WHAT THESE TESTS ASSERT
-----------------------
The contract, not any particular score: fewer than two recorded points implies
`trend is None` AND `trend_delta is None`, the sample count is published so "unknown" is
never mute about why, and the two fields are never half-published. A test that pinned
"trend == stable on a cold process" would have passed happily against the defect.
"""

from datetime import datetime, timedelta, timezone

import pytest

from models.govern_posture_score import (
    DIMENSION_CONFIG,
    DimensionScore,
    PostureDimension,
    PostureGrade,
    PostureHistoryEntry,
    PostureScore,
    PostureTrend,
    calculate_grade,
)
from services.govern_posture_score_service import GovernPostureScoreService


@pytest.fixture
def svc():
    """A service with an EMPTY history store.

    `_history` is a class attribute, so it leaks between tests and between instances. Each
    test gets a clean list and the original is restored.
    """
    original = GovernPostureScoreService._history
    GovernPostureScoreService._history = []
    try:
        yield GovernPostureScoreService(region="us-east-1")
    finally:
        GovernPostureScoreService._history = original


def _entry(days_ago: float, score: float) -> PostureHistoryEntry:
    return PostureHistoryEntry(
        timestamp=datetime.now(timezone.utc) - timedelta(days=days_ago),
        overall_score=score,
        grade=PostureGrade.C,
        dimensions={},
    )


@pytest.fixture
def scored_dimensions(monkeypatch):
    """Make every dimension report a fixed live score of 60.0.

    `_calculate_posture_impl` otherwise reaches six real backing services. Pinning the
    dimensions keeps these tests about the TREND and nothing else, and makes the overall
    score deterministic at 60.0 so a delta can be reasoned about exactly.
    """
    def fake_dimension(self, dimension: PostureDimension) -> DimensionScore:
        config = DIMENSION_CONFIG[dimension]
        return DimensionScore(
            dimension=dimension,
            label=config["label"],
            description=config["description"],
            score=60.0,
            weight=config["weight"],
            live=True,
            source="test-fixture",
        )

    monkeypatch.setattr(
        GovernPostureScoreService, "_calculate_dimension", fake_dimension, raising=True
    )


# ---------------------------------------------------------------------------
# _calculate_trend: the gate itself
# ---------------------------------------------------------------------------

def test_an_empty_store_has_no_trend(svc):
    trend, delta, basis = svc._calculate_trend(70.0)
    assert trend is None
    assert delta is None
    assert basis == 0


def test_one_recorded_point_has_no_trend(svc):
    """The threshold is deliberately unchanged at two recorded points. A delta against a
    single point is arithmetically available, but what counts as enough history to call a
    direction is a rubric question and does not belong in an honesty change — the same
    reasoning this service already applies to the killswitch_ready point weighting."""
    GovernPostureScoreService._history = [_entry(1, 50.0)]
    trend, delta, basis = svc._calculate_trend(90.0)
    assert trend is None
    assert delta is None
    assert basis == 1


def test_no_score_can_conjure_a_trend_from_an_empty_store(svc):
    """A 40-point swing from nothing is still nothing. The old code returned STABLE here,
    which read as "we checked, it did not move" — the opposite of the truth."""
    for current in (0.0, 1.0, 50.0, 99.9, 100.0):
        trend, delta, basis = svc._calculate_trend(current)
        assert (trend, delta, basis) == (None, None, 0)


def test_two_recorded_points_do_produce_a_trend(svc):
    """The gate must not be a blanket refusal: real history still yields a real trend."""
    GovernPostureScoreService._history = [_entry(0, 60.0), _entry(8, 50.0)]
    trend, delta, basis = svc._calculate_trend(70.0)
    assert trend is PostureTrend.IMPROVING
    assert delta == 20.0
    assert basis == 2


def test_a_measured_flat_trend_is_still_stable(svc):
    """`stable` keeps its meaning. It is now only reachable when something was compared,
    which is what makes it worth reading."""
    GovernPostureScoreService._history = [_entry(0, 70.0), _entry(8, 70.0)]
    trend, delta, basis = svc._calculate_trend(70.0)
    assert trend is PostureTrend.STABLE
    assert delta == 0.0
    assert basis == 2


def test_a_measured_decline_reports_degrading(svc):
    GovernPostureScoreService._history = [_entry(0, 80.0), _entry(8, 90.0)]
    trend, delta, basis = svc._calculate_trend(60.0)
    assert trend is PostureTrend.DEGRADING
    assert delta == -30.0
    assert basis == 2


def test_trend_and_delta_are_never_half_published(svc):
    """A direction with no delta, or a delta with no direction, is a half-measurement."""
    for stored in ([], [_entry(1, 50.0)], [_entry(0, 60.0), _entry(8, 50.0)]):
        GovernPostureScoreService._history = list(stored)
        trend, delta, _ = svc._calculate_trend(70.0)
        assert (trend is None) == (delta is None)


# ---------------------------------------------------------------------------
# The score payload
# ---------------------------------------------------------------------------

def test_the_score_payload_publishes_no_trend_on_a_cold_process(svc, scored_dimensions):
    """The end-to-end assertion. This is the FIRST request after a restart."""
    result = svc._calculate_posture_impl()
    assert result.trend is None
    assert result.trend_delta is None
    assert result.trend_basis == 0


def test_the_second_calculation_still_has_no_trend(svc, scored_dimensions):
    """One stored point is below the threshold, so the trend is still absent — and
    `trend_basis` has to move anyway, or a consumer cannot tell a cold process from a
    permanently broken store."""
    svc._calculate_posture_impl()
    result = svc._calculate_posture_impl()
    assert result.trend is None
    assert result.trend_basis == 1


def test_the_third_calculation_reports_a_measured_trend(svc, scored_dimensions):
    """Two stored points is the threshold. All three calculations score 60.0, so the
    honest trend is STABLE with a 0.0 delta — and this is the one case where "stable"
    and 0.0 are a finding rather than a default."""
    svc._calculate_posture_impl()
    svc._calculate_posture_impl()
    result = svc._calculate_posture_impl()
    assert result.trend is PostureTrend.STABLE
    assert result.trend_delta == 0.0
    assert result.trend_basis == 2


def test_trend_basis_counts_points_recorded_before_this_calculation(svc, scored_dimensions):
    """`_calculate_trend` runs before `_store_history_entry`, so the basis describes the
    population actually compared against — not that population plus the current score."""
    for expected in (0, 1, 2, 3):
        result = svc._calculate_posture_impl()
        assert result.trend_basis == expected


def test_the_unmeasured_trend_is_explained_in_the_note(svc, scored_dimensions):
    """A null field with no explanation makes a reader assume a bug. The note has to say
    both facts: the sample count, and that the store is in-process."""
    result = svc._calculate_posture_impl()
    assert result.note
    note = result.note.lower()
    assert "no posture trend" in note
    assert "in-process" in note
    assert "restart" in note


def test_a_measured_trend_still_declares_the_in_process_store(svc, scored_dimensions):
    """The standing fact outlives the missing one. A trend that IS reported still only
    spans this process's uptime, and that is the claim a future consumer would otherwise
    reintroduce as a '30-day trend'."""
    svc._calculate_posture_impl()
    svc._calculate_posture_impl()
    result = svc._calculate_posture_impl()
    assert result.trend is not None
    assert result.note
    note = result.note.lower()
    assert "in-process" in note
    assert "restart" in note
    assert "replica" in note


def test_calculating_a_score_never_raises_on_a_null_trend(svc, scored_dimensions):
    """Regression guard for the log line. It formatted the delta with `%+.1f` and read
    `trend.value`, both of which raise on None — so the gate had to be landed together
    with the logging or the whole endpoint would 500 on a cold process."""
    result = svc._calculate_posture_impl()
    assert isinstance(result, PostureScore)
    assert result.trend is None


# ---------------------------------------------------------------------------
# The model
# ---------------------------------------------------------------------------

def test_the_model_default_is_absent_not_stable():
    """The field default is the second place the fabricated value lived: even a producer
    that correctly omitted the trend used to get STABLE back from the schema."""
    grade, label = calculate_grade(60.0)
    score = PostureScore(
        overall_score=60.0,
        grade=grade,
        grade_label=label,
        dimensions=[],
    )
    assert score.trend is None
    assert score.trend_delta is None
    assert score.trend_basis == 0


def test_the_model_still_accepts_a_measured_trend():
    grade, label = calculate_grade(60.0)
    score = PostureScore(
        overall_score=60.0,
        grade=grade,
        grade_label=label,
        dimensions=[],
        trend=PostureTrend.IMPROVING,
        trend_delta=7.5,
        trend_basis=4,
    )
    assert score.trend is PostureTrend.IMPROVING
    assert score.trend_delta == 7.5


def test_an_absent_trend_serialises_as_null_not_as_a_missing_key():
    """The frontend gate reads `trend` and treats anything that is not a TREND_CONFIG key
    as unmeasured, so a null and an absent key behave alike there. The null is still the
    better wire contract: it says "asked and there is none" rather than "this payload
    might be an older shape"."""
    grade, label = calculate_grade(60.0)
    payload = PostureScore(
        overall_score=60.0, grade=grade, grade_label=label, dimensions=[]
    ).model_dump()
    assert payload["trend"] is None
    assert payload["trend_delta"] is None
    assert payload["trend_basis"] == 0


def test_trend_basis_cannot_be_negative():
    """A count, so the bound is part of the contract."""
    grade, label = calculate_grade(60.0)
    with pytest.raises(Exception):
        PostureScore(
            overall_score=60.0,
            grade=grade,
            grade_label=label,
            dimensions=[],
            trend_basis=-1,
        )
