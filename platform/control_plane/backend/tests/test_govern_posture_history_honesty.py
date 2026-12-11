"""Tests for `GovernPostureScoreService.get_history`, where an empty store must stay empty.

THE DEFECT UNDER TEST
---------------------
`get_history` used to fall through to `_generate_mock_history(days)` whenever the
in-process `_history` list was empty. That generator produced one point per day from
`random.uniform(-3, 3)` around a base of 65.0 **plus a built-in `(days - i) * 0.3`
improving slope** — a random walk guaranteed to trend upward by roughly +9 points over 30
days. The payload itself was honest (`live=False`), but the consuming component gated its
only badge on the SCORE payload's `live`, not the history payload's, so a fabricated
improving governance trend rendered under a green Live pill.

It was reachable as a cold-process race, not an edge case: the frontend fires `score()` and
`history(30)` concurrently under `Promise.all`, and `_history` is only appended to inside
`calculate_posture`, so the history request can answer before the score request has
recorded its first point.

WHY THESE ARE STRUCTURAL ASSERTIONS
-----------------------------------
The bug class is "a series nobody recorded was presented as a record", so the tests assert
the CONTRACT — empty store implies empty series and `live=False`, and every returned entry
is traceable to a stored one — rather than pinning scores. A test that asserted
"31 entries over 30 days" would have passed happily against the generator.

A direction-of-failure note, because it is the reason this needs a test at all: a fabricated
improving trend is the answer a reader wants, so nobody goes looking. The same is true of
`current_score` — a hardcoded 70.0 fallback on an empty store is a passing grade invented
out of nothing.
"""

from datetime import datetime, timedelta, timezone

import pytest

from models.govern_posture_score import PostureGrade, PostureHistoryEntry, PostureTrend
from services.govern_posture_score_service import GovernPostureScoreService


@pytest.fixture
def svc():
    """A service with an EMPTY history store.

    `_history` is a class attribute, so it leaks between tests and between instances. Each
    test gets a clean list and the original is restored, which also keeps this module from
    perturbing the rest of the suite.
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


# ---------------------------------------------------------------------------
# An empty store
# ---------------------------------------------------------------------------

def test_an_empty_store_returns_an_empty_series(svc):
    result = svc.get_history(days=30)
    assert result.entries == []


def test_an_empty_store_is_not_live(svc):
    """The flag the frontend gate reads. If this ever returns True on an empty store, the
    chart is free to plot whatever `entries` happens to contain."""
    result = svc.get_history(days=30)
    assert result.live is False


def test_an_empty_store_says_so_in_the_source(svc):
    """`source` is the only free-text field on this response, so the caveat lives there."""
    result = svc.get_history(days=30)
    assert "empty" in result.source.lower()
    assert "placeholder" in result.source.lower()


def test_an_empty_store_invents_no_score(svc):
    """The old fallbacks were `current_score = 70.0` / `period_start_score = 65.0` — a C
    grade and a 5-point improvement, both conjured. They are 0.0 placeholders now, and
    `live=False` is what marks them as placeholders."""
    result = svc.get_history(days=30)
    assert result.current_score == 0.0
    assert result.period_start_score == 0.0


def test_an_empty_store_asserts_no_trend(svc):
    """None, not STABLE.

    This test's NAME was already right and its assertions were not: it accepted
    `PostureTrend.STABLE` as "no trend", which is the whole confusion in one line.
    `stable` is a measurement claim - posture was watched over time and did not move - so
    an empty store returning it meant the API asserted stability it had never observed,
    and the card rendered a "Stable" chip beside a sparkline already reading
    "Not measured" about the same empty store.
    """
    result = svc.get_history(days=30)
    assert result.trend is None
    assert result.trend_delta is None


def test_a_single_recorded_point_is_not_a_trend(svc):
    """The sneakier half of the same defect.

    With one entry, `current_score` and `period_start_score` read the SAME point, so the
    delta is 0.0 by construction and STABLE looked computed rather than defaulted. One
    sample cannot show a direction.
    """
    GovernPostureScoreService._history = [_entry(0, 70.0)]
    result = svc.get_history(days=30)
    assert result.live is True          # the point itself is a real recorded calculation
    assert len(result.entries) == 1
    assert result.trend is None
    assert result.trend_delta is None
    assert "stable" in result.source.lower()  # states that it is NOT being called stable


def test_trend_and_delta_are_absent_together_or_present_together(svc):
    """A delta without a direction, or vice versa, is a half-published measurement."""
    for stored in ([], [_entry(0, 70.0)], [_entry(0, 80.0), _entry(5, 60.0)]):
        GovernPostureScoreService._history = list(stored)
        result = svc.get_history(days=30)
        assert (result.trend is None) == (result.trend_delta is None)


# ---------------------------------------------------------------------------
# The store is in-process, and the response says so
# ---------------------------------------------------------------------------

def test_an_empty_store_declares_non_persistence(svc):
    """`live=False` is not enough on its own, and neither is a comment in the service.

    Follows the precedent in `models/govern_compliance_evidence.py`: a `persisted` FIELD so
    a machine consumer can gate on it, plus a note in the payload, because the alternative
    is a consumer inferring durability from a 200.
    """
    result = svc.get_history(days=30)
    assert result.persisted is False
    assert result.note
    assert "process memory" in result.note.lower()
    assert "restart" in result.note.lower()


def test_a_live_series_still_declares_non_persistence(svc):
    """The important half. `live=True` and `persisted=False` are different claims:

    the points ARE real calculations AVA performed (live), and the list holding them dies
    with the process (not persisted). A reader given only `live` would reasonably read this
    series as a retrieved governance history.
    """
    GovernPostureScoreService._history = [_entry(0, 72.0), _entry(1, 70.0)]
    result = svc.get_history(days=30)
    assert result.live is True
    assert result.persisted is False
    assert result.note and "restart" in result.note.lower()


def test_persistence_is_declared_on_every_window(svc):
    """Hardcoded False, per the precedent - not computed, so no window or store state can
    make it read True."""
    GovernPostureScoreService._history = [_entry(0, 72.0), _entry(40, 70.0)]
    for days in (1, 7, 30, 90):
        assert svc.get_history(days=days).persisted is False


@pytest.mark.parametrize("days", [1, 7, 30, 60, 90])
def test_no_window_length_can_conjure_entries(svc, days):
    """The generator produced `days + 1` points, so the longer the window the more
    convincing the fabrication. Every window must now be empty on an empty store."""
    result = svc.get_history(days=days)
    assert result.entries == []
    assert result.live is False
    assert result.period_days == days


def test_the_mock_generator_is_gone(svc):
    """A deliberately brittle assertion: the method must not exist.

    Re-adding it is the regression this module guards. A generator that fabricates GOOD news
    is a trap even behind a correct `live` flag, because the next consumer wired to this
    endpoint inherits the defect rather than the flag.
    """
    assert not hasattr(svc, "_generate_mock_history")


def test_repeated_calls_on_an_empty_store_are_identical(svc):
    """`random.uniform` made every call different. Two reads of an unchanged empty store
    must agree — a series that changes when nothing happened is a tell."""
    first = svc.get_history(days=30)
    second = svc.get_history(days=30)
    assert first.entries == second.entries == []
    assert (first.live, first.current_score) == (second.live, second.current_score)


# ---------------------------------------------------------------------------
# A store with real recorded points
# ---------------------------------------------------------------------------

def test_recorded_entries_are_returned_and_marked_live(svc):
    GovernPostureScoreService._history = [_entry(0, 72.0), _entry(1, 70.0)]
    result = svc.get_history(days=30)
    assert result.live is True
    assert [e.overall_score for e in result.entries] == [72.0, 70.0]


def test_every_returned_entry_is_one_that_was_stored(svc):
    stored = [_entry(0, 80.0), _entry(3, 60.0), _entry(10, 55.0)]
    GovernPostureScoreService._history = list(stored)
    result = svc.get_history(days=30)
    assert len(result.entries) == len(stored)
    for entry in result.entries:
        assert any(entry.timestamp == s.timestamp for s in stored)


def test_entries_outside_the_window_are_filtered_not_replaced(svc):
    """Filtering to zero entries must take the empty-and-not-live branch, NOT regenerate."""
    GovernPostureScoreService._history = [_entry(45, 90.0)]
    result = svc.get_history(days=7)
    assert result.entries == []
    assert result.live is False


def test_the_delta_runs_newest_minus_oldest(svc):
    """`_history` is newest-first (`insert(0, ...)`). The deleted generator built its list
    oldest-first, so `entries[0] - entries[-1]` computed the delta BACKWARDS for generated
    data: a fabricated improving series was also reported with an inverted trend_delta.
    This pins the direction for real data."""
    GovernPostureScoreService._history = [_entry(0, 80.0), _entry(5, 60.0)]
    result = svc.get_history(days=30)
    assert result.current_score == 80.0
    assert result.period_start_score == 60.0
    assert result.trend_delta == 20.0
    assert result.trend is PostureTrend.IMPROVING


def test_a_declining_real_series_reports_degrading(svc):
    GovernPostureScoreService._history = [_entry(0, 50.0), _entry(5, 80.0)]
    result = svc.get_history(days=30)
    assert result.trend_delta == -30.0
    assert result.trend is PostureTrend.DEGRADING


def test_a_flat_real_series_reports_stable(svc):
    GovernPostureScoreService._history = [_entry(0, 70.0), _entry(5, 68.0)]
    result = svc.get_history(days=30)
    assert result.trend is PostureTrend.STABLE


def test_a_live_series_states_its_point_count(svc):
    GovernPostureScoreService._history = [_entry(0, 70.0), _entry(1, 69.0), _entry(2, 68.0)]
    result = svc.get_history(days=30)
    assert "3" in result.source
    assert "empty" not in result.source.lower()
