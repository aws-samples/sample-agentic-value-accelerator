/**
 * Pure derivations for the model drift + staleness surface.
 *
 * Extracted from the component so the honesty rules are VALUE-assertable. `tsc` cannot
 * tell a null from a zero: `delta ?? 0`, `days || '—'` and `if (days)` are all perfectly
 * typed and every one of them destroys the distinction this surface exists to make. Only
 * a value assertion stops them, so each rule below has a test that pins the string the
 * right code produces ALONGSIDE the one the wrong code would.
 *
 * THE TWO RULES, IN ORDER OF HOW BADLY THEY FAIL.
 *
 * 1. A MODEL WITH ONE EVALUATION HAS UNKNOWN DRIFT, NEVER ZERO DRIFT. Measured on the
 *    reference account 2026-11-02 via `GET /api/v1/govern/model-drift`: 139
 *    (model, metric-set) series over 134 models, and `drift_measured` is **0** — 27
 *    series hold exactly ONE observation, 3 hold two or more that cannot be compared,
 *    and 109 models have never been evaluated at all. So `row.drift` is null on 136 of
 *    139 rows. A 0.0 rendered there says "stable" about something nobody re-checked, it
 *    is indistinguishable from a genuine reassuring result, and on an inverted metric it
 *    is the most flattering available lie. `driftDisplay` therefore has NO numeric
 *    fallback, and it refuses to publish deltas unless the row crosses
 *    `MIN_OBSERVATIONS_FOR_DRIFT` — it does not simply trust that `drift` is absent.
 *
 * 2. `days_since_last_eval === 0` IS A REAL MEASUREMENT AND IT IS NOT FALSY. It means
 *    EVALUATED TODAY, and it is live on this account right now: 10 rows (6 models) carry
 *    0 from the `ava-probe-*` jobs run 2026-11-02. `days || 'not measured'` blanks all
 *    six, and `days ?? 0` turns the 109 never-evaluated models into "evaluated today",
 *    which is the same lie as rule 1 wearing different clothes. Only `=== null` /
 *    `=== undefined` checks appear below.
 *
 * STALENESS IS THE ACTIONABLE HALF and on this account it is the only half with data:
 * drift needs two comparable runs, staleness needs one. 19 of the 25 models with any
 * evaluation history are past the 90-day policy horizon.
 *
 * EVERY THRESHOLD IS POLICY, NOT MEASUREMENT. Nothing in AWS derives a tolerable quality
 * drop or a re-evaluation cadence; an operator chose 0.05 / 0.01 / 90d / 10% / 24h.
 * `thresholds.provenance` must be rendered, never paraphrased.
 *
 * Gated by src/tests/test_model_drift_derive.test.ts.
 * Backend half: backend/src/core/model_drift.py + backend/tests/test_model_drift.py.
 */

import type {
  AwsDriftComparison,
  AwsDriftThresholds,
  AwsDriftTotals,
  AwsModelDriftResponse,
  AwsModelDriftRow,
  AwsStaleness,
  MetricDirection,
} from '../../../api/client';

// ---------------------------------------------------------------------------
// Vocabulary. These strings are the honesty contract and the tests pin them.
// ---------------------------------------------------------------------------

/** Rendered where a number could not be read. Never "0". */
export const NOT_MEASURED = 'not measured';
/** Rendered for a series with fewer than two observations. Never "0.0000". */
export const NO_BASELINE = 'No baseline yet';
/** Rendered for a model that has never been evaluated at all. */
export const NEVER_EVALUATED = 'never evaluated';
/** Rendered for a roll-up where nothing was judgeable. Never "0". */
export const NOTHING_JUDGEABLE = 'nothing judgeable';
/** Rendered for `days_since_last_eval === 0`. A real measurement, not a blank. */
export const EVALUATED_TODAY = 'today';

/**
 * Mirrors `SERIES_MIN_OBSERVATIONS` in backend/src/core/model_drift.py.
 *
 * Restated here ON PURPOSE as the frontend's OWN guard, not as a redundant copy of the
 * backend's. The backend's guard protects the wire; this one protects the pixels, and the
 * two are mutated and tested independently. A surface that merely trusted `drift == null`
 * would publish a delta the instant any caller handed it a hand-built row.
 */
export const MIN_OBSERVATIONS_FOR_DRIFT = 2;

/** Four visually distinct states. Collapsing any two of them is the defect. */
export type DriftKind = 'measured' | 'undecidable' | 'no_baseline' | 'never_evaluated';

export const DRIFT_KIND_LABEL: Record<DriftKind, string> = {
  measured: 'Drift measured',
  undecidable: 'Cannot compare',
  no_baseline: NO_BASELINE,
  never_evaluated: 'Never evaluated',
};

/**
 * Colour per drift kind.
 *
 * The two unknowns are NEUTRAL/AMBER, never green and never red. Green would say
 * "stable", which is the exact lie; red would say "this model is bad", which is also
 * false — nobody has measured it. Only a measured comparison earns a verdict colour, and
 * `measured` here is deliberately neutral too: being judgeable is not itself good news.
 */
export const DRIFT_KIND_CLASS: Record<DriftKind, string> = {
  measured: 'bg-blue-50 text-blue-700 border-blue-200/70',
  undecidable: 'bg-slate-100 text-slate-600 border-slate-200/70',
  no_baseline: 'bg-amber-50 text-amber-700 border-amber-200/70',
  never_evaluated: 'bg-slate-50 text-slate-500 border-slate-200/60',
};

export type StalenessKind = 'fresh' | 'stale' | 'never_evaluated' | 'unknown_no_timestamp';

export const STALENESS_LABEL: Record<StalenessKind, string> = {
  fresh: 'Within horizon',
  stale: 'Past horizon',
  never_evaluated: 'Never evaluated',
  unknown_no_timestamp: 'Date unknown',
};

export const STALENESS_CLASS: Record<StalenessKind, string> = {
  fresh: 'bg-emerald-50 text-emerald-700 border-emerald-200/70',
  stale: 'bg-rose-50 text-rose-700 border-rose-200/70',
  never_evaluated: 'bg-amber-50 text-amber-800 border-amber-300/70',
  unknown_no_timestamp: 'bg-slate-100 text-slate-600 border-slate-200/70',
};

// ---------------------------------------------------------------------------
// Row identity
// ---------------------------------------------------------------------------

/**
 * React key / identity for one row. THE METRIC SET AND THE JUDGE ARE BOTH PART OF IT.
 *
 * `amazon.nova-pro-v1:0` legitimately appears THREE times in the live payload (two metric
 * sets, one of them twice over different series) and `anthropic.claude-haiku-5-5` twice.
 * Keying on `model_id` alone collapses them, and React silently renders one row where
 * there are three — a duplicate-key bug that looks like missing data, not like an error.
 *
 * THE JUDGE WAS ADDED 2026-11-11 AND IT IS NOT DECORATIVE. The backend split the drift
 * series on (metric set, judge) that day, because an LLM-as-a-judge score is produced by
 * a second model and swapping it moves every metric independently of the model under
 * test. `anthropic.claude-3-7-sonnet-20250219-v1:0` consequently has TWO live rows with
 * THE SAME `metric_set_key` (e8431d3f8f2b), differing only in `judge_key` — so without
 * the judge here this function reproduces the exact duplicate-key bug the paragraph above
 * exists to prevent, on real data.
 *
 * `judge_key` is optional on the wire type because a pre-2026-11-11 backend does not send
 * it; `no-judge-key` is the fallback for that, and it is deliberately NOT the same string
 * as `0:` (which is a real, measured "this run used no evaluator model").
 */
export function seriesKey(row: AwsModelDriftRow): string {
  const metricSet = row.metric_set_key ?? 'no-metric-set';
  const judge = row.judge_key ?? 'no-judge-key';
  return `${row.model_id}::${metricSet}::${judge}`;
}

// ---------------------------------------------------------------------------
// Drift
// ---------------------------------------------------------------------------

/**
 * Map the wire status onto a render kind.
 *
 * THE FALLBACK IS `never_evaluated`, NOT `measured`. A status this build does not know
 * (the backend may grow a fifth) must degrade to "we cannot claim anything", never to
 * "judged". Falling back to `measured` would let an unrecognised string put a delta on
 * screen under a verdict.
 */
export function driftKind(row: AwsModelDriftRow): DriftKind {
  switch (row.drift_status) {
    case 'measured':
      return 'measured';
    case 'undecidable':
      return 'undecidable';
    case 'unknown_single_observation':
      return 'no_baseline';
    case 'unknown_never_evaluated':
      return 'never_evaluated';
    default:
      return 'never_evaluated';
  }
}

/**
 * Signed delta as a string. `null` has NO numeric fallback.
 *
 * A measured `0` renders as `0.0000` — it is a real result and must be readable as one.
 * `null` renders as prose a reader cannot mistake for a number. The whole point is that
 * these two outputs are never equal.
 */
export function formatDelta(value: number | null | undefined, places = 4): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  if (value === 0) return (0).toFixed(places);
  return `${value > 0 ? '+' : ''}${value.toFixed(places)}`;
}

/** True only when a delta is a real number (including a real 0). */
export function deltaMeasured(value: number | null | undefined): boolean {
  return value !== null && value !== undefined;
}

export interface DriftView {
  kind: DriftKind;
  label: string;
  /** null whenever drift is not a concept for this row. NEVER 0 as a stand-in. */
  qualityDelta: number | null;
  safetyDelta: number | null;
  /** Formatted for render; `NO_BASELINE` / `NEVER_EVALUATED` when there is no comparison. */
  qualityText: string;
  safetyText: string;
  /** True only when a verdict was reached. `undecidable` publishes deltas with NO verdict. */
  verdictJudged: boolean;
  qualityRegressed: boolean | null;
  safetyRegressed: boolean | null;
  /** May a Live badge sit over the numbers in this view. False for both unknowns. */
  numbersAreMeasured: boolean;
  /** Why this row is or is not judgeable, from the backend. */
  reason: string | null;
  baselineJob: string | null;
  baselineAt: string | null;
  latestJob: string | null;
  latestAt: string | null;
}

/**
 * The row's drift, rendered honestly.
 *
 * THE LOAD-BEARING LINES ARE THE TWO EARLY RETURNS. Below
 * `MIN_OBSERVATIONS_FOR_DRIFT`, or with no comparison object, every numeric field is
 * `null` and the text fields say so in words. There is deliberately no `?? 0` anywhere in
 * this function, and the observation-count check is evaluated BEFORE `row.drift` is read
 * so that a payload carrying a one-point comparison still cannot get a delta on screen.
 */
export function driftDisplay(row: AwsModelDriftRow): DriftView {
  const kind = driftKind(row);
  const label = DRIFT_KIND_LABEL[kind];
  const reason = row.drift_status_reason ?? null;

  const noComparison = (text: string): DriftView => ({
    kind,
    label,
    qualityDelta: null,
    safetyDelta: null,
    qualityText: text,
    safetyText: text,
    verdictJudged: false,
    qualityRegressed: null,
    safetyRegressed: null,
    numbersAreMeasured: false,
    reason,
    baselineJob: null,
    baselineAt: null,
    latestJob: null,
    latestAt: null,
  });

  if (row.observation_count < MIN_OBSERVATIONS_FOR_DRIFT) {
    return noComparison(row.observation_count === 0 ? NEVER_EVALUATED : NO_BASELINE);
  }
  const d = row.drift;
  if (!d) return noComparison(NOT_MEASURED);

  return {
    kind,
    label,
    qualityDelta: d.quality_delta ?? null,
    safetyDelta: d.safety_delta ?? null,
    qualityText: formatDelta(d.quality_delta),
    safetyText: formatDelta(d.safety_delta),
    // Only `measured` carries verdicts. An `undecidable` pair publishes its arithmetic
    // deltas — real subtraction — with its verdicts withheld, which is why those two
    // kinds must not share a colour or a label.
    verdictJudged: kind === 'measured',
    qualityRegressed: kind === 'measured' ? d.quality_regressed ?? null : null,
    safetyRegressed: kind === 'measured' ? d.safety_regressed ?? null : null,
    numbersAreMeasured: deltaMeasured(d.quality_delta) || deltaMeasured(d.safety_delta),
    reason,
    baselineJob: d.baseline.job_name,
    baselineAt: d.baseline.created_at ?? null,
    latestJob: d.latest.job_name,
    latestAt: d.latest.created_at ?? null,
  };
}

/** Direction arrow semantics. Quality falling is bad; safety RISING is bad. */
export function deltaTone(
  value: number | null | undefined,
  direction: MetricDirection,
): 'worse' | 'better' | 'flat' | 'unknown' {
  if (value === null || value === undefined) return 'unknown';
  if (value === 0) return 'flat';
  if (direction === 'higher_is_better') return value < 0 ? 'worse' : 'better';
  if (direction === 'lower_is_better') return value > 0 ? 'worse' : 'better';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Sampling comparability — the flag that stops noise being called drift
// ---------------------------------------------------------------------------

export interface SamplingView {
  comparable: boolean;
  counts: number[];
  /** Whole-percent difference between the two counts, or null when either is missing. */
  ratioPercent: number | null;
  /** Policy tolerance, as a whole percent. POLICY, not a measurement. */
  tolerancePercent: number;
  text: string;
}

/**
 * Surface the backend's sample-comparability flag.
 *
 * A 596-vs-50 comparison is a SAMPLING DIFFERENCE, not drift, and both of those counts
 * occur in the SAME metric set on this account — `claude-3-7-sonnet` has runs at 50, 170
 * and 596 records. Without this the +0.0975 quality difference between the smallest and
 * largest reads as the model improving.
 */
export function samplingView(
  drift: AwsDriftComparison,
  thresholds: AwsDriftThresholds,
): SamplingView {
  const counts = drift.record_counts;
  const tolerancePercent = Math.round(thresholds.record_ratio_tolerance * 100);
  if (counts.length < 2) {
    return {
      comparable: drift.records_comparable,
      counts,
      ratioPercent: null,
      tolerancePercent,
      text: `Record count unknown for at least one run, so the samples cannot be shown to be comparable (policy tolerance ${tolerancePercent}%).`,
    };
  }
  const a = counts[0];
  const b = counts[counts.length - 1];
  const largest = Math.max(a, b);
  const ratioPercent = largest > 0 ? Math.round((Math.abs(a - b) / largest) * 100) : null;
  return {
    comparable: drift.records_comparable,
    counts,
    ratioPercent,
    tolerancePercent,
    text: drift.records_comparable
      ? `${a} vs ${b} records — within the ${tolerancePercent}% policy tolerance.`
      : `${a} vs ${b} records differ by ${ratioPercent}%, beyond the ${tolerancePercent}% policy tolerance. The difference between these runs is at least partly sampling noise, not the model changing.`,
  };
}

/** Time separation, surfaced. The account's only sample-matched pair is 0.69s apart. */
export function spanText(
  drift: AwsDriftComparison,
  thresholds: AwsDriftThresholds,
): string {
  if (drift.span_hours === null || drift.span_hours === undefined) {
    return 'At least one run has no creation timestamp, so the two cannot be ordered in time and no trend can be claimed.';
  }
  if (drift.time_separated) {
    const days = drift.span_days ?? null;
    const dayPart = days === null ? '' : ` (${days}d)`;
    return `${drift.span_hours.toFixed(1)}h apart${dayPart} — at or beyond the ${thresholds.min_span_hours}h policy minimum for a trend.`;
  }
  return `${drift.span_hours.toFixed(4)}h apart, under the ${thresholds.min_span_hours}h policy minimum. This is a parallel comparison of two runs, not a measurement of change over time.`;
}

// ---------------------------------------------------------------------------
// Staleness — the actionable half, and the only half with data here
// ---------------------------------------------------------------------------

export function stalenessKind(st: AwsStaleness): StalenessKind {
  switch (st.status) {
    case 'fresh':
      return 'fresh';
    case 'stale':
      return 'stale';
    case 'never_evaluated':
      return 'never_evaluated';
    case 'unknown_no_timestamp':
      return 'unknown_no_timestamp';
    default:
      // An unrecognised status is NOT fresh. Degrade to "we cannot tell".
      return 'unknown_no_timestamp';
  }
}

/**
 * Days since the last evaluation, as text.
 *
 * THREE DISTINCT OUTPUTS FOR THREE DISTINCT FACTS, and the test asserts they stay
 * distinct:
 *   `0`      -> "today"            a real measurement. NOT falsy, NOT a blank.
 *   `null` + never_evaluated       -> "never evaluated"  no first evaluation exists.
 *   `null` + unknown_no_timestamp  -> "not measured"     evaluations exist, undated.
 * Collapsing the last two loses the distinction between "needs a FIRST evaluation" and
 * "we cannot read the date", which are different pieces of work. Collapsing the first
 * into either is the `||` bug: it hides the six models evaluated today.
 */
export function formatStalenessDays(st: AwsStaleness): string {
  const days = st.days_since_last_eval;
  if (days === null || days === undefined) {
    return stalenessKind(st) === 'never_evaluated' ? NEVER_EVALUATED : NOT_MEASURED;
  }
  if (days === 0) return EVALUATED_TODAY;
  return `${days}d ago`;
}

export interface StalenessView {
  kind: StalenessKind;
  label: string;
  /** null = never evaluated, or no timestamp. A real 0 means today. */
  days: number | null;
  daysText: string;
  horizonDays: number;
  /** null ONLY when a timestamp is missing. A never-evaluated model is true. */
  needsEvaluation: boolean | null;
  lastJob: string | null;
  lastAt: string | null;
  note: string | null;
  /**
   * Ordering weight for the re-evaluation queue. Higher is more urgent.
   * A never-evaluated model outranks ANY stale one: no amount of elapsed time on a model
   * that was once measured is worse than never having measured at all.
   */
  urgency: number;
}

export function stalenessDisplay(st: AwsStaleness): StalenessView {
  const kind = stalenessKind(st);
  const days = st.days_since_last_eval ?? null;
  const urgency =
    kind === 'never_evaluated'
      ? 1_000_000
      : kind === 'stale'
        ? 1_000 + (days ?? 0)
        : kind === 'unknown_no_timestamp'
          ? 500
          : 0;
  return {
    kind,
    label: STALENESS_LABEL[kind],
    days,
    daysText: formatStalenessDays(st),
    horizonDays: st.horizon_days,
    needsEvaluation: st.needs_evaluation ?? null,
    lastJob: st.last_eval_job ?? null,
    lastAt: st.last_eval_at ?? null,
    note: st.note ?? null,
    urgency,
  };
}

export interface QueueEntry {
  model_id: string;
  display_name: string;
  kind: StalenessKind;
  days: number | null;
  daysText: string;
  needsEvaluation: boolean | null;
  lastJob: string | null;
  in_use: boolean | null;
  invocations: number | null;
  lifecycle: string | null;
  /** Models in production with no usable evaluation are the top of the queue. */
  servingTraffic: boolean;
  urgency: number;
}

/**
 * The re-evaluation queue: one entry per MODEL, most urgent first.
 *
 * DE-DUPLICATION BY MODEL IS REQUIRED, not cosmetic. Rows are keyed by
 * (model, metric set) and `nova-pro` holds three of them, so a queue built straight off
 * `rows` would list it three times and overstate the work by the number of metric sets
 * each model happens to have been evaluated on. Staleness is a property of the MODEL —
 * "when was this last evaluated at all" — which is also why the backend's own roll-up
 * keeps the WORST status per model; this mirrors that by keeping the highest urgency.
 *
 * `in_use === null` is NOT treated as "not serving". It cannot promote a model to the top
 * of the queue (that would be inventing a finding), but it is carried through so the
 * surface can say the invocation read did not answer.
 */
export function reEvaluationQueue(rows: AwsModelDriftRow[]): QueueEntry[] {
  const byModel = new Map<string, QueueEntry>();
  for (const row of rows) {
    const sv = stalenessDisplay(row.staleness);
    const servingTraffic = row.in_use === true;
    const entry: QueueEntry = {
      model_id: row.model_id,
      display_name: row.display_name ?? row.model_id,
      kind: sv.kind,
      days: sv.days,
      daysText: sv.daysText,
      needsEvaluation: sv.needsEvaluation,
      lastJob: sv.lastJob,
      in_use: row.in_use ?? null,
      invocations: row.invocations ?? null,
      lifecycle: row.lifecycle ?? null,
      servingTraffic,
      urgency: sv.urgency + (servingTraffic ? 10_000_000 : 0),
    };
    const seen = byModel.get(row.model_id);
    if (!seen || entry.urgency > seen.urgency) byModel.set(row.model_id, entry);
  }
  return [...byModel.values()]
    .filter((e) => e.needsEvaluation !== false)
    .sort((a, b) => b.urgency - a.urgency || a.model_id.localeCompare(b.model_id));
}

// ---------------------------------------------------------------------------
// Roll-up, with denominators
// ---------------------------------------------------------------------------

/**
 * A roll-up regression count. `null` renders as prose, NEVER as "0".
 *
 * On this account both counts are null because `drift_measured` is 0. "0 quality
 * regressions" over an estate where not one model has a comparable pair of evaluations is
 * an all-clear issued over zero measurements — the most dangerous output this surface
 * could produce, because it is exactly what a healthy estate looks like.
 */
export function formatRegressionCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return NOTHING_JUDGEABLE;
  return String(value);
}

export interface DriftCoverage {
  judgeable: number;
  seriesTotal: number;
  modelsTotal: number;
  undecidable: number;
  singleObservation: number;
  neverEvaluated: number;
  /** Models with at least one evaluation, derived from the staleness buckets. */
  modelsWithHistory: number;
  /** False when the staleness buckets do not add up to models_total. Say so, do not hide it. */
  bucketsReconcile: boolean;
  /** Numerator AND denominator, in one sentence. */
  line: string;
  stalenessLine: string;
}

export function driftCoverage(totals: AwsDriftTotals): DriftCoverage {
  const modelsWithHistory =
    totals.models_fresh + totals.models_stale + totals.models_staleness_unknown;
  const bucketsReconcile =
    modelsWithHistory + totals.models_never_evaluated === totals.models_total;
  const judgeable = totals.drift_measured;
  const line =
    `${judgeable} of ${totals.series_total} (model, metric-set) series are judgeable for drift ` +
    `across ${totals.models_total} models — ${totals.drift_single_observation} have a single ` +
    `observation and ${totals.drift_undecidable} have two or more that cannot be compared, ` +
    `so their drift is UNKNOWN, not zero; ${totals.drift_never_evaluated} have no evaluation at all.`;
  const stalenessLine =
    `${totals.models_stale} of ${modelsWithHistory} models with any evaluation history are past the ` +
    `re-evaluation horizon; ${totals.models_never_evaluated} of ${totals.models_total} have never ` +
    `been evaluated` +
    (totals.models_staleness_unknown > 0
      ? `; ${totals.models_staleness_unknown} carry evaluations with no readable date.`
      : '.') +
    (bucketsReconcile
      ? ''
      : ` Staleness buckets sum to ${modelsWithHistory + totals.models_never_evaluated}, not ${totals.models_total} — these counts do not reconcile and should not be trusted as a partition.`);
  return {
    judgeable,
    seriesTotal: totals.series_total,
    modelsTotal: totals.models_total,
    undecidable: totals.drift_undecidable,
    singleObservation: totals.drift_single_observation,
    neverEvaluated: totals.drift_never_evaluated,
    modelsWithHistory,
    bucketsReconcile,
    line,
    stalenessLine,
  };
}

/**
 * Reads that did not answer, so a blind surface cannot look like a clean one.
 *
 * `population_measured: false` is the sharp one: `rows` then covers only models with
 * evaluation history, so every "never evaluated" count becomes a FLOOR and
 * `models_total` stops being the estate.
 */
export function degradedReads(data: AwsModelDriftResponse): string[] {
  const out: string[] = [];
  if (!data.evals_measured) {
    out.push(
      'The evaluation leaderboard did not answer, so every row below is UNKNOWN rather than unchanged — no drift or staleness here is a measurement.',
    );
  }
  if (!data.population_measured) {
    out.push(
      'The model population read did not answer, so these rows cover only models with evaluation history. Every count is a FLOOR, not the estate.',
    );
  }
  return out;
}

/** The policy line. Rendered verbatim beside any verdict, never paraphrased. */
export function policyLine(thresholds: AwsDriftThresholds): string {
  return thresholds.describe;
}
