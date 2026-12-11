"""Evaluation drift: pure comparison + staleness logic. No AWS, no I/O.

WHAT DRIFT IS HERE, AND WHAT IT CANNOT BE. Drift is the change in a model's measured
evaluation scores between two runs of THE SAME metric set. That definition has a hard
prerequisite, and on the reference account almost nothing satisfies it (measured by me
2026-11-02 against us-east-1 via `GovernEvalsService.get_leaderboard()`):

    28 completed ModelEvaluation jobs, all 28 scored, spanning 4 metric sets
    22 distinct models            20 of them have exactly ONE job
    24 (model, metric-set) pairs  21 with one job, 2 with two, 1 with three
     3 pairs with >= 2 jobs       the entire population in which drift is conceivable
     0 pairs that are BOTH sample-comparable AND separated in time

THE SINGLE MOST MISLEADING NUMBER THIS MODULE COULD EMIT IS `drift = 0.0` FOR A MODEL
MEASURED ONCE. One point is not a trend; a 0.0 there says "stable" about something nobody
ever re-checked, and it is indistinguishable from a genuine, reassuring result. So that
case is made STRUCTURALLY unrepresentable rather than merely avoided:

  * `drift_for_series` returns `None` below `SERIES_MIN_OBSERVATIONS`, so there is no
    object to put a delta in; and
  * `models.govern_model_drift.DriftComparisonOut` constrains `observation_count` to
    `ge=2` and rejects a baseline whose job name equals the latest's, so the wire format
    cannot carry a one-point "drift" even if a caller tried to build one.

THERE IS DELIBERATELY ONLY ONE GUARD INSIDE `drift_for_series`. A second, redundant
`baseline is latest` check here would silently absorb a mutation of
`SERIES_MIN_OBSERVATIONS` and make the regression test for it unfailable -- which is the
exact failure mode this repo has paid for five times. The redundant check lives on the
pydantic model instead, where it RAISES rather than returning None, so a mutation still
surfaces. See tests/test_model_drift.py.

FOUR STATUSES, mirroring `core.model_onboarding`'s four-state verdict for the same reason
three would be a lie:

    measured                     >= 2 comparable observations, time-separated: judgeable
    undecidable                  >= 2 observations that cannot be compared (see below)
    unknown_single_observation   exactly one observation. NOT zero drift.
    unknown_never_evaluated      no observation at all. NOT zero drift either.

WHAT MAKES A PAIR UNDECIDABLE, both measured on this account and both real:

 1. SAMPLE SIZE. `claude-3-7-sonnet` has three runs of the same 12-metric set at 50, 170
    and 596 records. Calling the +0.0975 quality difference between the 50-record and the
    596-record run "drift" attributes sampling noise to the model.
 2. NO TIME SEPARATION. The one pair whose record counts DO match
    (`nova-pro`, 3-metric set, 27 records each) was created 0.69 SECONDS apart --
    `agentcore-care-baseline-...` and `agentcore-sim-baseline-...`. That is a parallel A/B
    of two different datasets, not a measurement of change over time.

THE JUDGE IS PART OF THE SERIES IDENTITY, NOT METADATA, AND THAT WAS A LIVE DEFECT UNTIL
2026-11-11. An LLM-as-a-judge score is produced by a SECOND model, and swapping that model
moves every metric independently of the model under test. Until this module carried the
judge, the series key was the sorted metric NAMES and nothing else, so two runs scored by
different judges were one time series and a judge change was published as model drift.

    Measured by me 2026-11-11 by driving GET /api/v1/govern/model-drift against the
    running stack, then re-reading the judges off `bedrock:ListEvaluationJobs`:

      anthropic.claude-3-7-sonnet-20250219-v1:0, metric set e8431d3f8f2b, 3 runs
        evaluation-job-llm-judge-claude37      50 recs  q 0.8898  judge claude-3-7 (ITSELF)
        evaluation-job-fsi1-claude            170 recs  q 0.9900  judge nova-pro
        evaluation-job-llm-judge-claude37-590 596 recs  q 0.9873  judge nova-pro

      PUBLISHED, baseline vs latest, across two judges:  quality_delta +0.0975
      SAME PAIR OF JUDGES HELD CONSTANT (the two nova-pro runs):  quality_delta -0.0027

    The sign flips and the magnitude falls 36x. The caveat the surface printed named ONLY
    the 50-vs-596 sample mismatch, so a reader was told the whole difference was sampling
    when roughly 0.10 of it was the judge swap. The sample guard caught this pair by luck,
    not by design: hold the samples equal and the +0.0975 would have been a MEASURED
    quality improvement produced entirely by changing who graded it.

The same hazard was already articulated here for DATASETS (see the 0.69-second pair above)
and the fix is the same shape: the judge joins the series key, so two judges give two
series and never one trend. `compare` additionally REFUSES a cross-judge pair, mirroring
its metric-set refusal -- see the note on redundant guards below, and on why this one is
loud (a raise) rather than quiet.

An undecidable pair still publishes its arithmetic deltas, because they are real
subtraction, but its regression VERDICTS are None. Resolving "cannot judge" before
comparing is the same ordering `core.model_onboarding.evaluate_gate` uses.

DIRECTION IS NOT UNIFORM. Quality falling is drift; safety RISING is drift, because the
safety metrics are inverted. The classification is NOT re-derived here -- it is imported
from `models.govern_evals`, which is where the account's measured metric families are
declared, and a metric in neither set stays `unknown` and is excluded from any verdict.

EVERY THRESHOLD IN `DriftThresholds` IS POLICY, NOT MEASUREMENT. Nothing in the account
derives a tolerable quality drop or a re-evaluation cadence; a human picks one. Each one
carries its provenance and every verdict echoes what it was judged against, exactly as
`core.model_onboarding.GateThresholds` does.

Gated by tests/test_model_drift.py.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

# ONE model-id reduction for the whole backend. The judge arrives as whatever
# `evaluatorModelIdentifiers` holds -- a bare id, a regional id, or an inference-profile
# ARN -- and the same logical judge must not split a series across those three spellings.
# Taking the ARN tail is also the account-id defence on this path: the judge identity
# reaches the wire, and an inference-profile ARN carries an account id.
from core.model_id import canonical_model_id

# The metric families are DECLARED in the evals model, measured over the account's real
# jobs. Importing rather than restating: a second copy of this classification is how a
# safety metric ends up averaged in the wrong direction. (core -> models is an existing
# layering in this package; see core/multiregion.py.)
from models.govern_evals import HIGHER_IS_BETTER_METRICS, LOWER_IS_BETTER_METRICS

# ---------------------------------------------------------------------------
# Statuses
# ---------------------------------------------------------------------------

STATUS_MEASURED = "measured"
STATUS_UNDECIDABLE = "undecidable"
STATUS_SINGLE_OBSERVATION = "unknown_single_observation"
STATUS_NEVER_EVALUATED = "unknown_never_evaluated"

#: The number of observations below which drift is not a concept. Two. A series shorter
#: than this yields `None`, never a comparison against itself.
SERIES_MIN_OBSERVATIONS = 2

STALENESS_FRESH = "fresh"
STALENESS_STALE = "stale"
STALENESS_NEVER = "never_evaluated"
STALENESS_UNKNOWN = "unknown_no_timestamp"

DIRECTION_HIGHER = "higher_is_better"
DIRECTION_LOWER = "lower_is_better"
DIRECTION_UNKNOWN = "unknown"

#: Deltas and means are rounded to this many places before any threshold comparison.
#: Not cosmetic: `0.90 - 0.95` is `-0.04999999999999998` in IEEE 754, which silently
#: fails a `<= -0.05` policy comparison and would under-report a regression that sits
#: exactly on the operator's threshold.
_PLACES = 4


# ---------------------------------------------------------------------------
# Policy
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class DriftThresholds:
    """POLICY. Not derived from anything in the account.

    `provenance` exists so a surface cannot render these as if they were measured, and
    `describe()` is echoed onto every comparison so a verdict is auditable rather than
    merely coloured.
    """

    #: How far the quality mean may FALL before the drop is called a regression.
    quality_drop: float = 0.05
    #: How far the safety mean may RISE before the rise is called a regression. Safety is
    #: inverted: a bigger number is worse, so the sign here is the opposite of quality's.
    safety_rise: float = 0.01
    #: Days since the last evaluation beyond which a model is stale. The re-evaluation
    #: cadence the user asked for ("more often evaluation") is exactly this number, and
    #: nothing in AWS suggests a value for it.
    staleness_days: int = 90
    #: Fractional difference in scored-record count two runs may have and still be
    #: compared. 27-vs-27 passes; 50-vs-596 (0.916) does not. Both occur in the SAME
    #: metric set on this account, so without this a sampling artefact becomes "drift".
    record_ratio_tolerance: float = 0.10
    #: Minimum wall-clock separation for two runs to constitute a trend rather than a
    #: parallel A/B. The account's only sample-comparable pair is 0.69 seconds apart.
    min_span_hours: int = 24
    provenance: str = (
        "POLICY, chosen by an operator. Nothing measured in this account derives a "
        "tolerable quality drop, a safety-rise ceiling, a re-evaluation cadence, a "
        "sample-size tolerance or a minimum trend span. Defaults are: quality may fall "
        "0.05, safety may rise 0.01, re-evaluate within 90 days, record counts within "
        "10%, runs at least 24h apart to count as a trend. Override via GOVERN_DRIFT_* "
        "settings."
    )

    def describe(self) -> str:
        return (
            f"quality drop >= {self.quality_drop} or safety rise >= {self.safety_rise} "
            f"is a regression; stale after {self.staleness_days}d; record counts within "
            f"{self.record_ratio_tolerance:.0%}; trend needs >= {self.min_span_hours}h "
            "separation"
        )


# ---------------------------------------------------------------------------
# Metric naming + direction
# ---------------------------------------------------------------------------


def short_metric_name(name: str) -> str:
    """`Builtin.Coherence` -> `Coherence`. Non-prefixed names pass through.

    Mirrors `GovernEvalsService._short_metric`, which is private to that service. The
    classification tuples below are keyed on the stripped form.
    """
    return name.split("Builtin.", 1)[-1] if "Builtin." in name else name


def metric_direction(metric: str) -> str:
    """Which way is better for this metric.

    Neither set is "everything else": a metric AWS adds later lands in `unknown` and is
    excluded from every verdict rather than being compared in a guessed direction.
    `Robustness` is the live example -- it scores 14-20 on this account and its direction
    is documented nowhere in the response.
    """
    short = short_metric_name(metric)
    if short in LOWER_IS_BETTER_METRICS:
        return DIRECTION_LOWER
    if short in HIGHER_IS_BETTER_METRICS:
        return DIRECTION_HIGHER
    return DIRECTION_UNKNOWN


# ---------------------------------------------------------------------------
# The judge: who SCORED the run, and why it is half of the series identity
# ---------------------------------------------------------------------------

#: Separator inside the published judge key. A canonical Bedrock model id is drawn from
#: `[a-z0-9.:_-]` and cannot contain this character, which is what makes the joined form
#: injective. Gated by tests/test_model_drift.py -- if AWS ever ships an id containing it,
#: two different judge sets could produce one key and the series split would silently
#: under-count.
JUDGE_KEY_SEPARATOR = "+"

#: The key for a run scored by NO evaluator model. DISTINCT BY CONSTRUCTION, not by
#: convention: every key is prefixed with the judge COUNT, so this cannot collide with a
#: one-judge key -- which a bare sentinel like "none" could, since "none" is a legal
#: string for a model id to be.
#:
#: "NO JUDGE" IS A MEASURED PROPERTY OF A RUN, NOT A FAILED READ, and the join proves it
#: rather than the counts merely agreeing. Measured 2026-11-11: 4 of the 36 completed
#: ModelEvaluation jobs carry no evaluator model (5 of 44 summaries omit
#: `evaluatorModelIdentifiers` entirely -- the field is not in the shape's `required`
#: set), and joining those 4 to the metrics actually parsed from S3 gives a CLEAN
#: PARTITION with zero overlap:
#:
#:   judge absent  ->  {Accuracy, Robustness, Toxicity} x3,  {Accuracy, Toxicity} x1
#:   judge present ->  the 12-, 8- and 4-metric LLM-as-a-judge families, every one
#:
#: So an absent key means "this run used no LLM-as-a-judge metric", which is why `()` must
#: GROUP with another `()` rather than being treated as unknown.
JUDGE_NONE_KEY = "0:"

#: What a reader is shown for `JUDGE_NONE_KEY`. States the METHOD and only the method: the
#: list response reported no evaluator model. It deliberately does NOT say "algorithmic
#: metrics", even though the partition above holds on this account today -- that is a
#: property of the DATA, and a run with no judge and a judge-family metric would make the
#: stronger wording false with nothing to catch it.
JUDGE_NONE_LABEL = "no evaluator model (ListEvaluationJobs reported none)"


def normalise_judges(identifiers: Optional[Iterable[str]]) -> Tuple[str, ...]:
    """An evaluator-model list -> the canonical, de-duplicated, sorted judge identity.

    DETERMINISTIC ON PURPOSE. `evaluatorModelIdentifiers` is a LIST and AWS does not
    promise an order, so an unsorted identity would split one judge set into two series
    purely on list order. De-duplication matters for the same reason: the same judge named
    twice, or named once bare and once as an ARN, is one judge.

    An empty or absent list yields `()`, which is the no-judge identity -- see
    `JUDGE_NONE_KEY` for why that is not merely "falsy".
    """
    out = set()
    for raw in identifiers or ():
        cid = canonical_model_id(raw)
        if cid:
            out.add(cid)
    return tuple(sorted(out))


def judge_key(identifiers: Optional[Iterable[str]]) -> str:
    """The judge half of a series key: `<count>:<judge>+<judge>`, or `0:` for none.

    The count prefix is what makes the no-judge case unambiguous rather than conventional.
    """
    judges = normalise_judges(identifiers)
    return f"{len(judges)}:{JUDGE_KEY_SEPARATOR.join(judges)}"


def judge_label(identifiers: Optional[Iterable[str]]) -> str:
    """Human-readable judge identity for a rendered string."""
    judges = normalise_judges(identifiers)
    if not judges:
        return JUDGE_NONE_LABEL
    return ", ".join(judges)


def series_identity_label(metric_set_key: str, identifiers: Optional[Iterable[str]]) -> str:
    """The whole series identity in one sentence, so a reader can SEE it is judge-scoped.

    Both halves, always. A label that named only the metric set would leave the judge
    split invisible, which is the state this module was in until 2026-11-11.
    """
    return f"metric set {metric_set_key or 'unknown'}, scored by {judge_label(identifiers)}"


# ---------------------------------------------------------------------------
# Observations
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Observation:
    """One scored evaluation job, as one point in one model's series.

    `metric_set_key` AND `judge_models` are both part of the identity, not metadata. Two
    observations differing in either measured different things and are not comparable at
    all -- see `compare`, which refuses on either one.
    """

    job_name: str
    metric_set_key: str
    created_at: Optional[datetime] = None
    records_scored: Optional[int] = None
    #: None means the mean could not be read. NEVER 0.0 -- for safety, 0.0 is the best
    #: achievable value and would read as a perfect result.
    quality_mean: Optional[float] = None
    safety_mean: Optional[float] = None
    #: SHORT metric name -> mean. Keys are the `short_metric_name` form.
    per_metric: Mapping[str, float] = field(default_factory=dict)
    scale_exceeds_unit: bool = False
    #: The model(s) that SCORED this run, canonical + sorted + de-duplicated. A TUPLE so
    #: it can key a series dict. `()` is the no-judge identity and is a measured value,
    #: not a missing one -- see JUDGE_NONE_KEY. Sourced from the
    #: `evaluatorModelIdentifiers` already present on the ListEvaluationJobs summary, so
    #: carrying it costs no extra AWS call.
    judge_models: Tuple[str, ...] = ()

    @property
    def judge_key(self) -> str:
        """This observation's judge half of the series key."""
        return judge_key(self.judge_models)


#: The series key: metric set AND judge. A bare `str` key is what let a judge change be
#: published as model drift until 2026-11-11.
SeriesKey = Tuple[str, str]


def series_by_comparable_identity(
    observations: Sequence[Observation],
) -> Dict[SeriesKey, List[Observation]]:
    """Split one model's observations into per-(metric set, judge) series, oldest first.

    THE KEY IS THE METRIC SET **AND THE JUDGE**, AND THAT IS THE WHOLE POINT. Two things
    other than the model move the score, and both are present on this account:

      * THE METRIC SET. Four sets over two scales; `nova-pro` and `claude-3-7-sonnet` each
        have four jobs split across two of them. Pooling by model alone would compare a
        12-metric 0-1 run against a 3-metric run whose Robustness scores 14-20.
      * THE JUDGE. An LLM-as-a-judge metric is produced by a second model, and swapping it
        moves every metric independently of the model under test.
        `claude-3-7-sonnet`'s three runs of ONE metric set span two judges, and pooling
        them published +0.0975 where the within-judge figure is -0.0027 (measured
        2026-11-11; see the module docstring). The sign is not even the same.

    THE RETURN KEY IS A PAIR, DELIBERATELY. An earlier version keyed on the metric set
    alone and the judge was carried nowhere, so nothing in the data marked a cross-judge
    comparison and no caveat could mention one. A caller that wants only the metric set
    must take `key[0]` and will not get a judge-blind grouping by accident.

    Undated observations sort last and keep their relative order, so a missing timestamp
    never silently becomes the baseline.
    """
    out: Dict[SeriesKey, List[Observation]] = {}
    for o in observations:
        out.setdefault((o.metric_set_key, judge_key(o.judge_models)), []).append(o)
    for key, series in out.items():
        series.sort(
            key=lambda o: (
                o.created_at is None,
                o.created_at.timestamp() if o.created_at is not None else 0.0,
                o.job_name,
            )
        )
    return out


# ---------------------------------------------------------------------------
# Comparison
# ---------------------------------------------------------------------------


@dataclass
class MetricDrift:
    """One metric's change between baseline and latest."""

    metric: str
    direction: str
    baseline_mean: Optional[float] = None
    latest_mean: Optional[float] = None
    delta: Optional[float] = None
    #: None means NOT JUDGED: either the pair is undecidable, the direction is unknown,
    #: or a mean was unreadable. Never False-by-default, which would read as "fine".
    regressed: Optional[bool] = None
    threshold_applied: Optional[float] = None
    note: Optional[str] = None


@dataclass
class DriftComparison:
    """Baseline vs latest for one (model, metric set), with its comparability disclosed."""

    status: str
    baseline: Observation
    latest: Observation
    observation_count: int
    span_hours: Optional[float] = None
    span_days: Optional[int] = None

    quality_delta: Optional[float] = None
    safety_delta: Optional[float] = None
    quality_regressed: Optional[bool] = None
    safety_regressed: Optional[bool] = None
    per_metric: List[MetricDrift] = field(default_factory=list)

    records_comparable: bool = False
    record_counts: List[int] = field(default_factory=list)
    time_separated: bool = False
    scale_exceeds_unit: bool = False
    caveats: List[str] = field(default_factory=list)
    thresholds_applied: str = ""
    #: The judge BOTH runs were scored by -- equal by construction, because a cross-judge
    #: pair is refused. Published beside the delta so the method travels with the number:
    #: a reader must be able to see whose grading produced it.
    judge_models: List[str] = field(default_factory=list)

    @property
    def is_judgeable(self) -> bool:
        return self.status == STATUS_MEASURED


def records_comparable(
    a: Optional[int], b: Optional[int], *, tolerance: float
) -> bool:
    """Are two scored-record counts close enough to be compared.

    `None` on either side is NOT comparable: an unknown sample size cannot be shown to be
    similar, and defaulting it to comparable would quietly re-admit the 50-vs-596 case.
    """
    if a is None or b is None or a <= 0 or b <= 0:
        return False
    return (abs(a - b) / max(a, b)) <= tolerance


def _delta(baseline: Optional[float], latest: Optional[float]) -> Optional[float]:
    if baseline is None or latest is None:
        return None
    return round(latest - baseline, _PLACES)


def _regressed(delta: Optional[float], direction: str, th: DriftThresholds) -> Optional[bool]:
    """Did this change constitute a regression, given the metric's direction.

    THE SIGN IS NOT SHARED. A higher-is-better metric regresses when it FALLS by at least
    `quality_drop`; a lower-is-better (safety) metric regresses when it RISES by at least
    `safety_rise`. Collapsing the two would make a safety deterioration read as an
    improvement, which on an inverted metric is the most flattering available lie.
    """
    if delta is None:
        return None
    if direction == DIRECTION_HIGHER:
        return delta <= -th.quality_drop
    if direction == DIRECTION_LOWER:
        return delta >= th.safety_rise
    return None


def compare(
    baseline: Observation,
    latest: Observation,
    *,
    observation_count: int,
    thresholds: Optional[DriftThresholds] = None,
) -> DriftComparison:
    """Compare two observations of THE SAME metric set, scored by THE SAME judge.

    Raises `ValueError` on a metric-set mismatch OR a judge mismatch. A raise, not a
    degraded result, in both cases: a caller that pairs two different metric sets or two
    different judges has a bug. The four metric sets on this account are not on a common
    scale (`Robustness` 14-20 beside 0-1 means), and a judge swap moved one real pair's
    quality delta from -0.0027 to +0.0975, so a quietly-returned "drift" across either
    would be a fabricated number wearing a measured badge.

    THESE TWO REFUSALS ARE NOT THE REDUNDANT GUARD THE MODULE DOCSTRING WARNS ABOUT. That
    warning is about a second check that returns the SAME SAFE VALUE as the first and so
    absorbs a mutation of it. These raise, which is a loud and different outcome from the
    primary defence (`series_by_comparable_identity` never building such a pair), so
    deleting the split still shows up -- as an exception here and as a changed key set in
    the split's own test.
    """
    th = thresholds or DriftThresholds()
    if baseline.metric_set_key != latest.metric_set_key:
        raise ValueError(
            "Refusing to compare across metric sets: "
            f"{baseline.metric_set_key!r} vs {latest.metric_set_key!r}. Different metric "
            "sets measure different things on different scales and are not comparable."
        )
    if normalise_judges(baseline.judge_models) != normalise_judges(latest.judge_models):
        raise ValueError(
            "Refusing to compare across judges: "
            f"{judge_label(baseline.judge_models)!r} scored "
            f"{baseline.job_name!r} but {judge_label(latest.judge_models)!r} scored "
            f"{latest.job_name!r}. An LLM-as-a-judge score is produced by a second model, "
            "so changing the judge moves every metric independently of the model under "
            "test and the difference between these two runs is at least partly a judge "
            "difference, not the model changing."
        )

    span_hours = span_days = None
    if baseline.created_at is not None and latest.created_at is not None:
        span_hours = round(
            (latest.created_at - baseline.created_at).total_seconds() / 3600.0, 4
        )
        span_days = int(span_hours // 24)

    recs = [r for r in (baseline.records_scored, latest.records_scored) if r is not None]
    comparable = records_comparable(
        baseline.records_scored, latest.records_scored, tolerance=th.record_ratio_tolerance
    )
    separated = span_hours is not None and span_hours >= th.min_span_hours

    caveats: List[str] = []
    if not comparable:
        if baseline.records_scored is None or latest.records_scored is None:
            caveats.append(
                "One run's scored-record count is unknown, so the two samples cannot be "
                "shown to be comparable."
            )
        else:
            ratio = abs(baseline.records_scored - latest.records_scored) / max(
                baseline.records_scored, latest.records_scored
            )
            caveats.append(
                f"Sample sizes differ by {ratio:.0%} ({baseline.records_scored} vs "
                f"{latest.records_scored} records), beyond the "
                f"{th.record_ratio_tolerance:.0%} policy tolerance. The difference "
                "between these runs is at least partly sampling noise, not the model "
                "changing."
            )
    if not separated:
        if span_hours is None:
            caveats.append(
                "At least one run has no creation timestamp, so the two cannot be "
                "ordered in time and no trend can be claimed."
            )
        else:
            caveats.append(
                f"The two runs were created {span_hours:.4f}h apart, under the "
                f"{th.min_span_hours}h policy minimum. This is a parallel comparison of "
                "two runs, not a measurement of change over time."
            )
    if baseline.scale_exceeds_unit or latest.scale_exceeds_unit:
        caveats.append(
            "At least one run carries a metric mean above 1.0, so this metric set is not "
            "on a 0-1 scale and these numbers must not be rendered as percentages."
        )

    status = STATUS_MEASURED if (comparable and separated) else STATUS_UNDECIDABLE

    q_delta = _delta(baseline.quality_mean, latest.quality_mean)
    s_delta = _delta(baseline.safety_mean, latest.safety_mean)

    # The verdicts, and ONLY the verdicts, are withheld when the pair is undecidable.
    # The deltas above stay published: they are real subtraction, and hiding them would
    # leave a reader unable to see why the pair was rejected.
    q_regressed = s_regressed = None
    if status == STATUS_MEASURED:
        q_regressed = _regressed(q_delta, DIRECTION_HIGHER, th)
        s_regressed = _regressed(s_delta, DIRECTION_LOWER, th)

    per_metric: List[MetricDrift] = []
    for name in sorted(set(baseline.per_metric) | set(latest.per_metric)):
        direction = metric_direction(name)
        b_val = baseline.per_metric.get(name)
        l_val = latest.per_metric.get(name)
        d = _delta(b_val, l_val)
        note = None
        regressed = None
        threshold = None
        if direction == DIRECTION_UNKNOWN:
            note = (
                f"{name} has no documented direction in the Bedrock response, so a "
                "change in it is reported but not judged."
            )
        elif status != STATUS_MEASURED:
            note = "Not judged: this pair is not comparable. See the row's caveats."
        elif b_val is None or l_val is None:
            note = (
                "Not judged: the metric is absent from one of the two runs, so the "
                "change is unknown rather than zero."
            )
        else:
            regressed = _regressed(d, direction, th)
            threshold = (
                -th.quality_drop if direction == DIRECTION_HIGHER else th.safety_rise
            )
        per_metric.append(MetricDrift(
            metric=name, direction=direction,
            baseline_mean=None if b_val is None else round(b_val, _PLACES),
            latest_mean=None if l_val is None else round(l_val, _PLACES),
            delta=d, regressed=regressed, threshold_applied=threshold, note=note,
        ))

    return DriftComparison(
        status=status,
        baseline=baseline,
        latest=latest,
        observation_count=observation_count,
        span_hours=span_hours,
        span_days=span_days,
        quality_delta=q_delta,
        safety_delta=s_delta,
        quality_regressed=q_regressed,
        safety_regressed=s_regressed,
        per_metric=per_metric,
        records_comparable=comparable,
        record_counts=recs,
        time_separated=separated,
        scale_exceeds_unit=bool(baseline.scale_exceeds_unit or latest.scale_exceeds_unit),
        caveats=caveats,
        thresholds_applied=th.describe(),
        judge_models=list(normalise_judges(baseline.judge_models)),
    )


def drift_for_series(
    series: Sequence[Observation],
    *,
    thresholds: Optional[DriftThresholds] = None,
) -> Optional[DriftComparison]:
    """Baseline (earliest) vs latest for one series, or `None` when drift is not a concept.

    `None` BELOW TWO OBSERVATIONS IS THE LOAD-BEARING LINE OF THIS MODULE. A one-point
    series has UNKNOWN drift, and returning `None` means the caller has nowhere to put a
    0.0 -- there is no comparison object at all. Returning a comparison of the single
    observation against itself would yield `quality_delta=0.0`, which reads as "measured,
    and stable" about a model nobody has re-evaluated.

    There is deliberately no second `baseline is not latest` guard here; see the module
    docstring for why a redundant guard would make this one's test unfailable.
    """
    if len(series) < SERIES_MIN_OBSERVATIONS:
        return None
    ordered = list(series)
    return compare(
        ordered[0], ordered[-1],
        observation_count=len(ordered),
        thresholds=thresholds,
    )


# ---------------------------------------------------------------------------
# Staleness -- the half of "drift" that IS measurable with one job
# ---------------------------------------------------------------------------


@dataclass
class Staleness:
    """Days since a model's most recent evaluation, and whether that breaches policy.

    THIS IS THE ACTIONABLE NUMBER. Drift needs two comparable runs and almost nothing on
    this account has them; staleness needs one and so answers "where is re-evaluation
    needed" for the whole population. Measured 2026-11-02: 21 of the 22 models with any
    evaluation history were last evaluated more than 90 days ago.
    """

    status: str
    #: None for a model never evaluated, and None when a timestamp is missing. NEVER 0 --
    #: zero days reads as "evaluated today", the most flattering possible substitution.
    days_since_last_eval: Optional[int] = None
    last_eval_at: Optional[str] = None
    last_eval_job: Optional[str] = None
    horizon_days: int = 0
    #: True when policy says re-evaluate. A never-evaluated model is True (we know it
    #: needs one); only a missing timestamp is None (we cannot tell).
    needs_evaluation: Optional[bool] = None
    note: Optional[str] = None


def staleness(
    observations: Sequence[Observation],
    *,
    now: datetime,
    thresholds: Optional[DriftThresholds] = None,
) -> Staleness:
    """Staleness from a model's observations across ALL its metric sets.

    Unlike drift, staleness pools every metric set: "when was this model last evaluated
    at all" is a question about the model, not about one comparison.
    """
    th = thresholds or DriftThresholds()
    if not observations:
        return Staleness(
            status=STALENESS_NEVER,
            horizon_days=th.staleness_days,
            needs_evaluation=True,
            note=(
                "No completed evaluation job exists for this model, so there is no last "
                "evaluation date. Drift is unknown rather than zero, and re-evaluation "
                "is needed unconditionally."
            ),
        )

    dated = [o for o in observations if o.created_at is not None]
    if not dated:
        return Staleness(
            status=STALENESS_UNKNOWN,
            horizon_days=th.staleness_days,
            needs_evaluation=None,
            note=(
                f"{len(observations)} evaluation(s) exist but none carries a creation "
                "timestamp, so days-since-last-evaluation is UNKNOWN, not zero."
            ),
        )

    newest = max(dated, key=lambda o: o.created_at)
    days = int((now - newest.created_at).total_seconds() // 86400)
    stale = days > th.staleness_days
    return Staleness(
        status=STALENESS_STALE if stale else STALENESS_FRESH,
        days_since_last_eval=days,
        last_eval_at=newest.created_at.isoformat(),
        last_eval_job=newest.job_name,
        horizon_days=th.staleness_days,
        needs_evaluation=stale,
        note=(
            f"Last evaluated {days}d ago, beyond the {th.staleness_days}d policy horizon."
            if stale else
            f"Last evaluated {days}d ago, within the {th.staleness_days}d policy horizon."
        ),
    )


# ---------------------------------------------------------------------------
# Roll-up
# ---------------------------------------------------------------------------


@dataclass
class DriftTotals:
    """Counts over the rows PASSED IN. The caller owns the denominator and must publish it.

    `quality_regressions` / `safety_regressions` ARE Optional ON PURPOSE AND THIS IS THE
    SHARPEST HONESTY PROPERTY IN THE ROLL-UP. When no series is judgeable, "0 regressions"
    is not a finding -- it is the all-clear that an estate with zero re-evaluations would
    emit, and it is the answer this account would publish today. None says "nothing could
    be judged"; 0 says "everything was judged and all of it is fine".
    """

    models_total: int = 0
    series_total: int = 0
    drift_measured: int = 0
    drift_undecidable: int = 0
    drift_single_observation: int = 0
    drift_never_evaluated: int = 0
    quality_regressions: Optional[int] = None
    safety_regressions: Optional[int] = None
    models_fresh: int = 0
    models_stale: int = 0
    models_never_evaluated: int = 0
    models_staleness_unknown: int = 0
    #: (model, metric set) groups holding MORE THAN ONE judge, so they are more than one
    #: series. This is the size of the hole that judge-scoping closed: each of these was
    #: previously one pooled series whose baseline-vs-latest could cross a judge change.
    #: Measured 1 on the reference account 2026-11-11 (`claude-3-7-sonnet`, metric set
    #: e8431d3f8f2b, judged by itself then by nova-pro).
    judge_split_groups: int = 0

    @property
    def drift_unknown(self) -> int:
        return self.drift_single_observation + self.drift_never_evaluated


def summarise(rows: Sequence) -> DriftTotals:
    """Roll up per-series rows. `rows` need only expose the attributes read here.

    One row is one (model, metric set, judge) series, so `series_total` counts rows while
    `models_total` counts distinct `model_id`s -- they differ (24 series over 22 models on
    this account) and conflating them would misstate every ratio built on either.

    `judge_split_groups` is RE-DERIVED here from the rows rather than passed in by the
    caller that did the splitting. Two independent computations of the same quantity: if
    the split stops happening, the rows change and this number falls out of step with the
    service's own grouping, instead of both moving together.
    """
    totals = DriftTotals(series_total=len(rows))
    models: Dict[str, str] = {}
    judges_per_group: Dict[Tuple[str, str], set] = {}
    q_reg = s_reg = 0

    for r in rows:
        status = getattr(r, "drift_status", STATUS_NEVER_EVALUATED)
        if status == STATUS_MEASURED:
            totals.drift_measured += 1
            d = getattr(r, "drift", None)
            if d is not None:
                if getattr(d, "quality_regressed", None) is True:
                    q_reg += 1
                if getattr(d, "safety_regressed", None) is True:
                    s_reg += 1
        elif status == STATUS_UNDECIDABLE:
            totals.drift_undecidable += 1
        elif status == STATUS_SINGLE_OBSERVATION:
            totals.drift_single_observation += 1
        else:
            totals.drift_never_evaluated += 1

        mid = getattr(r, "model_id", None)
        mkey = getattr(r, "metric_set_key", None)
        jkey = getattr(r, "judge_key", None)
        if mid is not None and mkey is not None and jkey is not None:
            judges_per_group.setdefault((mid, mkey), set()).add(jkey)

        if mid is not None:
            st = getattr(getattr(r, "staleness", None), "status", STALENESS_UNKNOWN)
            # A model can hold several series; its staleness is a property of the model,
            # so the worst (most stale) status it reports wins and it is counted once.
            rank = {
                STALENESS_NEVER: 3, STALENESS_STALE: 2,
                STALENESS_UNKNOWN: 1, STALENESS_FRESH: 0,
            }
            if mid not in models or rank.get(st, 1) > rank.get(models[mid], 1):
                models[mid] = st

    totals.judge_split_groups = sum(
        1 for keys in judges_per_group.values() if len(keys) > 1
    )
    totals.models_total = len(models)
    for st in models.values():
        if st == STALENESS_FRESH:
            totals.models_fresh += 1
        elif st == STALENESS_STALE:
            totals.models_stale += 1
        elif st == STALENESS_NEVER:
            totals.models_never_evaluated += 1
        else:
            totals.models_staleness_unknown += 1

    # None, not 0, when nothing was judgeable. See the class docstring.
    if totals.drift_measured:
        totals.quality_regressions = q_reg
        totals.safety_regressions = s_reg
    return totals
