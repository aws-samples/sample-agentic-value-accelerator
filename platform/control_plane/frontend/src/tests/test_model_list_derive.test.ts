/**
 * A FILTER WHOSE READ FAILED MUST REFUSE THE QUESTION, NOT ANSWER IT WRONGLY.
 *
 * This is the gate for the filtered model list. The defects it exists to stop are all
 * invisible to `tsc` and all read as good news:
 *
 *   - `stale` with a dead drift read returns ZERO models, which renders as "everything is
 *     within horizon" — the single most flattering lie in the module.
 *   - `in_use ?? false` turns "we could not see whether this model serves traffic" into
 *     "it does not", which is the reassuring arm of a three-state field.
 *   - `invocations ?? 0` ties an unmeasured model with a measured idle one, so the sort
 *     by exposure puts an uncounted model above a counted one.
 *   - `String(matched)` drops the denominator, and a bare "3" is the number that gets
 *     quoted in a meeting.
 *
 * Every test therefore pins the string or value the RIGHT code produces alongside the one
 * the wrong code would, and the pairs are asserted to differ.
 *
 * ── FIXTURES ARE SHAPED FROM THE LIVE ACCOUNT, measured by me 2026-11-03 via
 * `curl localhost:8000/api/v1/govern/models/onboarding`, `/govern/model-drift` and
 * `/govern/model-dependencies`:
 *   spine 134 models — 106 candidate / 2 evaluated / 17 gated / 0 approved / 9 in use;
 *     gate 20 pass / 2 fail / **3 undecidable** / **109 never evaluated**
 *   `invocations` is **null on 125 of 134 rows**, not 0 — so `?? 0` here is the common
 *     case and not an edge
 *   `approved` is **false on all 134** with `approvals_measured: true` — a MEASURED
 *     absence of a decision, not unknown; `in_use_unapproved` is **9**, not null
 *   `scale_exceeds_unit` is false on all 134 spine rows (the off-scale metric set shows
 *     up only in drift, on 1 series of 139), so the fixtures cross that branch on purpose
 *   drift 139 series over 134 models; nova-pro carries 3; `drift_measured` 0; per-model
 *     staleness 19 stale / 6 fresh / 109 never evaluated
 *   dependencies 134 rows, 11 has_dependents / 123 no_dependents_measured
 *
 * Where this differs from the briefing it was given, the briefing was wrong and the
 * corrections above were taken from the live payload.
 *
 * ── THE LIFECYCLE DATES WERE THE WRONG FIELD UNTIL 2026-11-03 ─────────────────────────
 * `spine.eol_date` was populated from `modelLifecycle.legacyTime` — when AWS MARKED a
 * model legacy — while being named and rendered as an end of life. It now carries
 * `endOfLifeTime`, and `legacy_at` carries `legacyTime`. The effect on this gate was not
 * a failing test, it was a gate that COULD NOT FAIL: the old fixtures set `eol_date` to
 * values like `2026-10-08` (sonnet-4-5's legacyTime), which is past either way, so
 * `pastEol: true` passed no matter which field the source read. Fixtures here now carry
 * BOTH dates, measured via `list_foundation_models` in us-east-1 and us-east-2 on
 * 2026-11-03, and straddle today so that swapping the field turns the gate red.
 *
 * 13 LEGACY catalog rows = 8 distinct canonical models. 0 of the 8 lack an
 * `endOfLifeTime`; 0 of 208 ACTIVE models carry one. So non-null `eol_date` is equivalent
 * to LEGACY, `pastEol` is false on all 8, and the `pastEol: true` arm is reachable only
 * from a fixture — which is stated at that test rather than dressed as live data.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';

import { codeOnly } from './sourceText';
import type {
  AwsModelDependencyRow,
  AwsModelDriftRow,
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsStaleness,
  StalenessStatus,
} from '../api/client';
import type { LoopModel } from '../components/govern/loop/useModelControlLoop';
import {
  ALL_FILTERS,
  LENS_IDS,
  NOT_MEASURED,
  ROW_CAP,
  STILL_READING,
  applyFilters,
  approvalState,
  capDisclosure,
  countLabel,
  degradedReads,
  dependencyState,
  formatInvocations,
  invocationMethod,
  lensAvailability,
  lensBlockedBy,
  lensCount,
  lensDisabledText,
  lensMethod,
  lifecycleChip,
  presetForStage,
  productionState,
  readArm,
  readStateFrom,
  shortBlockingReason,
  sortByExposure,
  stalenessHorizonDays,
  stalenessState,
  type ModelListFilters,
  type ReadState,
} from '../components/govern/dossier/modelListDerive';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function spine(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0', display_name: 'model', provider: 'Vendor',
    in_catalog: true, profile_only: false, evaluated_but_delisted: false,
    lifecycle: 'ACTIVE', eol_date: null, legacy_at: null,
    evaluated: true, eval_job_count: 1, best_job_name: 'job',
    quality_mean: 0.9991, safety_mean: 0.0, records_scored: 596, metric_set_size: 12,
    scale_exceeds_unit: false,
    gate_verdict: 'pass', gate_reasons: [],
    approved: false, approval_source: 'approval-store',
    in_use: false, invocations: null,
    stage: 'gated', blocking_reason: 'Cleared the gate but has no recorded approval decision.',
    ...over,
  };
}

function staleness(over: Partial<AwsStaleness> = {}): AwsStaleness {
  return {
    status: 'fresh' as StalenessStatus, days_since_last_eval: 1,
    last_eval_at: '2026-11-02T00:00:00+00:00', last_eval_job: 'job',
    horizon_days: 90, needs_evaluation: false, note: null,
    ...over,
  };
}

function series(
  modelId: string,
  status: StalenessStatus,
  metricSetKey: string | null = 'e8431d3f8f2b',
): AwsModelDriftRow {
  return {
    model_id: modelId, display_name: modelId, metric_set_key: metricSetKey,
    metric_names: ['Quality'], observation_count: 1, observations: [],
    drift_status: 'unknown_single_observation', drift_status_reason: null, drift: null,
    staleness: staleness({
      status,
      days_since_last_eval: status === 'never_evaluated' ? null : status === 'stale' ? 140 : 1,
    }),
    in_use: null, invocations: null, lifecycle: 'ACTIVE',
  };
}

function dependencyRow(over: Partial<AwsModelDependencyRow> = {}): AwsModelDependencyRow {
  return {
    model_id: 'vendor.model-v1:0', display_name: 'model',
    declared_edges: [], observed_edges: [], declared_count: 0, observed_count: 0,
    agents_unique: 0, agents_ambiguous: 0, observed_invocations: null, workloads: [],
    retirement_signal: 'no_dependents_measured', retirement_reason: 'measured none',
    ...over,
  };
}

function model(over: Partial<AwsModelOnboardingRow> = {}, extra: Partial<LoopModel> = {}): LoopModel {
  const row = spine(over);
  return {
    modelId: row.model_id,
    displayName: row.display_name || row.model_id,
    spine: row,
    driftSeries: [],
    dependencies: null,
    ...extra,
  };
}

function reads(over: Partial<ReadState> = {}): ReadState {
  return {
    spineMeasured: true, catalogMeasured: true, evalsMeasured: true,
    invocationsMeasured: true, approvalsMeasured: true, invocationsTruncated: false,
    driftMeasured: true, dependenciesMeasured: true,
    ...over,
  };
}

function filters(over: Partial<ModelListFilters> = {}): ModelListFilters {
  return { ...ALL_FILTERS, ...over };
}

function onboarding(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: [],
    funnel: {
      total: 134, by_stage: { candidate: 106, evaluated: 2, gated: 17, approved: 0, in_use: 9 },
      gate_pass: 20, gate_fail: 2, gate_undecidable: 3, not_evaluated: 109,
      in_use_unevaluated: 3, in_use_failing: 0, in_use_unapproved: 9, evaluated_unused: 19,
    },
    thresholds: null,
    catalog_measured: true, evals_measured: true,
    invocations_measured: true, approvals_measured: true,
    invocations_truncated: false, invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true, source: 'bedrock-catalog + bedrock-eval-s3', note: null,
    ...over,
  };
}

/**
 * A five-model population shaped like the real one. Every row exists to cross a branch
 * that a smaller fixture leaves untouched — four mutations survived the first campaign
 * purely because the fixture could not tell the mutant from the original:
 *
 *   1 titan        in production, NEVER evaluated          the ungoverned-production row
 *   2 opus-4-8     evaluated, measured NOT in production   the wasted-evaluation row
 *   3 palmyra      invocation read came back NULL          null is not false
 *   4 sonnet-4-5   in production AND evaluated             without it, dropping the
 *                                                          "never evaluated" arm of the
 *                                                          inversion changes nothing
 *   5 nova-pro     EVALUATED with a NULL invocation read,  without it, `!== 'yes'` and
 *                  and three drift series                  `=== 'no'` agree everywhere
 *
 * The natural order is also deliberately NOT the sorted order, so removing the sort is
 * detectable.
 */
function population(): LoopModel[] {
  return [
    // titan-embed shape: in production, never evaluated, the largest exposure.
    model({
      model_id: 'amazon.titan-embed-text-v2:0', display_name: 'Titan Text Embeddings V2',
      evaluated: false, eval_job_count: 0, best_job_name: null,
      quality_mean: null, safety_mean: null, records_scored: null, metric_set_size: null,
      gate_verdict: 'not_evaluated', gate_reasons: [],
      in_use: true, invocations: 692, stage: 'in_use',
      blocking_reason:
        'IN PRODUCTION USE WITH NO EVALUATION. This model is being invoked and no ' +
        'completed evaluation job exists for it, so nothing has been measured about its ' +
        'quality or safety.',
    }, { driftSeries: [series('amazon.titan-embed-text-v2:0', 'never_evaluated', null)] }),
    // evaluated, measured as NOT in production, and past the policy horizon.
    model({
      model_id: 'anthropic.claude-opus-4-8', display_name: 'Claude Opus 4.8',
      in_use: false, invocations: null, gate_verdict: 'undecidable',
      gate_reasons: [
        'Scored over 150 records, below the 500-record minimum, so the result is real ' +
        'but not powered enough to clear a model.',
      ],
      records_scored: 150,
    }, { driftSeries: [series('anthropic.claude-opus-4-8', 'stale')] }),
    // the invocation read did not answer FOR THIS ROW: in_use null, not false.
    // The real palmyra-x5 lifecycle pair: AWS marked it legacy 2026-09-21 and it stops
    // serving 2027-03-21. `eol_date` is the LATTER — see the lifecycle describe block.
    model({
      model_id: 'writer.palmyra-x5-v1:0', display_name: 'Palmyra X5',
      lifecycle: 'LEGACY',
      eol_date: '2027-03-21T08:00:00+00:00', legacy_at: '2026-09-21T08:00:00+00:00',
      evaluated: false, eval_job_count: 0, gate_verdict: 'not_evaluated',
      quality_mean: null, safety_mean: null,
      in_use: null, invocations: null, stage: 'candidate',
      blocking_reason: 'Not evaluated. No completed evaluation job exists for this model.',
    }, { driftSeries: [series('writer.palmyra-x5-v1:0', 'never_evaluated', null)] }),
    // IN PRODUCTION **AND** EVALUATED — and LEGACY with a sunset still five months out,
    // which is the real claude-sonnet-4-5 on this account: marked legacy 2026-10-08,
    // stops serving 2027-04-08. (This comment said "past its published EOL" until
    // 2026-11-03; that was the mislabelled `legacyTime` being read as an end of life.)
    // Without this row, dropping the "never evaluated" arm of the ungoverned-production
    // inversion changes no answer.
    model({
      model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', display_name: 'Claude Sonnet 4.5',
      lifecycle: 'LEGACY',
      eol_date: '2027-04-08T08:00:00+00:00', legacy_at: '2026-10-08T08:00:00+00:00',
      evaluated: true, gate_verdict: 'undecidable', records_scored: 150,
      gate_reasons: [
        'Scored over 150 records, below the 500-record minimum, so the result is real ' +
        'but not powered enough to clear a model.',
      ],
      in_use: true, invocations: 161, stage: 'in_use',
      blocking_reason:
        'In production use without a recorded approval decision. The evaluation exists; ' +
        'the sign-off does not.',
    }, { driftSeries: [series('anthropic.claude-sonnet-4-5-20250929-v1:0', 'fresh')] }),
    // EVALUATED with a NULL invocation read, and the three drift series nova-pro really
    // carries. Without this row, `productionState(...) !== 'yes'` and `=== 'no'` agree.
    model({
      model_id: 'amazon.nova-pro-v1:0', display_name: 'Nova Pro',
      evaluated: true, eval_job_count: 2, gate_verdict: 'pass',
      in_use: null, invocations: null, stage: 'gated',
      blocking_reason: 'Cleared the gate but has no recorded approval decision.',
    }, {
      driftSeries: [
        series('amazon.nova-pro-v1:0', 'fresh', 'aaa'),
        series('amazon.nova-pro-v1:0', 'stale', 'bbb'),
        series('amazon.nova-pro-v1:0', 'never_evaluated', 'ccc'),
      ],
    }),
  ];
}

// ---------------------------------------------------------------------------
// 1. The denominator
// ---------------------------------------------------------------------------

describe('the count always carries its denominator', () => {
  it('countLabel never returns a bare number', () => {
    expect(countLabel(3, 134)).toBe('3 of 134 models');
    // The wrong code's output, pinned so it cannot pass as the right one.
    expect(countLabel(3, 134)).not.toBe('3');
    expect(countLabel(3, 134)).toContain(' of 134');
  });

  it('keeps the denominator on a zero numerator, which is when it matters most', () => {
    expect(countLabel(0, 134)).toBe('0 of 134 models');
    expect(countLabel(0, 134)).not.toBe('0');
  });

  it('singularises only the noun, never drops the denominator', () => {
    expect(countLabel(1, 1)).toBe('1 of 1 model');
  });

  it('applyFilters publishes the denominator even when it refuses the question', () => {
    const r = applyFilters(population(), filters({ lens: 'stale' }), reads({ driftMeasured: false }));
    expect(r.unanswerable).not.toBeNull();
    expect(r.label).toBe('0 of 5 models');
    expect(r.label).toContain(' of 5');
    expect(r.total).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// 2. THE HEADLINE: a filter whose read failed disables itself
// ---------------------------------------------------------------------------

describe('a filter whose read failed refuses the question', () => {
  it('stale returns a real answer when the drift read ANSWERED', () => {
    const r = applyFilters(population(), filters({ lens: 'stale' }), reads());
    expect(r.unanswerable).toBeNull();
    expect(r.matched).toBe(2);
    // nova-pro is here because ONE of its three series is past the horizon.
    expect(r.rows.map((m) => m.modelId)).toEqual([
      'amazon.nova-pro-v1:0', 'anthropic.claude-opus-4-8',
    ]);
  });

  it('stale refuses, and does NOT return an empty list, when the drift read failed', () => {
    const models = population();
    const r = applyFilters(models, filters({ lens: 'stale' }), reads({ driftMeasured: false }));

    // The refusal itself. Without this, 0 rows reads as "nothing is stale".
    expect(r.unanswerable).not.toBeNull();
    expect(r.unanswerable).toMatch(/drift read did not answer/i);
    // And it names the lie the empty list would have told.
    expect(r.unanswerable).toMatch(/within horizon/i);

    // Refusing is not the same as answering "everything": the other wrong fix.
    expect(r.rows).toHaveLength(0);
    expect(r.rows.length).not.toBe(models.length);
    expect(r.matched).toBe(0);
  });

  it('lensAvailability disables stale with the reason rather than leaving it clickable', () => {
    const blind = lensAvailability(reads({ driftMeasured: false }), population());
    const stale = blind.find((l) => l.id === 'stale');
    expect(stale?.enabled).toBe(false);
    expect(stale?.disabledReason).toMatch(/drift read did not answer/i);

    const ok = lensAvailability(reads(), population()).find((l) => l.id === 'stale');
    expect(ok?.enabled).toBe(true);
    // An ENABLED lens must carry no reason — a leftover reason would render a warning
    // over a working control.
    expect(ok?.disabledReason).toBeNull();
  });

  it('every lens declares which read it needs, and only the blocked ones are blocked', () => {
    const all = reads();
    for (const id of LENS_IDS) expect(lensBlockedBy(id, all)).toBeNull();

    expect(lensBlockedBy('stale', reads({ driftMeasured: false }))).toBe('drift');
    expect(lensBlockedBy('never_evaluated', reads({ evalsMeasured: false }))).toBe('evals');
    expect(lensBlockedBy('unapproved', reads({ approvalsMeasured: false }))).toBe('approvals');
    expect(
      lensBlockedBy('in_production_never_evaluated', reads({ invocationsMeasured: false })),
    ).toBe('invocations');
    // The legacy lens reads only the spine, so a dead drift read must NOT disable it.
    expect(lensBlockedBy('legacy', reads({ driftMeasured: false }))).toBeNull();
  });

  it('a dead spine refuses everything, including the unfiltered list', () => {
    const r = applyFilters(population(), filters(), reads({ spineMeasured: false }));
    expect(r.unanswerable).toMatch(/population could not be read/i);
    expect(r.rows).toHaveLength(0);
  });

  it('the production filter refuses yes/no but still answers unknown when invocations died', () => {
    const models = population();
    expect(
      applyFilters(models, filters({ production: 'yes' }), reads({ invocationsMeasured: false }))
        .unanswerable,
    ).toMatch(/invocation read did not answer/i);
    // 'unknown' IS answerable with a dead read: every model is genuinely unknown.
    const unk = applyFilters(
      models, filters({ production: 'unknown' }), reads({ invocationsMeasured: false }),
    );
    expect(unk.unanswerable).toBeNull();
    expect(unk.matched).toBe(5);
  });

  it('the verdict filter refuses when the evaluation read died', () => {
    const r = applyFilters(population(), filters({ verdict: 'pass' }), reads({ evalsMeasured: false }));
    expect(r.unanswerable).toMatch(/evaluation read did not answer/i);
    expect(r.rows).toHaveLength(0);
  });

  it('lensCount is null, never 0, for a lens that cannot be answered', () => {
    expect(lensCount(population(), 'stale', reads())).toBe(2);
    expect(lensCount(population(), 'stale', reads({ driftMeasured: false }))).toBeNull();
    expect(lensCount(population(), 'stale', reads({ driftMeasured: false }))).not.toBe(0);
    expect(lensCount(population(), 'legacy', reads({ spineMeasured: false }))).toBeNull();
  });

  it('every lens counts the rows its own question names', () => {
    const p = population();
    const r = reads();
    // Each of these would move under a truthiness slip, a dropped arm, or an inverted
    // predicate, and each is a different pair of rows.
    expect(lensCount(p, 'none', r)).toBe(5);
    expect(lensCount(p, 'never_evaluated', r)).toBe(2);
    expect(lensCount(p, 'evaluated', r)).toBe(3);
    expect(lensCount(p, 'legacy', r)).toBe(2);
    expect(lensCount(p, 'unapproved', r)).toBe(5);
    expect(lensCount(p, 'in_production_never_evaluated', r)).toBe(1);
    expect(lensCount(p, 'evaluated_never_invoked', r)).toBe(1);
    expect(lensCount(p, 'in_production_unapproved', r)).toBe(2);
    // never_evaluated and evaluated must partition the population exactly.
    expect(
      (lensCount(p, 'never_evaluated', r) ?? -1) + (lensCount(p, 'evaluated', r) ?? -1),
    ).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// 3. in_use is three-valued. null is not false.
// ---------------------------------------------------------------------------

describe('in_use has three values and null is not false', () => {
  it('productionState distinguishes all three', () => {
    expect(productionState(model({ in_use: true }), true)).toBe('yes');
    expect(productionState(model({ in_use: false }), true)).toBe('no');
    expect(productionState(model({ in_use: null }), true)).toBe('unknown');
    // The wrong code's answer for the null row, pinned.
    expect(productionState(model({ in_use: null }), true)).not.toBe('no');
  });

  it('a failed invocation read makes production unknown whatever value the row carries', () => {
    expect(productionState(model({ in_use: true }), false)).toBe('unknown');
    expect(productionState(model({ in_use: false }), false)).toBe('unknown');
  });

  it('filtering "not in production" EXCLUDES the row whose read did not answer', () => {
    const r = applyFilters(population(), filters({ production: 'no' }), reads());
    expect(r.matched).toBe(1);
    expect(r.rows.map((m) => m.modelId)).toEqual(['anthropic.claude-opus-4-8']);
    // Treating null as false would pick up palmyra too.
    expect(r.rows.map((m) => m.modelId)).not.toContain('writer.palmyra-x5-v1:0');
    expect(r.matched).not.toBe(2);
  });

  it('filtering "production unknown" finds exactly the unanswered rows', () => {
    const r = applyFilters(population(), filters({ production: 'unknown' }), reads());
    expect(r.matched).toBe(2);
    expect(r.rows.map((m) => m.modelId)).toEqual([
      'amazon.nova-pro-v1:0', 'writer.palmyra-x5-v1:0',
    ]);
  });

  it('the three production arms partition the population exactly once', () => {
    const models = population();
    const total = (['yes', 'no', 'unknown'] as const)
      .map((p) => applyFilters(models, filters({ production: p }), reads()).matched)
      .reduce((a, b) => a + b, 0);
    expect(total).toBe(models.length);
  });
});

// ---------------------------------------------------------------------------
// 4. Approval: a measured false is not unknown, and a null is not a rejection
// ---------------------------------------------------------------------------

describe('approval is three-valued in both directions', () => {
  it('a measured false is "no recorded approval", not unknown', () => {
    expect(approvalState(model({ approved: false }), true)).toBe('no');
    expect(approvalState(model({ approved: false }), true)).not.toBe('unknown');
  });

  it('a null approval is unknown, never a rejection', () => {
    expect(approvalState(model({ approved: null }), true)).toBe('unknown');
    expect(approvalState(model({ approved: null }), true)).not.toBe('no');
  });

  it('a failed approval read makes it unknown even where the row says false', () => {
    expect(approvalState(model({ approved: false }), false)).toBe('unknown');
    expect(approvalState(model({ approved: true }), false)).toBe('unknown');
  });

  it('the unapproved lens counts measured absences and skips unknowns', () => {
    const models = [
      model({ model_id: 'a', approved: false }),
      model({ model_id: 'b', approved: null }),
      model({ model_id: 'c', approved: true }),
    ];
    const r = applyFilters(models, filters({ lens: 'unapproved' }), reads());
    expect(r.rows.map((m) => m.modelId)).toEqual(['a']);
    expect(r.label).toBe('1 of 3 models');
  });
});

// ---------------------------------------------------------------------------
// 5. Staleness: an empty series list is never "within horizon"
// ---------------------------------------------------------------------------

describe('staleness never reads as fresh by default', () => {
  it('is unknown when the drift read failed', () => {
    const m = model({}, { driftSeries: [series('vendor.model-v1:0', 'fresh')] });
    expect(stalenessState(m, true)).toBe('fresh');
    expect(stalenessState(m, false)).toBe('unknown');
    expect(stalenessState(m, false)).not.toBe('fresh');
  });

  it('is unknown — not never_evaluated and not fresh — for an EMPTY series list', () => {
    const m = model({}, { driftSeries: [] });
    // `[].every(...)` is true, so dropping the length guard would answer
    // "never evaluated" about a model the payload simply did not mention.
    expect(stalenessState(m, true)).toBe('unknown');
    expect(stalenessState(m, true)).not.toBe('never_evaluated');
    expect(stalenessState(m, true)).not.toBe('fresh');
  });

  it('one stale series makes the MODEL stale even beside a fresh one', () => {
    const m = model({ model_id: 'amazon.nova-pro-v1:0' }, {
      driftSeries: [
        series('amazon.nova-pro-v1:0', 'fresh', 'aaa'),
        series('amazon.nova-pro-v1:0', 'stale', 'bbb'),
        series('amazon.nova-pro-v1:0', 'never_evaluated', 'ccc'),
      ],
    });
    expect(stalenessState(m, true)).toBe('stale');
  });

  it('a series with no timestamp is unknown, not fresh', () => {
    const m = model({}, { driftSeries: [series('vendor.model-v1:0', 'unknown_no_timestamp')] });
    expect(stalenessState(m, true)).toBe('unknown');
  });

  it('reports the POLICY horizon from the payload and null where none is published', () => {
    const withSeries = model({}, { driftSeries: [series('vendor.model-v1:0', 'stale')] });
    expect(stalenessHorizonDays(withSeries)).toBe(90);
    // No series means no published horizon. A hard-coded 90 would label a chosen number
    // as if the payload had said it.
    expect(stalenessHorizonDays(model({}, { driftSeries: [] }))).toBeNull();
    expect(stalenessHorizonDays(model({}, { driftSeries: [] }))).not.toBe(90);
  });
});

// ---------------------------------------------------------------------------
// 6. Dependencies: "could not look" is not "no dependents"
// ---------------------------------------------------------------------------

describe('a missing dependency row is unknown, not a green light', () => {
  it('null dependencies are unknown', () => {
    expect(dependencyState(model({}, { dependencies: null }), true)).toBe('unknown');
    expect(dependencyState(model({}, { dependencies: null }), true)).not.toBe('none_measured');
  });

  it('a measured no-dependents row is distinguishable from that', () => {
    const m = model({}, { dependencies: dependencyRow({ retirement_signal: 'no_dependents_measured' }) });
    expect(dependencyState(m, true)).toBe('none_measured');
  });

  it('a failed dependency read is unknown even where a row is present', () => {
    const m = model({}, { dependencies: dependencyRow({ retirement_signal: 'has_dependents' }) });
    expect(dependencyState(m, true)).toBe('has_dependents');
    expect(dependencyState(m, false)).toBe('unknown');
  });

  it("the backend's own unknown signal stays unknown", () => {
    const m = model({}, { dependencies: dependencyRow({ retirement_signal: 'unknown' }) });
    expect(dependencyState(m, true)).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// 7. Numbers: a null invocation count is not a zero
// ---------------------------------------------------------------------------

describe('an unmeasured count is not a zero', () => {
  it('formatInvocations keeps null and 0 distinguishable', () => {
    expect(formatInvocations(null)).toBe(NOT_MEASURED);
    expect(formatInvocations(undefined)).toBe(NOT_MEASURED);
    expect(formatInvocations(0)).toBe('0');
    expect(formatInvocations(null)).not.toBe('0');
    expect(formatInvocations(692)).toBe('692');
  });

  it('sorts a measured zero ABOVE an unmeasured null', () => {
    // The ids are chosen so `?? 0` gives the WRONG order: it ties 0 with null and the
    // alphabetical tie-break then puts the unmeasured row first.
    const sorted = sortByExposure([
      model({ model_id: 'aaa.unmeasured', invocations: null }),
      model({ model_id: 'zzz.measured-zero', invocations: 0 }),
      model({ model_id: 'mmm.busiest', invocations: 692 }),
    ]);
    expect(sorted.map((m) => m.modelId)).toEqual([
      'mmm.busiest', 'zzz.measured-zero', 'aaa.unmeasured',
    ]);
    expect(sorted[0].modelId).not.toBe('aaa.unmeasured');
  });

  it('puts the biggest exposure first and does not mutate the input', () => {
    const input = population();
    const order = input.map((m) => m.modelId);
    const sorted = sortByExposure(input);
    expect(sorted[0].modelId).toBe('amazon.titan-embed-text-v2:0');
    expect(input.map((m) => m.modelId)).toEqual(order);
  });

  it('applyFilters returns rows ordered by exposure, not in payload order', () => {
    const natural = population().map((m) => m.modelId);
    const r = applyFilters(population(), filters(), reads());
    const sorted = r.rows.map((m) => m.modelId);

    expect(sorted).toEqual([
      'amazon.titan-embed-text-v2:0',          // 692, measured
      'anthropic.claude-sonnet-4-5-20250929-v1:0', // 161, measured
      'amazon.nova-pro-v1:0',                  // null, then by id
      'anthropic.claude-opus-4-8',
      'writer.palmyra-x5-v1:0',
    ]);
    // Removing the sort would return `natural`, which starts the same way and so passes
    // a first-row-only assertion. The whole order is pinned for exactly that reason.
    expect(sorted).not.toEqual(natural);
  });
});

// ---------------------------------------------------------------------------
// 8. The cap is disclosed, and the default sits above the live population
// ---------------------------------------------------------------------------

describe('a cap is always disclosed', () => {
  it('discloses the cap when it bites, naming both numbers', () => {
    const note = capDisclosure(134, 50);
    expect(note).not.toBeNull();
    expect(note).toContain('first 50');
    expect(note).toContain('of 134');
    expect(note).toContain('84 more');
  });

  it('says nothing when the cap did not bite', () => {
    expect(capDisclosure(134, 134)).toBeNull();
    expect(capDisclosure(0, 0)).toBeNull();
  });

  it('applyFilters caps and discloses, crossing the boundary in both directions', () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      model({ model_id: `m${i}`, invocations: 100 - i }));

    const capped = applyFilters(many, filters(), reads(), 2);
    expect(capped.shown).toBe(2);
    expect(capped.rows).toHaveLength(2);
    expect(capped.matched).toBe(5);
    expect(capped.capNote).toContain('3 more');
    // The matched count is NOT the shown count, and the label publishes the real one.
    expect(capped.label).toBe('5 of 5 models');

    const uncapped = applyFilters(many, filters(), reads(), 10);
    expect(uncapped.shown).toBe(5);
    expect(uncapped.capNote).toBeNull();
  });

  it('the default cap sits above the live population of 134', () => {
    // Shrinking ROW_CAP below the measured population would silently hide models; this
    // fails rather than letting that happen quietly.
    expect(ROW_CAP).toBeGreaterThanOrEqual(134);
    const many = Array.from({ length: 140 }, (_, i) => model({ model_id: `m${i}` }));
    const r = applyFilters(many, filters(), reads());
    expect(r.shown).toBe(140);
    expect(r.capNote).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 9. The inversions, which are the point of the surface
// ---------------------------------------------------------------------------

describe('the inversions find exactly the ungoverned rows', () => {
  it('"in production, never evaluated" finds the serving-with-nothing-measured row', () => {
    const r = applyFilters(
      population(), filters({ lens: 'in_production_never_evaluated' }), reads(),
    );
    expect(r.rows.map((m) => m.modelId)).toEqual(['amazon.titan-embed-text-v2:0']);
    expect(r.label).toBe('1 of 5 models');
    // claude-sonnet-4-5 is ALSO in production, and it HAS an evaluation. Dropping the
    // "never evaluated" arm would quietly add it and turn a finding into a census.
    expect(r.rows.map((m) => m.modelId))
      .not.toContain('anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(r.matched).not.toBe(2);
  });

  it('"evaluated, never invoked" excludes BOTH the unevaluated and the unknown', () => {
    const r = applyFilters(population(), filters({ lens: 'evaluated_never_invoked' }), reads());
    expect(r.rows.map((m) => m.modelId)).toEqual(['anthropic.claude-opus-4-8']);
    // palmyra is unevaluated AND unknown; neither arm may let it through.
    expect(r.rows.map((m) => m.modelId)).not.toContain('writer.palmyra-x5-v1:0');
    // nova-pro IS evaluated and its invocation read came back NULL. `!== 'yes'` would
    // sweep it in and call an unknown a confirmed waste of evaluation effort.
    expect(r.rows.map((m) => m.modelId)).not.toContain('amazon.nova-pro-v1:0');
    expect(r.matched).toBe(1);
  });

  it('"in production, no approval" skips an approved and an unknown production row', () => {
    // The account has 0 approval decisions today, so `approved: true` is a state this
    // fixture creates on purpose to cross the branch — it is not a claim about the
    // account. Without it, dropping the approval arm changes no answer.
    const models = [
      model({ model_id: 'live-unapproved', in_use: true, approved: false }),
      model({ model_id: 'live-approved', in_use: true, approved: true }),
      model({ model_id: 'live-approval-unknown', in_use: true, approved: null }),
      model({ model_id: 'idle-unapproved', in_use: false, approved: false }),
    ];
    const r = applyFilters(models, filters({ lens: 'in_production_unapproved' }), reads());
    expect(r.rows.map((m) => m.modelId)).toEqual(['live-unapproved']);
    expect(r.label).toBe('1 of 4 models');
  });

  it('"in production, no approval" needs both reads and refuses if either died', () => {
    const models = [model({ model_id: 'live-unapproved', in_use: true, approved: false })];
    expect(
      applyFilters(models, filters({ lens: 'in_production_unapproved' }), reads()).matched,
    ).toBe(1);
    expect(
      applyFilters(
        models, filters({ lens: 'in_production_unapproved' }),
        reads({ approvalsMeasured: false }),
      ).unanswerable,
    ).not.toBeNull();
    expect(
      applyFilters(
        models, filters({ lens: 'in_production_unapproved' }),
        reads({ invocationsMeasured: false }),
      ).unanswerable,
    ).not.toBeNull();
  });

  it('both inversions are flagged as such so the surface can rank them', () => {
    const av = lensAvailability(reads(), population());
    const inversions = av.filter((l) => l.inversion).map((l) => l.id);
    expect(inversions).toContain('in_production_never_evaluated');
    expect(inversions).toContain('evaluated_never_invoked');
    expect(av.find((l) => l.id === 'legacy')?.inversion).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 10. Lifecycle, blocking reason, and the method
// ---------------------------------------------------------------------------

describe('lifecycle chips read endOfLifeTime, never legacyTime', () => {
  const now = new Date('2026-11-03T00:00:00Z');

  /**
   * The real claude-sonnet-4-5 pair on this account, measured 2026-11-03 via
   * `list_foundation_models` in us-east-1 and us-east-2.
   *
   * These two dates are the fixture's whole point: they are 182 days apart and on
   * OPPOSITE sides of today, so reading the wrong field moves the rendered day string,
   * flips `pastEol`, and turns +156 into -26. A fixture whose dates are both past (or
   * both future) proves the comparison and nothing about the field, which is the
   * unfailable shape this repo keeps producing.
   */
  const SONNET_LEGACY_AT = '2026-10-08T08:00:00+00:00';
  const SONNET_END_OF_LIFE = '2027-04-08T08:00:00+00:00';

  it('is null for ACTIVE and for an UNKNOWN lifecycle alike', () => {
    expect(lifecycleChip(model({ lifecycle: 'ACTIVE' }), now)).toBeNull();
    expect(lifecycleChip(model({ lifecycle: null }), now)).toBeNull();
  });

  it('publishes endOfLifeTime, and the legacyTime sitting beside it is NOT it', () => {
    const chip = lifecycleChip(
      model({
        model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
        lifecycle: 'LEGACY',
        eol_date: SONNET_END_OF_LIFE,
        legacy_at: SONNET_LEGACY_AT,
      }),
      now,
    );
    expect(chip?.label).toBe('LEGACY');
    // The date the model STOPS SERVING.
    expect(chip?.eolDate).toBe('2027-04-08');
    // The date AWS MARKED it legacy, pinned as the WRONG answer. Until 2026-11-03 the
    // spine shipped this value in `eol_date` and the chip rendered it under an
    // "end of life" label, 182 days early.
    expect(chip?.eolDate).not.toBe('2026-10-08');
    // A model that serves for another five months is NOT past its end of life.
    expect(chip?.pastEol).toBe(false);
    expect(chip?.daysUntilEol).toBe(156);
    // What reading `legacy_at` would have produced. Pinned so it cannot pass as right.
    expect(chip?.daysUntilEol).not.toBe(-26);
  });

  it('reproduces the continuity endpoint day count on all 8 real LEGACY models', () => {
    // `endOfLifeTime` measured 2026-11-03; the day counts are what
    // /govern/models/continuity publishes for the same models
    // (`govern_models_service.py:1024`, `(eol - now).days`). A different rounding
    // convention here would make two AVA surfaces quote different deadlines for one
    // model, which is the kind of disagreement a customer finds before we do.
    const LIVE: Array<[string, string, number]> = [
      ['ai21.jamba-1-5-large-v1:0', '2026-11-26T08:00:00+00:00', 23],
      ['ai21.jamba-1-5-mini-v1:0', '2026-11-26T08:00:00+00:00', 23],
      ['twelvelabs.marengo-embed-2-7-v1:0', '2026-11-30T08:00:00+00:00', 27],
      ['anthropic.claude-opus-4-1-20250805-v1:0', '2027-01-08T08:00:00+00:00', 66],
      ['writer.palmyra-x4-v1:0', '2027-03-09T08:00:00+00:00', 126],
      ['writer.palmyra-x5-v1:0', '2027-03-21T08:00:00+00:00', 138],
      ['twelvelabs.pegasus-1-2-v1:0', '2027-03-22T08:00:00+00:00', 139],
      ['anthropic.claude-sonnet-4-5-20250929-v1:0', SONNET_END_OF_LIFE, 156],
    ];
    expect(LIVE).toHaveLength(8);
    for (const [id, eol, days] of LIVE) {
      const chip = lifecycleChip(
        model({ model_id: id, lifecycle: 'LEGACY', eol_date: eol }), now,
      );
      expect(chip?.daysUntilEol, id).toBe(days);
      // NOT ONE of the 8 is past its end of life. That is the measured state, and it is
      // the exact opposite of what this chip rendered before 2026-11-03.
      expect(chip?.pastEol, id).toBe(false);
      expect(chip?.daysUntilEol, id).toBeGreaterThan(0);
    }
    // Three of the eight sunset inside 27 days. This is the finding the corrected date
    // makes visible, and it is derived from the table rather than restated.
    expect(LIVE.filter(([, , d]) => d <= 27)).toHaveLength(3);
  });

  it('pastEol is a real flag: it fires for a date that has actually passed', () => {
    // SYNTHETIC ROW, stated plainly: no model on this account is past its
    // `endOfLifeTime` (0 of 8, measured 2026-11-03), so this arm is unreachable from
    // live data and can only be crossed by a fixture. The pair keeps spacing inside the
    // real 181-185 day range so the row is shaped like a genuine one — marked legacy,
    // then withdrawn. (An earlier version of this comment said "~183-day", which is not
    // a gap any of the 8 live pairs actually has.)
    const chip = lifecycleChip(
      model({
        model_id: 'vendor.withdrawn-v1:0', lifecycle: 'LEGACY',
        eol_date: '2026-09-21T08:00:00+00:00',
        legacy_at: '2026-03-22T08:00:00+00:00',
      }),
      now,
    );
    expect(chip?.pastEol).toBe(true);
    expect(chip?.eolDate).toBe('2026-09-21');
    // The day STRING is asserted as well as the boolean, on purpose. Here both dates are
    // past, so swapping the source to `legacy_at` leaves `pastEol` true — a
    // boolean-only test on this row could not fail.
    expect(chip?.eolDate).not.toBe('2026-03-22');
    expect(chip?.daysUntilEol).toBe(-43);
    expect(chip?.daysUntilEol).toBeLessThan(0);
  });

  it('never renders a missing date as 0 days', () => {
    const chip = lifecycleChip(model({ lifecycle: 'LEGACY', eol_date: null }), now);
    expect(chip?.label).toBe('LEGACY');
    expect(chip?.eolDate).toBeNull();
    // A 0 here would read as "stops serving today" about a model whose date was never
    // published. null is the only honest answer, and an absent date is not a passed one.
    expect(chip?.daysUntilEol).toBeNull();
    expect(chip?.daysUntilEol).not.toBe(0);
    expect(chip?.pastEol).toBe(false);
  });

  it('a date it cannot parse yields no day count rather than a wrong one', () => {
    const chip = lifecycleChip(model({ lifecycle: 'LEGACY', eol_date: 'not-a-date' }), now);
    // What the provider published is still shown; this surface does not hide it.
    expect(chip?.eolDate).toBe('not-a-date');
    // But nothing counts days from a value it could not read. `new Date(NaN)` arithmetic
    // would produce NaN, which renders as "NaN days" or silently as 0.
    expect(chip?.daysUntilEol).toBeNull();
    expect(chip?.daysUntilEol).not.toBeNaN();
    expect(chip?.pastEol).toBe(false);
  });

  it('a sunset exactly today is 0 days and NOT past', () => {
    // The boundary the code branches on, from both sides.
    const today = lifecycleChip(
      model({ lifecycle: 'LEGACY', eol_date: '2026-11-03T00:00:00+00:00' }), now,
    );
    expect(today?.daysUntilEol).toBe(0);
    expect(today?.pastEol).toBe(false);
    // A measured 0 and an unpublished date must never be the same value.
    expect(lifecycleChip(model({ lifecycle: 'LEGACY', eol_date: null }), now)?.daysUntilEol)
      .toBeNull();

    const yesterday = lifecycleChip(
      model({ lifecycle: 'LEGACY', eol_date: '2026-11-02T23:59:59+00:00' }), now,
    );
    expect(yesterday?.daysUntilEol).toBe(-1);
    expect(yesterday?.pastEol).toBe(true);
  });

  it('pastEol and daysUntilEol can never contradict each other', () => {
    // Two derived answers from one date is two chances to disagree, and they are read by
    // different people: the consumer colours the chip from the flag, a reader quotes the
    // number. Dropping the floor for a round() would break this on the sub-day cases.
    const cases = [
      SONNET_END_OF_LIFE, '2026-11-26T08:00:00+00:00', '2026-09-21T08:00:00+00:00',
      '2026-11-03T00:00:00+00:00', '2026-11-02T23:59:59+00:00',
      '2026-11-03T00:00:01+00:00', 'not-a-date',
    ];
    for (const eol of cases) {
      const chip = lifecycleChip(model({ lifecycle: 'LEGACY', eol_date: eol }), now)!;
      expect(chip.pastEol, eol).toBe(chip.daysUntilEol !== null && chip.daysUntilEol < 0);
    }
  });

  it('the LEGACY lens publishes the unknown-lifecycle floor with its denominator', () => {
    const models = [
      model({ model_id: 'a', lifecycle: 'LEGACY' }),
      model({ model_id: 'b', lifecycle: 'ACTIVE' }),
      model({ model_id: 'c', lifecycle: null }),
      model({ model_id: 'd', lifecycle: null }),
    ];
    const legacy = lensAvailability(reads(), models).find((l) => l.id === 'legacy');
    expect(legacy?.caveat).toContain('2 of 4');
    expect(legacy?.caveat).toMatch(/floor/i);

    const allKnown = lensAvailability(reads(), [model({ lifecycle: 'ACTIVE' })])
      .find((l) => l.id === 'legacy');
    expect(allKnown?.caveat).toBeNull();
  });
});

describe('the blocking reason is shortened, never silently truncated', () => {
  it('returns null for an absent reason rather than empty prose', () => {
    expect(shortBlockingReason(null)).toBeNull();
    expect(shortBlockingReason(undefined)).toBeNull();
    expect(shortBlockingReason('   ')).toBeNull();
  });

  it('keeps a short reason whole and adds no ellipsis', () => {
    expect(shortBlockingReason('Cleared the gate but has no recorded approval decision.'))
      .toBe('Cleared the gate but has no recorded approval decision.');
  });

  it('marks the drop with an ellipsis when a tail was removed', () => {
    const full =
      'IN PRODUCTION USE WITH NO EVALUATION. This model is being invoked and no ' +
      'completed evaluation job exists for it, so nothing has been measured about its ' +
      'quality or safety.';
    const short = shortBlockingReason(full);
    expect(short).toBe('IN PRODUCTION USE WITH NO EVALUATION.…');
    // Nothing may LOOK complete when it is not.
    expect(short?.endsWith('…')).toBe(true);
    expect(short).not.toBe('IN PRODUCTION USE WITH NO EVALUATION.');
  });

  it('truncates an over-long first sentence and still marks it', () => {
    const long = `${'word '.repeat(40)}end.`;
    const short = shortBlockingReason(long, 40);
    expect(short?.length).toBeLessThanOrEqual(40);
    expect(short?.endsWith('…')).toBe(true);
  });
});

describe('the method travels with the number', () => {
  it('names the predicate and the window from the payload', () => {
    const m = invocationMethod(onboarding());
    expect(m).toContain('cloudwatch-logs-insights:/aws/bedrock/model-invocations');
    expect(m).toContain('30 days');
  });

  it('does not invent a window when the payload omits one', () => {
    const m = invocationMethod(onboarding({ invocation_window_hours: null }));
    expect(m).toContain('unpublished window');
    expect(m).not.toContain('30 days');
  });

  it('does not invent a predicate when there is no payload at all', () => {
    expect(invocationMethod(null)).toBe('the invocation predicate is unpublished');
    expect(invocationMethod(null)).not.toContain('cloudwatch');
  });

  it('a lens method names every source it consults', () => {
    const m = lensMethod('in_production_never_evaluated', onboarding());
    expect(m).toContain('cloudwatch-logs-insights');
    expect(m).toMatch(/evaluation jobs/i);
    expect(lensMethod('stale', onboarding())).toMatch(/POLICY horizon/);
    expect(lensMethod('legacy', onboarding())).toMatch(/model catalog/i);
  });
});

// ---------------------------------------------------------------------------
// 11. Provenance plumbing and the stage presets
// ---------------------------------------------------------------------------

describe('readStateFrom never defaults a flag to true', () => {
  it('makes every flag false when there is no payload', () => {
    const r = readStateFrom(null, true, true);
    expect(Object.values(r).every((v) => v === false)).toBe(true);
    // Passing the enrichment flags straight through would be the plausible bug.
    expect(r.driftMeasured).toBe(false);
    expect(r.dependenciesMeasured).toBe(false);
  });

  it('passes the payload flags through one for one', () => {
    const r = readStateFrom(
      onboarding({ approvals_measured: false, invocations_truncated: true, live: true }),
      false, true,
    );
    expect(r.spineMeasured).toBe(true);
    expect(r.approvalsMeasured).toBe(false);
    expect(r.invocationsTruncated).toBe(true);
    expect(r.driftMeasured).toBe(false);
    expect(r.dependenciesMeasured).toBe(true);
  });

  it('a payload that is not live makes the spine unmeasured', () => {
    expect(readStateFrom(onboarding({ live: false }), true, true).spineMeasured).toBe(false);
  });
});

describe('degradedReads names every read that did not answer', () => {
  it('is empty when every read answered', () => {
    expect(degradedReads(reads())).toEqual([]);
  });

  it('names the drift read, which is the one a tidy table hides', () => {
    const out = degradedReads(reads({ driftMeasured: false }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/drift read did not answer/i);
  });

  it('names the dependency read as unknown rather than clear', () => {
    const out = degradedReads(reads({ dependenciesMeasured: false }));
    expect(out[0]).toMatch(/retirement plan/i);
  });

  it('reports truncation only when the read itself answered', () => {
    expect(degradedReads(reads({ invocationsTruncated: true })).join(' '))
      .toMatch(/row cap/i);
    const dead = degradedReads(reads({ invocationsMeasured: false, invocationsTruncated: true }));
    expect(dead.join(' ')).toMatch(/did not answer/i);
    expect(dead.join(' ')).not.toMatch(/row cap/i);
  });

  it('reports each failed read exactly once', () => {
    const out = degradedReads(reads({
      catalogMeasured: false, evalsMeasured: false, invocationsMeasured: false,
      approvalsMeasured: false, driftMeasured: false, dependenciesMeasured: false,
    }));
    expect(out).toHaveLength(6);
    expect(new Set(out).size).toBe(6);
  });
});

describe('a loop stage drills into the right list and publishes its gap', () => {
  it('enforce lands on the ungoverned-production list and says enforcement does not exist', () => {
    const p = presetForStage('enforce');
    expect(p.stage).toBe('enforce');
    expect(p.filters.lens).toBe('in_production_never_evaluated');
    expect(p.gap).toMatch(/ENFORCEMENT DOES NOT EXIST/);
  });

  it('schedule says the cadence is disabled by design', () => {
    const p = presetForStage('schedule');
    expect(p.filters.lens).toBe('stale');
    expect(p.gap).toMatch(/DISABLED by design/);
  });

  it('an unrecognised stage SAYS no filter was applied, it does not just fall back', () => {
    /**
     * BROWSER-VERIFIED 2026-11-03. `?tab=pipeline&stage=gated` rendered "All models /
     * Every model in the population" over all 134 rows while the URL still asserted a
     * stage. The fallback behaviour is correct -- showing nothing would be worse -- but it
     * was SILENT, so 134 read as "134 models are at this stage".
     *
     * `gated` is the fixture on purpose and it is not an arbitrary bad string: it is a
     * REAL `row.stage` value from the spine. The lens vocabulary is `gate`. Two adjacent
     * vocabularies that differ by two characters is exactly how this gets reintroduced, so
     * a fixture of 'zzz' would prove far less.
     */
    const p = presetForStage('gated');
    expect(p.unrecognizedStage).toBe('gated');
    expect(p.stage).toBeNull();
    expect(p.filters.lens).toBe('none');

    // The token is echoed RAW so the reader sees what they bookmarked, casing included.
    expect(presetForStage('GaTeD').unrecognizedStage).toBe('GaTeD');

    // And the two legitimate paths must stay null, or the disclosure fires on every list.
    // These are the branch's other side: without them a `unrecognizedStage: stage ?? null`
    // bug passes the assertions above.
    expect(presetForStage('gate').unrecognizedStage).toBeNull();
    expect(presetForStage(undefined).unrecognizedStage).toBeNull();
    expect(presetForStage(null).unrecognizedStage).toBeNull();
    // Case-insensitive recognition must not be mistaken for non-recognition.
    expect(presetForStage('GATE').unrecognizedStage).toBeNull();
    expect(presetForStage('  gate  ').unrecognizedStage).toBeNull();
  });

  it('the list surface renders the unrecognised-stage disclosure', () => {
    const src = readFileSync(
      resolve(__dirname, '..', 'components', 'govern', 'dossier', 'ModelList.tsx'),
      'utf8',
    );
    // Gated on the field, not on `!preset.stage` -- the latter is also true for the
    // legitimate no-stage list and would caption every unfiltered list as an error.
    expect(src).toContain('{preset.unrecognizedStage && (');
    expect(src).toContain('No stage filter was applied');
    // It must say the count is the whole population, which is the actual misreading.
    expect(src).toMatch(/whole\s*\n?\s*population/);
    expect(src).not.toMatch(/\{!preset\.stage\s*&&/);
  });

  it('a working stage carries no gap', () => {
    expect(presetForStage('operate').gap).toBeNull();
    expect(presetForStage('operate').filters.production).toBe('yes');
    expect(presetForStage('submit').filters.lens).toBe('never_evaluated');
    expect(presetForStage('approve').filters.lens).toBe('unapproved');
    expect(presetForStage('score').filters.lens).toBe('evaluated');
  });

  it('an UNKNOWN stage falls back to "all", never to the last entry of the table', () => {
    // `enforce` is the last entry and the one with a gap; a fall-through would answer a
    // different question than the URL asked and would publish a finding that is not this
    // list's finding.
    const p = presetForStage('bogus-stage');
    expect(p.stage).toBeNull();
    expect(p.filters.lens).toBe('none');
    expect(p.gap).toBeNull();
    expect(p.title).toBe('All models');
  });

  it('an absent stage is the unfiltered list', () => {
    expect(presetForStage(undefined).stage).toBeNull();
    expect(presetForStage(null).filters).toEqual(ALL_FILTERS);
  });

  it('is case and whitespace tolerant but does not guess', () => {
    expect(presetForStage('  ENFORCE ').stage).toBe('enforce');
    expect(presetForStage('enf').stage).toBeNull();
    // A prototype key must not resolve to a preset.
    expect(presetForStage('toString').stage).toBeNull();
  });

  it('returns a fresh filters object each time, so one view cannot poison the next', () => {
    const a = presetForStage('operate');
    a.filters.production = 'no';
    expect(presetForStage('operate').filters.production).toBe('yes');
  });
});

describe('a read still in flight is not a read that failed', () => {
  it('readArm has three arms and measured wins over in-flight', () => {
    expect(readArm(true, true)).toBe('measured');
    expect(readArm(true, false)).toBe('measured');
    expect(readArm(false, true)).toBe('reading');
    expect(readArm(false, false)).toBe('failed');
    // Collapsing the first state onto the third is the bug being guarded.
    expect(readArm(false, true)).not.toBe('failed');
  });

  it('a stale lens blocked by an in-flight drift read says "not yet", not "it failed"', () => {
    const av = lensAvailability(reads({ driftMeasured: false }), population())
      .find((l) => l.id === 'stale')!;
    expect(av.blockedBy).toBe('drift');

    const whileReading = lensDisabledText(av, true);
    expect(whileReading).toBe(STILL_READING);
    expect(whileReading).not.toMatch(/did not answer/i);

    const afterFailure = lensDisabledText(av, false);
    expect(afterFailure).toMatch(/drift read did not answer/i);
    expect(afterFailure).not.toBe(STILL_READING);
  });

  it('an in-flight enrichment does not soften a SPINE failure', () => {
    const av = lensAvailability(reads({ spineMeasured: false }), population())
      .find((l) => l.id === 'legacy')!;
    expect(av.blockedBy).toBe('spine');
    // The spine is not an enrichment: it had its chance and failed.
    expect(lensDisabledText(av, true)).toMatch(/population could not be read/i);
  });

  it('an enabled lens has no disabled text and no blocking read', () => {
    const av = lensAvailability(reads(), population()).find((l) => l.id === 'stale')!;
    expect(av.blockedBy).toBeNull();
    expect(lensDisabledText(av, true)).toBeNull();
    expect(lensDisabledText(av, false)).toBeNull();
  });
});

describe('the free-text query', () => {
  it('matches on id and display name, case-insensitively', () => {
    expect(applyFilters(population(), filters({ query: 'TITAN' }), reads()).matched).toBe(1);
    expect(applyFilters(population(), filters({ query: 'Palmyra X5' }), reads()).matched).toBe(1);
    expect(applyFilters(population(), filters({ query: 'anthropic.' }), reads()).matched).toBe(2);
    expect(applyFilters(population(), filters({ query: '  ' }), reads()).matched).toBe(5);
  });

  it('returns a real empty answer, not a refusal, when nothing matches', () => {
    const r = applyFilters(population(), filters({ query: 'no-such-model' }), reads());
    expect(r.unanswerable).toBeNull();
    expect(r.matched).toBe(0);
    expect(r.label).toBe('0 of 5 models');
  });
});

// ---------------------------------------------------------------------------
// 12. The component. There is no DOM harness in this project (no jsdom, no RTL, and
//     vitest's include is `src/**/*.test.ts`), so the surface can only be gated on its
//     SOURCE. These are narrow on purpose and each one guards a regression that has
//     actually shipped in this module before.
// ---------------------------------------------------------------------------

describe('the surface itself keeps the contract', () => {
  // Comments are stripped: this file's own docblocks quote the wrong patterns while
  // explaining them, and a raw-text negative assertion would fail on the explanation.
  const src = codeOnly(
    readFileSync(
      resolve(__dirname, '../components/govern/dossier/ModelList.tsx'),
      'utf-8',
    ),
  );

  it('contains no numeric or boolean fallback at all', () => {
    expect(src).not.toMatch(/\?\?\s*0\b/);
    expect(src).not.toMatch(/\?\?\s*false\b/);
    expect(src).not.toMatch(/\|\|\s*0\b/);
  });

  it('renders the thresholds provenance verbatim rather than paraphrasing it', () => {
    expect(src).toContain('thresholds.provenance');
    // A paraphrase would turn an operator's chosen number into a stated finding.
    expect(src).not.toMatch(/quality >= 0\.95/);
  });

  it('BRANCHES on the refusal rather than merely mentioning it', () => {
    // `toContain('result.unanswerable')` is NOT enough and this was proven by mutation:
    // replacing the condition with `{false ? (` left the identifier in place on the line
    // that renders the reason, so the gate stayed green while the refusal arm was dead.
    // The condition itself is therefore what is pinned.
    expect(src).toContain('{result.unanswerable ? (');
    expect(src).toContain('This question has no answer right now');
    expect(src).toContain('An empty table here would have read as a clean');
  });

  it('passes the provenance flag to every three-state read', () => {
    // A one-argument call cannot exist (the derive requires the flag), but reading the
    // WRONG flag can, so each call is pinned to its own source of truth.
    expect(src).toContain('productionState(m, reads.invocationsMeasured)');
    expect(src).toContain('approvalState(m, reads.approvalsMeasured)');
    expect(src).toContain('stalenessState(m, reads.driftMeasured)');
    expect(src).toContain('dependencyState(m, reads.dependenciesMeasured)');
  });

  it('never badges a failed read with the Demo pill', () => {
    // `LiveDataBadge live={false}` delegates to MockDataBadge, titled "Demo data for
    // illustration". A read that did not answer has no data, seeded or otherwise.
    expect(src).not.toContain('live={false}');
    expect(src).toContain('not read');
  });

  it('gates the provenance badge on a settled verdict, never on a bare loading flag', () => {
    // The spine arm is reached only after `d.loading` returned, so the badge is handed a
    // settled verdict. A `loading={d.loading}` here would re-enter Pending on a refresh.
    expect(src).toContain('loading={false}');
    expect(src).not.toContain('loading={d.loading}');
  });
});

describe('the spine-stage filter', () => {
  it('filters on the ladder rung as published', () => {
    expect(applyFilters(population(), filters({ spineStage: 'in_use' }), reads()).matched).toBe(2);
    expect(applyFilters(population(), filters({ spineStage: 'gated' }), reads()).matched).toBe(2);
    expect(applyFilters(population(), filters({ spineStage: 'candidate' }), reads()).matched).toBe(1);
    expect(applyFilters(population(), filters({ spineStage: 'approved' }), reads()).matched).toBe(0);
  });

  it('combines with a lens rather than replacing it', () => {
    const r = applyFilters(
      population(),
      filters({ spineStage: 'in_use', lens: 'evaluated_never_invoked' }),
      reads(),
    );
    expect(r.matched).toBe(0);
    expect(r.unanswerable).toBeNull();
  });
});
