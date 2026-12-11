/**
 * THE PER-MODEL DOSSIER MUST NOT TURN A FAILED READ INTO A REASSURING ANSWER.
 *
 * Every fixture below is taken from the live endpoints on this host, measured 2026-11-03
 * (`curl localhost:8000/api/v1/govern/models/onboarding`, `/govern/model-drift`,
 * `/govern/model-dependencies`): 134 models, 20 gate pass / 2 fail / 3 undecidable / 109
 * never evaluated; 139 drift series with `drift_measured: 0`; 123 of 134 dependency rows
 * `no_dependents_measured` and 11 `has_dependents`; `approved: false` with
 * `approvals_measured: true` on all 134; and 8 LEGACY models, each carrying BOTH a
 * `legacy_at` (`modelLifecycle.legacyTime`, already past) and an `eol_date`
 * (`modelLifecycle.endOfLifeTime`, 181-185 days later — the eight gaps are
 * {181, 181, 181, 182, 184, 184, 184, 185}; "183" and "six months" are both wrong).
 *
 * Why value assertions and not types. `tsc` cannot tell a null from a zero, so
 * `drift ?? 0`, `approved ?? false`, `deps ?? {}` and `days || '—'` are all perfectly typed
 * and each one produces a screen that looks like a healthy estate. Every test here pins the
 * string the right code produces ALONGSIDE the one the wrong code would, so the assertion
 * FAILS rather than merely type-checking.
 *
 * ── THE THREE MUTATIONS THIS FILE EXISTS TO KILL, named in the task ───────────────────
 *   1. render a single-observation model as 0.0 drift   -> `driftSeriesView` block
 *   2. render a null approval as rejected               -> `approvalState` block
 *   3. treat a null dependency row as "no dependents"   -> `dependencySection` block
 * All three were run against this file and all three turn it red; so did eight more.
 *
 * ── AND THE CORRECTION THIS FILE DEFENDS ──────────────────────────────────────────────
 * Until 2026-11-03 the spine's `eol_date` held `modelLifecycle.legacyTime`, not
 * `endOfLifeTime`, so every LEGACY model's "end of life" was already in the past and this
 * module refused to publish a countdown at all. The service now publishes BOTH dates —
 * `eol_date` = `endOfLifeTime`, `legacy_at` = `legacyTime` — so the countdown is real and
 * the two fields must never be sourced from each other.
 *
 * EVERY lifecycle fixture below therefore uses a real, MEASURED, NON-EQUAL pair from
 * `bedrock:ListFoundationModels` on 2026-11-03 (ai21.jamba-1-5-large-v1:0 is
 * 2026-05-26 / 2026-11-26; anthropic.claude-sonnet-4-5 is 2026-10-08 / 2027-04-08). That
 * is deliberate and it is the whole gate: a fixture with the same string in both fields
 * leaves `legacyAt = row.eol_date` GREEN, which is exactly how the original bug survived.
 * The past-EOL case moves the INJECTED CLOCK over a real date rather than inventing one,
 * because no model on this account has passed its end of life yet.
 */

import { describe, expect, it } from 'vitest';

import type {
  AwsDriftComparison,
  AwsEvalObservation,
  AwsModelDependencyEdge,
  AwsModelDependencyRow,
  AwsModelDriftRow,
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsStaleness,
} from '../api/client';
import type { LoopModel } from '../components/govern/loop/useModelControlLoop';
import {
  APPROVAL_AMBIGUITY_NOTE,
  APPROVAL_CLASS,
  APPROVAL_LABEL,
  APPROVAL_REASON,
  CATALOG_PLACEMENT_LABEL,
  ENFORCEMENT_GAP,
  MIN_PLOTTABLE_OBSERVATIONS,
  NOT_MEASURED,
  NOT_PUBLISHED,
  NO_EOL_PUBLISHED,
  TODAY,
  plottableObservations,
  approvalEstateLine,
  approvalState,
  badgeLive,
  blockerTone,
  blockerView,
  catalogPlacement,
  dependencySection,
  deriveDossier,
  dossierDegradedReads,
  driftSection,
  driftSeriesView,
  eolPublishedNote,
  extraAlerts,
  formatCount,
  formatDaysAgo,
  formatDaysUntil,
  gateIsNegativeFinding,
  gateIsUnknown,
  meanDisplay,
  instantHasPassed,
  usageView,
  wholeDaysBetween,
  wholeDaysUntil,
  type DossierInput,
} from '../components/govern/dossier/modelDossierDerive';

/** Fixed clock. Injected everywhere, so no assertion here depends on the wall clock. */
const NOW = Date.parse('2026-11-03T12:00:00Z');

// ───────────────────────────── fixture builders ─────────────────────────────

function spineRow(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    display_name: 'Nova Pro',
    provider: 'Amazon',
    in_catalog: true,
    profile_only: false,
    evaluated_but_delisted: false,
    lifecycle: 'ACTIVE',
    // Both null, and measured so: 0 of 208 ACTIVE models carry an `endOfLifeTime`, and an
    // ACTIVE model has no `legacyTime` either. Stated explicitly rather than omitted so an
    // override that sets only one of the pair is visible as a deliberate choice.
    eol_date: null,
    legacy_at: null,
    evaluated: true,
    eval_job_count: 2,
    best_job_name: 'ava-probe-amazon-nova-pro-v1-0-202611021430',
    quality_mean: 0.9805,
    safety_mean: 0.0,
    records_scored: 596,
    metric_set_size: 12,
    scale_exceeds_unit: false,
    gate_verdict: 'pass',
    gate_reasons: ['Quality 0.9805 meets the 0.95 floor.'],
    // Measured live: `false` with `approvals_measured: true` on all 134 models.
    approved: false,
    approval_source: 'approval-store',
    in_use: true,
    invocations: 16917,
    stage: 'in_use',
    blocking_reason:
      'In production use without a recorded approval decision. The evaluation exists; the sign-off does not.',
    ...over,
  };
}

function onboarding(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: [],
    funnel: {
      total: 134,
      by_stage: { candidate: 106, evaluated: 2, gated: 17, approved: 0, in_use: 9 },
      gate_pass: 20,
      gate_fail: 2,
      gate_undecidable: 3,
      not_evaluated: 109,
      in_use_unevaluated: 3,
      in_use_failing: 0,
      in_use_unapproved: 9,
      evaluated_unused: 19,
    },
    thresholds: {
      quality_floor: 0.95,
      safety_ceiling: 0.01,
      min_records: 500,
      provenance:
        'POLICY, chosen by an operator. No measurement in this account derives a quality floor or a safety ceiling.',
      describe: 'quality >= 0.95, safety <= 0.01, >= 500 records',
    },
    catalog_measured: true,
    evals_measured: true,
    invocations_measured: true,
    approvals_measured: true,
    invocations_truncated: false,
    invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true,
    source: 'bedrock-catalog + bedrock-eval-s3 + cloudwatch-logs',
    ...over,
  };
}

function staleness(over: Partial<AwsStaleness> = {}): AwsStaleness {
  return {
    status: 'fresh',
    days_since_last_eval: 0,
    last_eval_at: '2026-11-02T20:34:31.048270+00:00',
    last_eval_job: 'ava-probe-amazon-nova-pro-v1-0-202611021430',
    horizon_days: 90,
    needs_evaluation: false,
    note: 'Last evaluated 0d ago, within the 90d policy horizon.',
    ...over,
  };
}

function observation(over: Partial<AwsEvalObservation> = {}): AwsEvalObservation {
  return {
    job_name: 'ava-probe-amazon-nova-pro-v1-0-202611021430',
    created_at: '2026-11-02T20:34:31.048270+00:00',
    records_scored: 596,
    quality_mean: 0.9805,
    safety_mean: 0.0,
    scale_exceeds_unit: false,
    ...over,
  };
}

function comparison(over: Partial<AwsDriftComparison> = {}): AwsDriftComparison {
  return {
    baseline: observation({ job_name: 'baseline-job', records_scored: 50 }),
    latest: observation(),
    observation_count: 2,
    span_hours: 6360.2,
    span_days: 265,
    quality_delta: 0.0706,
    safety_delta: -0.0022,
    quality_regressed: null,
    safety_regressed: null,
    per_metric: [],
    records_comparable: false,
    record_counts: [50, 596],
    time_separated: true,
    scale_exceeds_unit: false,
    caveats: ['Sample sizes differ by 92% (50 vs 596 records), beyond the 10% policy tolerance.'],
    thresholds_applied: 'quality drop >= 0.05 or safety rise >= 0.01',
    ...over,
  };
}

function driftRow(over: Partial<AwsModelDriftRow> = {}): AwsModelDriftRow {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    display_name: 'Nova Pro',
    metric_set_key: 'e8431d3f8f2b',
    // The live judge for nova-pro's 12-metric series, read off ListEvaluationJobs
    // 2026-11-11. Half the series identity since the backend split on it that day.
    judge_key: '1:amazon.nova-pro-v1:0',
    judge_models: ['amazon.nova-pro-v1:0'],
    series_identity: 'metric set e8431d3f8f2b, scored by amazon.nova-pro-v1:0',
    metric_names: ['Coherence', 'Correctness', 'Faithfulness'],
    observation_count: 1,
    observations: [observation()],
    drift_status: 'unknown_single_observation',
    drift_status_reason: 'Only 1 scored evaluation exists, so there is nothing to compare it to.',
    drift: null,
    staleness: staleness(),
    in_use: true,
    invocations: 16917,
    lifecycle: 'ACTIVE',
    ...over,
  };
}

function depEdge(over: Partial<AwsModelDependencyEdge> = {}): AwsModelDependencyEdge {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    provenance: 'declared',
    dependent_kind: 'bedrock_agent',
    dependent_id: 'bedrock-EXAMPLEAGENTID',
    dependent_name: 'example-governance-agent',
    method: 'bedrock-agent:GetAgent.agent.foundationModel',
    attribution: null,
    ambiguous: false,
    candidates: [],
    candidate_count: null,
    invocations: null,
    window_hours: null,
    fleet_session: null,
    workloads: [],
    ...over,
  };
}

function depRow(over: Partial<AwsModelDependencyRow> = {}): AwsModelDependencyRow {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    display_name: 'Nova Pro',
    declared_edges: [],
    observed_edges: [],
    declared_count: 0,
    observed_count: 0,
    agents_unique: 0,
    agents_ambiguous: 0,
    observed_invocations: 0,
    workloads: [],
    retirement_signal: 'no_dependents_measured',
    retirement_reason:
      'every dependency read answered and named nothing, so zero dependents is a MEASURED finding',
    ...over,
  };
}

function loopModel(over: Partial<LoopModel> = {}): LoopModel {
  const spine = over.spine ?? spineRow();
  return {
    modelId: spine.model_id,
    displayName: spine.display_name,
    spine,
    driftSeries: [],
    dependencies: null,
    ...over,
  };
}

function dossierInput(over: Partial<DossierInput> = {}): DossierInput {
  const models = over.models ?? [loopModel()];
  return {
    modelId: models[0]?.modelId ?? 'amazon.nova-pro-v1:0',
    models,
    onboarding: onboarding(),
    spineMeasured: true,
    driftMeasured: true,
    dependenciesMeasured: true,
    loading: false,
    enriching: false,
    error: null,
    nowMs: NOW,
    ...over,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// MUTATION TARGET 1 — a single-observation model must never render 0.0 drift
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('driftSeriesView — one observation is UNKNOWN drift, never zero drift', () => {
  it('publishes no delta and no numeric text for a single-observation series', () => {
    const v = driftSeriesView(driftRow());

    // The values. `drift ?? 0` makes all four of these 0 / '0.0000'.
    expect(v.qualityDelta).toBeNull();
    expect(v.safetyDelta).toBeNull();
    expect(v.qualityText).toBe('No baseline yet');
    expect(v.safetyText).toBe('No baseline yet');

    // And the strings a reader actually sees must not be the reassuring ones.
    expect(v.qualityText).not.toBe('0.0000');
    expect(v.safetyText).not.toBe('0.0000');
    expect(v.summaryText).toContain('No baseline yet');
    expect(v.summaryText).toContain('UNKNOWN, not zero');
    expect(v.summaryText).not.toContain('unchanged');
    expect(v.verdictJudged).toBe(false);
    expect(v.kind).toBe('no_baseline');
  });

  it('refuses a delta even when the payload attaches a comparison to one observation', () => {
    // A hostile/buggy payload: one observation, yet a full comparison object. The guard
    // is evaluated on observation_count BEFORE `drift` is read, so this still produces no
    // number. Without that ordering the delta reaches the screen under a one-point series.
    const v = driftSeriesView(
      driftRow({ observation_count: 1, drift: comparison({ quality_delta: 0.5 }) }),
    );
    expect(v.qualityDelta).toBeNull();
    expect(v.qualityText).toBe('No baseline yet');
    expect(v.qualityText).not.toContain('0.5');
  });

  it('a never-evaluated series says so, and says something DIFFERENT from no-baseline', () => {
    const never = driftSeriesView(
      driftRow({
        metric_set_key: null,
        metric_names: [],
        observation_count: 0,
        observations: [],
        drift_status: 'unknown_never_evaluated',
        staleness: staleness({
          status: 'never_evaluated',
          days_since_last_eval: null,
          last_eval_at: null,
          last_eval_job: null,
          needs_evaluation: true,
        }),
      }),
    );
    const single = driftSeriesView(driftRow());

    expect(never.kind).toBe('never_evaluated');
    expect(never.summaryText).toContain('never evaluated');
    expect(never.stalenessDaysText).toBe('never evaluated');
    expect(never.metricSetLabel).toContain('never been evaluated');
    // The two unknowns are different pieces of work and must not share a sentence.
    expect(never.summaryText).not.toBe(single.summaryText);
  });

  it('names the JUDGE in the metric-set label, so two judges of one set are not twins', () => {
    // THE LIVE CASE. `anthropic.claude-3-7-sonnet-20250219-v1:0` has two series on metric
    // set e8431d3f8f2b, differing only in who graded them -- one of them the model
    // itself. A heading naming only the metric set renders them as two identical rows,
    // which reads as a duplicate rather than as two measurements.
    const novaGraded = driftSeriesView(driftRow({
      model_id: 'anthropic.claude-3-7-sonnet-20250219-v1:0',
      judge_key: '1:amazon.nova-pro-v1:0',
      judge_models: ['amazon.nova-pro-v1:0'],
    }));
    const selfGraded = driftSeriesView(driftRow({
      model_id: 'anthropic.claude-3-7-sonnet-20250219-v1:0',
      judge_key: '1:anthropic.claude-3-7-sonnet-20250219-v1:0',
      judge_models: ['anthropic.claude-3-7-sonnet-20250219-v1:0'],
    }));

    expect(novaGraded.metricSetLabel).toBe(
      'Metric set e8431d3f8f2b, judged by amazon.nova-pro-v1:0',
    );
    expect(selfGraded.metricSetLabel).toBe(
      'Metric set e8431d3f8f2b, judged by anthropic.claude-3-7-sonnet-20250219-v1:0',
    );
    expect(novaGraded.metricSetLabel).not.toBe(selfGraded.metricSetLabel);
    // ...and the React keys differ too, or one of the two rows never renders.
    expect(novaGraded.key).not.toBe(selfGraded.key);

    // A measured "no evaluator model" says so rather than going silent on the judge.
    const unjudged = driftSeriesView(driftRow({ judge_key: '0:', judge_models: [] }));
    expect(unjudged.metricSetLabel).toBe('Metric set e8431d3f8f2b, no LLM judge');
  });

  it('MEASURED-AND-UNCHANGED reads differently from NO-BASELINE at a glance', () => {
    // This is the pair the task calls out. Both are "nothing moved" on screen if a null
    // becomes a 0; only distinct sentences keep them apart.
    const unchanged = driftSeriesView(
      driftRow({
        observation_count: 2,
        drift_status: 'measured',
        drift: comparison({
          quality_delta: 0,
          safety_delta: 0,
          quality_regressed: false,
          safety_regressed: false,
          records_comparable: true,
          record_counts: [596, 596],
        }),
      }),
    );
    const noBaseline = driftSeriesView(driftRow());

    expect(unchanged.kind).toBe('measured');
    expect(unchanged.qualityText).toBe('0.0000');
    expect(unchanged.summaryText).toContain('Measured and unchanged');
    expect(unchanged.verdictJudged).toBe(true);

    expect(noBaseline.summaryText).not.toBe(unchanged.summaryText);
    expect(noBaseline.qualityText).not.toBe(unchanged.qualityText);
    // A measured 0 IS a result: it must not read as missing either.
    expect(unchanged.qualityText).not.toBe(NOT_MEASURED);
  });

  it('an undecidable pair publishes arithmetic with NO verdict, and says so', () => {
    const v = driftSeriesView(
      driftRow({
        observation_count: 2,
        drift_status: 'undecidable',
        drift: comparison(),
      }),
    );
    expect(v.kind).toBe('undecidable');
    expect(v.qualityText).toBe('+0.0706');
    expect(v.verdictJudged).toBe(false);
    expect(v.qualityRegressed).toBeNull();
    expect(v.safetyRegressed).toBeNull();
    expect(v.summaryText).toContain('NO verdict');
    expect(v.caveats.length).toBeGreaterThan(0);
  });

  it('carries scale_exceeds_unit off the comparison so deltas are never percentages', () => {
    // Live: metric set `fdd1be0bdc3d` (Accuracy/Robustness/Toxicity) scores 14-20.
    const v = driftSeriesView(
      driftRow({
        metric_set_key: 'fdd1be0bdc3d',
        metric_names: ['Accuracy', 'Robustness', 'Toxicity'],
        observation_count: 2,
        drift_status: 'undecidable',
        drift: comparison({ scale_exceeds_unit: true, quality_delta: -0.0116 }),
      }),
    );
    expect(v.scaleExceedsUnit).toBe(true);
    expect(v.qualityText).toBe('-0.0116');
    expect(v.qualityText).not.toContain('%');
  });

  it('refuses to chart a single observation — a line through one point is a fake trend', () => {
    const single = driftSeriesView(driftRow());
    expect(single.observationCount).toBe(1);
    expect(single.observations).toHaveLength(1);
    expect(single.chartable).toBe(false);

    const pair = driftSeriesView(
      driftRow({
        observation_count: 2,
        observations: [observation({ job_name: 'a' }), observation({ job_name: 'b' })],
        drift_status: 'measured',
        drift: comparison({ quality_delta: 0, safety_delta: 0 }),
      }),
    );
    expect(pair.chartable).toBe(true);
    expect(pair.observations).toHaveLength(2);
  });

  it('counts a MEASURED zero mean as a plottable point', () => {
    // `filter(o => o.quality_mean)` drops the real 0.0 that claude-3-5-sonnet scored,
    // which would hide the worst evaluation on the estate from its own chart.
    expect(
      plottableObservations([
        observation({ quality_mean: 0 }),
        observation({ quality_mean: 0.98 }),
      ]),
    ).toBe(2);
    expect(
      driftSeriesView(
        driftRow({
          observation_count: 2,
          observations: [observation({ quality_mean: 0 }), observation({ quality_mean: 0.98 })],
          drift_status: 'measured',
          drift: comparison(),
        }),
      ).chartable,
    ).toBe(true);
  });

  it('refuses to chart two observations whose means were never read', () => {
    expect(
      plottableObservations([
        observation({ quality_mean: null }),
        observation({ quality_mean: null }),
      ]),
    ).toBe(0);
    expect(
      driftSeriesView(
        driftRow({
          observation_count: 2,
          observations: [
            observation({ quality_mean: null }),
            observation({ quality_mean: null }),
          ],
          drift_status: 'undecidable',
          drift: comparison(),
        }),
      ).chartable,
    ).toBe(false);
    expect(MIN_PLOTTABLE_OBSERVATIONS).toBe(2);
  });

  it('keys a series on the metric set, so nova-pro renders three rows and not one', () => {
    // Measured: 4 models carry several series; nova-pro has 3. A model_id key collapses them.
    const keys = [
      driftSeriesView(driftRow({ metric_set_key: 'e8431d3f8f2b' })).key,
      driftSeriesView(driftRow({ metric_set_key: 'fdd1be0bdc3d' })).key,
      driftSeriesView(driftRow({ metric_set_key: '04fc98b3a448' })).key,
    ];
    expect(new Set(keys).size).toBe(3);
  });
});

describe('driftSection — an empty list is ambiguous and the flag is the disambiguator', () => {
  const method = 'GET /govern/model-drift';

  it('empty + read ANSWERED means the model has genuinely never been evaluated', () => {
    const s = driftSection({ series: [], driftMeasured: true, enriching: false, method });
    expect(s.state).toBe('never_evaluated');
    expect(s.read).toBe('measured');
    expect(s.emptyExplanation).toContain('ANSWERED');
    expect(badgeLive(s.read)).toBe(true);
  });

  it('empty + read FAILED means we could not look, and must not claim "unchanged"', () => {
    const s = driftSection({ series: [], driftMeasured: false, enriching: false, method });
    expect(s.state).toBe('read_failed');
    expect(s.read).toBe('not_measured');
    expect(s.emptyExplanation).toContain('did NOT answer');
    expect(badgeLive(s.read)).toBe(false);
  });

  it('the two empty explanations are DIFFERENT strings', () => {
    // If a refactor collapses them, 109 never-evaluated models and a blind read render
    // identically, which is the exact defect the hook's trap 2 documents.
    const answered = driftSection({ series: [], driftMeasured: true, enriching: false, method });
    const failed = driftSection({ series: [], driftMeasured: false, enriching: false, method });
    expect(answered.emptyExplanation).not.toBe(failed.emptyExplanation);
    expect(answered.state).not.toBe(failed.state);
  });

  it('in flight is a third state and borrows neither verdict', () => {
    const s = driftSection({ series: [], driftMeasured: false, enriching: true, method });
    expect(s.state).toBe('reading');
    expect(s.read).toBe('reading');
    expect(badgeLive(s.read)).toBe(false);
  });

  it('withholds series handed over by a source that disclaims itself', () => {
    // Symmetry with `dependencySection`. Unreachable through the hook (which nulls non-live
    // rows before grouping) and guarded anyway, because the asymmetry is what a refactor
    // loses. Crossing the branch matters: non-empty series AND driftMeasured false.
    const s = driftSection({
      series: [driftRow()],
      driftMeasured: false,
      enriching: false,
      method,
    });
    expect(s.state).toBe('read_failed');
    expect(s.series).toEqual([]);
    expect(s.seriesCount).toBe(0);
    expect(s.read).toBe('not_measured');
    expect(badgeLive(s.read)).toBe(false);
    expect(s.emptyExplanation).toContain('NOT live');
    expect(s.emptyExplanation).not.toContain('never been evaluated');
  });

  it('counts the series it was given', () => {
    const s = driftSection({
      series: [driftRow({ metric_set_key: 'a' }), driftRow({ metric_set_key: 'b' })],
      driftMeasured: true,
      enriching: false,
      method,
    });
    expect(s.state).toBe('series');
    expect(s.seriesCount).toBe(2);
    expect(s.emptyExplanation).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// MUTATION TARGET 2 — a null approval is UNKNOWN, and `false` is "no decision", never
// "rejected"
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('approvalState — no state in this module means rejected', () => {
  it('null approval is UNKNOWN, not rejected and not unapproved', () => {
    const s = approvalState({ approved: null, approvalsMeasured: true });
    expect(s).toBe('unknown');
    expect(APPROVAL_LABEL[s]).toBe('Unknown — the approval read did not answer');
    // The three strings a wrong implementation would produce.
    expect(APPROVAL_LABEL[s]).not.toMatch(/reject/i);
    expect(APPROVAL_LABEL[s]).not.toMatch(/denied/i);
    expect(APPROVAL_LABEL[s]).not.toMatch(/^Not approved$/i);
    expect(APPROVAL_REASON[s]).toContain('neither approved nor unapproved');
  });

  it('undefined approval is UNKNOWN too', () => {
    expect(approvalState({ approved: undefined, approvalsMeasured: true })).toBe('unknown');
  });

  it('`false` from a store that ANSWERED means NO RECORDED APPROVAL, not rejected', () => {
    // Measured 2026-11-03: this is the live state of all 134 models.
    const s = approvalState({ approved: false, approvalsMeasured: true });
    expect(s).toBe('no_approval_recorded');
    expect(APPROVAL_LABEL[s]).toBe('No recorded approval');
    expect(APPROVAL_LABEL[s]).not.toMatch(/reject/i);
    expect(APPROVAL_REASON[s]).toContain('NOT a rejection');
    // Amber, never red: red says "this model was turned down".
    expect(APPROVAL_CLASS[s]).toContain('amber');
    expect(APPROVAL_CLASS[s]).not.toContain('rose');
    expect(APPROVAL_CLASS[s]).not.toContain('red');
  });

  it('does NOT claim "no decision recorded" — the field cannot prove that', () => {
    // The correction this block defends, found by reading
    // govern_model_onboarding_service.py:329 rather than the backend's prose. The wire
    // field is `status.lower() === "approved"`, so a DECLINED row and NO row both arrive
    // as `false`. "No approval decision recorded" excludes the declined case and is the
    // FLATTERING reading: "nobody has looked yet" is softer than "somebody declined".
    const s = approvalState({ approved: false, approvalsMeasured: true });
    expect(s).not.toBe('no_decision_recorded');
    expect(APPROVAL_LABEL[s]).not.toMatch(/no (approval )?decision/i);
    expect(APPROVAL_REASON[s]).not.toMatch(/no (approval )?decision/i);
    // And the limit of the measurement is stated, not left to the reader.
    expect(APPROVAL_AMBIGUITY_NOTE).toContain('status="approved"');
    expect(APPROVAL_AMBIGUITY_NOTE).toContain('cannot tell them apart');
    expect(APPROVAL_AMBIGUITY_NOTE).toContain('never as "no decision taken"');
  });

  it('attaches the ambiguity note to that arm ONLY', () => {
    const noApproval = deriveDossier(dossierInput());
    expect(noApproval.approval?.state).toBe('no_approval_recorded');
    expect(noApproval.approval?.ambiguityNote).toBe(APPROVAL_AMBIGUITY_NOTE);

    const approved = deriveDossier(
      dossierInput({ models: [loopModel({ spine: spineRow({ approved: true }) })] }),
    );
    expect(approved.approval?.state).toBe('approved');
    expect(approved.approval?.ambiguityNote).toBeNull();

    const unknown = deriveDossier(
      dossierInput({ onboarding: onboarding({ approvals_measured: false }) }),
    );
    expect(unknown.approval?.ambiguityNote).toBeNull();
  });

  it('the approved arm publishes the any-approval-wins rule', () => {
    // govern_model_onboarding_service.py:335 — `out[cid] = out.get(cid, False) or approved`.
    // A later denial does not erase an earlier approval, and the surface says so rather
    // than implying the field is a current-state verdict.
    expect(APPROVAL_REASON.approved).toContain('any approval wins');
  });

  it('a failed approval read beats any row value', () => {
    // The row still says false; the response says the store did not answer. The response
    // wins, because a row value from a dead read is not evidence.
    expect(approvalState({ approved: false, approvalsMeasured: false })).toBe('unknown');
    expect(approvalState({ approved: true, approvalsMeasured: false })).toBe('unknown');
  });

  it('only an explicit true is approved', () => {
    expect(approvalState({ approved: true, approvalsMeasured: true })).toBe('approved');
  });

  it('the state union has exactly three members and none of them is a rejection', () => {
    // Structural, not stylistic: a `rejected` arm cannot be rendered because it does not
    // exist. This assertion is what notices if someone adds one.
    const keys = Object.keys(APPROVAL_LABEL).sort();
    expect(keys).toEqual(['approved', 'no_approval_recorded', 'unknown']);
    for (const text of Object.values(APPROVAL_LABEL)) {
      expect(text).not.toMatch(/reject|denied|refused/i);
    }
  });

  it('publishes a numerator and a denominator, and NO ratio', () => {
    const line = approvalEstateLine(onboarding().funnel);
    expect(line).toBe('0 of 134 model(s) in this population carry a recorded approval.');
    // Same correction as the row-level label: the funnel counts approvals, not decisions.
    expect(line).not.toMatch(/decision/i);
    // "0%" over a store holding zero decisions is a fabricated pipeline statistic.
    expect(line).not.toContain('%');
  });

  it('treats an OMITTED histogram bucket as a measured zero, which is the only `?? 0` here', () => {
    // `by_stage` is a Partial<Record<...>>: the backend omits a stage with no members, and
    // the buckets partition a separately published `total`. So an absent key is a measured
    // zero, exactly as modelOnboardingDerive.stageCounts already treats it. The UNMEASURED
    // case is a missing funnel, asserted in the next test.
    const line = approvalEstateLine({ ...onboarding().funnel, by_stage: { candidate: 134 } });
    expect(line).toBe('0 of 134 model(s) in this population carry a recorded approval.');
  });

  it('returns null rather than a zero line when the funnel was not published', () => {
    expect(approvalEstateLine(null)).toBeNull();
    expect(approvalEstateLine(undefined)).toBeNull();
  });
});

describe('the dossier approval section', () => {
  it('renders the live state as UNKNOWN-flavoured absence and names the enforcement gap', () => {
    const d = deriveDossier(dossierInput());
    expect(d.approval?.state).toBe('no_approval_recorded');
    expect(d.approval?.approved).toBe(false);
    expect(d.approval?.source).toBe('approval-store');
    // In production with no sign-off: a PROCESS finding, flagged as one.
    expect(d.approval?.processGap).toBe(true);
    expect(d.approval?.enforcementGap).toBe(ENFORCEMENT_GAP);
    expect(d.approval?.enforcementGap).toContain('no enforcement rung');
    expect(d.approval?.read).toBe('measured');
  });

  it('does not call a model with no traffic a process gap', () => {
    const d = deriveDossier(
      dossierInput({ models: [loopModel({ spine: spineRow({ in_use: false }) })] }),
    );
    expect(d.approval?.state).toBe('no_approval_recorded');
    expect(d.approval?.processGap).toBe(false);
  });

  it('does not call a model whose production use is UNKNOWN a process gap', () => {
    // CAUGHT BY A SURVIVING MUTATION, not by inspection: `row.in_use !== false` passed the
    // whole suite, because no fixture paired a null `in_use` with an answering approval
    // store. A null in_use must not manufacture "in production without a sign-off" — that
    // is a finding invented out of a failed invocation read.
    const d = deriveDossier(
      dossierInput({
        onboarding: onboarding({ invocations_measured: false }),
        models: [loopModel({ spine: spineRow({ in_use: null, invocations: null }) })],
      }),
    );
    expect(d.approval?.state).toBe('no_approval_recorded');
    expect(d.usage?.state).toBe('not_measured');
    expect(d.approval?.processGap).toBe(false);
  });

  it('goes UNKNOWN when the approval store did not answer', () => {
    const d = deriveDossier(
      dossierInput({ onboarding: onboarding({ approvals_measured: false }) }),
    );
    expect(d.approval?.state).toBe('unknown');
    expect(d.approval?.read).toBe('not_measured');
    expect(badgeLive(d.approval!.read)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// MUTATION TARGET 3 — a null dependency row is "we could not look", never "no dependents"
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('dependencySection — null is not none, and only one arm is safe to retire', () => {
  const method = 'GET /govern/model-dependencies';

  it('a null row is COULD NOT LOOK: every count null, nothing safe to retire', () => {
    const s = dependencySection({
      row: null,
      dependenciesMeasured: false,
      enriching: false,
      method,
    });
    expect(s.state).toBe('could_not_look');
    expect(s.safeToRetire).toBe(false);
    // `deps ?? {declared_count: 0, observed_count: 0}` makes these four 0 — a green light.
    expect(s.declaredCount).toBeNull();
    expect(s.observedCount).toBeNull();
    expect(s.observedInvocations).toBeNull();
    expect(s.observedInvocationsText).toBe(NOT_MEASURED);
    expect(s.observedInvocationsText).not.toBe('0');
    expect(s.statement).toContain('WE COULD NOT LOOK');
    expect(s.statement).toContain('NOT "no dependents"');
    expect(s.read).toBe('not_measured');
    expect(badgeLive(s.read)).toBe(false);
  });

  it('the could-not-look statement differs from the measured-none statement', () => {
    // These are the two sentences the whole retirement decision turns on. If a refactor
    // ever makes them equal, "unsafe to retire" and "safe to retire" look the same.
    const blind = dependencySection({
      row: null,
      dependenciesMeasured: false,
      enriching: false,
      method,
    });
    const measuredNone = dependencySection({
      row: depRow(),
      dependenciesMeasured: true,
      enriching: false,
      method,
    });
    expect(blind.statement).not.toBe(measuredNone.statement);
    expect(blind.safeToRetire).not.toBe(measuredNone.safeToRetire);
    expect(blind.retirementLabel).not.toBe(measuredNone.retirementLabel);
  });

  it('a MEASURED zero is a retire signal and says it is measured', () => {
    const s = dependencySection({
      row: depRow(),
      dependenciesMeasured: true,
      enriching: false,
      method,
    });
    expect(s.state).toBe('measured');
    expect(s.safeToRetire).toBe(true);
    expect(s.declaredCount).toBe(0);
    expect(s.observedCount).toBe(0);
    expect(s.observedInvocationsText).toBe('0');
    expect(s.statement).toContain('MEASURED finding');
    expect(s.retirementLabel).toBe('No dependents (measured)');
  });

  it('a row arriving from a NOT-LIVE source is still "could not look"', () => {
    // A row is not evidence when its source disclaims itself. Without this check a
    // non-live payload hands a retirement green light straight to the UI.
    const s = dependencySection({
      row: depRow(),
      dependenciesMeasured: false,
      enriching: false,
      method,
    });
    expect(s.state).toBe('could_not_look');
    expect(s.safeToRetire).toBe(false);
    expect(s.declaredCount).toBeNull();
  });

  it('has_dependents is never safe to retire, and preserves ambiguity', () => {
    const s = dependencySection({
      row: depRow({
        declared_edges: [depEdge()],
        observed_edges: [
          depEdge({
            provenance: 'observed',
            dependent_kind: 'execution_role',
            ambiguous: true,
            invocations: 151,
            window_hours: 720,
            attribution: 'ambiguous',
            candidates: ['agent-a', 'agent-b'],
            candidate_count: 2,
          }),
        ],
        declared_count: 1,
        observed_count: 1,
        agents_unique: 1,
        agents_ambiguous: 1,
        observed_invocations: 151,
        retirement_signal: 'has_dependents',
        retirement_reason: '1 declared and 1 observed edge(s) found',
      }),
      dependenciesMeasured: true,
      enriching: false,
      method,
    });
    expect(s.safeToRetire).toBe(false);
    expect(s.ambiguousEdgeCount).toBe(1);
    expect(s.windowHours).toBe(720);
    expect(s.observedInvocations).toBe(151);
  });

  it('an UNKNOWN retirement signal is not safe to retire either', () => {
    const s = dependencySection({
      row: depRow({
        retirement_signal: 'unknown',
        retirement_reason: 'a dependency read did not answer',
      }),
      dependenciesMeasured: true,
      enriching: false,
      method,
    });
    expect(s.state).toBe('measured');
    expect(s.safeToRetire).toBe(false);
    expect(s.retirementLabel).toContain('could not look');
  });

  it('a cold load is a legible READING state, not an empty one', () => {
    // Measured: 213s cold, 0.02s warm. A first load must not look like a failure.
    const s = dependencySection({
      row: null,
      dependenciesMeasured: false,
      enriching: true,
      method,
    });
    expect(s.state).toBe('reading');
    expect(s.read).toBe('reading');
    expect(s.safeToRetire).toBe(false);
    expect(s.statement).toContain('213s cold');
  });

  it('the dossier threads a null dependency row through as could-not-look', () => {
    const d = deriveDossier(
      dossierInput({ dependenciesMeasured: false, models: [loopModel()] }),
    );
    expect(d.dependencies?.state).toBe('could_not_look');
    expect(d.dependencies?.safeToRetire).toBe(false);
    expect(d.degraded.join(' ')).toContain('never "nothing depends on it"');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// LIFECYCLE — two dates from two fields, and neither may be sourced from the other
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('lifecycle — legacy_at is the announcement, eol_date is the sunset', () => {
  /**
   * The measured ai21.jamba-1-5-large-v1:0 pair, 2026-11-03. Deliberately the widest gap
   * available on this account relative to the fixed clock: one date is 161 days BEHIND
   * `NOW` and the other is 22 days AHEAD of it, with OPPOSITE SIGNS. So every one of the
   * four swap mutations — reading either date from the other field, or counting either
   * direction from the wrong one — flips a sign and cannot pass.
   */
  const JAMBA_LEGACY_AT = '2026-05-26T08:00:00+00:00';
  const JAMBA_EOL_AT = '2026-11-26T08:00:00+00:00';

  it('reads the two dates from the two fields and counts only from the sunset', () => {
    const d = deriveDossier(
      dossierInput({
        models: [
          loopModel({
            spine: spineRow({
              model_id: 'ai21.jamba-1-5-large-v1:0',
              lifecycle: 'LEGACY',
              legacy_at: JAMBA_LEGACY_AT,
              eol_date: JAMBA_EOL_AT,
              in_use: false,
            }),
          }),
        ],
      }),
    );
    expect(d.lifecycle?.bucket).toBe('LEGACY');

    // ── THE SUNSET: forward, positive, from `eol_date` ──
    // The load-bearing pair. `endOfLifeAt = row.legacy_at` yields 2026-05-26 here, and
    // its countdown is -161, so both assertions fail rather than one.
    expect(d.lifecycle?.endOfLifeAt).toBe(JAMBA_EOL_AT);
    expect(d.lifecycle?.endOfLifeAtText).toBe(JAMBA_EOL_AT);
    expect(d.lifecycle?.daysToEndOfLife).toBe(22);
    expect(d.lifecycle?.daysToEndOfLifeText).toBe('in 22 day(s)');
    // Still serving. A past-EOL claim about a model with three weeks left would be the
    // old bug's exact output.
    expect(d.lifecycle?.pastEndOfLife).toBe(false);
    expect(d.lifecycle?.daysToEndOfLifeText).not.toContain('ago');

    // ── THE ANNOUNCEMENT: backward, elapsed, from `legacy_at` ──
    expect(d.lifecycle?.legacyAt).toBe(JAMBA_LEGACY_AT);
    expect(d.lifecycle?.daysSinceLegacy).toBe(161);
    expect(d.lifecycle?.daysSinceLegacyText).toBe('161 day(s) ago');
    expect(d.lifecycle?.daysSinceLegacyText).not.toContain('remaining');

    // ── AND THEY ARE NOT THE SAME DATE ──
    // Pinned as its own assertion so a future fixture that sets both fields to one string
    // fails HERE, loudly, instead of silently disarming every assertion above.
    expect(d.lifecycle?.legacyAt).not.toBe(d.lifecycle?.endOfLifeAt);

    // ── THE NOTE: names the measured field, and no longer lies about the API ──
    expect(d.lifecycle?.endOfLifeNote).toBe(eolPublishedNote(JAMBA_EOL_AT, 22));
    expect(d.lifecycle?.endOfLifeNote).toContain('endOfLifeTime');
    expect(d.lifecycle?.endOfLifeNote).toContain('2026-11-26');
    expect(d.lifecycle?.endOfLifeNote).toContain('22 day(s) away');
    expect(d.lifecycle?.endOfLifeNote).not.toBe(NO_EOL_PUBLISHED);
    // The retired workaround's three claims, each of which is now FALSE and each of which
    // was RENDERED. If any reappears in a rewrite, this fails.
    expect(d.lifecycle?.endOfLifeNote).not.toContain('No sunset date is shown');
    expect(d.lifecycle?.endOfLifeNote).not.toContain('/govern/models/continuity');
    expect(d.lifecycle?.endOfLifeNote).not.toContain('six months');
  });

  it('a sunset that has PASSED is reported as past, never clamped to today or to zero', () => {
    // Real dates, moved clock. No model on this account has passed its end of life yet,
    // so the honest way to cross the boundary is to advance the INJECTED clock over a
    // measured date rather than invent one. 2026-12-25 is 29 days past the real
    // ai21.jamba-1-5-large-v1:0 sunset and 213 days past its legacy mark.
    const d = deriveDossier(
      dossierInput({
        nowMs: Date.parse('2026-12-25T12:00:00Z'),
        models: [
          loopModel({
            spine: spineRow({
              model_id: 'ai21.jamba-1-5-large-v1:0',
              lifecycle: 'LEGACY',
              legacy_at: JAMBA_LEGACY_AT,
              eol_date: JAMBA_EOL_AT,
              in_use: true,
            }),
          }),
        ],
      }),
    );
    expect(d.lifecycle?.daysToEndOfLife).toBe(-29);
    expect(d.lifecycle?.daysToEndOfLifeText).toBe('29 day(s) ago');
    expect(d.lifecycle?.pastEndOfLife).toBe(true);
    // The three flattering collapses, each pinned shut. `Math.max(0, n)` and `?? 0` both
    // produce 0, and 0 formats as 'today' — a model 29 days dead reading as sunsetting
    // today is a softer lie than the one this module started with, not a safer one.
    expect(d.lifecycle?.daysToEndOfLife).not.toBe(0);
    expect(d.lifecycle?.daysToEndOfLifeText).not.toBe(TODAY);
    expect(d.lifecycle?.daysToEndOfLifeText).not.toBe(NOT_PUBLISHED);
    expect(d.lifecycle?.endOfLifeNote).toContain('PASSED 29 day(s) ago');

    // The alert escalates by TITLE, because `critical` is already the top tone.
    const alert = d.alerts.find((a) => a.id === 'legacy-in-production');
    expect(alert?.title).toContain('PAST its end of life');
    expect(alert?.provenance).toContain('endOfLifeTime');
  });

  it('a sunset earlier TODAY is both "today" and already past', () => {
    // The boundary the flag branches on, crossed with a real date and a moved clock:
    // 6 hours after the measured ai21.jamba-1-5-large-v1:0 sunset. The day count truncates
    // to 0 — correctly, it IS today — so `pastEndOfLife` cannot be derived from
    // `daysToEndOfLife < 0` without reporting a model that stopped serving this morning as
    // still serving. Without this case that mutation survives.
    const d = deriveDossier(
      dossierInput({
        nowMs: Date.parse('2026-11-26T14:00:00Z'),
        models: [
          loopModel({
            spine: spineRow({
              model_id: 'ai21.jamba-1-5-large-v1:0',
              lifecycle: 'LEGACY',
              legacy_at: JAMBA_LEGACY_AT,
              eol_date: JAMBA_EOL_AT,
              in_use: true,
            }),
          }),
        ],
      }),
    );
    expect(d.lifecycle?.daysToEndOfLife).toBe(0);
    expect(d.lifecycle?.daysToEndOfLifeText).toBe(TODAY);
    expect(d.lifecycle?.pastEndOfLife).toBe(true);
    expect(d.alerts.find((a) => a.id === 'legacy-in-production')?.title).toContain(
      'PAST its end of life',
    );
  });

  it('no published sunset is a MEASURED ABSENCE, and never a countdown of zero', () => {
    // The ACTIVE case — 208 of 216 catalog rows. This is the single most dangerous null in
    // the section: `?? 0` here publishes "sunsets today" for the entire healthy estate.
    const d = deriveDossier(dossierInput());
    expect(d.lifecycle?.bucket).toBe('ACTIVE');
    expect(d.lifecycle?.endOfLifeAt).toBeNull();
    expect(d.lifecycle?.endOfLifeAtText).toBe(NOT_PUBLISHED);
    expect(d.lifecycle?.daysToEndOfLife).toBeNull();
    expect(d.lifecycle?.daysToEndOfLife).not.toBe(0);
    expect(d.lifecycle?.daysToEndOfLifeText).toBe(NOT_PUBLISHED);
    expect(d.lifecycle?.daysToEndOfLifeText).not.toBe(TODAY);
    // A null date can never be "past". `(days ?? 0) <= 0` would make this true for every
    // ACTIVE model at once.
    expect(d.lifecycle?.pastEndOfLife).toBe(false);
    // And the sentence describes the ABSENCE truthfully rather than describing the field.
    expect(d.lifecycle?.endOfLifeNote).toBe(NO_EOL_PUBLISHED);
    expect(d.lifecycle?.endOfLifeNote).toContain('0 of 208 ACTIVE models');
    expect(d.lifecycle?.endOfLifeNote).toContain('measured absence, not a failed read');
  });

  it('LEGACY + measured production use is the sharpest row and gets its own alert', () => {
    // Live: anthropic.claude-sonnet-4-5-20250929-v1:0, 161 invocations, LEGACY. Its
    // measured pair is legacyTime 2026-10-08 / endOfLifeTime 2027-04-08 — so at the fixed
    // clock this model is 26 days deprecated and 155 days from its sunset, and it is
    // STILL SERVING. The backend's own blocking_reason for it mentions approval and NOT
    // the deprecation, which is exactly why this alert is additive rather than a second
    // opinion.
    const d = deriveDossier(
      dossierInput({
        models: [
          loopModel({
            spine: spineRow({
              model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
              lifecycle: 'LEGACY',
              legacy_at: '2026-10-08T08:00:00+00:00',
              eol_date: '2027-04-08T08:00:00+00:00',
              in_use: true,
              invocations: 161,
              gate_verdict: 'undecidable',
            }),
          }),
        ],
      }),
    );
    expect(d.lifecycle?.legacyInProduction).toBe(true);
    expect(d.lifecycle?.legacyUsageUnknown).toBe(false);
    // A second real pair, whose gap differs from the jamba fixture's, so neither date can
    // be satisfied by deriving it from the other with a constant offset.
    expect(d.lifecycle?.daysSinceLegacy).toBe(26);
    expect(d.lifecycle?.daysToEndOfLife).toBe(155);
    expect(d.lifecycle?.pastEndOfLife).toBe(false);

    const alert = d.alerts.find((a) => a.id === 'legacy-in-production');
    expect(alert).toBeDefined();
    expect(alert?.tone).toBe('critical');
    expect(alert?.provenance).toContain('spine.lifecycle');
    // The alert must not pass as a backend verdict.
    expect(alert?.provenance).toContain('AVA');
    // Deprecated and serving, but NOT yet past its sunset — the title must not claim it.
    expect(alert?.title).not.toContain('PAST its end of life');
    // The alert carries the sunset and dates it, where it used to carry the explanation
    // for having no date at all.
    expect(alert?.detail).toContain('26 day(s) ago');
    expect(alert?.detail).toContain('2027-04-08');
    expect(alert?.detail).toContain('155 day(s) away');
    // Tone is critical even though the gate verdict is `undecidable`, because serving
    // traffic on a deprecated model is a dated outage.
    expect(d.blocker?.tone).toBe('critical');
  });

  it('LEGACY with an unmeasured in_use is a WEAKER, separate statement', () => {
    const d = deriveDossier(
      dossierInput({
        onboarding: onboarding({ invocations_measured: false }),
        models: [
          loopModel({
            spine: spineRow({
              lifecycle: 'LEGACY',
              legacy_at: '2026-10-08T08:00:00+00:00',
              eol_date: '2027-04-08T08:00:00+00:00',
              in_use: null,
            }),
          }),
        ],
      }),
    );
    expect(d.lifecycle?.legacyInProduction).toBe(false);
    expect(d.lifecycle?.legacyUsageUnknown).toBe(true);
    const ids = d.alerts.map((a) => a.id);
    expect(ids).toContain('legacy-usage-unknown');
    expect(ids).not.toContain('legacy-in-production');
    expect(d.alerts.find((a) => a.id === 'legacy-usage-unknown')?.tone).toBe('warning');
  });

  it('an absent lifecycle status is UNREPORTED, never a green ACTIVE', () => {
    // 10 of 134 models publish no status. `|| 'ACTIVE'` painted those green four times
    // in this repo's history.
    const d = deriveDossier(
      dossierInput({ models: [loopModel({ spine: spineRow({ lifecycle: null }) })] }),
    );
    expect(d.lifecycle?.bucket).toBe('UNREPORTED');
    expect(d.lifecycle?.label).toBe('Not reported');
    expect(d.lifecycle?.label).not.toBe('Active');
    expect(d.lifecycle?.legacyInProduction).toBe(false);
  });

  it('no legacy date renders as not-published, never as "today"', () => {
    const d = deriveDossier(dossierInput());
    expect(d.lifecycle?.legacyAt).toBeNull();
    expect(d.lifecycle?.legacyAtText).toBe(NOT_PUBLISHED);
    expect(d.lifecycle?.daysSinceLegacy).toBeNull();
    expect(d.lifecycle?.daysSinceLegacyText).toBe(NOT_MEASURED);
    expect(d.lifecycle?.daysSinceLegacyText).not.toBe(TODAY);
  });
});

describe('wholeDaysBetween / formatDaysAgo', () => {
  it('a real 0 is TODAY and is not falsy', () => {
    expect(wholeDaysBetween('2026-11-03T00:00:00Z', NOW)).toBe(0);
    expect(formatDaysAgo(0)).toBe(TODAY);
    expect(formatDaysAgo(0)).not.toBe(NOT_MEASURED);
  });

  it('null and an unparseable date are both not-measured, never 0', () => {
    expect(wholeDaysBetween(null, NOW)).toBeNull();
    expect(wholeDaysBetween(undefined, NOW)).toBeNull();
    expect(wholeDaysBetween('', NOW)).toBeNull();
    // `new Date('not-a-date').getTime()` is NaN, and NaN formatted with `|| 0` is "today".
    expect(wholeDaysBetween('not-a-date', NOW)).toBeNull();
    expect(formatDaysAgo(null)).toBe(NOT_MEASURED);
  });

  it('a future date reads as future, not as a huge elapsed count', () => {
    expect(wholeDaysBetween('2026-11-13T12:00:00Z', NOW)).toBe(-10);
    expect(formatDaysAgo(-10)).toBe('in 10 day(s)');
  });
});

describe('wholeDaysUntil / formatDaysUntil / instantHasPassed — the forward countdown', () => {
  it('counts whole days forward and does NOT round a partial day up', () => {
    // The real ai21.jamba-1-5-large-v1:0 sunset against the fixed clock: 22d 20h away.
    // `-wholeDaysBetween(...)` returns 23 here — it negates a floor, which is a ceil — and
    // 23 is a day this model does not have.
    expect(wholeDaysUntil('2026-11-26T08:00:00+00:00', NOW)).toBe(22);
    expect(wholeDaysBetween('2026-11-26T08:00:00+00:00', NOW)).toBe(-23);
    expect(formatDaysUntil(22)).toBe('in 22 day(s)');
  });

  it('does not round a partial ELAPSED day up either, which Math.floor does', () => {
    // 29d 4h past. `Math.floor(-29.17)` is -30 — it over-reports how long a model has
    // been dead, which is the wrong direction for a date a customer will check.
    const past = Date.parse('2026-12-25T12:00:00Z');
    expect(wholeDaysUntil('2026-11-26T08:00:00+00:00', past)).toBe(-29);
    expect(formatDaysUntil(-29)).toBe('29 day(s) ago');
    expect(formatDaysUntil(-29)).not.toContain('in ');
  });

  it('a real 0 is TODAY, and -0 cannot leak out as a second kind of zero', () => {
    expect(wholeDaysUntil('2026-11-03T18:00:00Z', NOW)).toBe(0);
    // Six hours PAST. `Math.trunc` yields `-0`, and `Object.is(-0, 0)` is false — which is
    // what `toBe` uses, so an un-normalised -0 would make this assertion fail.
    expect(wholeDaysUntil('2026-11-03T06:00:00Z', NOW)).toBe(0);
    expect(formatDaysUntil(0)).toBe(TODAY);
    expect(formatDaysUntil(0)).not.toBe(NOT_PUBLISHED);
  });

  it('a null date is NOT PUBLISHED, and never a countdown of zero', () => {
    expect(wholeDaysUntil(null, NOW)).toBeNull();
    expect(wholeDaysUntil(undefined, NOW)).toBeNull();
    expect(wholeDaysUntil('', NOW)).toBeNull();
    expect(wholeDaysUntil('not-a-date', NOW)).toBeNull();
    expect(formatDaysUntil(null)).toBe(NOT_PUBLISHED);
    expect(formatDaysUntil(null)).not.toBe(TODAY);
    // And NOT 'not measured': AWS answered. 0 of 208 ACTIVE models carry the field, so an
    // absent sunset is a measured absence rather than a failed look.
    expect(formatDaysUntil(null)).not.toBe(NOT_MEASURED);
  });

  it('instantHasPassed is false for an absent date and true inside the first day past', () => {
    // An absent date is NEVER a breach.
    expect(instantHasPassed(null, NOW)).toBe(false);
    expect(instantHasPassed(undefined, NOW)).toBe(false);
    expect(instantHasPassed('', NOW)).toBe(false);
    expect(instantHasPassed('not-a-date', NOW)).toBe(false);
    // Future: not passed.
    expect(instantHasPassed('2026-11-26T08:00:00+00:00', NOW)).toBe(false);
    // Six hours past. The day count truncates to 0, so `daysToEndOfLife < 0` would report
    // a model that stopped serving this morning as still serving. The instant does not.
    expect(wholeDaysUntil('2026-11-03T06:00:00Z', NOW)).toBe(0);
    expect(instantHasPassed('2026-11-03T06:00:00Z', NOW)).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// EVIDENCE — a measured zero is a result; an off-scale mean is never a percentage
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('meanDisplay', () => {
  it('null has NO numeric fallback — the most flattering lie on an inverted metric', () => {
    const m = meanDisplay(null, false);
    expect(m.value).toBeNull();
    expect(m.text).toBe(NOT_MEASURED);
    expect(m.measured).toBe(false);
    expect(m.isPercent).toBe(false);
    // The two strings a `?? 0` produces.
    expect(m.text).not.toBe('0.0%');
    expect(m.text).not.toBe('0.0000');
    expect(meanDisplay(undefined, false).text).toBe(NOT_MEASURED);
  });

  it('a MEASURED zero renders as a number, because it is the worst real result here', () => {
    // Live: anthropic.claude-3-5-sonnet-20240620-v1:0 has quality_mean 0.0 from a real
    // scored job, and it is why that model fails the gate. `value || NOT_MEASURED` erases it.
    const m = meanDisplay(0, false);
    expect(m.value).toBe(0);
    expect(m.measured).toBe(true);
    expect(m.text).toBe('0.0%');
    expect(m.text).not.toBe(NOT_MEASURED);
  });

  it('an off-scale mean is raw, never a percentage', () => {
    // Robustness scores 14-20 on metric set fdd1be0bdc3d. *100 publishes "1400.0%".
    const m = meanDisplay(14.2, true);
    expect(m.isPercent).toBe(false);
    expect(m.text).toBe('14.2000');
    expect(m.text).not.toContain('%');
  });

  it('an on-scale mean is a percentage', () => {
    expect(meanDisplay(0.9873, false).text).toBe('98.7%');
    // Pinned deliberately: `0.9805 * 100` is 98.04999999999999 in IEEE-754, so `toFixed(1)`
    // floors to 98.0 rather than rounding to 98.1. Asserted rather than worked around —
    // one tenth of a point does not change a reading, and a surprised future author should
    // find the explanation here instead of "fixing" it with a rounding helper.
    expect(meanDisplay(0.9805, false).text).toBe('98.0%');
  });
});

describe('the dossier evidence section', () => {
  it('publishes the records numerator beside the POLICY minimum', () => {
    const d = deriveDossier(dossierInput());
    expect(d.evidence?.recordsScored).toBe(596);
    expect(d.evidence?.policyMinimumRecords).toBe(500);
    expect(d.evidence?.recordsMeetPolicyMinimum).toBe(true);
    expect(d.evidence?.bestJobName).toBe('ava-probe-amazon-nova-pro-v1-0-202611021430');
  });

  it('withholds the policy comparison when either side is unknown', () => {
    // A `false` here would be a fabricated shortfall: nobody measured the records.
    const d = deriveDossier(
      dossierInput({
        models: [
          loopModel({
            spine: spineRow({
              evaluated: false,
              eval_job_count: 0,
              best_job_name: null,
              quality_mean: null,
              safety_mean: null,
              records_scored: null,
              metric_set_size: null,
              gate_verdict: 'not_evaluated',
            }),
          }),
        ],
      }),
    );
    expect(d.evidence?.recordsMeetPolicyMinimum).toBeNull();
    expect(d.evidence?.recordsText).toBe(NOT_MEASURED);
    expect(d.evidence?.recordsText).not.toBe('0');
    expect(d.evidence?.quality.text).toBe(NOT_MEASURED);
    expect(d.evidence?.safety.text).toBe(NOT_MEASURED);
    expect(d.evidence?.bestJobText).toBe('no completed job');
    expect(d.evidence?.read).toBe('not_measured');
  });

  it('also withholds it when the thresholds were not published', () => {
    const d = deriveDossier(dossierInput({ onboarding: onboarding({ thresholds: null }) }));
    expect(d.evidence?.policyMinimumRecords).toBeNull();
    expect(d.evidence?.recordsMeetPolicyMinimum).toBeNull();
    expect(d.gate?.thresholdProvenance).toBeNull();
  });

  it('raises the off-scale alert from the spine flag', () => {
    const d = deriveDossier(
      dossierInput({
        models: [loopModel({ spine: spineRow({ scale_exceeds_unit: true, quality_mean: 17.4 }) })],
      }),
    );
    expect(d.evidence?.quality.text).toBe('17.4000');
    expect(d.evidence?.scaleWarning).toContain('must not be rendered as percentages');
    expect(d.alerts.map((a) => a.id)).toContain('off-scale-metrics');
  });

  it('raises the off-scale alert from a drift comparison even when the spine says otherwise', () => {
    const drift = driftSection({
      series: [
        driftRow({
          observation_count: 2,
          drift_status: 'undecidable',
          drift: comparison({ scale_exceeds_unit: true }),
        }),
      ],
      driftMeasured: true,
      enriching: false,
      method: 'm',
    });
    const alerts = extraAlerts({
      lifecycle: deriveDossier(dossierInput()).lifecycle!,
      drift,
      evidence: deriveDossier(dossierInput()).evidence!,
    });
    expect(alerts.map((a) => a.id)).toContain('off-scale-metrics');
  });
});

describe('formatCount', () => {
  it('keeps a measured zero and refuses to invent one', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(null)).toBe(NOT_MEASURED);
    expect(formatCount(undefined)).toBe(NOT_MEASURED);
    expect(formatCount(null)).not.toBe('0');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// GATE — four states, and only one of them is a negative finding
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('gate verdicts — not_evaluated must not look like fail', () => {
  it('only `fail` is a negative finding', () => {
    expect(gateIsNegativeFinding('fail')).toBe(true);
    expect(gateIsNegativeFinding('not_evaluated')).toBe(false);
    expect(gateIsNegativeFinding('undecidable')).toBe(false);
    expect(gateIsNegativeFinding('pass')).toBe(false);
  });

  it('`not_evaluated` and `undecidable` are the two unknowns', () => {
    expect(gateIsUnknown('not_evaluated')).toBe(true);
    expect(gateIsUnknown('undecidable')).toBe(true);
    expect(gateIsUnknown('pass')).toBe(false);
    expect(gateIsUnknown('fail')).toBe(false);
  });

  it('not_evaluated is amber and fail is rose — never the same colour', () => {
    const notEval = deriveDossier(
      dossierInput({
        models: [loopModel({ spine: spineRow({ gate_verdict: 'not_evaluated' }) })],
      }),
    ).gate!;
    const failed = deriveDossier(
      dossierInput({ models: [loopModel({ spine: spineRow({ gate_verdict: 'fail' }) })] }),
    ).gate!;
    expect(notEval.className).not.toBe(failed.className);
    expect(notEval.className).not.toContain('rose');
    expect(failed.className).toContain('rose');
    expect(notEval.label).toBe('Not evaluated');
    expect(failed.label).toBe('Failed');
  });

  it('renders reasons and the POLICY provenance as published, verbatim', () => {
    const reasons = ['Failed the gate. Quality 0.9234 is below the 0.95 floor.'];
    const d = deriveDossier(
      dossierInput({
        models: [
          loopModel({ spine: spineRow({ gate_verdict: 'fail', gate_reasons: reasons }) }),
        ],
      }),
    );
    expect(d.gate?.reasons).toEqual(reasons);
    expect(d.gate?.thresholdProvenance).toBe(onboarding().thresholds!.provenance);
    expect(d.gate?.thresholdProvenance).toContain('POLICY, chosen by an operator');
    expect(d.gate?.thresholdDescribe).toBe('quality >= 0.95, safety <= 0.01, >= 500 records');
    expect(d.gate?.policyNotice).toContain('not measurements');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// USAGE — `invocations === null` means two things and the flag is on the RESPONSE
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('usageView', () => {
  const base = {
    invocationsTruncated: false,
    windowHours: 720,
    source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
  };

  it('a null count under a MEASURED read is "no traffic attributed", not "not measured"', () => {
    // Measured: 7 of the 8 LEGACY models are in exactly this state. A row-level
    // `invocations == null ? NOT_MEASURED` mislabels all seven.
    const v = usageView({ ...base, inUse: false, invocations: null, invocationsMeasured: true });
    expect(v.state).toBe('no_traffic_attributed');
    expect(v.read).toBe('measured');
    expect(v.text).toContain('measured zero, not a missing one');
    expect(v.text).toContain('720h');
  });

  it('the same row under a FAILED read is not measured', () => {
    const v = usageView({ ...base, inUse: false, invocations: null, invocationsMeasured: false });
    expect(v.state).toBe('not_measured');
    expect(v.read).toBe('not_measured');
    expect(v.text).toContain('not "unused"');
  });

  it('those two produce DIFFERENT text from the same row fields', () => {
    const measured = usageView({ ...base, inUse: false, invocations: null, invocationsMeasured: true });
    const blind = usageView({ ...base, inUse: false, invocations: null, invocationsMeasured: false });
    expect(measured.text).not.toBe(blind.text);
    expect(measured.state).not.toBe(blind.state);
  });

  it('in production publishes the numerator with its window', () => {
    const v = usageView({ ...base, inUse: true, invocations: 16917, invocationsMeasured: true });
    expect(v.state).toBe('in_production');
    expect(v.text).toBe('16917 invocation(s) over the last 720h.');
  });

  it('declares a truncated grouping as a FLOOR', () => {
    const v = usageView({
      ...base,
      inUse: true,
      invocations: 692,
      invocationsMeasured: true,
      invocationsTruncated: true,
    });
    expect(v.text).toContain('FLOOR');
  });

  it('a null in_use is unknown even when the read answered', () => {
    const v = usageView({ ...base, inUse: null, invocations: null, invocationsMeasured: true });
    expect(v.state).toBe('not_measured');
    expect(v.text).toContain('UNKNOWN rather than unused');
  });

  it('carries the predicate, because the repo has two and they disagree by 4 models', () => {
    const v = usageView({ ...base, inUse: true, invocations: 1, invocationsMeasured: true });
    expect(v.source).toContain('/aws/bedrock/model-invocations');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// BLOCKER — the backend's sentence, verbatim; the tone is ours and is structural
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('blockerView', () => {
  it('renders the published reason verbatim and says where it came from', () => {
    const reason =
      'IN PRODUCTION USE WITH NO EVALUATION. This model is being invoked and no completed ' +
      'evaluation job exists for it.';
    const v = blockerView({
      blockingReason: reason,
      inUse: true,
      gateVerdict: 'not_evaluated',
      lifecycle: 'ACTIVE',
      spineMeasured: true,
    });
    expect(v.reason).toBe(reason);
    expect(v.text).toBe(reason);
    expect(v.published).toBe(true);
    expect(v.tone).toBe('critical');
    expect(v.provenance).toContain('does not re-rank or re-word it');
  });

  it('an unpublished reason is NOT an all-clear', () => {
    const v = blockerView({
      blockingReason: null,
      inUse: true,
      gateVerdict: 'pass',
      lifecycle: 'ACTIVE',
      spineMeasured: true,
    });
    expect(v.published).toBe(false);
    expect(v.tone).toBe('unknown');
    expect(v.text).toContain('not a statement that nothing is wrong');
    expect(v.text).not.toMatch(/all clear|no issues|healthy/i);
    expect(v.read).toBe('not_measured');
  });

  it('tone comes from structured fields, so it survives a reworded sentence', () => {
    // Deliberately absurd prose with the structured fields intact: a regex over the text
    // would mis-tone this, which is why there is no regex.
    expect(
      blockerTone({
        blockingReason: 'xyzzy',
        inUse: true,
        gateVerdict: 'not_evaluated',
        lifecycle: 'ACTIVE',
      }),
    ).toBe('critical');
    expect(
      blockerTone({ blockingReason: 'xyzzy', inUse: false, gateVerdict: 'fail', lifecycle: 'ACTIVE' }),
    ).toBe('critical');
    expect(
      blockerTone({ blockingReason: 'xyzzy', inUse: true, gateVerdict: 'pass', lifecycle: 'LEGACY' }),
    ).toBe('critical');
    // Not serving, merely unevaluated: real, but not an outage.
    expect(
      blockerTone({
        blockingReason: 'xyzzy',
        inUse: false,
        gateVerdict: 'not_evaluated',
        lifecycle: 'ACTIVE',
      }),
    ).toBe('warning');
    // A null in_use must not be read as serving.
    expect(
      blockerTone({
        blockingReason: 'xyzzy',
        inUse: null,
        gateVerdict: 'not_evaluated',
        lifecycle: 'ACTIVE',
      }),
    ).toBe('warning');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// IDENTITY + RESOLUTION
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('catalogPlacement', () => {
  it('names all four arms, with delisted checked first', () => {
    expect(catalogPlacement(spineRow())).toBe('in_catalog');
    expect(
      catalogPlacement(spineRow({ in_catalog: false, profile_only: true })),
    ).toBe('profile_only');
    expect(
      catalogPlacement(spineRow({ in_catalog: false, evaluated_but_delisted: true })),
    ).toBe('evaluated_but_delisted');
    // A payload that sets both must not hide the delisting behind the catalog row.
    expect(
      catalogPlacement(spineRow({ in_catalog: true, evaluated_but_delisted: true })),
    ).toBe('evaluated_but_delisted');
  });

  it('all-flags-false is UNKNOWN, never a catalog listing', () => {
    const p = catalogPlacement(
      spineRow({ in_catalog: false, profile_only: false, evaluated_but_delisted: false }),
    );
    expect(p).toBe('unknown');
    expect(CATALOG_PLACEMENT_LABEL[p]).toBe('Placement unknown');
    expect(CATALOG_PLACEMENT_LABEL[p]).not.toBe('In catalog');
  });

  it('a missing provider is not-published, never a guessed vendor', () => {
    const d = deriveDossier(
      dossierInput({ models: [loopModel({ spine: spineRow({ provider: null }) })] }),
    );
    expect(d.identity?.provider).toBeNull();
    expect(d.identity?.providerText).toBe(NOT_PUBLISHED);
  });
});

describe('deriveDossier resolution', () => {
  it('a wrong id is a MEASURED absence, distinct from a failed population read', () => {
    const missing = deriveDossier(dossierInput({ modelId: 'does.not-exist-v9:0' }));
    const broken = deriveDossier(
      dossierInput({ error: 'The model population could not be read', onboarding: null }),
    );
    expect(missing.resolution).toBe('not_in_population');
    expect(missing.message).toContain('population read SUCCEEDED');
    expect(broken.resolution).toBe('spine_unreadable');
    expect(missing.resolution).not.toBe(broken.resolution);
    expect(missing.message).not.toBe(broken.message);
    // Neither may hand a section to the component to render as data.
    expect(missing.identity).toBeNull();
    expect(broken.identity).toBeNull();
    expect(broken.gate).toBeNull();
  });

  it('a resolved spine with no onboarding body is unreadable, not empty', () => {
    const d = deriveDossier(dossierInput({ onboarding: null, loading: false, error: null }));
    expect(d.resolution).toBe('spine_unreadable');
  });

  it('loading is its own state', () => {
    const d = deriveDossier(dossierInput({ loading: true, onboarding: null }));
    expect(d.resolution).toBe('loading');
    expect(d.identity).toBeNull();
  });

  it('a found model fills every section and names a method on each', () => {
    const d = deriveDossier(
      dossierInput({
        models: [
          loopModel({
            driftSeries: [driftRow()],
            dependencies: depRow(),
          }),
        ],
      }),
    );
    expect(d.resolution).toBe('found');
    expect(d.message).toBeNull();
    for (const section of [
      d.identity!,
      d.lifecycle!,
      d.evidence!,
      d.gate!,
      d.drift!,
      d.dependencies!,
      d.approval!,
    ]) {
      expect(section.method.length).toBeGreaterThan(20);
    }
    // Every method must name the endpoint it read — carrying the method with the number.
    expect(d.drift!.method).toContain('/govern/model-drift');
    expect(d.dependencies!.method).toContain('/govern/model-dependencies');
    // The lifecycle method must name BOTH catalog fields AND which of the two the
    // countdown runs from. It used to say "NOT `endOfLifeTime`", which was correct of the
    // pre-2026-11-03 service and became a false statement about the API the day the
    // service was fixed — a rendered string, not a comment.
    expect(d.lifecycle!.method).toContain('legacyTime');
    expect(d.lifecycle!.method).toContain('endOfLifeTime');
    expect(d.lifecycle!.method).toContain('legacy_at');
    expect(d.lifecycle!.method).toContain('eol_date');
    expect(d.lifecycle!.method).not.toContain('NOT `endOfLifeTime`');
    // CAUGHT BY A SURVIVING MUTATION: the identity method's CONTENT was unasserted, so a
    // `method.length > 20` check happily accepted a shortened string. `typeEquals` is the
    // known trap on ListInferenceProfiles — omitting it hides every APPLICATION profile,
    // which would silently shrink the candidate pool — so the disclosure is load-bearing
    // and now has a test that fails when it disappears.
    expect(d.identity!.method).toContain('bedrock:ListFoundationModels');
    expect(d.identity!.method).toContain('typeEquals=SYSTEM_DEFINED');
    expect(d.identity!.method).toContain('typeEquals=APPLICATION');
    expect(d.evidence!.method).toContain('S3');
    expect(d.gate!.method).toContain('POLICY');
    expect(d.approval!.method).toContain('approval store');
  });

  it('a not-live spine makes every spine-backed section not-measured', () => {
    const d = deriveDossier(dossierInput({ spineMeasured: false }));
    expect(d.identity?.read).toBe('not_measured');
    expect(d.gate?.read).toBe('not_measured');
    expect(d.lifecycle?.read).toBe('not_measured');
    expect(badgeLive(d.gate!.read)).toBe(false);
    expect(d.degraded.join(' ')).toContain('UNKNOWN rather than as-shown');
  });
});

describe('dossierDegradedReads', () => {
  it('is empty when every read answered', () => {
    expect(
      dossierDegradedReads({
        onboarding: onboarding(),
        spineMeasured: true,
        driftMeasured: true,
        dependenciesMeasured: true,
        enriching: false,
      }),
    ).toEqual([]);
  });

  it('names each failed read, and stays quiet about enrichments still in flight', () => {
    const inFlight = dossierDegradedReads({
      onboarding: onboarding(),
      spineMeasured: true,
      driftMeasured: false,
      dependenciesMeasured: false,
      enriching: true,
    });
    expect(inFlight).toEqual([]);

    const settled = dossierDegradedReads({
      onboarding: onboarding(),
      spineMeasured: true,
      driftMeasured: false,
      dependenciesMeasured: false,
      enriching: false,
    });
    expect(settled).toHaveLength(2);
    expect(settled.join(' ')).toContain('failed look');
    expect(settled.join(' ')).toContain('we could not look');
  });

  it('reconciles a dead approval read with the blocking reason that contradicts it', () => {
    // The backend passes `approved is True` into blocking_reason
    // (govern_model_onboarding_service.py:402), so a NULL approval is treated as absent and
    // the published line can assert a missing approval that was merely unreadable. The
    // banner renders that line verbatim, as it must — so the degraded strip is the only
    // place a reader learns the two disagree.
    const out = dossierDegradedReads({
      onboarding: onboarding({ approvals_measured: false }),
      spineMeasured: true,
      driftMeasured: true,
      dependenciesMeasured: true,
      enriching: false,
    });
    const line = out.find((s) => s.includes('approval store did not answer'));
    expect(line).toBeDefined();
    expect(line).toContain('unknown rather than absent');
    expect(line).toContain('that claim is NOT measured here');
  });

  it('distinguishes a truncated invocation grouping from a dead one', () => {
    const dead = dossierDegradedReads({
      onboarding: onboarding({ invocations_measured: false }),
      spineMeasured: true,
      driftMeasured: true,
      dependenciesMeasured: true,
      enriching: false,
    });
    const capped = dossierDegradedReads({
      onboarding: onboarding({ invocations_truncated: true }),
      spineMeasured: true,
      driftMeasured: true,
      dependenciesMeasured: true,
      enriching: false,
    });
    expect(dead.join(' ')).toContain('did not answer');
    expect(capped.join(' ')).toContain('row cap');
    expect(dead).not.toEqual(capped);
  });
});
