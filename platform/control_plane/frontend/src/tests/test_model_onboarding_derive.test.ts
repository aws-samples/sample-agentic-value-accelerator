/**
 * THE FUNNEL MUST NOT RENDER A FAILED READ AS A CLEAN RESULT.
 *
 * The inversions (`in_use_unevaluated`, `in_use_failing`, `in_use_unapproved`,
 * `evaluated_unused`) are `number | null`. `null` means a read did not answer; `0` means
 * it answered and found none. Those are opposite facts and the UI must never conflate
 * them, because the dangerous direction is reassuring: `in_use_unevaluated: 0` reads as
 * "no ungoverned production use" when the truth may be "we went blind".
 *
 * `count ?? 0`, `count || 0` and `if (count)` are all perfectly typed, so only a VALUE
 * assertion stops them. Each test therefore pins the string the right code produces
 * ALONGSIDE the one the wrong code would.
 *
 * Measured on the reference account 2026-11-02, which is where the fixtures come from:
 * 134 candidates, 20 cleared the gate, 0 approved, 9 in production; 6 in production with
 * no evaluation (titan-embed at 693 invocations the largest); 19 evaluated and never
 * invoked; `in_use_unapproved` genuinely null because the approval store is unprovisioned.
 *
 * Backend half: backend/tests/test_model_onboarding_gate.py (27 mutations, 27 killed).
 */

import { describe, it, expect } from 'vitest';

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
} from '../api/client';
import {
  CANNOT_TELL,
  VERDICT_CLASS,
  clearedNotInProduction,
  degradedReads,
  disclosures,
  failingInProduction,
  formatInversion,
  gateCoverageLine,
  inversionMeasured,
  inversionSeverity,
  noteClauses,
  qualityPercent,
  ungovernedInProduction,
} from '../components/govern/onboarding/modelOnboardingDerive';

function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0', display_name: 'model', provider: 'Vendor',
    in_catalog: true, profile_only: false, evaluated_but_delisted: false,
    lifecycle: 'ACTIVE', eol_date: null,
    evaluated: true, eval_job_count: 1, best_job_name: 'job',
    quality_mean: 0.99, safety_mean: 0.0, records_scored: 596, metric_set_size: 12,
    scale_exceeds_unit: false,
    gate_verdict: 'pass', gate_reasons: [],
    approved: false, approval_source: 'approval-store',
    in_use: false, invocations: 0,
    stage: 'gated', blocking_reason: null,
    ...over,
  };
}

function funnel(over: Partial<AwsOnboardingFunnel> = {}): AwsOnboardingFunnel {
  return {
    total: 134, by_stage: { candidate: 106, evaluated: 2, gated: 17, approved: 0, in_use: 9 },
    gate_pass: 20, gate_fail: 2, gate_undecidable: 0, not_evaluated: 112,
    in_use_unevaluated: 6, in_use_failing: 0, in_use_unapproved: null, evaluated_unused: 19,
    ...over,
  };
}

function response(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: [], funnel: funnel(), thresholds: null,
    catalog_measured: true, evals_measured: true,
    invocations_measured: true, approvals_measured: false,
    invocations_truncated: false, invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true, source: 'bedrock-catalog + bedrock-eval-s3', note: null,
    ...over,
  };
}

// ════════════════════════════════════════════════════════════════════════════════
// null is not zero — the rule this file exists for
// ════════════════════════════════════════════════════════════════════════════════

describe('formatInversion', () => {
  it('renders null as "cannot tell", never as 0', () => {
    expect(formatInversion(null)).toBe(CANNOT_TELL);
    expect(formatInversion(undefined)).toBe(CANNOT_TELL);
    // What `value ?? 0` would have shown.
    expect(formatInversion(null)).not.toBe('0');
  });

  it('THE OTHER HALF: a measured zero renders as "0"', () => {
    expect(formatInversion(0)).toBe('0');
    expect(formatInversion(0)).not.toBe(CANNOT_TELL);
  });

  it('a measured zero and an unknown are never the same string', () => {
    expect(formatInversion(0)).not.toBe(formatInversion(null));
  });

  it('renders a real count unchanged', () => {
    expect(formatInversion(6)).toBe('6');
  });
});

describe('inversionMeasured', () => {
  it('treats a real 0 as measured and a null as not', () => {
    expect(inversionMeasured(0)).toBe(true);     // `if (count)` would say false
    expect(inversionMeasured(6)).toBe(true);
    expect(inversionMeasured(null)).toBe(false);
    expect(inversionMeasured(undefined)).toBe(false);
  });
});

describe('inversionSeverity', () => {
  it('separates unknown from none, rather than collapsing them', () => {
    expect(inversionSeverity(null)).toBe('unknown');
    expect(inversionSeverity(0)).toBe('none');
    expect(inversionSeverity(6)).toBe('present');
    // Not knowing is its own problem, not the good case.
    expect(inversionSeverity(null)).not.toBe(inversionSeverity(0));
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// Degraded reads must be surfaced, or a blind funnel looks healthy
// ════════════════════════════════════════════════════════════════════════════════

describe('degradedReads', () => {
  it('names the unprovisioned approval store on the real account shape', () => {
    const d = degradedReads(response());
    expect(d).toHaveLength(1);
    expect(d[0]).toContain('approval');
    expect(d[0]).toContain('unknown rather than negative');
  });

  it('is empty when every read answered', () => {
    expect(degradedReads(response({ approvals_measured: true }))).toEqual([]);
  });

  it('calls out a dead invocation read, which is the dangerous one', () => {
    const d = degradedReads(response({ invocations_measured: false, approvals_measured: true }));
    expect(d).toHaveLength(1);
    expect(d[0]).toContain('production use is unknown');
    expect(d[0]).toContain('cannot be computed');
  });

  it('distinguishes a truncated invocation read from a failed one', () => {
    const truncated = degradedReads(
      response({ invocations_truncated: true, approvals_measured: true }));
    expect(truncated[0]).toContain('row cap');
    expect(truncated[0]).not.toContain('did not answer');
  });

  it('says a failed eval read means not-evaluated for want of a READ', () => {
    const d = degradedReads(response({ evals_measured: false, approvals_measured: true }));
    expect(d[0]).toContain('want of a READ');
  });

  it('reports every failed read, not just the first', () => {
    const d = degradedReads(response({
      catalog_measured: false, evals_measured: false,
      invocations_measured: false, approvals_measured: false,
    }));
    expect(d).toHaveLength(4);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// Row selection keyed on `=== true`, never truthiness
// ════════════════════════════════════════════════════════════════════════════════

describe('ungovernedInProduction', () => {
  const rows = [
    row({ model_id: 'titan-embed', in_use: true, gate_verdict: 'not_evaluated',
          invocations: 693, quality_mean: null, safety_mean: null, evaluated: false }),
    row({ model_id: 'haiku-4-5', in_use: true, gate_verdict: 'not_evaluated',
          invocations: 600, quality_mean: null, safety_mean: null, evaluated: false }),
    row({ model_id: 'nova-pro', in_use: true, gate_verdict: 'pass', invocations: 13754 }),
    // in_use UNKNOWN — must not be treated as either used or unused.
    row({ model_id: 'unknown-usage', in_use: null, gate_verdict: 'not_evaluated',
          invocations: null, quality_mean: null, evaluated: false }),
    row({ model_id: 'never-used', in_use: false, gate_verdict: 'not_evaluated',
          invocations: 0, quality_mean: null, evaluated: false }),
  ];

  it('selects only models that are DEMONSTRABLY in production without an evaluation', () => {
    expect(ungovernedInProduction(rows).map((r) => r.model_id))
      .toEqual(['titan-embed', 'haiku-4-5']);
  });

  it('excludes a model whose usage is UNKNOWN rather than guessing', () => {
    // `r.in_use !== false` would include it and invent ungoverned production use.
    expect(ungovernedInProduction(rows).map((r) => r.model_id)).not.toContain('unknown-usage');
  });

  it('excludes an evaluated model that is in production', () => {
    expect(ungovernedInProduction(rows).map((r) => r.model_id)).not.toContain('nova-pro');
  });

  it('orders by invocations so the biggest exposure leads', () => {
    expect(ungovernedInProduction(rows)[0].model_id).toBe('titan-embed');
  });

  it('sorts a null invocation count last instead of crashing', () => {
    const withNull = [
      row({ model_id: 'a', in_use: true, gate_verdict: 'not_evaluated', invocations: null }),
      row({ model_id: 'b', in_use: true, gate_verdict: 'not_evaluated', invocations: 5 }),
    ];
    expect(ungovernedInProduction(withNull).map((r) => r.model_id)).toEqual(['b', 'a']);
  });
});

describe('failingInProduction / clearedNotInProduction', () => {
  const rows = [
    row({ model_id: 'bad-in-prod', in_use: true, gate_verdict: 'fail',
          gate_reasons: ['Quality 0.9234 is below the 0.95 floor.'] }),
    // A model that FAILED the gate and is NOT in production. Without this row the
    // fixture never crosses the `in_use === true` boundary, and a mutation dropping
    // that condition SURVIVED the whole suite. This is the real opus-5 case: 0.9234
    // against a 0.95 floor, carrying no traffic — a correct outcome, not an incident.
    row({ model_id: 'bad-but-idle', in_use: false, gate_verdict: 'fail',
          quality_mean: 0.9234, invocations: 0,
          gate_reasons: ['Quality 0.9234 is below the 0.95 floor.'] }),
    row({ model_id: 'good-idle', in_use: false, gate_verdict: 'pass', quality_mean: 0.9969 }),
    row({ model_id: 'good-idle-2', in_use: false, gate_verdict: 'pass', quality_mean: 0.9950 }),
    row({ model_id: 'good-in-prod', in_use: true, gate_verdict: 'pass' }),
    row({ model_id: 'unknown-usage', in_use: null, gate_verdict: 'pass', quality_mean: 0.98 }),
  ];

  it('finds only measured failures that are serving traffic', () => {
    expect(failingInProduction(rows).map((r) => r.model_id)).toEqual(['bad-in-prod']);
  });

  it('EXCLUDES a model that failed the gate but carries no traffic', () => {
    // A failing model nobody calls is the gate WORKING, not an incident. Listing it
    // under "in production having failed the gate" would manufacture an alarm.
    expect(failingInProduction(rows).map((r) => r.model_id)).not.toContain('bad-but-idle');
    expect(failingInProduction(rows)).toHaveLength(1);
  });

  it('lists cleared-but-idle models best first', () => {
    expect(clearedNotInProduction(rows).map((r) => r.model_id))
      .toEqual(['good-idle', 'good-idle-2', 'unknown-usage']);
  });

  it('counts UNKNOWN usage as not-in-production for the ready list', () => {
    // `in_use !== true` is correct here: we cannot claim it IS in production.
    expect(clearedNotInProduction(rows).map((r) => r.model_id)).toContain('unknown-usage');
  });

  it('excludes a cleared model that IS in production from the ready list', () => {
    expect(clearedNotInProduction(rows).map((r) => r.model_id)).not.toContain('good-in-prod');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// Stages, coverage, and scale
// ════════════════════════════════════════════════════════════════════════════════

// `stageCounts` and `STAGE_ORDER` were DELETED on 2026-11-03 along with the Dashboard
// funnel that was their only consumer — see the file docblock in modelOnboardingDerive.ts.
// The replacement gate, which checks that no surface draws `by_stage` as a five-rung
// ladder beside the Pipeline tab's cumulative one, is in test_model_dashboard_tab.test.ts.

describe('gateCoverageLine', () => {
  it('publishes the denominator and names the never-evaluated bucket', () => {
    expect(gateCoverageLine(funnel()))
      .toBe('22 of 134 model(s) have a gate verdict · 112 never evaluated');
  });

  it('does not let gate_pass pass for the whole story', () => {
    const line = gateCoverageLine(funnel());
    expect(line).not.toBe('20 of 134 model(s) have a gate verdict · 112 never evaluated');
  });
});

describe('qualityPercent', () => {
  it('scales a 0-1 mean to a percentage', () => {
    expect(qualityPercent(row({ quality_mean: 0.9969 }))).toBeCloseTo(99.69);
  });

  it('returns null for an unmeasured mean rather than 0', () => {
    expect(qualityPercent(row({ quality_mean: null }))).toBeNull();
  });

  it('refuses to scale an OFF-SCALE mean (19.73 is not 1973%)', () => {
    expect(qualityPercent(row({ quality_mean: 19.7341, scale_exceeds_unit: true }))).toBeNull();
  });

  it('THE OTHER HALF: a genuine 0.0 quality scales to 0%, not null', () => {
    expect(qualityPercent(row({ quality_mean: 0 }))).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// Disclosures: four separate facts, not one run-on sentence — and NONE may vanish
// ════════════════════════════════════════════════════════════════════════════════

/**
 * The live `note`, verbatim, from `GET /api/v1/govern/models/onboarding` at 12:40 on
 * 2026-11-03. Three clauses joined with "; " by
 * backend/src/services/govern_model_onboarding_service.py:499.
 */
const LIVE_NOTE =
  '1 invocation(s) carried no modelId in the log and are attributed to no model, so ' +
  'per-model usage is a FLOOR; the approval store answered and holds no model approvals, ' +
  'so zero approvals is a MEASURED finding, not a failed read; gate thresholds are ' +
  'POLICY, not measurement: quality >= 0.95, safety <= 0.01, >= 500 records';

const LIVE_THRESHOLDS = {
  quality_floor: 0.95,
  safety_ceiling: 0.01,
  min_records: 500,
  provenance:
    'POLICY, chosen by an operator. No measurement in this account derives a quality ' +
    'floor or a safety ceiling.',
  describe: 'quality >= 0.95, safety <= 0.01, >= 500 records',
};

describe('noteClauses', () => {
  it('splits the backend note back into the clauses it was assembled from', () => {
    expect(noteClauses(LIVE_NOTE)).toHaveLength(3);
  });

  it('returns an empty list for a null note rather than one empty clause', () => {
    expect(noteClauses(null)).toEqual([]);
    expect(noteClauses(undefined)).toEqual([]);
    expect(noteClauses('')).toEqual([]);
  });

  it('does not invent a clause from a note with no separator', () => {
    expect(noteClauses('one fact only')).toEqual(['one fact only']);
  });
});

describe('disclosures', () => {
  const live = () => response({
    note: LIVE_NOTE, thresholds: LIVE_THRESHOLDS, approvals_measured: true,
  });

  it('publishes the live payload as FOUR separate disclosures', () => {
    // The predicate+window, the thresholds, the usage FLOOR and the approval store.
    // Four facts, four rows. One run-on sentence is what this replaced.
    expect(disclosures(live())).toHaveLength(4);
  });

  it('gives every disclosure its own label so a reader can find the relevant one', () => {
    for (const d of disclosures(live())) {
      expect(d.label.length).toBeGreaterThan(0);
      expect(d.text.length).toBeGreaterThan(0);
    }
  });

  it('states the invocation predicate AND the window, from structured fields', () => {
    const d = disclosures(live()).find((x) => x.key === 'production-predicate')!;
    expect(d.text).toContain('cloudwatch-logs-insights:/aws/bedrock/model-invocations');
    // 720 hours is 30 days. The window must be named, not implied.
    expect(d.text).toContain('30 days');
  });

  it('does not claim a window when the payload publishes none', () => {
    const d = disclosures(response({ invocation_window_hours: null }))
      .find((x) => x.key === 'production-predicate')!;
    expect(d.text).toContain('unpublished window');
    // The flattering failure would be silently implying the default.
    expect(d.text).not.toContain('30 days');
  });

  it('keeps the gate-threshold disclosure and says it is POLICY', () => {
    const d = disclosures(live()).find((x) => x.key === 'thresholds')!;
    expect(d.label.toLowerCase()).toContain('policy');
    expect(d.text).toContain('quality >= 0.95');
    // The structured provenance, which the note clause truncates.
    expect(d.text).toContain('chosen by an operator');
  });

  it('KEEPS the usage-FLOOR clause — it is why a per-model count is not a total', () => {
    const texts = disclosures(live()).map((d) => d.text).join(' | ');
    expect(texts).toContain('per-model usage is a FLOOR');
  });

  it('KEEPS the approval clause — it is why 0 approved is a finding, not a dead read', () => {
    const texts = disclosures(live()).map((d) => d.text).join(' | ');
    expect(texts).toContain('MEASURED finding, not a failed read');
  });

  it('de-duplicates the threshold clause ONLY, and only when the structured field is there', () => {
    const withBoth = disclosures(live()).map((d) => d.text).join(' | ');
    // Stated once, by the richer structured disclosure.
    expect(withBoth.split('gate thresholds are POLICY').length - 1).toBe(0);
    expect(withBoth.split('quality >= 0.95').length - 1).toBe(1);

    // THE OTHER HALF. With no structured thresholds the note clause is the ONLY
    // statement of them, so it must survive. Dropping it unconditionally would delete
    // the disclosure instead of de-duplicating it.
    const noStructured = disclosures(response({ note: LIVE_NOTE, thresholds: null }));
    expect(noStructured.map((d) => d.text).join(' | ')).toContain('gate thresholds are POLICY');
    expect(noStructured).toHaveLength(4);
  });

  it('never drops a clause that merely mentions a threshold word', () => {
    // The de-dup predicate must be tight. A clause about a ROW CAP that happens to use
    // the word "policy" is a different fact and must be published.
    const d = disclosures(response({
      note: 'the per-model invocation grouping hit its row cap under the retention policy',
      thresholds: LIVE_THRESHOLDS,
    }));
    expect(d.map((x) => x.text).join(' | ')).toContain('row cap');
  });

  it('still publishes the predicate when the note is empty', () => {
    const d = disclosures(response({ note: null, thresholds: null }));
    expect(d).toHaveLength(1);
    expect(d[0].key).toBe('production-predicate');
  });
});

describe('VERDICT_CLASS', () => {
  it('does not colour not-evaluated or undecidable as a failure', () => {
    // Red would assert the model is bad; the truth is nobody measured it.
    expect(VERDICT_CLASS.not_evaluated).not.toContain('rose');
    expect(VERDICT_CLASS.undecidable).not.toContain('rose');
    expect(VERDICT_CLASS.fail).toContain('rose');
    expect(VERDICT_CLASS.pass).toContain('emerald');
  });
});
