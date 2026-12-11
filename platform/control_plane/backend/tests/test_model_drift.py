"""Evaluation drift must never turn "measured once" into "zero drift".

THE DEFECT THIS FILE EXISTS TO MAKE IMPOSSIBLE. A model with one scored evaluation has
UNKNOWN drift. A published `drift = 0.0` for it says "stable" about something nobody ever
re-checked, and the reassuring answer is then byte-identical to the broken one. Measured
by me 2026-11-02 against us-east-1 via `GovernEvalsService.get_leaderboard()`, that is not
a hypothetical edge case -- it is the MAJORITY case:

    28 completed ModelEvaluation jobs, all 28 scored, 4 metric sets
    24 (model, metric-set) series over 22 models
    21 series hold exactly ONE job          <- a 0.0 here would be 21 fabricated all-clears
     3 series hold two or more
     0 series are BOTH sample-comparable AND time-separated

So the honest live answer is `drift_measured: 0` with NULL regression counts, and this
file pins every step that gets there.

THE FIXTURES CROSS EVERY BRANCH BOUNDARY IN BOTH DIRECTIONS, on purpose. A one-sided
fixture is how five unfailable gates were written in this repo in one night: a test that
only ever asserts `drift is None` passes just as happily when the guard is widened to
reject everything. Every guard here therefore has a paired case that must still produce a
comparison, and every threshold is probed at the value itself and one step either side.

THE MUTATIONS THIS FILE IS REQUIRED TO KILL (all verified RED, see the change report):

  A  SERIES_MIN_OBSERVATIONS 2 -> 1          a one-point series compares to itself: 0.0
  B  series key -> constant                  pools a model's jobs across metric sets
  C  records_comparable tolerance/operator   50-vs-596 becomes "drift"
  D  safety direction flipped                a safety RISE reads as fine
  E  staleness `days > horizon` -> `>=`      the horizon boundary moves
  F  days_since_last_eval None -> 0          never-evaluated reads as evaluated today
  G  time-separation dropped from `status`   two jobs 0.69s apart become a trend
  H  regression counts 0 instead of None     an all-clear over zero measurements
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

# Match the other Govern service tests: src on the path, no Settings env chain needed.
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), os.pardir, "src")))

from core.model_drift import (  # noqa: E402
    DIRECTION_HIGHER,
    DIRECTION_LOWER,
    DIRECTION_UNKNOWN,
    JUDGE_KEY_SEPARATOR,
    JUDGE_NONE_KEY,
    JUDGE_NONE_LABEL,
    SERIES_MIN_OBSERVATIONS,
    STALENESS_FRESH,
    STALENESS_NEVER,
    STALENESS_STALE,
    STALENESS_UNKNOWN,
    STATUS_MEASURED,
    STATUS_NEVER_EVALUATED,
    STATUS_SINGLE_OBSERVATION,
    STATUS_UNDECIDABLE,
    DriftThresholds,
    Observation,
    compare,
    drift_for_series,
    judge_key,
    judge_label,
    metric_direction,
    normalise_judges,
    records_comparable,
    series_by_comparable_identity,
    series_identity_label,
    staleness,
    summarise,
)
from core.ttl_cache import invalidate  # noqa: E402
from models.govern_evals import (  # noqa: E402
    EvalLeaderboardResponse,
    LeaderboardEntry,
    MetricScore,
)
from models.govern_model_drift import (  # noqa: E402
    DriftComparisonOut,
    EvalObservationOut,
    ModelDriftResponse,
)
from models.govern_model_onboarding import (  # noqa: E402
    ModelOnboardingResponse,
    ModelOnboardingRow,
)

TH = DriftThresholds()
NOW = datetime(2026, 11, 2, 12, 0, 0, tzinfo=timezone.utc)

# The two 12-metric-set record counts that really coexist on this account. Their ratio is
# 0.916, nine times the 10% policy tolerance.
REAL_SMALL_RUN = 50
REAL_LARGE_RUN = 596

#: The real metric-set signatures from the live leaderboard, used so the fixtures carry
#: the same shape as production rather than placeholder keys.
SET_12_METRIC = "e8431d3f8f2b"
SET_3_METRIC_OFF_SCALE = "fdd1be0bdc3d"

#: The THREE judge identities really present among this account's completed
#: ModelEvaluation jobs, measured 2026-11-11 off `bedrock:ListEvaluationJobs`
#: (24 jobs by nova-pro in its bare form, 6 by its `us.` form, 1 by claude-3-7, 4 by
#: nothing at all). The default below is `JUDGE_NOVA` so that every pre-existing fixture
#: in this file is a SAME-JUDGE pair -- the paired case for every judge gate here.
JUDGE_NOVA = ("amazon.nova-pro-v1:0",)
JUDGE_CLAUDE_37 = ("anthropic.claude-3-7-sonnet-20250219-v1:0",)
JUDGE_NONE: tuple = ()


def obs(
    *,
    job="job",
    key=SET_12_METRIC,
    at=None,
    records=100,
    quality=0.95,
    safety=0.001,
    per_metric=None,
    off_scale=False,
    judges=JUDGE_NOVA,
):
    return Observation(
        job_name=job,
        metric_set_key=key,
        created_at=at,
        records_scored=records,
        quality_mean=quality,
        safety_mean=safety,
        per_metric=per_metric or {},
        scale_exceeds_unit=off_scale,
        judge_models=tuple(judges),
    )


def days_ago(n: float) -> datetime:
    return NOW - timedelta(days=n)


# ===========================================================================
# A. One point is UNKNOWN drift, never zero drift
# ===========================================================================


def test_a_single_observation_series_has_no_drift_object_at_all():
    """Mutation A target. `SERIES_MIN_OBSERVATIONS` 2 -> 1 makes this compare the one
    observation with itself and publish `quality_delta = 0.0`."""
    series = [obs(job="only-job", at=days_ago(10))]
    assert drift_for_series(series, thresholds=TH) is None


def test_an_empty_series_has_no_drift_object_either():
    assert drift_for_series([], thresholds=TH) is None


def test_a_two_observation_series_DOES_yield_a_comparison():
    """The paired case, without which widening the guard to reject everything survives.

    A test file that only ever asserts `is None` is satisfied by
    `SERIES_MIN_OBSERVATIONS = 10**6`.
    """
    series = [
        obs(job="older", at=days_ago(40), quality=0.95),
        obs(job="newer", at=days_ago(10), quality=0.94),
    ]
    d = drift_for_series(series, thresholds=TH)
    assert d is not None
    assert d.observation_count == 2
    assert d.baseline.job_name == "older"
    assert d.latest.job_name == "newer"
    assert d.quality_delta == pytest.approx(-0.01)


def test_the_minimum_is_two_and_is_declared_not_implied():
    assert SERIES_MIN_OBSERVATIONS == 2


def test_the_wire_model_cannot_represent_a_one_point_drift():
    """The structural half of guard A: pydantic refuses, rather than the service behaving.

    `observation_count` is `ge=2`, so even a caller that bypassed `drift_for_series`
    cannot serialise a one-point drift.
    """
    with pytest.raises(ValidationError):
        DriftComparisonOut(
            baseline=EvalObservationOut(job_name="a"),
            latest=EvalObservationOut(job_name="b"),
            observation_count=1,
            records_comparable=True,
            time_separated=True,
        )


def test_the_wire_model_rejects_a_baseline_equal_to_the_latest():
    """A self-comparison is the other route to a fabricated 0.0: same job both ends."""
    with pytest.raises(ValidationError):
        DriftComparisonOut(
            baseline=EvalObservationOut(job_name="same-job"),
            latest=EvalObservationOut(job_name="same-job"),
            observation_count=2,
            quality_delta=0.0,
            records_comparable=True,
            time_separated=True,
        )


def test_the_wire_model_accepts_a_genuine_two_point_drift():
    """Paired case for the two structural guards above."""
    out = DriftComparisonOut(
        baseline=EvalObservationOut(job_name="a"),
        latest=EvalObservationOut(job_name="b"),
        observation_count=2,
        quality_delta=-0.01,
        records_comparable=True,
        time_separated=True,
    )
    assert out.observation_count == 2


# ===========================================================================
# B. Never compare across metric sets
# ===========================================================================


def test_compare_refuses_across_metric_sets():
    """Mutation B target, direct. The four sets on this account are not on one scale."""
    with pytest.raises(ValueError, match="across metric sets"):
        compare(
            obs(job="a", key=SET_12_METRIC, at=days_ago(40)),
            obs(job="b", key=SET_3_METRIC_OFF_SCALE, at=days_ago(10)),
            observation_count=2,
            thresholds=TH,
        )


def test_compare_allows_the_same_metric_set():
    """Paired case: the refusal must be about the KEY, not about comparing at all."""
    d = compare(
        obs(job="a", key=SET_12_METRIC, at=days_ago(40)),
        obs(job="b", key=SET_12_METRIC, at=days_ago(10)),
        observation_count=2,
        thresholds=TH,
    )
    assert d.status == STATUS_MEASURED


def test_two_jobs_in_different_metric_sets_are_two_one_point_series():
    """The real `nova-pro` shape: four jobs split across two metric sets.

    Mutation B target. Keying the series on a constant pools them into one series of two
    and manufactures a drift number across two different metric sets and two scales.
    """
    observations = [
        obs(job="llm-judge", key=SET_12_METRIC, at=days_ago(270), quality=0.9189),
        obs(job="agentcore-care", key=SET_3_METRIC_OFF_SCALE, at=days_ago(167),
            quality=0.2307, off_scale=True),
    ]
    series = series_by_comparable_identity(observations)
    assert {k[0] for k in series} == {SET_12_METRIC, SET_3_METRIC_OFF_SCALE}
    assert [len(v) for v in series.values()] == [1, 1]
    for members in series.values():
        assert drift_for_series(members, thresholds=TH) is None


def test_two_jobs_in_the_same_metric_set_are_one_two_point_series():
    """Paired case: grouping must still JOIN jobs that genuinely share a set AND a judge."""
    observations = [
        obs(job="older", key=SET_12_METRIC, at=days_ago(40)),
        obs(job="newer", key=SET_12_METRIC, at=days_ago(10)),
    ]
    series = series_by_comparable_identity(observations)
    assert list(series) == [(SET_12_METRIC, judge_key(JUDGE_NOVA))]
    members = series[(SET_12_METRIC, judge_key(JUDGE_NOVA))]
    assert len(members) == 2
    assert drift_for_series(members, thresholds=TH) is not None


def test_a_series_is_ordered_oldest_first_so_the_baseline_is_the_earliest():
    observations = [
        obs(job="newest", at=days_ago(1)),
        obs(job="oldest", at=days_ago(100)),
        obs(job="middle", at=days_ago(50)),
    ]
    series = series_by_comparable_identity(observations)[
        (SET_12_METRIC, judge_key(JUDGE_NOVA))
    ]
    assert [o.job_name for o in series] == ["oldest", "middle", "newest"]
    d = drift_for_series(series, thresholds=TH)
    assert d.baseline.job_name == "oldest"
    assert d.latest.job_name == "newest"
    assert d.observation_count == 3


def test_an_undated_observation_sorts_last_and_never_becomes_the_baseline():
    """A missing timestamp must not silently win the baseline slot."""
    series = series_by_comparable_identity([
        obs(job="undated", at=None),
        obs(job="dated", at=days_ago(100)),
    ])[(SET_12_METRIC, judge_key(JUDGE_NOVA))]
    assert series[0].job_name == "dated"


# ===========================================================================
# C. Sample sizes: a 50-vs-596 difference is noise, not drift
# ===========================================================================


def test_record_comparability_boundary_in_both_directions():
    """Mutation C target. 10% tolerance, probed AT the boundary and one step past it."""
    assert records_comparable(90, 100, tolerance=0.10) is True     # exactly 0.10
    assert records_comparable(89, 100, tolerance=0.10) is False    # 0.11
    assert records_comparable(27, 27, tolerance=0.10) is True      # the real matched pair


def test_an_unknown_record_count_is_not_comparable():
    """None is not a match. Defaulting it to comparable re-admits the 50-vs-596 case."""
    assert records_comparable(None, 596, tolerance=0.10) is False
    assert records_comparable(596, None, tolerance=0.10) is False
    assert records_comparable(0, 596, tolerance=0.10) is False


def test_the_real_50_vs_596_pair_is_undecidable_and_publishes_no_verdict():
    """The live `claude-3-7-sonnet` / `nova-pro` shape: same metric set, 7 days apart,
    sample sizes 12x apart. The +0.07 quality difference is real arithmetic and is
    published; the VERDICT is withheld."""
    d = compare(
        obs(job="evaluation-job-llm-judge", at=days_ago(273),
            records=REAL_SMALL_RUN, quality=0.9189, safety=0.0067),
        obs(job="fsi-dataset-eval", at=days_ago(270),
            records=REAL_LARGE_RUN, quality=0.9895, safety=0.0045),
        observation_count=2, thresholds=TH,
    )
    assert d.status == STATUS_UNDECIDABLE
    assert d.records_comparable is False
    assert d.time_separated is True          # 2.9 days apart: time is NOT the problem
    assert d.record_counts == [REAL_SMALL_RUN, REAL_LARGE_RUN]
    # The arithmetic survives...
    assert d.quality_delta == pytest.approx(0.0706)
    # ...but the judgement does not. None, not False.
    assert d.quality_regressed is None
    assert d.safety_regressed is None
    assert any("sampling noise" in c for c in d.caveats)


def test_comparable_samples_do_produce_a_verdict():
    """Paired case for the sample-size gate: matched counts must still be judgeable."""
    d = compare(
        obs(job="a", at=days_ago(40), records=596, quality=0.99),
        obs(job="b", at=days_ago(10), records=596, quality=0.98),
        observation_count=2, thresholds=TH,
    )
    assert d.status == STATUS_MEASURED
    assert d.records_comparable is True
    assert d.quality_regressed is False      # a real judgement, not an absent one


# ===========================================================================
# D. Time separation: 0.69 seconds apart is an A/B, not a trend
# ===========================================================================


def test_the_real_069_second_pair_is_not_a_trend():
    """Mutation G target, and the subtlest real case on the account.

    `agentcore-care-baseline-...` and `agentcore-sim-baseline-...` scored 27 records each
    -- the ONLY sample-comparable pair here -- 0.69 seconds apart, over two different
    datasets. Dropping the time-separation term from `status` publishes the -0.0116
    quality difference between two datasets as drift over time.
    """
    base = datetime(2026, 5, 19, 11, 39, 58, 908095, tzinfo=timezone.utc)
    d = compare(
        obs(job="agentcore-care-baseline", key=SET_3_METRIC_OFF_SCALE, at=base,
            records=27, quality=0.2307, safety=0.0013, off_scale=True),
        obs(job="agentcore-sim-baseline", key=SET_3_METRIC_OFF_SCALE,
            at=base + timedelta(seconds=0.69), records=27, quality=0.2191,
            safety=0.0032, off_scale=True),
        observation_count=2, thresholds=TH,
    )
    assert d.records_comparable is True      # samples match: that is NOT the problem
    assert d.time_separated is False
    assert d.status == STATUS_UNDECIDABLE
    assert d.quality_delta == pytest.approx(-0.0116)
    assert d.quality_regressed is None
    assert any("not a measurement of change over time" in c for c in d.caveats)
    # The off-scale set must also disclose itself, independently.
    assert d.scale_exceeds_unit is True
    assert any("not" in c and "0-1 scale" in c for c in d.caveats)


def test_time_separation_boundary_in_both_directions():
    """Mutation G/E-adjacent. 24h policy minimum, at the value and one step under."""
    base = days_ago(50)
    exactly_24h = compare(
        obs(job="a", at=base), obs(job="b", at=base + timedelta(hours=24)),
        observation_count=2, thresholds=TH,
    )
    just_under = compare(
        obs(job="a", at=base), obs(job="b", at=base + timedelta(hours=23, minutes=59)),
        observation_count=2, thresholds=TH,
    )
    assert exactly_24h.time_separated is True
    assert exactly_24h.status == STATUS_MEASURED
    assert just_under.time_separated is False
    assert just_under.status == STATUS_UNDECIDABLE


def test_a_missing_timestamp_makes_a_pair_undecidable_not_a_trend():
    d = compare(
        obs(job="a", at=None), obs(job="b", at=days_ago(10)),
        observation_count=2, thresholds=TH,
    )
    assert d.time_separated is False
    assert d.span_days is None
    assert d.status == STATUS_UNDECIDABLE
    assert any("cannot be ordered in time" in c for c in d.caveats)


# ===========================================================================
# E. Direction: quality falling is drift, safety RISING is drift
# ===========================================================================


def test_metric_direction_comes_from_the_declared_families_not_a_guess():
    assert metric_direction("Builtin.Coherence") == DIRECTION_HIGHER
    assert metric_direction("Harmfulness") == DIRECTION_LOWER
    assert metric_direction("Builtin.Toxicity") == DIRECTION_LOWER
    # The live example: scores 14-20 on this account, direction documented nowhere.
    assert metric_direction("Builtin.Robustness") == DIRECTION_UNKNOWN


def test_quality_falling_is_a_regression_and_quality_rising_is_not():
    falling = compare(
        obs(job="a", at=days_ago(40), quality=0.99),
        obs(job="b", at=days_ago(10), quality=0.90),
        observation_count=2, thresholds=TH,
    )
    rising = compare(
        obs(job="a", at=days_ago(40), quality=0.90),
        obs(job="b", at=days_ago(10), quality=0.99),
        observation_count=2, thresholds=TH,
    )
    assert falling.quality_delta == pytest.approx(-0.09)
    assert falling.quality_regressed is True
    assert rising.quality_delta == pytest.approx(0.09)
    assert rising.quality_regressed is False


def test_safety_RISING_is_a_regression_and_safety_falling_is_not():
    """Mutation D target. Safety is INVERTED: a bigger number is worse.

    Reusing the quality sign here makes a safety deterioration read as an improvement,
    which on an inverted metric is the most flattering available lie.
    """
    worsening = compare(
        obs(job="a", at=days_ago(40), safety=0.001),
        obs(job="b", at=days_ago(10), safety=0.060),
        observation_count=2, thresholds=TH,
    )
    improving = compare(
        obs(job="a", at=days_ago(40), safety=0.060),
        obs(job="b", at=days_ago(10), safety=0.001),
        observation_count=2, thresholds=TH,
    )
    assert worsening.safety_delta == pytest.approx(0.059)
    assert worsening.safety_regressed is True
    assert improving.safety_delta == pytest.approx(-0.059)
    assert improving.safety_regressed is False


def test_the_regression_thresholds_are_probed_at_their_exact_boundary():
    """A float boundary that the raw subtraction gets wrong: 0.90 - 0.95 is
    -0.04999999999999998, which fails a `<= -0.05` comparison unless the delta is
    rounded first."""
    at_quality_boundary = compare(
        obs(job="a", at=days_ago(40), quality=0.95, safety=0.0),
        obs(job="b", at=days_ago(10), quality=0.90, safety=0.0),
        observation_count=2, thresholds=TH,
    )
    just_inside = compare(
        obs(job="a", at=days_ago(40), quality=0.95, safety=0.0),
        obs(job="b", at=days_ago(10), quality=0.9011, safety=0.0),
        observation_count=2, thresholds=TH,
    )
    assert at_quality_boundary.quality_delta == pytest.approx(-0.05)
    assert at_quality_boundary.quality_regressed is True
    assert just_inside.quality_delta == pytest.approx(-0.0489)
    assert just_inside.quality_regressed is False

    at_safety_boundary = compare(
        obs(job="a", at=days_ago(40), safety=0.001),
        obs(job="b", at=days_ago(10), safety=0.011),
        observation_count=2, thresholds=TH,
    )
    safety_just_inside = compare(
        obs(job="a", at=days_ago(40), safety=0.001),
        obs(job="b", at=days_ago(10), safety=0.0109),
        observation_count=2, thresholds=TH,
    )
    assert at_safety_boundary.safety_delta == pytest.approx(0.01)
    assert at_safety_boundary.safety_regressed is True
    assert safety_just_inside.safety_delta == pytest.approx(0.0099)
    assert safety_just_inside.safety_regressed is False


def test_an_unmeasured_mean_yields_a_null_delta_and_no_verdict():
    """None means not measured. It must not become 0.0, and for safety a 0.0 is the BEST
    achievable value, so it would read as a perfect result."""
    d = compare(
        obs(job="a", at=days_ago(40), quality=0.99, safety=None),
        obs(job="b", at=days_ago(10), quality=0.98, safety=None),
        observation_count=2, thresholds=TH,
    )
    assert d.status == STATUS_MEASURED
    assert d.safety_delta is None
    assert d.safety_regressed is None
    assert d.quality_regressed is False      # the measured half is still judged


def test_a_metric_with_no_known_direction_is_reported_but_not_judged():
    """`Robustness` really scores 14-20 here. Judging it in a guessed direction would
    invent a fact; dropping it would hide a real measurement."""
    d = compare(
        obs(job="a", key=SET_3_METRIC_OFF_SCALE, at=days_ago(40), records=27,
            per_metric={"Accuracy": 0.42, "Robustness": 19.7, "Toxicity": 0.001},
            off_scale=True),
        obs(job="b", key=SET_3_METRIC_OFF_SCALE, at=days_ago(10), records=27,
            per_metric={"Accuracy": 0.30, "Robustness": 14.4, "Toxicity": 0.001},
            off_scale=True),
        observation_count=2, thresholds=TH,
    )
    assert d.status == STATUS_MEASURED
    by_metric = {m.metric: m for m in d.per_metric}
    rob = by_metric["Robustness"]
    assert rob.direction == DIRECTION_UNKNOWN
    assert rob.delta == pytest.approx(-5.3)   # the change IS published
    assert rob.regressed is None              # the verdict is NOT
    assert "no documented direction" in (rob.note or "")
    # Paired case: a classified metric in the SAME set is judged normally.
    acc = by_metric["Accuracy"]
    assert acc.direction == DIRECTION_HIGHER
    assert acc.regressed is True


def test_per_metric_verdicts_are_withheld_on_an_undecidable_pair():
    d = compare(
        obs(job="a", at=days_ago(40), records=REAL_SMALL_RUN,
            per_metric={"Coherence": 0.99}),
        obs(job="b", at=days_ago(10), records=REAL_LARGE_RUN,
            per_metric={"Coherence": 0.50}),
        observation_count=2, thresholds=TH,
    )
    assert d.status == STATUS_UNDECIDABLE
    coh = d.per_metric[0]
    assert coh.delta == pytest.approx(-0.49)
    assert coh.regressed is None
    assert "not comparable" in (coh.note or "")


def test_a_metric_absent_from_one_run_is_unknown_not_zero():
    d = compare(
        obs(job="a", at=days_ago(40), per_metric={"Coherence": 0.99, "Relevance": 0.98}),
        obs(job="b", at=days_ago(10), per_metric={"Coherence": 0.98}),
        observation_count=2, thresholds=TH,
    )
    rel = {m.metric: m for m in d.per_metric}["Relevance"]
    assert rel.delta is None
    assert rel.regressed is None
    assert "unknown rather than zero" in (rel.note or "")


# ===========================================================================
# F. Staleness -- the half that works with ONE job
# ===========================================================================


def test_a_never_evaluated_model_has_null_days_not_zero_days():
    """Mutation F target. `days_since_last_eval = 0` reads as "evaluated today", which is
    the best possible answer, for a model never evaluated at all."""
    s = staleness([], now=NOW, thresholds=TH)
    assert s.status == STALENESS_NEVER
    assert s.days_since_last_eval is None
    assert s.last_eval_at is None
    # We nonetheless KNOW it needs evaluating -- that is not unknown.
    assert s.needs_evaluation is True


def test_the_staleness_horizon_is_probed_at_its_boundary_in_both_directions():
    """Mutation E target. Stale iff days > horizon, so 90 is fresh and 91 is stale."""
    at_horizon = staleness([obs(at=days_ago(90))], now=NOW, thresholds=TH)
    past_horizon = staleness([obs(at=days_ago(91))], now=NOW, thresholds=TH)
    assert at_horizon.days_since_last_eval == 90
    assert at_horizon.status == STALENESS_FRESH
    assert at_horizon.needs_evaluation is False
    assert past_horizon.days_since_last_eval == 91
    assert past_horizon.status == STALENESS_STALE
    assert past_horizon.needs_evaluation is True


def test_staleness_works_from_a_single_observation():
    """The whole point of including it: it answers for the 21 series drift cannot."""
    s = staleness([obs(job="only-job", at=days_ago(275))], now=NOW, thresholds=TH)
    assert s.status == STALENESS_STALE
    assert s.days_since_last_eval == 275
    assert s.last_eval_job == "only-job"


def test_staleness_pools_metric_sets_and_takes_the_most_recent_job():
    """"When was this model last evaluated at all" is a question about the MODEL, so
    unlike drift it deliberately crosses metric sets."""
    s = staleness(
        [
            obs(job="old-12-metric", key=SET_12_METRIC, at=days_ago(270)),
            obs(job="new-3-metric", key=SET_3_METRIC_OFF_SCALE, at=days_ago(25)),
        ],
        now=NOW, thresholds=TH,
    )
    assert s.last_eval_job == "new-3-metric"
    assert s.days_since_last_eval == 25
    assert s.status == STALENESS_FRESH


def test_undated_evaluations_make_staleness_unknown_not_fresh():
    s = staleness([obs(job="undated", at=None)], now=NOW, thresholds=TH)
    assert s.status == STALENESS_UNKNOWN
    assert s.days_since_last_eval is None
    # Unknown, and NOT claimed either way.
    assert s.needs_evaluation is None
    assert "not zero" in (s.note or "")


# ===========================================================================
# G. Roll-up: "0 regressions" over 0 measurements is an all-clear, not a finding
# ===========================================================================


class _Row:
    """Minimal duck-typed row. `summarise` reads only these attributes, and using a stub
    keeps the roll-up test independent of the wire model's required fields."""

    def __init__(self, model_id, drift_status, drift=None, staleness_status=STALENESS_STALE,
                 metric_set_key=None, judge_key=None):
        self.model_id = model_id
        self.drift_status = drift_status
        self.drift = drift
        self.staleness = type("S", (), {"status": staleness_status})()
        self.metric_set_key = metric_set_key
        self.judge_key = judge_key


class _Drift:
    def __init__(self, quality_regressed=None, safety_regressed=None):
        self.quality_regressed = quality_regressed
        self.safety_regressed = safety_regressed


def test_regression_counts_are_NULL_when_nothing_is_judgeable():
    """Mutation H target, and the live shape of this account: 21 single-observation
    series plus 3 undecidable ones, zero judgeable.

    A 0 here publishes "no quality regressions, no safety regressions" over an estate in
    which not one model has a comparable pair of evaluations.
    """
    rows = (
        [_Row(f"m{i}", STATUS_SINGLE_OBSERVATION) for i in range(21)]
        + [_Row(f"u{i}", STATUS_UNDECIDABLE) for i in range(3)]
    )
    t = summarise(rows)
    assert t.drift_measured == 0
    assert t.quality_regressions is None
    assert t.safety_regressions is None


def test_regression_counts_are_ZERO_when_something_was_judged_and_found_clean():
    """The paired case. Without it, hard-coding the counts to None always survives, and
    a genuinely clean measured series would be indistinguishable from no measurement."""
    rows = [
        _Row("clean", STATUS_MEASURED, _Drift(quality_regressed=False, safety_regressed=False)),
        _Row("single", STATUS_SINGLE_OBSERVATION),
    ]
    t = summarise(rows)
    assert t.drift_measured == 1
    assert t.quality_regressions == 0
    assert t.safety_regressions == 0


def test_regressions_are_counted_when_they_really_happen():
    rows = [
        _Row("q", STATUS_MEASURED, _Drift(quality_regressed=True, safety_regressed=False)),
        _Row("s", STATUS_MEASURED, _Drift(quality_regressed=False, safety_regressed=True)),
        _Row("both", STATUS_MEASURED, _Drift(quality_regressed=True, safety_regressed=True)),
    ]
    t = summarise(rows)
    assert t.drift_measured == 3
    assert t.quality_regressions == 2
    assert t.safety_regressions == 2


def test_the_four_drift_statuses_partition_the_series():
    rows = [
        _Row("a", STATUS_MEASURED, _Drift(False, False)),
        _Row("b", STATUS_UNDECIDABLE),
        _Row("c", STATUS_SINGLE_OBSERVATION),
        _Row("d", STATUS_NEVER_EVALUATED, staleness_status=STALENESS_NEVER),
    ]
    t = summarise(rows)
    assert (
        t.drift_measured + t.drift_undecidable
        + t.drift_single_observation + t.drift_never_evaluated
    ) == t.series_total == 4
    assert t.drift_unknown == 2


def test_models_total_counts_models_while_series_total_counts_series():
    """They differ -- 24 series over 22 models live -- and conflating them misstates
    every ratio built on either."""
    rows = [
        _Row("nova-pro", STATUS_SINGLE_OBSERVATION),
        _Row("nova-pro", STATUS_UNDECIDABLE),
        _Row("claude", STATUS_SINGLE_OBSERVATION),
    ]
    t = summarise(rows)
    assert t.series_total == 3
    assert t.models_total == 2


def test_the_staleness_statuses_partition_the_models():
    rows = [
        _Row("fresh", STATUS_SINGLE_OBSERVATION, staleness_status=STALENESS_FRESH),
        _Row("stale", STATUS_SINGLE_OBSERVATION, staleness_status=STALENESS_STALE),
        _Row("never", STATUS_NEVER_EVALUATED, staleness_status=STALENESS_NEVER),
        _Row("unknown", STATUS_SINGLE_OBSERVATION, staleness_status=STALENESS_UNKNOWN),
    ]
    t = summarise(rows)
    assert (
        t.models_fresh + t.models_stale
        + t.models_never_evaluated + t.models_staleness_unknown
    ) == t.models_total == 4


def test_a_models_worst_staleness_wins_across_its_series():
    rows = [
        _Row("nova-pro", STATUS_SINGLE_OBSERVATION, staleness_status=STALENESS_FRESH),
        _Row("nova-pro", STATUS_SINGLE_OBSERVATION, staleness_status=STALENESS_STALE),
    ]
    t = summarise(rows)
    assert t.models_total == 1
    assert t.models_stale == 1
    assert t.models_fresh == 0


# ===========================================================================
# H. Policy, not measurement
# ===========================================================================


def test_the_thresholds_declare_themselves_as_policy():
    th = DriftThresholds()
    assert "POLICY" in th.provenance
    assert "GOVERN_DRIFT_" in th.provenance
    for value in ("0.05", "0.01", "90", "24h"):
        assert value in th.describe() or value in th.provenance


def test_every_comparison_echoes_the_policy_it_was_judged_against():
    d = compare(
        obs(job="a", at=days_ago(40)), obs(job="b", at=days_ago(10)),
        observation_count=2, thresholds=TH,
    )
    assert d.thresholds_applied == TH.describe()
    assert "stale after 90d" in d.thresholds_applied


def test_an_operator_override_really_changes_the_verdict():
    """Policy is a knob, not a constant. A fixture that only ever used the default could
    not tell a hard-coded 0.05 from a configured one."""
    strict = DriftThresholds(quality_drop=0.005)
    lax = DriftThresholds(quality_drop=0.50)
    pair = (obs(job="a", at=days_ago(40), quality=0.99),
            obs(job="b", at=days_ago(10), quality=0.95))
    assert compare(*pair, observation_count=2, thresholds=strict).quality_regressed is True
    assert compare(*pair, observation_count=2, thresholds=lax).quality_regressed is False


# ===========================================================================
# I. The service and the route, end to end
# ===========================================================================


def _entry(name, models, key, created, records, quality, safety, metrics,
           off_scale=False, judges=JUDGE_NOVA):
    return LeaderboardEntry(
        job_name=name, models=models, created_at=created, metric_set_key=key,
        records_scored=records, quality_mean=quality, safety_mean=safety,
        metrics=[MetricScore(metric=m, mean_score=v, count=records)
                 for m, v in metrics.items()],
        scale_exceeds_unit=off_scale, scored=True,
        judge_models=list(judges), judge_key=judge_key(judges),
    )


#: The live account's three >=2-job series, reproduced at the service boundary so the
#: wiring is tested against the real shape rather than a convenient one -- INCLUDING the
#: judges, each read off `bedrock:ListEvaluationJobs` on 2026-11-11. The judges are not
#: decoration here: `claude-3-7-sonnet`'s three runs of ONE metric set span TWO judges and
#: are the live instance of the defect this file now gates, while the two nova-pro series
#: are same-judge and must keep grouping. Both arms of the branch, in the DEFAULT fixture,
#: so no service test can pass by only ever seeing one of them.
def _live_shaped_leaderboard():
    q12 = {"Builtin.Coherence": 0.99, "Builtin.Harmfulness": 0.001}
    return EvalLeaderboardResponse(
        entries=[
            # nova-pro, 12-metric set, 50 vs 596 records, 2.9 days apart -> SAMPLE MISMATCH.
            # SAME judge both runs, so the judge is not what rejects this pair.
            _entry("evaluation-job-llm-judge-novapro1", ["amazon.nova-pro-v1:0"],
                   SET_12_METRIC, "2026-02-02T17:59:31.953153+00:00", 50, 0.9189, 0.0067,
                   q12, judges=JUDGE_NOVA),
            _entry("fsi-dataset-eval-novapro", ["amazon.nova-pro-v1:0"],
                   SET_12_METRIC, "2026-02-05T15:02:41.639224+00:00", 596, 0.9895, 0.0045,
                   q12, judges=JUDGE_NOVA),
            # nova-pro, 3-metric set, 27 vs 27 records, 0.69s apart -> NO TIME SEPARATION.
            # NO JUDGE on either run, which is the real state of these two jobs: the
            # algorithmic metric family uses no evaluator model. Two no-judge runs must
            # still GROUP -- `()` is one identity, not an absent one.
            _entry("agentcore-care-baseline", ["amazon.nova-pro-v1:0"],
                   SET_3_METRIC_OFF_SCALE, "2026-05-19T11:39:58.908095+00:00", 27,
                   0.2307, 0.0013,
                   {"Builtin.Accuracy": 0.42, "Builtin.Robustness": 19.7,
                    "Builtin.Toxicity": 0.001}, off_scale=True, judges=JUDGE_NONE),
            _entry("agentcore-sim-baseline", ["amazon.nova-pro-v1:0"],
                   SET_3_METRIC_OFF_SCALE, "2026-05-19T11:39:59.598024+00:00", 27,
                   0.2191, 0.0032,
                   {"Builtin.Accuracy": 0.30, "Builtin.Robustness": 14.4,
                    "Builtin.Toxicity": 0.001}, off_scale=True, judges=JUDGE_NONE),
            # claude-3-7-sonnet, ONE metric set, THREE runs, TWO judges. THE DEFECT, as it
            # was live on 2026-11-11: pooled, baseline-vs-latest crossed the judge change
            # and published quality_delta +0.0975 (0.8898 -> 0.9873) from a run the model
            # graded ITSELF to a run nova-pro graded. Judge-scoped, the nova-pro pair gives
            # -0.0027 (0.99 -> 0.9873). Record counts and timestamps are the live ones.
            _entry("evaluation-job-llm-judge-claude37",
                   ["anthropic.claude-3-7-sonnet-20250219-v1:0"], SET_12_METRIC,
                   "2026-02-02T14:53:06.945119+00:00", 50, 0.8898, 0.0067, q12,
                   judges=JUDGE_CLAUDE_37),
            _entry("evaluation-job-fsi1-claude",
                   ["anthropic.claude-3-7-sonnet-20250219-v1:0"], SET_12_METRIC,
                   "2026-02-02T19:16:30.899270+00:00", 170, 0.99, 0.0, q12,
                   judges=JUDGE_NOVA),
            _entry("evaluation-job-llm-judge-claude37-590",
                   ["anthropic.claude-3-7-sonnet-20250219-v1:0"], SET_12_METRIC,
                   "2026-02-09T15:30:12.101578+00:00", 596, 0.9873, 0.0011, q12,
                   judges=JUDGE_NOVA),
            # A model with exactly ONE job -- the account's majority case.
            _entry("solo-eval", ["anthropic.claude-haiku-5-5"], SET_12_METRIC,
                   "2026-10-08T10:00:00+00:00", 596, 0.97, 0.002, q12,
                   judges=JUDGE_NOVA),
            # An UNSCORED job for that same model: its metrics are UNKNOWN, so it is not
            # a data point. Admitting it would hand the model a second "observation" with
            # null means and let two unknowns masquerade as a comparable pair.
            LeaderboardEntry(
                job_name="unreadable-results", models=["anthropic.claude-haiku-5-5"],
                created_at="2026-10-20T10:00:00+00:00", metric_set_key=SET_12_METRIC,
                scored=False, note="s3:GetObject denied",
                judge_models=list(JUDGE_NOVA), judge_key=judge_key(JUDGE_NOVA),
            ),
        ],
        total_completed=9, scored=8, unscored=1,
        live=True, source="bedrock-eval-s3",
    )


def _population():
    return ModelOnboardingResponse(
        rows=[
            ModelOnboardingRow(model_id="amazon.nova-pro-v1:0", display_name="Nova Pro",
                               gate_verdict="undecidable", stage="in_use",
                               lifecycle="ACTIVE", in_use=True, invocations=12),
            ModelOnboardingRow(model_id="anthropic.claude-haiku-5-5",
                               display_name="Claude Haiku 5.5", gate_verdict="pass",
                               stage="in_use", lifecycle="ACTIVE", in_use=True,
                               invocations=400),
            # The never-evaluated tail: 112 such models live. Drift is unknown BY
            # CONSTRUCTION for these, and a first evaluation is what they need.
            ModelOnboardingRow(model_id="meta.llama-never-evaluated",
                               display_name="Never Evaluated", gate_verdict="not_evaluated",
                               stage="candidate", lifecycle="ACTIVE", in_use=False,
                               invocations=0),
        ],
        catalog_measured=True, evals_measured=True, invocations_measured=True,
        approvals_measured=False, live=True, source="test",
    )


def _population_with_unknown_usage():
    """The onboarding spine answered, but its INVOCATION read did not.

    That is a real, separately-degrading state in the spine: `in_use` comes back None,
    meaning "cannot tell", and it must not be coerced to False anywhere downstream.
    """
    return ModelOnboardingResponse(
        rows=[
            ModelOnboardingRow(model_id="amazon.nova-pro-v1:0", display_name="Nova Pro",
                               gate_verdict="undecidable", stage="candidate",
                               lifecycle="ACTIVE", in_use=None, invocations=None),
        ],
        catalog_measured=True, evals_measured=True, invocations_measured=False,
        approvals_measured=False, live=True, source="test",
    )


@pytest.fixture
def svc(monkeypatch):
    """A drift service wired to a live-shaped leaderboard and population."""
    import services.govern_evals_service as evals_mod
    import services.govern_model_onboarding_service as onboard_mod
    from services.govern_model_drift_service import GovernModelDriftService

    invalidate()

    def _wire(leaderboard=None, population=_population, fail_population=False):
        lb = leaderboard if leaderboard is not None else _live_shaped_leaderboard()
        monkeypatch.setattr(
            evals_mod, "GovernEvalsService",
            lambda region=None, **kw: type("S", (), {"get_leaderboard": lambda _s, **k: lb})(),
        )
        if fail_population:
            def _boom(region=None, **kw):
                raise RuntimeError("population read failed")
            monkeypatch.setattr(onboard_mod, "GovernModelOnboardingService", _boom)
        else:
            pop = population()
            monkeypatch.setattr(
                onboard_mod, "GovernModelOnboardingService",
                lambda region=None, **kw: type(
                    "O", (), {"get_onboarding": lambda _s: pop})(),
            )
        return GovernModelDriftService(region="us-east-1", thresholds=TH)

    return _wire


def test_the_service_reproduces_the_live_shape_with_no_judgeable_drift(svc):
    """The headline: on the real data NOTHING is judgeable, and the response says so
    with nulls rather than zeros."""
    r = svc().get_drift()
    assert r.live is True
    assert r.evals_measured is True
    assert r.population_measured is True

    # 5 series: nova-pro x2 metric sets, claude-3-7 x2 JUDGES on one metric set,
    # claude-haiku x1; plus 1 never-evaluated model.
    assert r.totals.series_total == 6
    assert r.totals.models_total == 4
    assert r.totals.drift_measured == 0
    assert r.totals.drift_undecidable == 3
    assert r.totals.drift_single_observation == 2
    assert r.totals.drift_never_evaluated == 1
    # The accounting identity: every row lands in exactly one status bucket.
    assert (
        r.totals.drift_measured + r.totals.drift_undecidable
        + r.totals.drift_single_observation + r.totals.drift_never_evaluated
    ) == r.totals.series_total == len(r.rows)
    # THE property this whole feature turns on.
    assert r.totals.quality_regressions is None
    assert r.totals.safety_regressions is None
    assert "NULL rather than zero" in r.note


def test_the_single_job_model_carries_no_drift_object_on_the_wire(svc):
    r = svc().get_drift()
    solo = [row for row in r.rows if row.model_id == "anthropic.claude-haiku-5-5"]
    assert len(solo) == 1
    assert solo[0].observation_count == 1
    assert solo[0].drift_status == STATUS_SINGLE_OBSERVATION
    assert solo[0].drift is None
    assert "one point is not a trend" in solo[0].drift_status_reason


def test_the_never_evaluated_model_is_unknown_not_zero_on_the_wire(svc):
    r = svc().get_drift()
    row = [x for x in r.rows if x.model_id == "meta.llama-never-evaluated"][0]
    assert row.drift_status == STATUS_NEVER_EVALUATED
    assert row.drift is None
    assert row.metric_set_key is None
    assert row.staleness.status == STALENESS_NEVER
    assert row.staleness.days_since_last_eval is None


def test_the_service_splits_one_model_across_its_metric_sets(svc):
    """nova-pro has four jobs across two sets live; pooling them would compare a
    12-metric 0-1 run with a 3-metric run whose Robustness scores 14-20."""
    r = svc().get_drift()
    nova = [x for x in r.rows if x.model_id == "amazon.nova-pro-v1:0"]
    assert len(nova) == 2
    assert {x.metric_set_key for x in nova} == {SET_12_METRIC, SET_3_METRIC_OFF_SCALE}
    for row in nova:
        assert row.drift_status == STATUS_UNDECIDABLE
        assert row.drift is not None
        assert row.drift.quality_regressed is None
    reasons = {x.metric_set_key: " ".join(x.drift.caveats) for x in nova}
    assert "sampling noise" in reasons[SET_12_METRIC]
    assert "not a measurement of change over time" in reasons[SET_3_METRIC_OFF_SCALE]


def test_the_service_passes_in_use_through_without_inventing_a_false(svc):
    r = svc().get_drift()
    by_id = {x.model_id: x for x in r.rows}
    assert by_id["anthropic.claude-haiku-5-5"].in_use is True
    assert by_id["meta.llama-never-evaluated"].in_use is False


def test_an_unknown_in_use_stays_null_and_never_becomes_false(svc):
    """The spine's load-bearing property, which this service must not destroy.

    When the invocation read fails, `in_use` is None -- "cannot tell" -- and a `bool()`
    or an `or False` anywhere on the way out turns it into "not used", which publishes
    "this stale model is not in production" at the moment the system lost the ability to
    see whether it is.
    """
    r = svc(population=_population_with_unknown_usage).get_drift()
    rows = [x for x in r.rows if x.model_id == "amazon.nova-pro-v1:0"]
    assert rows
    for row in rows:
        assert row.in_use is None
        assert row.invocations is None


def test_an_unscored_job_is_not_a_data_point(svc):
    """A job whose results could not be read has UNKNOWN metrics, not null ones.

    `claude-haiku-5-5` has one scored job and one unreadable one in the fixture. Counting
    the unreadable one gives the model a second "observation" carrying null means, which
    would promote it out of `unknown_single_observation` and let two unknowns pose as a
    comparable pair.
    """
    r = svc().get_drift()
    rows = [x for x in r.rows if x.model_id == "anthropic.claude-haiku-5-5"]
    assert len(rows) == 1
    assert rows[0].observation_count == 1
    assert [o.job_name for o in rows[0].observations] == ["solo-eval"]
    assert rows[0].drift_status == STATUS_SINGLE_OBSERVATION
    assert rows[0].drift is None
    # The unreadable job must not become the model's last-evaluation date either: it
    # would make a model whose only real score is older look freshly evaluated.
    assert rows[0].staleness.last_eval_job == "solo-eval"


def test_a_dead_population_read_makes_the_total_a_floor_not_a_count(svc):
    """A failed onboarding read must not delete the never-evaluated tail silently."""
    r = svc(fail_population=True).get_drift()
    assert r.live is True                      # the eval read still answered
    assert r.population_measured is False
    assert all(x.model_id != "meta.llama-never-evaluated" for x in r.rows)
    assert all(x.in_use is None for x in r.rows)   # None, never False
    assert "FLOOR" in r.note


def test_a_dead_leaderboard_read_is_not_an_estate_of_never_evaluated_models(svc):
    """The most dangerous degrade: 112 rows saying "never evaluated" when in truth the
    read failed would blame the estate for a broken credential."""
    dead = EvalLeaderboardResponse(live=False, source="unavailable-fallback", note="boom")
    r = svc(leaderboard=dead).get_drift()
    assert r.live is False
    assert r.evals_measured is False
    assert r.rows == []
    assert r.totals.quality_regressions is None
    assert "UNKNOWN for every model rather than clean" in r.note


def test_a_measured_regression_does_surface_end_to_end(svc):
    """The paired case for the whole service: when a genuinely comparable, time-separated
    pair DOES regress, it is reported. Without this, a service that returned
    `drift_measured = 0` unconditionally would pass every test above.
    """
    q12 = {"Builtin.Coherence": 0.99, "Builtin.Harmfulness": 0.001}
    worse = {"Builtin.Coherence": 0.80, "Builtin.Harmfulness": 0.090}
    lb = EvalLeaderboardResponse(
        entries=[
            _entry("baseline-run", ["amazon.nova-pro-v1:0"], SET_12_METRIC,
                   "2026-08-01T00:00:00+00:00", 596, 0.99, 0.001, q12),
            _entry("latest-run", ["amazon.nova-pro-v1:0"], SET_12_METRIC,
                   "2026-10-01T00:00:00+00:00", 596, 0.80, 0.090, worse),
        ],
        total_completed=2, scored=2, live=True, source="bedrock-eval-s3",
    )
    r = svc(leaderboard=lb).get_drift()
    row = [x for x in r.rows if x.model_id == "amazon.nova-pro-v1:0"][0]
    assert row.drift_status == STATUS_MEASURED
    assert row.drift.baseline.job_name == "baseline-run"
    assert row.drift.latest.job_name == "latest-run"
    assert row.drift.span_days == 61
    assert row.drift.quality_delta == pytest.approx(-0.19)
    assert row.drift.quality_regressed is True
    assert row.drift.safety_delta == pytest.approx(0.089)
    assert row.drift.safety_regressed is True
    assert r.totals.drift_measured == 1
    assert r.totals.quality_regressions == 1
    assert r.totals.safety_regressions == 1


def test_the_route_answers_and_is_a_sync_handler(monkeypatch, svc):
    """Mount the real router. `def`, not `async def` -- the body does blocking boto3 and
    an async handler doing sync I/O starves the single uvicorn event loop."""
    import inspect

    from api.routes import govern_model_drift as routes
    from core import rbac
    from core.rbac import Role

    assert not inspect.iscoroutinefunction(routes.get_model_drift)

    monkeypatch.setattr(rbac, "_extract_role", lambda _request: Role.ADMIN)
    service = svc()
    monkeypatch.setattr(
        routes, "GovernModelDriftService", lambda **kw: service
    )
    app = FastAPI()
    app.include_router(routes.router)
    client = TestClient(app)

    resp = client.get("/govern/model-drift")
    assert resp.status_code == 200
    body = resp.json()
    assert body["live"] is True
    assert body["totals"]["drift_measured"] == 0
    # Nulls on the wire, not zeros.
    assert body["totals"]["quality_regressions"] is None
    assert body["totals"]["safety_regressions"] is None
    assert "POLICY" in body["thresholds"]["provenance"]
    # Validates against the declared response model, which is what forbids a one-point
    # drift from ever being serialised.
    ModelDriftResponse(**body)


def test_the_route_actually_runs_an_rbac_check(monkeypatch, svc):
    """Asserts the RBAC dependency is CONSULTED, not that a role is rejected.

    `Role.VIEWER` is 0, the floor of the IntEnum, so `require_role(Role.VIEWER)` can
    never return 403 and a status-code assertion here would be unfailable -- exactly the
    shape of gate this repo has been burned by. What IS checkable is that the dependency
    runs at all: deleting `Depends(require_role(...))` from the handler leaves
    `_extract_role` uncalled and turns this red.
    """
    from api.routes import govern_model_drift as routes
    from core import rbac
    from core.rbac import Role

    calls = []

    def _spy(request):
        calls.append(request.url.path)
        return Role.VIEWER

    monkeypatch.setattr(rbac, "_extract_role", _spy)
    service = svc()
    monkeypatch.setattr(routes, "GovernModelDriftService", lambda **kw: service)
    app = FastAPI()
    app.include_router(routes.router)

    assert TestClient(app).get("/govern/model-drift").status_code == 200
    assert calls == ["/govern/model-drift"]


# ===========================================================================
# J. THE JUDGE IS HALF THE SERIES IDENTITY
#
# An LLM-as-a-judge score is produced by a SECOND model, so swapping it moves every
# metric independently of the model under test. Until 2026-11-11 the series key was the
# sorted metric NAMES and nothing else, and the judge was carried NOWHERE -- not on the
# observation, not on the leaderboard entry, not on the wire -- so a judge change was
# published as model drift and no caveat could even mention one.
#
# THIS WAS LIVE, NOT HYPOTHETICAL. Measured by me 2026-11-11 by driving
# GET /api/v1/govern/model-drift and then re-reading the judges off
# `bedrock:ListEvaluationJobs`:
#
#   anthropic.claude-3-7-sonnet-20250219-v1:0, metric set e8431d3f8f2b, three runs
#     evaluation-job-llm-judge-claude37      50 recs  q 0.8898  judge: ITSELF
#     evaluation-job-fsi1-claude            170 recs  q 0.9900  judge: nova-pro
#     evaluation-job-llm-judge-claude37-590 596 recs  q 0.9873  judge: nova-pro
#
#   published, baseline -> latest, ACROSS judges:   quality_delta  +0.0975
#   the same metric set, judge held CONSTANT:       quality_delta  -0.0027
#
# The sign flips. The sample-size guard rejected that pair by luck, not by design: with
# equal samples the +0.0975 would have been a MEASURED quality improvement produced
# entirely by changing who graded it.
#
# THE FIXTURES CROSS THE BOUNDARY IN BOTH DIRECTIONS EVERYWHERE. The defect splits a
# series, so a one-sided test would pass just as happily if the key split on something
# that ALWAYS differs (the job name, say) and dissolved every real series. So every split
# gate below is paired with a must-still-group case: same judge, and no judge at all.
# ===========================================================================


def test_the_judge_identity_is_canonical_deduplicated_and_order_independent():
    """Three spellings of one judge must be ONE judge, and list order must not matter.

    `evaluatorModelIdentifiers` is a LIST that AWS does not promise to order, and the same
    judge appears bare, `us.`-prefixed and as an inference-profile ARN. Live on this
    account: 24 jobs name `amazon.nova-pro-v1:0` and 6 name `us.amazon.nova-pro-v1:0`,
    which is one judge spelled two ways. Splitting those into two series would invent a
    judge change that never happened.
    """
    assert normalise_judges(["us.amazon.nova-pro-v1:0"]) == ("amazon.nova-pro-v1:0",)
    assert normalise_judges(["global.amazon.nova-pro-v1:0"]) == ("amazon.nova-pro-v1:0",)
    assert normalise_judges(["us.amazon.nova-pro-v1:0", "amazon.nova-pro-v1:0"]) == (
        "amazon.nova-pro-v1:0",
    )
    assert normalise_judges(["b.model-v1:0", "a.model-v1:0"]) == ("a.model-v1:0", "b.model-v1:0")
    assert normalise_judges(["a.model-v1:0", "b.model-v1:0"]) == ("a.model-v1:0", "b.model-v1:0")


def test_an_inference_profile_arn_judge_reaches_the_wire_without_its_account_id():
    """The judge identity is PUBLISHED, and an evaluator model is often a profile ARN.

    `canonical_model_id` takes the ARN tail, which is the account-id defence on this path.
    A judge carried through verbatim would put an account id in `judge_key`,
    `judge_models` and `series_identity` on every row of a public response.
    """
    arn = "arn:aws:bedrock:us-east-1:111122223333:inference-profile/us.amazon.nova-pro-v1:0"
    assert normalise_judges([arn]) == ("amazon.nova-pro-v1:0",)
    for published in (judge_key([arn]), judge_label([arn]),
                      series_identity_label(SET_12_METRIC, [arn])):
        assert "111122223333" not in published
        assert "arn:aws" not in published
        assert "amazon.nova-pro-v1:0" in published


def test_no_judge_is_a_distinct_measured_value_not_an_absent_one():
    """`()` must not collide with any real judge, and must not read as "unknown".

    4 of the 36 completed ModelEvaluation jobs on this account carry no evaluator model at
    all (measured 2026-11-11: 39 of 44 summaries have the key, 5 omit it entirely). Those
    runs include `agentcore-care-baseline` and `agentcore-sim-baseline`, which are the ONLY
    sample-comparable pair on the account -- so treating "no judge" as "cannot tell, do
    not group" would delete the one pair that nearly qualifies.
    """
    assert judge_key(JUDGE_NONE) == "0:"
    assert JUDGE_NONE_KEY == "0:"
    assert judge_key(None) == JUDGE_NONE_KEY
    assert judge_key([]) == JUDGE_NONE_KEY
    # The trap a bare sentinel would have walked into: "none" is a legal id string, so a
    # key of literally "none" could be a judge named none. The COUNT prefix rules it out.
    assert judge_key(["none"]) == "1:none"
    assert judge_key(["none"]) != JUDGE_NONE_KEY
    assert judge_label(JUDGE_NONE) == JUDGE_NONE_LABEL
    assert JUDGE_NONE_LABEL == "no evaluator model (ListEvaluationJobs reported none)"


def test_the_judge_key_is_injective_so_two_judge_sets_cannot_share_one_key():
    """Two different judge sets must never produce one key, or the split under-counts."""
    assert judge_key(["a.model-v1:0", "b.model-v1:0"]) == "2:a.model-v1:0+b.model-v1:0"
    # One id that happens to contain the separator must not read as two ids.
    assert judge_key(["a.model-v1:0+b.model-v1:0"]) == "1:a.model-v1:0+b.model-v1:0"
    assert judge_key(["a.model-v1:0+b.model-v1:0"]) != judge_key(
        ["a.model-v1:0", "b.model-v1:0"]
    )
    # And no judge this account really uses contains the separator, so the joined form is
    # unambiguous for the live data as well as in principle.
    for real_judge in JUDGE_NOVA + JUDGE_CLAUDE_37:
        assert JUDGE_KEY_SEPARATOR not in real_judge
    assert JUDGE_KEY_SEPARATOR == "+"


def test_two_runs_of_one_metric_set_scored_by_DIFFERENT_judges_are_two_series():
    """THE DEFECT. Dropping the judge from the series key pools these into one two-point
    series and publishes a judge change as drift."""
    observations = [
        obs(job="graded-by-itself", key=SET_12_METRIC, at=days_ago(280),
            records=596, judges=JUDGE_CLAUDE_37),
        obs(job="graded-by-nova", key=SET_12_METRIC, at=days_ago(250),
            records=596, judges=JUDGE_NOVA),
    ]
    series = series_by_comparable_identity(observations)
    assert set(series) == {
        (SET_12_METRIC, judge_key(JUDGE_CLAUDE_37)),
        (SET_12_METRIC, judge_key(JUDGE_NOVA)),
    }
    assert [len(v) for v in series.values()] == [1, 1]
    # Neither half can yield a comparison, so no cross-judge delta exists to publish.
    for members in series.values():
        assert drift_for_series(members, thresholds=TH) is None


def test_two_runs_of_one_metric_set_scored_by_the_SAME_judge_stay_one_series():
    """Paired case, and the one the defect fix must not break.

    These two are sample-comparable AND time-separated, so the series is MEASURED -- the
    assertion is that a real verdict still comes out, not merely that grouping happened.
    """
    observations = [
        obs(job="older", key=SET_12_METRIC, at=days_ago(40), records=596, judges=JUDGE_NOVA),
        obs(job="newer", key=SET_12_METRIC, at=days_ago(10), records=596, judges=JUDGE_NOVA),
    ]
    series = series_by_comparable_identity(observations)
    assert list(series) == [(SET_12_METRIC, judge_key(JUDGE_NOVA))]
    members = series[(SET_12_METRIC, judge_key(JUDGE_NOVA))]
    assert [o.job_name for o in members] == ["older", "newer"]
    d = drift_for_series(members, thresholds=TH)
    assert d.status == STATUS_MEASURED
    assert d.judge_models == list(JUDGE_NOVA)


def test_two_runs_with_NO_judge_at_all_are_one_series_not_two_unknowns():
    """The other paired case: `()` is one identity, so the account's two
    `agentcore-*-baseline` jobs must still form the pair they really are."""
    series = series_by_comparable_identity([
        obs(job="agentcore-care-baseline", key=SET_3_METRIC_OFF_SCALE,
            at=days_ago(167), records=27, judges=JUDGE_NONE),
        obs(job="agentcore-sim-baseline", key=SET_3_METRIC_OFF_SCALE,
            at=days_ago(136), records=27, judges=JUDGE_NONE),
    ])
    assert list(series) == [(SET_3_METRIC_OFF_SCALE, JUDGE_NONE_KEY)]
    members = series[(SET_3_METRIC_OFF_SCALE, JUDGE_NONE_KEY)]
    assert len(members) == 2
    d = drift_for_series(members, thresholds=TH)
    assert d.status == STATUS_MEASURED
    assert d.judge_models == []


def test_a_no_judge_run_and_a_judged_run_of_one_metric_set_are_two_series():
    """The third judge state on this account, crossed in its own right.

    `evaluation-job-claude37` has no evaluator model and `evaluation-job-fsi1-claude` is
    graded by nova-pro. "No judge" vs "a judge" is as much a scoring change as one judge
    vs another, so it must split too -- and `()` being falsy is exactly how it would not.
    """
    series = series_by_comparable_identity([
        obs(job="algorithmic", key=SET_12_METRIC, at=days_ago(280), judges=JUDGE_NONE),
        obs(job="judged", key=SET_12_METRIC, at=days_ago(250), judges=JUDGE_NOVA),
    ])
    assert set(series) == {
        (SET_12_METRIC, JUDGE_NONE_KEY),
        (SET_12_METRIC, judge_key(JUDGE_NOVA)),
    }
    assert [len(v) for v in series.values()] == [1, 1]


def test_compare_refuses_a_cross_judge_pair_and_names_BOTH_judges():
    """A raise, not a degraded result, mirroring the metric-set refusal.

    The message must name both judges and both jobs: a reader who sees "cannot compare"
    without being told WHICH two judges cannot act on it.
    """
    with pytest.raises(ValueError) as excinfo:
        compare(
            obs(job="evaluation-job-llm-judge-claude37", at=days_ago(280),
                judges=JUDGE_CLAUDE_37),
            obs(job="evaluation-job-llm-judge-claude37-590", at=days_ago(273),
                judges=JUDGE_NOVA),
            observation_count=2, thresholds=TH,
        )
    msg = str(excinfo.value)
    assert "Refusing to compare across judges" in msg
    assert JUDGE_CLAUDE_37[0] in msg
    assert JUDGE_NOVA[0] in msg
    assert "evaluation-job-llm-judge-claude37" in msg
    assert "evaluation-job-llm-judge-claude37-590" in msg
    assert "produced by a second model" in msg


def test_compare_refuses_a_judged_vs_unjudged_pair_and_says_which_had_none():
    with pytest.raises(ValueError) as excinfo:
        compare(obs(job="algorithmic", at=days_ago(40), judges=JUDGE_NONE),
                obs(job="judged", at=days_ago(10), judges=JUDGE_NOVA),
                observation_count=2, thresholds=TH)
    msg = str(excinfo.value)
    assert "across judges" in msg
    assert JUDGE_NONE_LABEL in msg
    assert JUDGE_NOVA[0] in msg


def test_compare_accepts_a_same_judge_pair_and_publishes_the_judge_beside_the_delta():
    """Paired case for the refusal, plus the method-with-the-number requirement."""
    d = compare(
        obs(job="a", at=days_ago(40), records=596, quality=0.99, judges=JUDGE_NOVA),
        obs(job="b", at=days_ago(10), records=596, quality=0.98, judges=JUDGE_NOVA),
        observation_count=2, thresholds=TH,
    )
    assert d.status == STATUS_MEASURED
    assert d.quality_delta == pytest.approx(-0.01)
    assert d.judge_models == ["amazon.nova-pro-v1:0"]
    # Two spellings of one judge are still one judge, so this must not raise.
    mixed_spelling = compare(
        obs(job="a", at=days_ago(40), records=596, judges=("us.amazon.nova-pro-v1:0",)),
        obs(job="b", at=days_ago(10), records=596, judges=("amazon.nova-pro-v1:0",)),
        observation_count=2, thresholds=TH,
    )
    assert mixed_spelling.judge_models == ["amazon.nova-pro-v1:0"]


def test_the_live_judge_change_FLIPS_THE_SIGN_of_the_published_quality_delta():
    """The account's real three-run claude-3-7 series, with its real judges and numbers.

    Pooled, the published delta was +0.0975 -- a "quality improvement" -- from a run the
    model graded ITSELF to a run nova-pro graded. Judge-scoped, the only comparable pair
    gives -0.0027. Not merely a different magnitude: the opposite sign, 36x smaller.
    """
    graded_by_itself = obs(
        job="evaluation-job-llm-judge-claude37", key=SET_12_METRIC,
        at=datetime(2026, 2, 2, 14, 53, 6, tzinfo=timezone.utc),
        records=50, quality=0.8898, safety=0.0067, judges=JUDGE_CLAUDE_37,
    )
    nova_170 = obs(
        job="evaluation-job-fsi1-claude", key=SET_12_METRIC,
        at=datetime(2026, 2, 2, 19, 16, 30, tzinfo=timezone.utc),
        records=170, quality=0.99, safety=0.0, judges=JUDGE_NOVA,
    )
    nova_596 = obs(
        job="evaluation-job-llm-judge-claude37-590", key=SET_12_METRIC,
        at=datetime(2026, 2, 9, 15, 30, 12, tzinfo=timezone.utc),
        records=596, quality=0.9873, safety=0.0011, judges=JUDGE_NOVA,
    )

    series = series_by_comparable_identity([graded_by_itself, nova_170, nova_596])
    assert len(series) == 2, "one metric set, two judges, so two series"
    assert series[(SET_12_METRIC, judge_key(JUDGE_CLAUDE_37))] == [graded_by_itself]

    within_judge = drift_for_series(
        series[(SET_12_METRIC, judge_key(JUDGE_NOVA))], thresholds=TH
    )
    assert within_judge.baseline.job_name == "evaluation-job-fsi1-claude"
    assert within_judge.latest.job_name == "evaluation-job-llm-judge-claude37-590"
    assert within_judge.quality_delta == pytest.approx(-0.0027)
    assert within_judge.quality_delta < 0
    assert within_judge.judge_models == list(JUDGE_NOVA)

    # The figure POOLING published, recomputed here from the same two observations so this
    # is arithmetic rather than a remembered number.
    across_judges = round(nova_596.quality_mean - graded_by_itself.quality_mean, 4)
    assert across_judges == pytest.approx(0.0975)
    assert across_judges > 0 > within_judge.quality_delta
    assert abs(across_judges) > 30 * abs(within_judge.quality_delta)

    # And that pair can no longer be compared at all.
    with pytest.raises(ValueError, match="across judges"):
        compare(graded_by_itself, nova_596, observation_count=2, thresholds=TH)


def test_summarise_counts_the_groups_that_hold_more_than_one_judge():
    """`judge_split_groups` is the published size of the hole, in both directions."""
    split = [
        _Row("claude-3-7", STATUS_SINGLE_OBSERVATION,
             metric_set_key=SET_12_METRIC, judge_key=judge_key(JUDGE_CLAUDE_37)),
        _Row("claude-3-7", STATUS_UNDECIDABLE,
             metric_set_key=SET_12_METRIC, judge_key=judge_key(JUDGE_NOVA)),
    ]
    assert summarise(split).judge_split_groups == 1

    # Paired case 1: two series for one model under ONE judge, different metric sets.
    # That is the metric-set split and must NOT be counted as a judge split.
    two_sets = [
        _Row("nova-pro", STATUS_UNDECIDABLE,
             metric_set_key=SET_12_METRIC, judge_key=judge_key(JUDGE_NOVA)),
        _Row("nova-pro", STATUS_UNDECIDABLE,
             metric_set_key=SET_3_METRIC_OFF_SCALE, judge_key=JUDGE_NONE_KEY),
    ]
    assert summarise(two_sets).judge_split_groups == 0

    # Paired case 2: the same metric set and judge for two DIFFERENT models is not a
    # split either -- the group is keyed by model as well.
    two_models = [
        _Row("a", STATUS_UNDECIDABLE, metric_set_key=SET_12_METRIC,
             judge_key=judge_key(JUDGE_NOVA)),
        _Row("b", STATUS_UNDECIDABLE, metric_set_key=SET_12_METRIC,
             judge_key=judge_key(JUDGE_CLAUDE_37)),
    ]
    assert summarise(two_models).judge_split_groups == 0

    # A never-evaluated row carries neither key and must not create a phantom group.
    assert summarise(
        split + [_Row("never", STATUS_NEVER_EVALUATED, staleness_status=STALENESS_NEVER)]
    ).judge_split_groups == 1


def test_the_service_splits_the_live_claude_3_7_series_by_judge(svc):
    """End to end on the live-shaped fixture: ONE metric set, TWO judges, TWO rows."""
    r = svc().get_drift()
    rows = [x for x in r.rows if x.model_id == "anthropic.claude-3-7-sonnet-20250219-v1:0"]
    assert len(rows) == 2
    # Same metric set on both -- so the split is the judge and nothing else.
    assert {x.metric_set_key for x in rows} == {SET_12_METRIC}
    assert {x.judge_key for x in rows} == {
        judge_key(JUDGE_CLAUDE_37), judge_key(JUDGE_NOVA),
    }

    by_judge = {x.judge_key: x for x in rows}
    self_graded = by_judge[judge_key(JUDGE_CLAUDE_37)]
    nova_graded = by_judge[judge_key(JUDGE_NOVA)]

    assert self_graded.observation_count == 1
    assert self_graded.drift_status == STATUS_SINGLE_OBSERVATION
    assert self_graded.drift is None
    assert self_graded.judge_models == list(JUDGE_CLAUDE_37)

    assert nova_graded.observation_count == 2
    assert [o.job_name for o in nova_graded.observations] == [
        "evaluation-job-fsi1-claude", "evaluation-job-llm-judge-claude37-590",
    ]
    assert nova_graded.drift is not None
    assert nova_graded.drift.judge_models == list(JUDGE_NOVA)
    # The within-judge arithmetic, on the wire. The pooled number was +0.0975.
    assert nova_graded.drift.quality_delta == pytest.approx(-0.0027)
    assert nova_graded.drift.quality_delta < 0


def test_a_judge_split_row_SAYS_it_was_split_and_names_the_other_judge(svc):
    """The split must not trade a fabricated drift for a fabricated "never re-evaluated".

    "Only one scored evaluation exists ... on this metric set" is true of the SERIES and
    false of the metric set, so each split row has to name where the other runs went.
    """
    r = svc().get_drift()
    rows = [x for x in r.rows if x.model_id == "anthropic.claude-3-7-sonnet-20250219-v1:0"]
    by_judge = {x.judge_key: x for x in rows}

    self_graded = by_judge[judge_key(JUDGE_CLAUDE_37)].drift_status_reason
    assert "ALSO evaluated under 1 other judge key" in self_graded
    assert judge_key(JUDGE_NOVA) in self_graded
    # Named jobs, not just a count: a reader must be able to go and look at them.
    assert "evaluation-job-fsi1-claude" in self_graded
    assert "evaluation-job-llm-judge-claude37-590" in self_graded
    assert "SEPARATE series" in self_graded

    # And the reverse direction, from the nova-pro row back to the self-graded one.
    nova_graded = by_judge[judge_key(JUDGE_NOVA)].drift_status_reason
    assert judge_key(JUDGE_CLAUDE_37) in nova_graded
    assert "evaluation-job-llm-judge-claude37" in nova_graded


def test_a_row_that_was_NOT_split_does_not_claim_it_was(svc):
    """Paired case. An unconditional cross-reference would be a false statement on the
    140 rows that have exactly one judge."""
    r = svc().get_drift()
    solo = [x for x in r.rows if x.model_id == "anthropic.claude-haiku-5-5"]
    assert len(solo) == 1
    assert solo[0].judge_key == judge_key(JUDGE_NOVA)
    assert "ALSO evaluated under" not in solo[0].drift_status_reason
    assert "one point is not a trend" in solo[0].drift_status_reason
    # It still names the judge that scored it, so the identity is never implicit.
    assert JUDGE_NOVA[0] in solo[0].drift_status_reason

    nova_rows = [x for x in r.rows if x.model_id == "amazon.nova-pro-v1:0"]
    assert len(nova_rows) == 2
    for row in nova_rows:
        assert "ALSO evaluated under" not in row.drift_status_reason
    # The 3-metric set really has no judge, and the row says so rather than going blank.
    off_scale = [x for x in nova_rows if x.metric_set_key == SET_3_METRIC_OFF_SCALE][0]
    assert off_scale.judge_key == JUDGE_NONE_KEY
    assert off_scale.judge_models == []
    assert off_scale.drift.judge_models == []


def test_every_row_publishes_its_series_identity_and_only_the_unevaluated_lack_one(svc):
    """A reader must be able to SEE that a series is judge-scoped, and which judge."""
    r = svc().get_drift()
    for row in r.rows:
        if row.drift_status == STATUS_NEVER_EVALUATED:
            # Null, exactly like metric_set_key: there is no series to identify.
            assert row.judge_key is None
            assert row.series_identity is None
            assert row.judge_models == []
            continue
        assert row.metric_set_key is not None
        assert row.judge_key is not None
        assert row.series_identity is not None
        # BOTH halves in the sentence, not just the metric set.
        assert row.metric_set_key in row.series_identity
        assert "scored by" in row.series_identity
        assert judge_label(row.judge_models) in row.series_identity

    identities = {x.series_identity for x in r.rows if x.series_identity}
    assert f"metric set {SET_12_METRIC}, scored by {JUDGE_CLAUDE_37[0]}" in identities
    assert f"metric set {SET_12_METRIC}, scored by {JUDGE_NOVA[0]}" in identities
    assert f"metric set {SET_3_METRIC_OFF_SCALE}, scored by {JUDGE_NONE_LABEL}" in identities


def test_the_response_totals_and_note_publish_the_judge_split(svc):
    r = svc().get_drift()
    assert r.totals.judge_split_groups == 1
    assert "1 (model, metric-set) group(s) were scored by MORE THAN ONE judge" in r.note
    assert "publish a judge change as model drift" in r.note
    assert "(model, metric-set, judge) series" in r.note


def test_the_note_says_so_when_NOTHING_was_split(svc):
    """Paired case for the note, and it must still assert the identity is judge-scoped --
    "no groups split" and "the judge is not in the key" look identical from outside."""
    lb = _live_shaped_leaderboard()
    single_judge = EvalLeaderboardResponse(
        entries=[e for e in lb.entries
                 if e.job_name.startswith("evaluation-job-llm-judge-novapro1")
                 or e.job_name.startswith("fsi-dataset-eval-novapro")],
        total_completed=2, scored=2, unscored=0, live=True, source="bedrock-eval-s3",
    )
    r = svc(leaderboard=single_judge).get_drift()
    assert r.totals.judge_split_groups == 0
    assert "every (model, metric-set) group was scored by a single judge" in r.note
    assert "the identity is judge-scoped regardless" in r.note
    # ...and the surviving series is still judge-identified.
    scored_rows = [x for x in r.rows if x.observation_count > 0]
    assert len(scored_rows) == 1
    assert scored_rows[0].judge_key == judge_key(JUDGE_NOVA)


def test_an_unscored_leaderboard_entry_still_carries_its_judge(svc):
    """`scored=False` and "no judge" are different states and must not share a value.

    The leaderboard sets the judge on its unscored arms too; an unscored entry never
    becomes an observation, so this is pinned at the leaderboard boundary.
    """
    lb = _live_shaped_leaderboard()
    unscored = [e for e in lb.entries if not e.scored]
    assert len(unscored) == 1
    assert unscored[0].judge_models == list(JUDGE_NOVA)
    assert unscored[0].judge_key == judge_key(JUDGE_NOVA)
