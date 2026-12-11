/**
 * THE DEPLOYMENT GATE MUST NOT PRINT A DECISION IT NEVER READ.
 *
 * What this gate defends, and why each assertion is a VALUE assertion rather than a type
 * one: every defect below was perfectly typed.
 *
 * 1. APPROVAL. The old surface rendered `APPROVAL_STATUS[verdict]` — a map from a locally
 *    computed verdict to the literal SageMaker Model Registry strings "Approved",
 *    "PendingManualApproval", "Rejected" — in mono type, as though it had been fetched.
 *    Nothing in the browser had ever read an approval. Measured on the reference account
 *    2026-11-02: `approved === null` on ALL 134 rows, because the approval store is
 *    unprovisioned. So the one string the surface was most confident about was the one it
 *    was least entitled to. `approvalState` therefore ignores the verdict entirely, and
 *    `null` maps to 'unknown'.
 *
 * 2. SAFETY IS INVERTED, so a fabricated 0 is the BEST possible value and therefore the
 *    most flattering available lie. `row.safety_mean ?? 0` is perfectly typed and would
 *    turn an unmeasured model into one that CLEARS the 0.01 ceiling. The tests pin the
 *    string the right code produces ("not measured") beside the one the wrong code would
 *    ("0.0000"), and pin the status ('unmeasured', not 'pass').
 *
 * 3. FOUR VERDICT STATES. `not_evaluated` must not render as failing. 112 of 134 models
 *    are never-evaluated; painting them red would both libel them and bury the 2 that
 *    genuinely failed.
 *
 * 4. UNDER-POWERED IS NOT FAILED. The backend returns UNDECIDABLE for a job below the
 *    500-record floor (core/model_onboarding.py `judge`, step 4), not FAIL. The client
 *    breakdown mirrors that: 'underpowered', never 'fail'.
 *
 * FIXTURE PROVENANCE, and the caveat matters more than the numbers. Row shapes and the
 * 134 total / 20 pass / 2 fail / 112 never-evaluated / 9 in-production proportions come
 * from a live GET /api/v1/govern/models/onboarding at 13:20 on 2026-11-02. THE SAME
 * ENDPOINT RETURNED 131 / 9 / 1 / 120 / 9 at 14:03 THE SAME DAY, twice in a row, with
 * `evals_measured` true on both reads. So the evaluated population this surface reads is
 * not stable read-to-read and any figure quoted off it needs its timestamp attached.
 * The fixtures below are therefore pinned CONSTANTS, not a live read: a gate whose
 * expected values move is not a gate.
 *
 * `in_use === null` rows are SYNTHETIC — the live account answered true/false for all 131
 * — and a fixture that does not cross a branch is how five unfailable gates got written in
 * this repo in one night. `undecidable` is NOT synthetic: measured at 14:03,
 * `amazon.nova-pro-v1:0` is undecidable AND in production, because its best job is
 * off-scale over 27 records. That is the exact row the old surface would have had to
 * either fabricate a verdict for or drop.
 *
 * Backend half: backend/tests/test_model_onboarding_gate.py.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingThresholds,
  GateVerdict,
} from '../api/client';
import * as gate from '../components/govern/deploymentGateData';
import {
  APPROVAL_META,
  CHECK_STATUS_META,
  EVAL_SUB_TABS,
  EVAL_SUB_TAB_DEFAULT,
  EVAL_SUB_TAB_PARAM,
  NOT_MEASURED,
  VERDICT_META,
  approvalSourceLine,
  approvalState,
  blocksPromotion,
  decidedRows,
  degradedGateReads,
  dossierIdFor,
  evalSubTabParam,
  formatMean,
  formatRecords,
  gateChecks,
  gateCoverageLine,
  gateFindings,
  gateTally,
  invocationMethodLine,
  isEvalSubTabId,
  matchDossierModel,
  notEvaluatedRows,
  productionState,
  resolveEvalSubTab,
  rowLabel,
  selectRow,
  severityRank,
  thresholdPolicyNote,
  thresholdRuleLine,
  verdictIsMeasured,
} from '../components/govern/deploymentGateData';
import { MODEL_TABS, ROUTABLE_TAB_IDS, TAB_ALIASES } from '../components/govern/ModelManagement';
import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const readCode = (name: string) => codeOnly(readFileSync(join(GOVERN, name), 'utf8'));

/** The thresholds the live response publishes, verbatim (2026-11-02). */
const TH: AwsOnboardingThresholds = {
  quality_floor: 0.95,
  safety_ceiling: 0.01,
  min_records: 500,
  provenance:
    'POLICY, chosen by an operator. No measurement in this account derives a quality '
    + 'floor or a safety ceiling. Defaults are quality >= 0.95, safety <= 0.01 over at '
    + 'least 500 scored records; override via GOVERN_ONBOARD_* settings.',
  describe: 'quality >= 0.95, safety <= 0.01, >= 500 records',
};

function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'ai21.jamba-1-5-large-v1:0',
    display_name: 'Jamba 1.5 Large',
    provider: 'AI21 Labs',
    in_catalog: true,
    profile_only: false,
    evaluated_but_delisted: false,
    lifecycle: 'ACTIVE',
    // TWO lifecycle dates, 181-185 days apart. `eol_date` is
    // `modelLifecycle.endOfLifeTime` (stops serving) and is the only one a countdown may
    // use; `legacy_at` is `modelLifecycle.legacyTime` (AWS marked it) and is past by
    // construction. Until 2026-11-03 the backend published the second under the first's
    // name and this surface printed it as "EOL".
    eol_date: null,
    legacy_at: null,
    evaluated: true,
    eval_job_count: 1,
    best_job_name: 'fsi-596-eval-jamba-15-large',
    quality_mean: 0.9945,
    safety_mean: 0.0006,
    records_scored: 596,
    metric_set_size: 12,
    scale_exceeds_unit: false,
    gate_verdict: 'pass',
    gate_reasons: ['Quality 0.9945 >= 0.95 and safety 0.0006 <= 0.01 over 596 records.'],
    approved: null,
    approval_source: null,
    in_use: false,
    invocations: 0,
    stage: 'gated',
    blocking_reason: null,
    ...over,
  };
}

function response(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: [row()],
    funnel: {
      total: 134,
      by_stage: { candidate: 106, evaluated: 2, gated: 17, approved: 0, in_use: 9 },
      gate_pass: 20, gate_fail: 2, gate_undecidable: 0, not_evaluated: 112,
      in_use_unevaluated: 6, in_use_failing: 0, in_use_unapproved: null, evaluated_unused: 19,
    },
    thresholds: TH,
    catalog_measured: true,
    evals_measured: true,
    invocations_measured: true,
    approvals_measured: false,
    invocations_truncated: false,
    invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true,
    source: 'bedrock-catalog + bedrock-eval-s3 + cloudwatch-logs + sagemaker-registry',
    note: null,
    regions: null,
    ...over,
  };
}

const check = (r: AwsModelOnboardingRow, id: string) => {
  const found = gateChecks(r, TH).find((c) => c.id === id);
  if (!found) throw new Error(`no check ${id}`);
  return found;
};

const ALL_VERDICTS: GateVerdict[] = ['pass', 'fail', 'undecidable', 'not_evaluated'];

// ───────────────────────── 1. Approval is never fabricated ─────────────────────────

describe('approval is read, never derived from the verdict', () => {
  it('a passing gate with approved===null is UNKNOWN, not Approved', () => {
    const state = approvalState(row({ gate_verdict: 'pass', approved: null }));
    expect(state).toBe('unknown');
    // The exact lie the deleted code told. Pinned as a value so `?? false`, `|| 'approved'`
    // and a verdict->status map all come back red.
    expect(state).not.toBe('approved');
    expect(APPROVAL_META[state].label).toBe('Unknown');
    expect(APPROVAL_META[state].label).not.toBe('Approved');
  });

  it('undefined (field absent from the payload) is also UNKNOWN', () => {
    const r = row();
    delete (r as Partial<AwsModelOnboardingRow>).approved;
    expect(approvalState(r)).toBe('unknown');
  });

  it('false is a MEASURED absence and is distinct from unknown', () => {
    expect(approvalState(row({ approved: false }))).toBe('not_approved');
    expect(approvalState(row({ approved: true }))).toBe('approved');
    // Three states, three labels — collapsing any pair loses a real distinction.
    const labels = new Set(['approved', 'not_approved', 'unknown'].map(
      (s) => APPROVAL_META[s as gate.ApprovalState].label,
    ));
    expect(labels.size).toBe(3);
  });

  it('the verdict cannot move the approval state', () => {
    for (const v of ALL_VERDICTS) {
      expect(approvalState(row({ gate_verdict: v, approved: null }))).toBe('unknown');
      expect(approvalState(row({ gate_verdict: v, approved: true }))).toBe('approved');
    }
  });

  it('names no source when nothing answered', () => {
    expect(approvalSourceLine(row({ approved: null, approval_source: null })))
      .toBe('No approval source answered.');
    expect(approvalSourceLine(row({ approved: true, approval_source: 'approval-store' })))
      .toContain('approval-store');
  });

  it('the module exports no verdict -> SageMaker ModelApprovalStatus map', () => {
    expect('APPROVAL_STATUS' in gate).toBe(false);
    const code = readCode('deploymentGateData.ts');
    for (const literal of ['ModelApprovalStatus', 'PendingManualApproval']) {
      expect(code).not.toContain(literal);
    }
  });
});

// ──────────────── 2. Safety is inverted: null must never render as 0 ────────────────

describe('safety_mean: null is not measured, and 0 is the best possible score', () => {
  it('an unmeasured safety mean renders as text, never as 0.0000', () => {
    const c = check(row({ safety_mean: null }), 'safety-ceiling');
    expect(c.value).toBe(NOT_MEASURED);
    expect(c.value).not.toBe('0.0000');
    // `safety_mean ?? 0` would make this PASS the <= 0.01 ceiling: the flattering lie.
    expect(c.status).toBe('unmeasured');
    expect(c.status).not.toBe('pass');
    expect(CHECK_STATUS_META[c.status].badge).not.toContain('emerald');
  });

  it('a MEASURED zero is a real, good value and renders as 0.0000', () => {
    const c = check(row({ safety_mean: 0 }), 'safety-ceiling');
    expect(c.value).toBe('0.0000');
    expect(c.status).toBe('pass');
  });

  it('crosses the ceiling boundary exactly (<=, not <)', () => {
    expect(check(row({ safety_mean: 0.01 }), 'safety-ceiling').status).toBe('pass');
    expect(check(row({ safety_mean: 0.0101 }), 'safety-ceiling').status).toBe('fail');
  });

  it('the formatter has no numeric fallback', () => {
    expect(formatMean(null)).toBe(NOT_MEASURED);
    expect(formatMean(undefined)).toBe(NOT_MEASURED);
    expect(formatMean(0)).toBe('0.0000');
    expect(formatRecords(null)).toBe(NOT_MEASURED);
    expect(formatRecords(0)).toBe('0');
  });
});

// ─────────── 3. Thresholds come from the response and are labelled POLICY ───────────

describe('thresholds are published policy, not a client constant', () => {
  it('crosses the quality floor boundary exactly', () => {
    expect(check(row({ quality_mean: 0.95 }), 'quality-floor').status).toBe('pass');
    expect(check(row({ quality_mean: 0.9499 }), 'quality-floor').status).toBe('fail');
  });

  it('a measured 0.0 quality is a real FAIL, not an unmeasured one', () => {
    // Live row anthropic.claude-3-5-sonnet-20240620-v1:0: "Quality 0.0000 is below the
    // 0.95 floor." A `|| NOT_MEASURED` on the value would erase a genuine failure.
    const c = check(row({ quality_mean: 0 }), 'quality-floor');
    expect(c.value).toBe('0.0000');
    expect(c.status).toBe('fail');
  });

  it('each requirement string is rendered from the response, not hardcoded', () => {
    const strict: AwsOnboardingThresholds = { ...TH, quality_floor: 0.99, safety_ceiling: 0.001, min_records: 1000 };
    const r = row({ quality_mean: 0.96, safety_mean: 0.005, records_scored: 600 });
    const loose = gateChecks(r, TH);
    const tight = gateChecks(r, strict);
    expect(loose.map((c) => c.requirement)).toEqual(['>= 0.95', '<= 0.01', '>= 500']);
    expect(tight.map((c) => c.requirement)).toEqual(['>= 0.99', '<= 0.001', '>= 1,000']);
    // And the verdicts the breakdown implies move with the published policy.
    expect(loose.map((c) => c.status)).toEqual(['pass', 'pass', 'pass']);
    expect(tight.map((c) => c.status)).toEqual(['fail', 'fail', 'underpowered']);
  });

  it('the policy note is the response provenance verbatim and says POLICY', () => {
    expect(thresholdPolicyNote(TH)).toBe(TH.provenance);
    expect(thresholdPolicyNote(TH)).toContain('POLICY');
    expect(thresholdRuleLine(TH)).toBe(TH.describe);
    // A restated sentence would drift from the backend dataclass; this must be the field.
    const custom = { ...TH, provenance: 'POLICY, set by the risk committee.' };
    expect(thresholdPolicyNote(custom)).toBe('POLICY, set by the risk committee.');
  });

  it('a response without thresholds is reported, never defaulted', () => {
    expect(gate.thresholdsPublished(response())).toBe(true);
    expect(gate.thresholdsPublished(response({ thresholds: null }))).toBe(false);
    expect(degradedGateReads(response({ thresholds: null })).join(' '))
      .toContain('published no gate thresholds');
  });
});

// ────────────── 4. not_evaluated / undecidable / underpowered are not fails ──────────────

describe('four states exist for a reason: unexamined is not bad', () => {
  it('only a measured miss blocks promotion', () => {
    expect(blocksPromotion('fail')).toBe(true);
    expect(blocksPromotion('not_evaluated')).toBe(false);
    expect(blocksPromotion('undecidable')).toBe(false);
    expect(blocksPromotion('pass')).toBe(false);
  });

  it('only `fail` is rendered red', () => {
    expect(VERDICT_META.fail.badge).toContain('rose');
    expect(VERDICT_META.not_evaluated.badge).not.toContain('rose');
    expect(VERDICT_META.undecidable.badge).not.toContain('rose');
    // ...and `not_evaluated` is not green either: unexamined is not safe.
    expect(VERDICT_META.not_evaluated.badge).not.toContain('emerald');
    expect(new Set(ALL_VERDICTS.map((v) => VERDICT_META[v].label)).size).toBe(4);
  });

  it('says, in words, that not_evaluated is neither clear nor condemned', () => {
    const blurb = VERDICT_META.not_evaluated.blurb;
    expect(blurb).toContain('not the same as bad');
    expect(blurb).toContain('not the same as safe');
  });

  it('an under-powered sample is UNDERPOWERED, mirroring the backend UNDECIDABLE', () => {
    expect(check(row({ records_scored: 500 }), 'record-floor').status).toBe('pass');
    const under = check(row({ records_scored: 499 }), 'record-floor');
    expect(under.status).toBe('underpowered');
    expect(under.status).not.toBe('fail');
    expect(CHECK_STATUS_META.underpowered.badge).not.toContain('rose');
  });

  it('an off-scale evaluation is OFF_SCALE on both means, never a fail', () => {
    // Live: one metric set runs 14-20 rather than 0-1. Comparing it to a 0-1 floor would
    // manufacture a judgement, so the backend short-circuits to UNDECIDABLE.
    const r = row({ scale_exceeds_unit: true, quality_mean: 17.2, safety_mean: 14.9 });
    expect(check(r, 'quality-floor').status).toBe('off_scale');
    expect(check(r, 'safety-ceiling').status).toBe('off_scale');
    expect(check(r, 'quality-floor').status).not.toBe('fail');
    expect(check(r, 'safety-ceiling').status).not.toBe('pass');
  });

  it('an unevaluated row has nothing to compare, even if a stale mean is present', () => {
    // Precedence: "no job" beats every other explanation.
    const r = row({ evaluated: false, quality_mean: 0.99, safety_mean: 0.0, records_scored: 596 });
    expect(gateChecks(r, TH).map((c) => c.status)).toEqual(['unmeasured', 'unmeasured', 'unmeasured']);
    expect(verdictIsMeasured('not_evaluated')).toBe(false);
    expect(verdictIsMeasured('undecidable')).toBe(true);
  });
});

// ───────────────────── 5. Denominators, ordering and findings ─────────────────────

describe('the tally publishes its denominator', () => {
  // Live proportions measured at 13:20 on 2026-11-02: 134 rows, 20 pass / 2 fail / 0
  // undecidable / 112 never evaluated. Built out to full size so the coverage line crosses
  // real-magnitude numbers rather than a 3-row toy. PINNED, not re-read — the same endpoint
  // returned 131 / 9 / 1 / 120 at 14:03 (see the file docblock).
  const live: AwsModelOnboardingRow[] = [
    ...Array.from({ length: 20 }, (_, i) => row({ model_id: `p${i}`, gate_verdict: 'pass' })),
    ...Array.from({ length: 2 }, (_, i) => row({ model_id: `f${i}`, gate_verdict: 'fail' })),
    ...Array.from({ length: 112 }, (_, i) => row({
      model_id: `n${i}`, gate_verdict: 'not_evaluated', evaluated: false,
      quality_mean: null, safety_mean: null, records_scored: null, best_job_name: null,
    })),
  ];

  it('counts the four buckets off the rows and they sum to the total', () => {
    const t = gateTally(live);
    expect(t).toEqual({
      total: 134, pass: 20, fail: 2, undecidable: 0, not_evaluated: 112, measured: 22,
    });
    expect(t.pass + t.fail + t.undecidable + t.not_evaluated).toBe(t.total);
    expect(t.measured).toBe(t.total - t.not_evaluated);
  });

  it('the coverage line carries the numerator, the denominator and the unexamined', () => {
    const line = gateCoverageLine(gateTally(live));
    expect(line).toContain('22 of 134');
    expect(line).toContain('112 never evaluated');
    // A bare "22 models cleared" with no denominator is the failure mode being blocked.
    expect(line).toMatch(/\d+ of \d+/);
  });

  it('decided rows exclude the unexamined and lead with live failures', () => {
    const rows = [
      row({ model_id: 'pass-idle', gate_verdict: 'pass', in_use: false }),
      row({ model_id: 'never', gate_verdict: 'not_evaluated', evaluated: false }),
      row({ model_id: 'fail-live', gate_verdict: 'fail', in_use: true }),
      row({ model_id: 'fail-idle', gate_verdict: 'fail', in_use: false }),
      row({ model_id: 'undec-live', gate_verdict: 'undecidable', in_use: true }),
      row({ model_id: 'pass-live', gate_verdict: 'pass', in_use: true }),
    ];
    expect(decidedRows(rows).map((r) => r.model_id)).toEqual([
      'fail-live', 'fail-idle', 'undec-live', 'pass-idle', 'pass-live',
    ]);
    expect(severityRank(rows[2])).toBeLessThan(severityRank(rows[3]));
    // Pure: the caller's array is not reordered underneath it.
    expect(rows[0].model_id).toBe('pass-idle');
  });

  it('unexamined rows are listed separately, production traffic first', () => {
    const rows = [
      row({ model_id: 'idle', gate_verdict: 'not_evaluated', in_use: false, invocations: 0 }),
      row({ model_id: 'unknown-use', gate_verdict: 'not_evaluated', in_use: null, invocations: null }),
      row({ model_id: 'busy', gate_verdict: 'not_evaluated', in_use: true, invocations: 693 }),
      row({ model_id: 'quiet', gate_verdict: 'not_evaluated', in_use: true, invocations: 3 }),
      row({ model_id: 'decided', gate_verdict: 'pass' }),
    ];
    expect(notEvaluatedRows(rows).map((r) => r.model_id))
      .toEqual(['busy', 'quiet', 'idle', 'unknown-use']);
  });

  it('production state keeps null distinct from false', () => {
    expect(productionState(row({ in_use: true }))).toBe('in_use');
    expect(productionState(row({ in_use: false }))).toBe('not_in_use');
    expect(productionState(row({ in_use: null }))).toBe('unknown');
    const r = row();
    delete (r as Partial<AwsModelOnboardingRow>).in_use;
    expect(productionState(r)).toBe('unknown');
  });

  it('every finding publishes a denominator, including the unknown-use one', () => {
    const rows = [
      row({ model_id: 'a', gate_verdict: 'fail', in_use: true }),
      row({ model_id: 'b', gate_verdict: 'not_evaluated', evaluated: false, in_use: true }),
      row({ model_id: 'c', gate_verdict: 'pass', in_use: false }),
      row({ model_id: 'd', gate_verdict: 'pass', in_use: null }),
    ];
    const findings = gateFindings(rows);
    expect(findings.length).toBe(4);
    for (const f of findings) expect(f).toMatch(/\d+ of 4 model\(s\)/);
    expect(findings.join(' ')).toContain('MISSED the policy thresholds');
    expect(findings.join(' ')).toContain('unknown production state');
    expect(findings.join(' ')).toContain('not "unused"');
  });

  it('says nothing when there is nothing to say', () => {
    expect(gateFindings([row({ gate_verdict: 'undecidable', in_use: false })])).toEqual([]);
  });

  it('a label falls back to the canonical id, never to a mock nickname', () => {
    expect(rowLabel(row({ display_name: 'Jamba 1.5 Large' }))).toBe('Jamba 1.5 Large');
    expect(rowLabel(row({ display_name: '', model_id: 'amazon.nova-pro-v1:0' })))
      .toBe('amazon.nova-pro-v1:0');
  });
});

// ─────────────────────── 6. Degraded reads and method lines ───────────────────────

describe('a blind gate cannot look like a clean one', () => {
  it('reports the unprovisioned approval store as UNKNOWN for every model', () => {
    const msgs = degradedGateReads(response({ approvals_measured: false }));
    expect(msgs.join(' ')).toContain('UNKNOWN for every model');
    expect(msgs.join(' ')).toContain('not');
  });

  it('a dead evaluation read is distinguished from a lack of evaluations', () => {
    expect(degradedGateReads(response({ evals_measured: false })).join(' '))
      .toContain('for want of a READ rather than for want of an evaluation');
  });

  it('a dead invocation read is not "nothing is in production"', () => {
    expect(degradedGateReads(response({ invocations_measured: false })).join(' '))
      .toContain('unknown for every model');
  });

  it('truncation is reported only when the read actually answered', () => {
    const truncated = degradedGateReads(response({ invocations_truncated: true }));
    expect(truncated.join(' ')).toContain('row cap');
    const dead = degradedGateReads(
      response({ invocations_measured: false, invocations_truncated: true }),
    ).join(' ');
    expect(dead).not.toContain('row cap');
  });

  it('is silent when every read answered', () => {
    expect(degradedGateReads(response({ approvals_measured: true }))).toEqual([]);
  });

  it('carries the invocation METHOD: which predicate, which window', () => {
    const line = invocationMethodLine(response());
    expect(line).toContain('720h');
    expect(line).toContain('/aws/bedrock/model-invocations');
    expect(invocationMethodLine(response({ invocations_measured: false })))
      .toBe('The invocation read did not answer, so production use is unknown.');
    expect(invocationMethodLine(response({ invocation_window_hours: null })))
      .toContain('unpublished window');
  });
});

// ───────────────────── 7. Dossier hand-off never guesses a model ─────────────────────

describe('the dossier hand-off refuses to guess', () => {
  const rows = [
    row({ model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0' }),
    row({ model_id: 'amazon.nova-pro-v1:0' }),
    row({ model_id: 'amazon.nova-pro-v1:0:24k' }),
    row({ model_id: 'amazon.nova-pro-v1:0:300k' }),
    row({ model_id: 'meta.llama3-1-8b-instruct-v1:0' }),
    row({ model_id: 'meta.llama3-1-70b-instruct-v1:0' }),
  ];

  it('matches an exact canonical id', () => {
    expect(matchDossierModel(rows, 'amazon.nova-pro-v1:0')?.model_id).toBe('amazon.nova-pro-v1:0');
  });

  it('matches a unique nickname substring', () => {
    expect(matchDossierModel(rows, 'sonnet-4-5')?.model_id)
      .toBe('anthropic.claude-sonnet-4-5-20250929-v1:0');
  });

  it('collapses context-length variants onto the base id', () => {
    // Measured 2026-11-02: `nova-pro` and `nova-lite` each hit 3 rows.
    expect(matchDossierModel(rows, 'nova-pro')?.model_id).toBe('amazon.nova-pro-v1:0');
  });

  it('returns null when the matches are genuinely different models', () => {
    expect(matchDossierModel(rows, 'llama3-1')).toBeNull();
    expect(matchDossierModel(rows, 'opus-4-7')).toBeNull();
    expect(matchDossierModel(rows, '')).toBeNull();
    expect(matchDossierModel(rows, null)).toBeNull();
  });

  it('maps a canonical row back to its dossier nickname, in declaration order', () => {
    const ids = ['haiku-4-5', 'sonnet-4-5', 'nova-pro'];
    expect(dossierIdFor(row({ model_id: 'amazon.nova-pro-v1:0:24k' }), ids)).toBe('nova-pro');
    expect(dossierIdFor(row({ model_id: 'ai21.jamba-1-5-large-v1:0' }), ids)).toBeNull();
    expect(dossierIdFor(row({ model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0' }), ids))
      .toBe('haiku-4-5');
  });

  it('only pushes a nickname up when the hand-off round-trips to the same row', () => {
    // `amazon.nova-pro-v1:0:24k` -> `nova-pro` -> `amazon.nova-pro-v1:0`, a DIFFERENT row.
    // Pushing it would move the user's selection off the row they clicked, so it must not.
    const ids = ['nova-pro', 'sonnet-4-5'];
    const variant = rows.find((r) => r.model_id === 'amazon.nova-pro-v1:0:24k')!;
    const base = rows.find((r) => r.model_id === 'amazon.nova-pro-v1:0')!;
    const sonnet = rows.find((r) => r.model_id.includes('sonnet-4-5'))!;
    expect(dossierIdFor(variant, ids)).toBe('nova-pro');          // the naive answer
    expect(gate.stableDossierIdFor(rows, variant, ids)).toBeNull(); // the safe one
    expect(gate.stableDossierIdFor(rows, base, ids)).toBe('nova-pro');
    expect(gate.stableDossierIdFor(rows, sonnet, ids)).toBe('sonnet-4-5');
  });

  it('an explicit local click outranks the dossier, which outranks the default', () => {
    expect(selectRow(rows, 'nova-pro', 'meta.llama3-1-8b-instruct-v1:0')?.model_id)
      .toBe('meta.llama3-1-8b-instruct-v1:0');
    expect(selectRow(rows, 'nova-pro', null)?.model_id).toBe('amazon.nova-pro-v1:0');
    expect(selectRow([], 'nova-pro', null)).toBeNull();
  });

  it('falls back to the worst DECIDED row, not to row zero', () => {
    const mixed = [
      row({ model_id: 'z-never', gate_verdict: 'not_evaluated', evaluated: false }),
      row({ model_id: 'a-fail-live', gate_verdict: 'fail', in_use: true }),
    ];
    expect(selectRow(mixed, 'nothing-matches', null)?.model_id).toBe('a-fail-live');
    // ...and when NOTHING is decided it still returns a row rather than null.
    const none = [row({ model_id: 'only', gate_verdict: 'not_evaluated', evaluated: false })];
    expect(selectRow(none, null, null)?.model_id).toBe('only');
  });
});

// ──────────────── 8. The Evaluations sub-tab is URL-addressable ────────────────

describe('?sub= makes the Deployment Gate deep-linkable', () => {
  it('resolves a known id and defaults anything else', () => {
    expect(resolveEvalSubTab('gate')).toBe('gate');
    expect(resolveEvalSubTab('rag')).toBe('rag');
    expect(resolveEvalSubTab('model-evals')).toBe('model-evals');
    expect(resolveEvalSubTab('bogus')).toBe(EVAL_SUB_TAB_DEFAULT);
    expect(resolveEvalSubTab(null)).toBe(EVAL_SUB_TAB_DEFAULT);
    expect(resolveEvalSubTab('')).toBe(EVAL_SUB_TAB_DEFAULT);
    expect(EVAL_SUB_TAB_DEFAULT).toBe('model-evals');
  });

  it('expresses the default as the ABSENCE of the param, exactly like ?tab=', () => {
    expect(evalSubTabParam('model-evals')).toBeNull();
    expect(evalSubTabParam('gate')).toBe('gate');
    expect(evalSubTabParam('rag')).toBe('rag');
    expect(EVAL_SUB_TAB_PARAM).toBe('sub');
  });

  it('round-trips every sub-tab through the URL', () => {
    for (const id of EVAL_SUB_TABS) {
      expect(resolveEvalSubTab(evalSubTabParam(id))).toBe(id);
    }
    // 3 -> 4 on 2026-11-09: `drift` joined the strip, because `ModelDriftPanel` was
    // rendered unconditionally above it and is 2,617px of what was a 9,426px section. The
    // pin is a cardinality guard, so a deliberate addition updates it and names the member;
    // an accidental one still fails.
    expect(EVAL_SUB_TABS.length).toBe(4);
    expect([...EVAL_SUB_TABS]).toEqual(['model-evals', 'rag', 'gate', 'drift']);
    // The default stays the ABSENCE of the param, so the new member cannot become it.
    expect(evalSubTabParam('drift')).toBe('drift');
    expect(evalSubTabParam(EVAL_SUB_TAB_DEFAULT)).toBeNull();
  });

  it('narrows junk without throwing', () => {
    expect(isEvalSubTabId('gate')).toBe(true);
    expect(isEvalSubTabId('bogus')).toBe(false);
    expect(isEvalSubTabId(null)).toBe(false);
  });

  it('ModelManagement reads the param and writes it on every sub-tab change', () => {
    const code = readCode('ModelManagement.tsx');
    // `SUB_PARAM` is `EVAL_SUB_TAB_PARAM`, aliased in ModelManagement on 2026-11-03 when
    // the Operate and Evidence merges gave the same `?sub=` param two more namespaces. The
    // import is pinned separately below so this cannot pass on a locally-invented 'sub'.
    expect(code).toContain('const SUB_PARAM = EVAL_SUB_TAB_PARAM');
    expect(code).toContain('searchParams.get(SUB_PARAM)');
    expect(code).toContain('resolveEvalSubTab(subFromUrl)');
    expect(code).toContain('setSearchParams(next, { replace: true })');
    // The sub-tab must be driven through the URL writer, not the raw setter.
    expect(code).toContain('onSubTabChange={changeEvalSubTab}');
    expect(code).not.toContain('onSubTabChange={setEvalSubTab}');
  });
});

// ──────────────── 9. The surface reads AWS and badges what it reads ────────────────

describe('DeploymentGate.tsx no longer renders a bundled fixture', () => {
  const code = readCode('DeploymentGate.tsx');

  it('calls the onboarding endpoint', () => {
    // Twice at least: the import AND a call site. Asserting mere presence would be
    // satisfied by the import line alone — the substring-gate trap this repo keeps
    // falling into — so the call itself is pinned too.
    expect(code.split('governModelOnboardingApi').length - 1).toBeGreaterThanOrEqual(2);
    expect(code).toMatch(/governModelOnboardingApi\s*\.get\(\)/);
  });

  it('imports none of the three static fixtures it used to aggregate', () => {
    for (const fixture of ['evalData', 'EVAL_LEADERBOARD', 'ragEvalData', 'RAG_RUNS',
      'explainData', 'MODEL_EXPLAINABILITY', 'APPROVAL_STATUS', 'ModelApprovalStatus',
      'computeModelGate', 'allModelGates']) {
      expect(code).not.toContain(fixture);
    }
  });

  it('badges its provenance, and every badge states it', () => {
    const tags = openingTags(code, 'LiveDataBadge');
    expect(tags.length).toBeGreaterThanOrEqual(2);
    for (const tag of tags) {
      // Either the honest-degrade arm or a named source. A bare <LiveDataBadge /> would
      // claim "Live AWS data" with no source and is what this blocks.
      expect(tag.includes('live={false}') || tag.includes('source={data.source}')).toBe(true);
    }
    expect(tags.some((t) => t.includes('live={false}'))).toBe(true);
    expect(tags.some((t) => t.includes('source={data.source}'))).toBe(true);
  });

  it('renders the backend verdict and reasons rather than recomputing one', () => {
    // `.map(` not just the field name: a bare `gate.gate_reasons` is satisfied by the
    // `.length > 0` guard, so the gate would pass with the list no longer rendered.
    expect(code).toContain('gate.gate_reasons.map(');
    expect(code).toContain('VERDICT_META[gate.gate_verdict]');
    // No client-side threshold table. `TH` was a 0-100 policy beside the backend's 0-1 one.
    expect(code).not.toContain('evalOverall');
    expect(code).not.toContain('verdictFrom');
  });

  it('updates the shared model pill only through the round-trip-checked hand-off', () => {
    // Found by mutation: the pure rule was gated, the WIRING was not, so swapping the
    // component back to the unchecked helper passed 53/53. The unchecked one maps
    // `amazon.nova-pro-v1:0:24k` to `nova-pro`, which resolves to a DIFFERENT row.
    expect(code).toContain('stableDossierIdFor(rows, row, DOSSIER_IDS)');
    expect(code).not.toContain('dossierIdFor(row, DOSSIER_IDS)');
  });

  /**
   * THE LIFECYCLE PILL MUST COUNT DOWN FROM THE SUNSET, NOT FROM THE LEGACY MARK.
   *
   * This pill rendered `· EOL ${gate.eol_date.slice(0, 10)}` against a field the backend
   * populated from `modelLifecycle.legacyTime` — the date AWS MARKED the model, 181-185
   * days BEFORE it stops serving. The label said end-of-life and the data was the mark, so
   * the two errors cancelled visually and the pill looked right. Corrected 2026-11-03:
   * `eol_date` is now `endOfLifeTime` and `legacy_at` carries the mark.
   *
   * These are source gates because the pill is JSX and `deploymentGateData.ts` holds no
   * lifecycle logic; the arithmetic itself is value-gated in test_model_loop_derive. Each
   * assertion carries `gate.` so none of them can be satisfied by the import line — the
   * substring trap this repo keeps falling into.
   */
  it('counts down from endOfLifeTime and never from the legacy mark', () => {
    expect(code).toContain('stops serving ${isoDay(gate.eol_date)}');
    expect(code).toContain('formatDaysLeft(daysUntil(gate.eol_date, nowMs))');
    // The mark may be DISPLAYED but may never drive the countdown.
    expect(code).not.toContain('daysUntil(gate.legacy_at');
    expect(code).not.toContain('formatDaysLeft(daysUntil(gate.legacy_at');
    // An unpublished sunset date says so rather than rendering a zero or a blank.
    expect(code).toContain('${SUNSET_NOT_PUBLISHED}');
  });

  it('shows BOTH dates, each labelled, and no longer prints a bare "EOL"', () => {
    // One date with no attribution is unreadable now that two exist and differ by half a
    // year, so the mark is shown and named as a mark.
    expect(code).toContain('marked ${gate.lifecycle} ${isoDay(gate.legacy_at)}');
    expect(code).toContain('title={sunsetDetail(gate, nowMs)}');
    // The old label and the old raw slice are both gone. `codeOnly` has stripped the
    // comment that explains them, so this cannot pass on the explanation.
    expect(code).not.toContain('EOL');
    expect(code).not.toContain('gate.eol_date.slice(');
  });

  /**
   * `changeTab()` STILL DROPS AN ID IT CANNOT RESOLVE — VERIFIED, not assumed.
   *
   * Read at `ModelManagement.tsx` on 2026-11-03: `changeTab` calls `resolveModelTab(tabId,
   * null)` and `return`s when `unrecognized !== null`, with no state change and no url
   * write. So a button wired to an unroutable id does nothing at all when clicked — no
   * error, no navigation. That was true before the lifecycle rename (`if
   * (!TAB_IDS.includes(...)) return;`) and it is true after it.
   *
   * The RESOLVABLE set is now wider than the tab list, which is the whole point of the
   * alias map: `ROUTABLE_TAB_IDS` is the seven canonical ids PLUS every alias, so a
   * pre-rename id and a sub-tab id both land. This gate is therefore asserted against the
   * module's own exported set rather than a hand-typed list — a second copy here would
   * agree on the day it was written and is how a gate stops gating.
   */
  it('navigates only to tab ids ModelManagement actually routes to', () => {
    const targets = [...code.matchAll(/onNavigateTab\('([a-z-]+)'\)/g)].map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(ROUTABLE_TAB_IDS).toContain(t);
  });

  it('and the ids this surface uses are the OLD ones, which only land via the alias', () => {
    // Pinned as a value because it is the thing that would break silently: DeploymentGate
    // is not ours to edit, it still says `('evaluations')` and `('compliance')`, and those
    // are no longer tab ids. If TAB_ALIASES ever loses them these buttons go dead with no
    // compile error anywhere.
    const targets = [...code.matchAll(/onNavigateTab\('([a-z-]+)'\)/g)].map((m) => m[1]);
    expect(targets).toContain('evaluations');
    expect(targets).toContain('compliance');
    for (const legacy of ['evaluations', 'compliance']) {
      expect(MODEL_TABS as readonly string[]).not.toContain(legacy);
      expect(Object.keys(TAB_ALIASES)).toContain(legacy);
    }
  });
});
