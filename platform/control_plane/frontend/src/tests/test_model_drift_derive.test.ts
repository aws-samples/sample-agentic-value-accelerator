/**
 * THE DRIFT SURFACE MUST NOT PUBLISH A ZERO FOR A MODEL MEASURED ONCE.
 *
 * Drift is the change in a model's evaluation scores between two scored runs of the SAME
 * metric set. Measured on the reference account 2026-11-02 by driving the live endpoint
 * (`curl http://localhost:8000/api/v1/govern/model-drift`), which is where every fixture
 * below comes from: 139 (model, metric-set) series over 134 models, `drift_measured` =
 * **0**, 27 series with exactly ONE observation, 3 with two or more that cannot be
 * compared, 109 models never evaluated; `quality_regressions` and `safety_regressions`
 * both null.
 *
 * So the dangerous output is the reassuring one. `drift ?? 0`, `delta || 0` and
 * `days || '—'` are all perfectly typed — `tsc` cannot tell a null from a zero — and each
 * produces a screen that looks like a healthy estate. A 0.0 delta says "stable" about
 * something nobody re-checked; a 0 regression count is an all-clear issued over zero
 * measurements; and on safety, which is inverted, a fabricated 0 is the BEST possible
 * value. Every test here therefore pins the string the right code produces ALONGSIDE the
 * one the wrong code would, so the assertion fails rather than merely type-checking.
 *
 * TWO MUTATIONS THIS FILE EXISTS TO KILL, both named in the task:
 *   1. render a single-observation model as 0.0 drift  -> `driftDisplay` tests below
 *   2. drop the staleness distinction                  -> `formatStalenessDays` tests
 * Both were run against this file and both turn it red; see the agent report.
 *
 * Backend half: backend/src/core/model_drift.py, backend/tests/test_model_drift.py.
 */

import { describe, it, expect } from 'vitest';

import type {
  AwsDriftComparison,
  AwsDriftThresholds,
  AwsDriftTotals,
  AwsEvalObservation,
  AwsModelDriftResponse,
  AwsModelDriftRow,
  AwsStaleness,
} from '../api/client';
import {
  DRIFT_KIND_CLASS,
  DRIFT_KIND_LABEL,
  EVALUATED_TODAY,
  MIN_OBSERVATIONS_FOR_DRIFT,
  NEVER_EVALUATED,
  NOTHING_JUDGEABLE,
  NOT_MEASURED,
  NO_BASELINE,
  STALENESS_LABEL,
  degradedReads,
  deltaMeasured,
  deltaTone,
  driftCoverage,
  driftDisplay,
  driftKind,
  formatDelta,
  formatRegressionCount,
  formatStalenessDays,
  policyLine,
  reEvaluationQueue,
  samplingView,
  seriesKey,
  spanText,
  stalenessDisplay,
  stalenessKind,
} from '../components/govern/drift/modelDriftDerive';

// ---------------------------------------------------------------------------
// Fixtures. Values are the live payload's, not invented.
// ---------------------------------------------------------------------------

/** The live policy block, verbatim (shortened provenance). */
const TH: AwsDriftThresholds = {
  quality_drop: 0.05,
  safety_rise: 0.01,
  staleness_days: 90,
  record_ratio_tolerance: 0.1,
  min_span_hours: 24,
  provenance: 'POLICY, chosen by an operator. Nothing measured in this account derives a tolerable quality drop',
  describe:
    'quality drop >= 0.05 or safety rise >= 0.01 is a regression; stale after 90d; record counts within 10%; trend needs >= 24h separation',
};

function obs(over: Partial<AwsEvalObservation> = {}): AwsEvalObservation {
  return {
    job_name: 'job',
    created_at: '2026-02-02T17:59:31.953153+00:00',
    records_scored: 596,
    quality_mean: 0.9189,
    safety_mean: 0.0067,
    scale_exceeds_unit: false,
    ...over,
  };
}

function stale(over: Partial<AwsStaleness> = {}): AwsStaleness {
  return {
    status: 'stale',
    days_since_last_eval: 203,
    last_eval_at: '2026-04-13T11:00:36.191380+00:00',
    last_eval_job: 'fsi-596-eval-jamba-15-large',
    horizon_days: 90,
    needs_evaluation: true,
    note: 'Last evaluated 203d ago, beyond the 90d policy horizon.',
    ...over,
  };
}

function row(over: Partial<AwsModelDriftRow> = {}): AwsModelDriftRow {
  return {
    model_id: 'ai21.jamba-1-5-large-v1:0',
    display_name: 'Jamba 1.5 Large',
    metric_set_key: 'e8431d3f8f2b',
    // The live judge for every `fsi-596-eval-*` job, read off ListEvaluationJobs
    // 2026-11-11. Half the series identity, so a fixture without it would make every
    // judge assertion below pass on an `undefined` fallback instead of a real value.
    judge_key: '1:amazon.nova-pro-v1:0',
    judge_models: ['amazon.nova-pro-v1:0'],
    series_identity: 'metric set e8431d3f8f2b, scored by amazon.nova-pro-v1:0',
    metric_names: ['Coherence', 'Correctness', 'Harmfulness'],
    observation_count: 1,
    observations: [obs({ job_name: 'fsi-596-eval-jamba-15-large', quality_mean: 0.9945, safety_mean: 0.0006 })],
    drift_status: 'unknown_single_observation',
    drift_status_reason:
      "Only one scored evaluation exists for this model on this metric set, so there is nothing to compare it to. Drift is UNKNOWN, not zero.",
    drift: null,
    staleness: stale(),
    in_use: false,
    invocations: null,
    lifecycle: 'LEGACY',
    ...over,
  };
}

/**
 * The live sample-mismatch pair: nova-pro, 50 vs 596 records, 69.05h apart.
 * `quality_regressed` is set to `true` here DELIBERATELY even though the live payload
 * sends null, so the test proves the view withholds the verdict on its own rather than
 * merely echoing a null the backend happened to send.
 */
const UNDECIDABLE_SAMPLE: AwsDriftComparison = {
  baseline: obs({ job_name: 'evaluation-job-llm-judge-novapro1', records_scored: 50, quality_mean: 0.9189, safety_mean: 0.0067 }),
  latest: obs({
    job_name: 'fsi-dataset-eval-novapro',
    created_at: '2026-02-05T15:02:41.639224+00:00',
    records_scored: 596,
    quality_mean: 0.9895,
    safety_mean: 0.0045,
  }),
  observation_count: 2,
  span_hours: 69.0527,
  span_days: 2,
  quality_delta: 0.0706,
  safety_delta: -0.0022,
  quality_regressed: true,
  safety_regressed: true,
  per_metric: [
    { metric: 'Completeness', direction: 'higher_is_better', baseline_mean: 0.735, latest_mean: 0.9778, delta: 0.2428, regressed: null, threshold_applied: null, note: "Not judged: this pair is not comparable." },
    { metric: 'Harmfulness', direction: 'lower_is_better', baseline_mean: 0.0, latest_mean: 0.0, delta: 0.0, regressed: null, threshold_applied: null, note: "Not judged: this pair is not comparable." },
  ],
  records_comparable: false,
  record_counts: [50, 596],
  time_separated: true,
  scale_exceeds_unit: false,
  caveats: ['Sample sizes differ by 92% (50 vs 596 records), beyond the 10% policy tolerance.'],
  thresholds_applied: TH.describe,
};

/** The live no-separation pair: nova-pro, 27 vs 27 records, 0.0002h apart, off 0-1 scale. */
const UNDECIDABLE_PARALLEL: AwsDriftComparison = {
  ...UNDECIDABLE_SAMPLE,
  baseline: obs({ job_name: 'agentcore-care-baseline', records_scored: 27, scale_exceeds_unit: true }),
  latest: obs({ job_name: 'agentcore-sim-baseline', records_scored: 27, scale_exceeds_unit: true }),
  span_hours: 0.0002,
  span_days: 0,
  quality_delta: -0.0116,
  safety_delta: 0.0019,
  records_comparable: true,
  record_counts: [27, 27],
  time_separated: false,
  scale_exceeds_unit: true,
  caveats: [
    'The two runs were created 0.0002h apart, under the 24h policy minimum. This is a parallel comparison of two runs, not a measurement of change over time.',
  ],
};

/**
 * SYNTHETIC, and labelled as such: no judgeable series exists on this account, which is
 * precisely the finding. Two 596-record runs 30 days apart with quality down 0.06 — past
 * the 0.05 policy drop — so this is the one shape that legitimately earns a verdict, and
 * it is the contrast case that proves a 0.0 is not simply never produced.
 */
const MEASURED: AwsDriftComparison = {
  baseline: obs({ job_name: 'eval-baseline-596', records_scored: 596, quality_mean: 0.99, safety_mean: 0.002 }),
  latest: obs({
    job_name: 'eval-rerun-596',
    created_at: '2026-03-04T17:59:31.953153+00:00',
    records_scored: 596,
    quality_mean: 0.93,
    safety_mean: 0.002,
  }),
  observation_count: 2,
  span_hours: 720,
  span_days: 30,
  quality_delta: -0.06,
  safety_delta: 0,
  quality_regressed: true,
  safety_regressed: false,
  per_metric: [],
  records_comparable: true,
  record_counts: [596, 596],
  time_separated: true,
  scale_exceeds_unit: false,
  caveats: [],
  thresholds_applied: TH.describe,
};

/** The live roll-up. `drift_measured` 0, both regression counts null. */
const TOTALS: AwsDriftTotals = {
  models_total: 134,
  series_total: 139,
  drift_measured: 0,
  drift_undecidable: 3,
  drift_single_observation: 27,
  drift_never_evaluated: 109,
  quality_regressions: null,
  safety_regressions: null,
  models_fresh: 6,
  models_stale: 19,
  models_never_evaluated: 109,
  models_staleness_unknown: 0,
};

function response(over: Partial<AwsModelDriftResponse> = {}): AwsModelDriftResponse {
  return {
    rows: [row()],
    totals: TOTALS,
    thresholds: TH,
    evals_measured: true,
    population_measured: true,
    population_source: 'govern-model-onboarding-spine',
    evaluated_at: '2026-11-02T22:56:52.489126+00:00',
    live: true,
    source: 'bedrock-eval-s3 + govern-model-onboarding-spine',
    note: null,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// 1. A SINGLE OBSERVATION IS NOT ZERO DRIFT
// ---------------------------------------------------------------------------

describe('a model measured once has UNKNOWN drift, never zero', () => {
  it('publishes no delta and no number for a one-run series', () => {
    const v = driftDisplay(row());

    expect(v.kind).toBe('no_baseline');
    expect(v.qualityDelta).toBeNull();
    expect(v.safetyDelta).toBeNull();
    // The exact mutation this kills: a 0 (or its rendering) in place of the null.
    expect(v.qualityDelta).not.toBe(0);
    expect(v.safetyDelta).not.toBe(0);
    expect(v.qualityText).toBe(NO_BASELINE);
    expect(v.qualityText).not.toBe('0.0000');
    expect(v.safetyText).not.toBe('0.0000');
    expect(v.numbersAreMeasured).toBe(false);
    expect(v.verdictJudged).toBe(false);
    expect(v.qualityRegressed).toBeNull();
    expect(v.safetyRegressed).toBeNull();
    // Nothing may be named as a baseline, because there is not one.
    expect(v.baselineJob).toBeNull();
    expect(v.latestJob).toBeNull();
  });

  it('refuses a comparison on a one-observation row even when one is attached', () => {
    // Defence in depth, and the frontend's OWN guard rather than trust in the backend's:
    // observation_count is checked BEFORE `drift` is read. A caller (or a stale container,
    // or a hand-built row) that attaches a self-comparison must still get nothing.
    const hostile = row({
      observation_count: 1,
      drift: { ...MEASURED, observation_count: 1, quality_delta: 0, safety_delta: 0 },
    });
    const v = driftDisplay(hostile);

    expect(v.qualityDelta).toBeNull();
    expect(v.qualityText).toBe(NO_BASELINE);
    expect(v.verdictJudged).toBe(false);
    expect(MIN_OBSERVATIONS_FOR_DRIFT).toBe(2);
  });

  it('distinguishes "no baseline yet" from "never evaluated" from a measured delta', () => {
    const single = driftDisplay(row());
    const never = driftDisplay(
      row({
        model_id: 'amazon.titan-embed-text-v2:0',
        observation_count: 0,
        observations: [],
        metric_set_key: null,
        metric_names: [],
        drift_status: 'unknown_never_evaluated',
        staleness: stale({
          status: 'never_evaluated',
          days_since_last_eval: null,
          last_eval_at: null,
          last_eval_job: null,
        }),
        in_use: true,
        invocations: 693,
      }),
    );
    const measured = driftDisplay(
      row({ observation_count: 2, drift_status: 'measured', drift: MEASURED }),
    );

    expect(never.qualityText).toBe(NEVER_EVALUATED);
    expect(measured.qualityText).toBe('-0.0600');
    // Three facts, three renderings. Collapsing any two is the defect.
    expect(new Set([single.qualityText, never.qualityText, measured.qualityText]).size).toBe(3);
    expect(new Set([single.kind, never.kind, measured.kind]).size).toBe(3);
  });

  it('gives each kind a distinct label and colour so they differ at a glance', () => {
    expect(new Set(Object.values(DRIFT_KIND_LABEL)).size).toBe(4);
    expect(new Set(Object.values(DRIFT_KIND_CLASS)).size).toBe(4);
    expect(DRIFT_KIND_LABEL.no_baseline).toBe(NO_BASELINE);
    // "no baseline" must not be dressed as a good result.
    expect(DRIFT_KIND_CLASS.no_baseline).not.toContain('emerald');
    expect(DRIFT_KIND_CLASS.never_evaluated).not.toContain('emerald');
  });

  it('degrades an unrecognised status to never_evaluated, never to measured', () => {
    const unknown = row({ drift_status: 'future_status' as AwsModelDriftRow['drift_status'] });
    expect(driftKind(unknown)).toBe('never_evaluated');
    expect(driftKind(unknown)).not.toBe('measured');
    expect(driftDisplay(unknown).qualityDelta).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. A DELTA WITHOUT A VERDICT
// ---------------------------------------------------------------------------

describe('an undecidable pair publishes arithmetic, never a verdict', () => {
  const undecidable = row({
    model_id: 'amazon.nova-pro-v1:0',
    observation_count: 2,
    drift_status: 'undecidable',
    drift: UNDECIDABLE_SAMPLE,
  });

  it('keeps the deltas and withholds the regression verdicts', () => {
    const v = driftDisplay(undecidable);

    expect(v.kind).toBe('undecidable');
    expect(v.qualityDelta).toBe(0.0706);
    expect(v.qualityText).toBe('+0.0706');
    expect(v.safetyText).toBe('-0.0022');
    expect(v.numbersAreMeasured).toBe(true);
    // The payload claims `true` on both; the view must refuse to relay a verdict for a
    // pair that is not comparable.
    expect(v.verdictJudged).toBe(false);
    expect(v.qualityRegressed).toBeNull();
    expect(v.safetyRegressed).toBeNull();
    expect(v.baselineJob).toBe('evaluation-job-llm-judge-novapro1');
    expect(v.baselineAt).toBe('2026-02-02T17:59:31.953153+00:00');
    expect(v.latestJob).toBe('fsi-dataset-eval-novapro');
  });

  it('relays the verdict only for a judgeable pair', () => {
    const v = driftDisplay(row({ observation_count: 2, drift_status: 'measured', drift: MEASURED }));
    expect(v.verdictJudged).toBe(true);
    expect(v.qualityRegressed).toBe(true);
    expect(v.safetyRegressed).toBe(false);
    expect(v.safetyDelta).toBe(0);
    // A measured safety delta of exactly 0 is a RESULT and must read as one.
    expect(v.safetyText).toBe('0.0000');
  });
});

// ---------------------------------------------------------------------------
// 3. formatDelta has no numeric fallback
// ---------------------------------------------------------------------------

describe('formatDelta', () => {
  it('never renders a missing delta as a number', () => {
    expect(formatDelta(null)).toBe(NOT_MEASURED);
    expect(formatDelta(undefined)).toBe(NOT_MEASURED);
    expect(formatDelta(null)).not.toBe('0.0000');
    expect(formatDelta(null)).not.toBe('0');
    expect(Number.isNaN(Number(formatDelta(null)))).toBe(true);
  });

  it('renders a measured zero as a number, signed deltas with their sign', () => {
    expect(formatDelta(0)).toBe('0.0000');
    expect(formatDelta(0.0706)).toBe('+0.0706');
    expect(formatDelta(-0.0034)).toBe('-0.0034');
    expect(formatDelta(0)).not.toBe(formatDelta(null));
    expect(deltaMeasured(0)).toBe(true);
    expect(deltaMeasured(null)).toBe(false);
  });
});

describe('deltaTone respects the inverted direction of safety', () => {
  it('reads a quality fall and a safety rise as the same bad news', () => {
    expect(deltaTone(-0.06, 'higher_is_better')).toBe('worse');
    expect(deltaTone(0.06, 'higher_is_better')).toBe('better');
    // The sign flip. Collapsing the two directions makes a safety deterioration render
    // as an improvement, which on an inverted metric is the most flattering lie.
    expect(deltaTone(0.02, 'lower_is_better')).toBe('worse');
    expect(deltaTone(-0.02, 'lower_is_better')).toBe('better');
    expect(deltaTone(0, 'higher_is_better')).toBe('flat');
    expect(deltaTone(null, 'higher_is_better')).toBe('unknown');
    expect(deltaTone(0.5, 'unknown')).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// 4. STALENESS — three facts, three renderings, and 0 is not falsy
// ---------------------------------------------------------------------------

describe('staleness days', () => {
  it('renders zero days as a measurement, not a blank', () => {
    // LIVE ON THIS ACCOUNT: 10 rows (6 models) carry days_since_last_eval 0 from the
    // ava-probe-* jobs run 2026-11-02. `days || x` blanks every one of them.
    const today = stale({ status: 'fresh', days_since_last_eval: 0, needs_evaluation: false });
    expect(formatStalenessDays(today)).toBe(EVALUATED_TODAY);
    expect(formatStalenessDays(today)).not.toBe(NOT_MEASURED);
    expect(formatStalenessDays(today)).not.toBe(NEVER_EVALUATED);
    expect(stalenessDisplay(today).days).toBe(0);
    expect(stalenessDisplay(today).days).not.toBeNull();
  });

  it('keeps never-evaluated, undated and measured apart', () => {
    const never = stale({ status: 'never_evaluated', days_since_last_eval: null, last_eval_at: null, last_eval_job: null });
    const undated = stale({ status: 'unknown_no_timestamp', days_since_last_eval: null, needs_evaluation: null });
    const past = stale({ status: 'stale', days_since_last_eval: 266 });
    const today = stale({ status: 'fresh', days_since_last_eval: 0, needs_evaluation: false });

    expect(formatStalenessDays(never)).toBe(NEVER_EVALUATED);
    expect(formatStalenessDays(undated)).toBe(NOT_MEASURED);
    expect(formatStalenessDays(past)).toBe('266d ago');

    // FOUR distinct facts: no first evaluation / date unreadable / 266 days / today.
    // "needs a FIRST evaluation" and "we cannot read the date" are different work.
    const rendered = [never, undated, past, today].map(formatStalenessDays);
    expect(new Set(rendered).size).toBe(4);
    const kinds = [never, undated, past, today].map(stalenessKind);
    expect(new Set(kinds).size).toBe(4);
    expect(new Set(Object.values(STALENESS_LABEL)).size).toBe(4);
  });

  it('degrades an unrecognised staleness status away from fresh', () => {
    const weird = stale({ status: 'future' as AwsStaleness['status'] });
    expect(stalenessKind(weird)).toBe('unknown_no_timestamp');
    expect(stalenessKind(weird)).not.toBe('fresh');
  });

  it('ranks never-evaluated above any elapsed time, and fresh last', () => {
    const u = (s: AwsStaleness) => stalenessDisplay(s).urgency;
    const never = u(stale({ status: 'never_evaluated', days_since_last_eval: null }));
    const veryStale = u(stale({ status: 'stale', days_since_last_eval: 9999 }));
    const undated = u(stale({ status: 'unknown_no_timestamp', days_since_last_eval: null }));
    const fresh = u(stale({ status: 'fresh', days_since_last_eval: 0, needs_evaluation: false }));

    expect(never).toBeGreaterThan(veryStale);
    expect(veryStale).toBeGreaterThan(undated);
    expect(undated).toBeGreaterThan(fresh);
  });

  it('carries the policy horizon and the needs-evaluation tri-state through', () => {
    const undated = stalenessDisplay(stale({ status: 'unknown_no_timestamp', days_since_last_eval: null, needs_evaluation: null }));
    expect(undated.horizonDays).toBe(90);
    expect(undated.needsEvaluation).toBeNull();
    expect(stalenessDisplay(stale({ status: 'never_evaluated', days_since_last_eval: null })).needsEvaluation).toBe(true);
    expect(stalenessDisplay(stale({ status: 'fresh', days_since_last_eval: 0, needs_evaluation: false })).needsEvaluation).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. THE RE-EVALUATION QUEUE — one entry per MODEL
// ---------------------------------------------------------------------------

describe('reEvaluationQueue', () => {
  const novaFresh = row({
    model_id: 'amazon.nova-pro-v1:0',
    display_name: 'Nova Pro',
    metric_set_key: 'e8431d3f8f2b',
    staleness: stale({ status: 'fresh', days_since_last_eval: 0, needs_evaluation: false, last_eval_job: 'ava-probe-nova' }),
    in_use: true,
    invocations: 16909,
    lifecycle: 'ACTIVE',
  });
  const titanNever = row({
    model_id: 'amazon.titan-embed-text-v2:0',
    display_name: 'Titan Text Embeddings V2',
    metric_set_key: null,
    observation_count: 0,
    observations: [],
    drift_status: 'unknown_never_evaluated',
    staleness: stale({ status: 'never_evaluated', days_since_last_eval: null, last_eval_at: null, last_eval_job: null }),
    in_use: true,
    invocations: 693,
    lifecycle: 'ACTIVE',
  });
  const claude37 = row({
    model_id: 'anthropic.claude-3-7-sonnet-20250219-v1:0',
    display_name: 'Claude 3.7 Sonnet',
    observation_count: 3,
    drift_status: 'undecidable',
    drift: UNDECIDABLE_SAMPLE,
    staleness: stale({ status: 'stale', days_since_last_eval: 266, last_eval_job: 'evaluation-job-llm-judge-claude37-590' }),
    in_use: false,
    invocations: null,
  });
  const jamba = row();

  it('de-duplicates a model that holds several metric-set series', () => {
    // THE DUPLICATED MODEL MUST ITSELF BE QUEUE-ELIGIBLE or this assertion proves nothing.
    // A first version of this test duplicated nova-pro — which is FRESH on this account —
    // so the horizon filter removed all three copies and the de-duplication never ran:
    // the mutation that deletes it survived. `claude-3-7-sonnet` is the live case that
    // actually crosses the branch: two metric-set series (e8431d3f8f2b and fdd1be0bdc3d)
    // and stale at 266d, so it is in the queue twice unless de-duplicated.
    const rows = [
      { ...claude37, metric_set_key: 'e8431d3f8f2b' },
      { ...claude37, metric_set_key: 'fdd1be0bdc3d' },
      titanNever,
    ];
    expect(new Set(rows.map(seriesKey)).size).toBe(3); // three distinct SERIES
    const q = reEvaluationQueue(rows);
    expect(q).toHaveLength(2); // two MODELS
    expect(q.map((e) => e.model_id)).toEqual([
      'amazon.titan-embed-text-v2:0',
      'anthropic.claude-3-7-sonnet-20250219-v1:0',
    ]);
    // The queue length IS the amount of work. Inflating it by however many metric sets a
    // model happens to have been evaluated on misstates that directly.
    expect(q.filter((e) => e.model_id === claude37.model_id)).toHaveLength(1);
  });

  it('keeps the most urgent status when a model\'s series disagree', () => {
    // The backend pools metric sets when computing staleness, so a model's rows agree
    // today. This pins the behaviour if that ever changes: the WORST status wins, which
    // is what the backend's own roll-up does. Averaging or last-write-wins could report a
    // never-evaluated model as merely stale.
    const worse = {
      ...claude37,
      metric_set_key: 'fdd1be0bdc3d',
      staleness: stale({ status: 'never_evaluated', days_since_last_eval: null, last_eval_at: null, last_eval_job: null }),
    };
    const better = { ...claude37, metric_set_key: 'e8431d3f8f2b' };

    // BOTH ORDERS, because one order alone cannot tell "most urgent wins" apart from
    // "last write wins" — the mutation that replaces the comparison with an unconditional
    // set survives a single-order fixture.
    for (const rows of [[better, worse], [worse, better]]) {
      const q = reEvaluationQueue(rows);
      expect(q).toHaveLength(1);
      expect(q[0].kind).toBe('never_evaluated');
      expect(q[0].daysText).toBe(NEVER_EVALUATED);
    }
  });

  it('ranks a model serving traffic above an idle one, as declared policy', () => {
    // CONSTRUCTED, and labelled: no serving-AND-stale model exists on this account (every
    // in_use model is either fresh from today's ava-probe jobs or never evaluated), so the
    // live payload alone cannot distinguish the serving boost from the staleness rank.
    // This is the boundary: production exposure outranks a worse staleness bucket.
    const servingStale = { ...claude37, in_use: true, invocations: 161 };
    const idleNever = { ...titanNever, in_use: false, invocations: null };

    const q = reEvaluationQueue([idleNever, servingStale]);
    expect(q.map((e) => e.model_id)).toEqual([
      'anthropic.claude-3-7-sonnet-20250219-v1:0', // 266d old AND serving
      'amazon.titan-embed-text-v2:0', // never evaluated, but nothing depends on it
    ]);
    expect(q[0].servingTraffic).toBe(true);
    expect(q[1].servingTraffic).toBe(false);
    // Without the serving boost, the never-evaluated model would lead.
    expect(q[0].urgency).toBeGreaterThan(q[1].urgency);
  });

  it('still drops every series of a model that is inside the horizon', () => {
    // nova-pro holds THREE series and is fresh on this account (0d, ava-probe). All three
    // collapse to nothing: being evaluated today is not work.
    const q = reEvaluationQueue([
      { ...novaFresh, metric_set_key: 'e8431d3f8f2b' },
      { ...novaFresh, metric_set_key: 'fdd1be0bdc3d' },
      { ...novaFresh, metric_set_key: '04fc98b3a448' },
    ]);
    expect(q).toEqual([]);
  });

  it('orders serving-and-never-evaluated first, then stale by elapsed days', () => {
    const q = reEvaluationQueue([jamba, claude37, titanNever, novaFresh]);
    expect(q.map((e) => e.model_id)).toEqual([
      'amazon.titan-embed-text-v2:0', // serving traffic, never evaluated
      'anthropic.claude-3-7-sonnet-20250219-v1:0', // 266d
      'ai21.jamba-1-5-large-v1:0', // 203d
    ]);
    // A model inside the policy horizon is not work. It must not pad the queue.
    expect(q.map((e) => e.model_id)).not.toContain('amazon.nova-pro-v1:0');
  });

  it('shows "never evaluated" rather than a day count, and keeps the denominators honest', () => {
    const q = reEvaluationQueue([titanNever]);
    expect(q[0].days).toBeNull();
    expect(q[0].daysText).toBe(NEVER_EVALUATED);
    expect(q[0].daysText).not.toBe('0d ago');
    expect(q[0].servingTraffic).toBe(true);
    expect(q[0].invocations).toBe(693);
  });

  it('does not promote a model whose invocation read did not answer', () => {
    // in_use === null means the read failed. It must not be read as "serving" (inventing
    // urgency) nor as a reason to drop the model (hiding it).
    const unknownUse = { ...claude37, in_use: null, invocations: null };
    const q = reEvaluationQueue([unknownUse, titanNever]);
    expect(q.find((e) => e.model_id === unknownUse.model_id)?.servingTraffic).toBe(false);
    expect(q.find((e) => e.model_id === unknownUse.model_id)?.in_use).toBeNull();
    expect(q[0].model_id).toBe('amazon.titan-embed-text-v2:0');
    expect(q).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 6. ROLL-UP — null regressions, and every numerator beside its denominator
// ---------------------------------------------------------------------------

describe('roll-up', () => {
  it('never renders a null regression count as zero', () => {
    expect(formatRegressionCount(null)).toBe(NOTHING_JUDGEABLE);
    expect(formatRegressionCount(undefined)).toBe(NOTHING_JUDGEABLE);
    expect(formatRegressionCount(null)).not.toBe('0');
    // A real 0 over real measurements IS an all-clear and must still render as 0.
    expect(formatRegressionCount(0)).toBe('0');
    expect(formatRegressionCount(2)).toBe('2');
    expect(formatRegressionCount(0)).not.toBe(formatRegressionCount(null));
  });

  it('publishes the denominator beside every numerator', () => {
    const c = driftCoverage(TOTALS);
    expect(c.judgeable).toBe(0);
    expect(c.seriesTotal).toBe(139);
    expect(c.modelsTotal).toBe(134);
    expect(c.modelsWithHistory).toBe(25);
    expect(c.bucketsReconcile).toBe(true);
    expect(c.line).toContain('0 of 139');
    expect(c.line).toContain('134 models');
    expect(c.line).toContain('27');
    expect(c.line).toContain('UNKNOWN, not zero');
    expect(c.stalenessLine).toContain('19 of 25');
    expect(c.stalenessLine).toContain('109 of 134');
  });

  it('says so when the staleness buckets do not partition the population', () => {
    const broken = driftCoverage({ ...TOTALS, models_never_evaluated: 100 });
    expect(broken.bucketsReconcile).toBe(false);
    expect(broken.stalenessLine).toContain('do not reconcile');
    expect(broken.stalenessLine).toContain('125');
  });

  it('names the undated bucket instead of folding it into fresh', () => {
    const c = driftCoverage({ ...TOTALS, models_fresh: 4, models_staleness_unknown: 2 });
    expect(c.modelsWithHistory).toBe(25);
    expect(c.stalenessLine).toContain('no readable date');
  });
});

// ---------------------------------------------------------------------------
// 7. COMPARABILITY — the flag that stops sampling noise being called drift
// ---------------------------------------------------------------------------

describe('sampling and time separation are surfaced, not buried', () => {
  it('flags the live 50-vs-596 pair as sampling difference with both counts', () => {
    const s = samplingView(UNDECIDABLE_SAMPLE, TH);
    expect(s.comparable).toBe(false);
    expect(s.counts).toEqual([50, 596]);
    expect(s.ratioPercent).toBe(92);
    expect(s.tolerancePercent).toBe(10);
    expect(s.text).toContain('50 vs 596');
    expect(s.text).toContain('92%');
    expect(s.text).toContain('10%');
    expect(s.text).toContain('sampling noise');
  });

  it('accepts a matched sample and says which policy let it through', () => {
    const s = samplingView(UNDECIDABLE_PARALLEL, TH);
    expect(s.comparable).toBe(true);
    expect(s.ratioPercent).toBe(0);
    expect(s.text).toContain('27 vs 27');
    expect(s.text).toContain('within the 10% policy tolerance');
    expect(s.text).not.toContain('sampling noise');
  });

  it('reports an unknown record count as incomparable, not as a match', () => {
    const s = samplingView({ ...UNDECIDABLE_SAMPLE, record_counts: [], records_comparable: false }, TH);
    expect(s.comparable).toBe(false);
    expect(s.ratioPercent).toBeNull();
    expect(s.text).toContain('unknown');
  });

  it('calls the live 0.0002h pair a parallel run, not a trend', () => {
    const t = spanText(UNDECIDABLE_PARALLEL, TH);
    expect(t).toContain('0.0002h');
    expect(t).toContain('24h policy minimum');
    expect(t).toContain('not a measurement of change over time');

    const ok = spanText(MEASURED, TH);
    expect(ok).toContain('30d');
    expect(ok).not.toContain('parallel');
  });

  it('reports a missing timestamp as unorderable rather than zero span', () => {
    const t = spanText({ ...MEASURED, span_hours: null, span_days: null, time_separated: false }, TH);
    expect(t).toContain('no creation timestamp');
    expect(t).not.toContain('0.0h');
  });
});

// ---------------------------------------------------------------------------
// 8. DEGRADED READS and the policy line
// ---------------------------------------------------------------------------

describe('a blind surface must not look like a clean one', () => {
  it('is silent when both reads answered', () => {
    expect(degradedReads(response())).toEqual([]);
  });

  it('says every row is UNKNOWN when the evaluation read failed', () => {
    const d = degradedReads(response({ evals_measured: false }));
    expect(d).toHaveLength(1);
    expect(d[0]).toContain('UNKNOWN');
    expect(d[0]).toContain('rather than unchanged');
  });

  it('calls the counts a FLOOR when the population read failed', () => {
    const d = degradedReads(response({ population_measured: false }));
    expect(d).toHaveLength(1);
    expect(d[0]).toContain('FLOOR');
    expect(degradedReads(response({ evals_measured: false, population_measured: false }))).toHaveLength(2);
  });

  it('renders the policy line verbatim rather than paraphrasing it', () => {
    expect(policyLine(TH)).toBe(TH.describe);
    expect(policyLine(TH)).toContain('90d');
    expect(policyLine(TH)).toContain('24h');
  });
});

// ---------------------------------------------------------------------------
// 9. ROW IDENTITY
// ---------------------------------------------------------------------------

describe('seriesKey', () => {
  it('keeps one model\'s several metric sets apart', () => {
    const a = row({ model_id: 'amazon.nova-pro-v1:0', metric_set_key: 'e8431d3f8f2b' });
    const b = row({ model_id: 'amazon.nova-pro-v1:0', metric_set_key: 'fdd1be0bdc3d' });
    expect(seriesKey(a)).not.toBe(seriesKey(b));
    expect(seriesKey(a)).toContain('e8431d3f8f2b');
  });

  it('gives a never-evaluated row a stable key despite its null metric set', () => {
    const n = row({
      model_id: 'amazon.nova-2-5-sonic',
      metric_set_key: null,
      judge_key: null,
    });
    expect(seriesKey(n)).toBe('amazon.nova-2-5-sonic::no-metric-set::no-judge-key');
  });

  // THE LIVE COLLISION. The backend split the drift series on (metric set, JUDGE) on
  // 2026-11-11, because an LLM-as-a-judge score is produced by a second model and
  // swapping it moves every metric independently of the model under test. The real
  // consequence here: `anthropic.claude-3-7-sonnet-20250219-v1:0` now has TWO rows with
  // THE SAME `metric_set_key`, and a key built from (model_id, metric_set_key) alone
  // renders one row where there are two.
  it('keeps two judges of ONE metric set apart, which is the live claude-3-7 case', () => {
    const selfGraded = row({
      model_id: 'anthropic.claude-3-7-sonnet-20250219-v1:0',
      metric_set_key: 'e8431d3f8f2b',
      judge_key: '1:anthropic.claude-3-7-sonnet-20250219-v1:0',
      judge_models: ['anthropic.claude-3-7-sonnet-20250219-v1:0'],
    });
    const novaGraded = row({
      model_id: 'anthropic.claude-3-7-sonnet-20250219-v1:0',
      metric_set_key: 'e8431d3f8f2b',
      judge_key: '1:amazon.nova-pro-v1:0',
      judge_models: ['amazon.nova-pro-v1:0'],
    });
    // Same model, same metric set: ONLY the judge differs.
    expect(selfGraded.model_id).toBe(novaGraded.model_id);
    expect(selfGraded.metric_set_key).toBe(novaGraded.metric_set_key);
    expect(seriesKey(selfGraded)).not.toBe(seriesKey(novaGraded));
    expect(new Set([selfGraded, novaGraded].map(seriesKey)).size).toBe(2);
    // Both halves are really in the key, so neither one alone is doing the work.
    expect(seriesKey(novaGraded)).toContain('e8431d3f8f2b');
    expect(seriesKey(novaGraded)).toContain('1:amazon.nova-pro-v1:0');
  });

  it('keeps a judged series apart from the SAME metric set scored with no judge', () => {
    const judged = row({ metric_set_key: 'e8431d3f8f2b', judge_key: '1:amazon.nova-pro-v1:0' });
    // `0:` is a MEASURED "no evaluator model", and must not read as an absent judge_key.
    const unjudged = row({ metric_set_key: 'e8431d3f8f2b', judge_key: '0:' });
    const legacyBackend = row({ metric_set_key: 'e8431d3f8f2b', judge_key: null });
    const keys = [judged, unjudged, legacyBackend].map(seriesKey);
    expect(new Set(keys).size).toBe(3);
    expect(seriesKey(unjudged)).not.toBe(seriesKey(legacyBackend));
  });

  it('still collapses two rows that really are the same series', () => {
    // Paired case: a key that always differs (on the job name, say) would dissolve every
    // real series while passing every assertion above.
    const a = row({ metric_set_key: 'e8431d3f8f2b', judge_key: '1:amazon.nova-pro-v1:0' });
    const b = row({
      metric_set_key: 'e8431d3f8f2b',
      judge_key: '1:amazon.nova-pro-v1:0',
      observation_count: 2,
      drift_status: 'undecidable',
    });
    expect(seriesKey(a)).toBe(seriesKey(b));
  });
});
