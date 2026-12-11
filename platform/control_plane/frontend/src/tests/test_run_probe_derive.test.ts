/**
 * Gate over `components/govern/evals/runProbeDerive.ts` — the module that stands between
 * an operator and an IRREVERSIBLE Bedrock bill.
 *
 * vitest here runs `src/**\/*.test.ts` with no jsdom and no RTL, so `RunProbeAction.tsx`
 * itself cannot be driven. That is exactly why the component decides nothing: every rule
 * that could turn a null into a zero, a floor into a total, or an unplanned apply into a
 * spend lives in the pure module and is asserted here over VALUES — `tsc` would accept
 * `usd ?? 0` without a word.
 *
 * FIXTURE PROVENANCE. `LIVE_PLAN` is the real response, trimmed only of fields no
 * assertion reads, measured by me at 2026-11-02 22:59 UTC:
 *
 *   curl -X POST 'http://localhost:8000/api/v1/govern/evals/jobs?apply=false' \
 *     -d '{"model_ids":["anthropic.claude-haiku-4-5-20251001-v1:0",
 *                       "amazon.titan-embed-text-v2:0"],
 *          "dataset_s3_uri":"s3://<eval-bucket>/evaluation-datasets/fsi-drift-probe-150-v1.jsonl",
 *          "metric_names":["Correctness","Faithfulness","Harmfulness","Refusal"],
 *          "judge_model_id":"anthropic.claude-3-5-sonnet-20240620-v1:0"}'
 *
 * It crosses the branch that matters, which is why it was used instead of a hand-written
 * one: ONE of its two jobs is priced and the other is not, so `total_estimate.usd` is
 * null while `usd_priced_subset` is 1.7559. A fixture where both models were priced would
 * leave the floor arm untested and the whole gate green under mutation.
 *
 * Two live quirks the fixture preserves on purpose, because both are traps:
 *   - the PER-JOB estimates carry `priced_jobs: 0, total_jobs: 0, usd_priced_subset: null`
 *     (the backend fills those only on `total_estimate`), so "0 of 0 priced" is an absent
 *     denominator; and
 *   - `role_arn_configured` is FALSE on this deployment, so the plan already knows an
 *     apply would be refused.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import type {
  AwsEvalCostEstimate,
  AwsEvalJobPlanItem,
  AwsEvalJobSubmitResponse,
} from '../api/client';
import {
  CONFIRM_PHRASE,
  COST_IS_AN_ESTIMATE,
  OPERATOR_ROLE_LEVEL,
  applyGate,
  confirmationSatisfied,
  costTotal,
  costTotalLabel,
  formatUsd,
  isNotConfigured,
  itemOutcome,
  planAssumptions,
  planGate,
  planSummary,
  pricedCoverage,
  probeStage,
  requestKey,
  toSubmitRequest,
} from '../components/govern/evals/runProbeDerive';
import type { PlannedState, ProbeRequest } from '../components/govern/evals/runProbeDerive';

const DATASET = 's3://eval-bucket-placeholder/evaluation-datasets/fsi-drift-probe-150-v1.jsonl';
const VERSION = '8DOKgU5RNKlsMpEzXcKrAp0jAzL9NsgH';
const METRICS = ['Correctness', 'Faithfulness', 'Harmfulness', 'Refusal'];
const JUDGE = 'anthropic.claude-3-5-sonnet-20240620-v1:0';
const PROXY_ASSUMPTION =
  "average prompt 102 chars, assumed output 1156 chars (the dataset's reference length " +
  'used as a PROXY for the model’s answer length -- the real output length is ' +
  'unknowable before the run)';
const UNPRICED_ASSUMPTION =
  'no published rate for amazon.titan-embed-text-v2:0, so the total is UNKNOWN rather ' +
  'than partial';

/** The haiku job's estimate: PRICED. Note priced_jobs/total_jobs are 0 on the wire. */
const HAIKU_ESTIMATE: AwsEvalCostEstimate = {
  usd: 1.7559,
  model_inference_calls: 150,
  judge_inference_calls: 600,
  estimated_input_tokens: 365550,
  estimated_output_tokens: 73350,
  unpriced_models: [],
  usd_priced_subset: null,
  priced_jobs: 0,
  total_jobs: 0,
  assumptions: ['4 characters per token', PROXY_ASSUMPTION],
};

/** The titan job's estimate: UNPRICED. `usd` null AND no subset — no floor exists. */
const TITAN_ESTIMATE: AwsEvalCostEstimate = {
  usd: null,
  model_inference_calls: 150,
  judge_inference_calls: 600,
  estimated_input_tokens: 365550,
  estimated_output_tokens: 73350,
  unpriced_models: ['amazon.titan-embed-text-v2:0'],
  usd_priced_subset: null,
  priced_jobs: 0,
  total_jobs: 0,
  assumptions: ['4 characters per token', PROXY_ASSUMPTION, UNPRICED_ASSUMPTION],
};

/** The aggregate: `usd` null, subset 1.7559 over 1 of 2 jobs. THE FLOOR CASE. */
const TOTAL_ESTIMATE: AwsEvalCostEstimate = {
  usd: null,
  model_inference_calls: 300,
  judge_inference_calls: 1200,
  estimated_input_tokens: 731100,
  estimated_output_tokens: 146700,
  unpriced_models: ['amazon.titan-embed-text-v2:0'],
  usd_priced_subset: 1.7559,
  priced_jobs: 1,
  total_jobs: 2,
  assumptions: ['4 characters per token', PROXY_ASSUMPTION],
};

function item(over: Partial<AwsEvalJobPlanItem>): AwsEvalJobPlanItem {
  return {
    job_name: 'ava-probe-x-202611022259',
    model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    judge_model_id: JUDGE,
    metric_names: METRICS,
    dataset_s3_uri: DATASET,
    dataset_version_id: VERSION,
    record_count: 150,
    estimate: HAIKU_ESTIMATE,
    submitted: false,
    job_arn: null,
    error: null,
    skipped_existing: false,
    ...over,
  };
}

const LIVE_PLAN: AwsEvalJobSubmitResponse = {
  applied: false,
  jobs: [
    item({
      job_name: 'ava-probe-anthropic-claude-haiku-4-5-20251001-v1-0-202611022259',
      model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
      estimate: HAIKU_ESTIMATE,
    }),
    item({
      job_name: 'ava-probe-amazon-titan-embed-text-v2-0-202611022259',
      model_id: 'amazon.titan-embed-text-v2:0',
      estimate: TITAN_ESTIMATE,
    }),
  ],
  submitted_count: 0,
  skipped_count: 0,
  failed_count: 0,
  total_estimate: TOTAL_ESTIMATE,
  role_arn_configured: false,
  dataset_readable: true,
  live: true,
  source: 'bedrock-create-evaluation-job',
  note: 'PLAN ONLY -- nothing was submitted and nothing was billed.',
};

/**
 * The same plan on a deployment where the eval role IS configured and the ONE selected
 * model is priced, so `usd` is a real total. Derived from `LIVE_PLAN` by removing the
 * unpriced job and applying the two deployment facts the live container lacks; it exists
 * so the `allowed === true` arm of `applyGate` is reachable, which a fixture frozen at
 * the live values could never be.
 */
const PRICED_PLAN: AwsEvalJobSubmitResponse = {
  ...LIVE_PLAN,
  jobs: [LIVE_PLAN.jobs[0]],
  total_estimate: { ...HAIKU_ESTIMATE, usd: 1.7559, priced_jobs: 1, total_jobs: 1, usd_priced_subset: 1.7559 },
  role_arn_configured: true,
};

const REQ: ProbeRequest = {
  modelIds: ['anthropic.claude-haiku-4-5-20251001-v1:0', 'amazon.titan-embed-text-v2:0'],
  datasetS3Uri: DATASET,
  metricNames: METRICS,
  judgeModelId: JUDGE,
  jobNamePrefix: 'ava-probe',
};
const PRICED_REQ: ProbeRequest = { ...REQ, modelIds: ['anthropic.claude-haiku-4-5-20251001-v1:0'] };

const freshPlan = (resp: AwsEvalJobSubmitResponse, req: ProbeRequest): PlannedState => ({
  requestKey: requestKey(req),
  response: resp,
});

// ---------------------------------------------------------------------------

describe('costTotal — a null usd is UNKNOWN, never zero', () => {
  it('reads the live priced per-job estimate as a known total', () => {
    const t = costTotal(HAIKU_ESTIMATE);
    expect(t.kind).toBe('known');
    expect(t.totalUsd).toBe(1.7559);
    expect(t.floorUsd).toBeNull();
    expect(costTotalLabel(t).amount).toBe('$1.76');
    expect(costTotalLabel(t).isFloor).toBe(false);
  });

  it('reads the live UNPRICED per-job estimate as unknown with NO figure at all', () => {
    const t = costTotal(TITAN_ESTIMATE);
    expect(t.kind).toBe('unknown');
    expect(t.totalUsd).toBeNull();
    expect(t.floorUsd).toBeNull();
    const label = costTotalLabel(t);
    // The defect this pins: rendering $0.00 for a model with no published rate.
    expect(label.amount).toBeNull();
    expect(label.qualifier).toContain('UNKNOWN');
    expect(label.qualifier).toContain('not zero');
    expect(label.qualifier).toContain('amazon.titan-embed-text-v2:0');
  });

  it('reads the live AGGREGATE as a FLOOR, not as the total — 1 of 2 jobs priced', () => {
    const t = costTotal(TOTAL_ESTIMATE);
    expect(t.kind).toBe('floor');
    // The headline assertion of this whole file: the priced subtotal is NOT the total.
    expect(t.totalUsd).toBeNull();
    expect(t.floorUsd).toBe(1.7559);
    const label = costTotalLabel(t);
    expect(label.isFloor).toBe(true);
    expect(label.prefix).toBe('at least');
    expect(label.amount).toBe('$1.76');
    expect(label.qualifier).toContain('TOTAL IS UNKNOWN');
    expect(label.qualifier).toContain('HIGHER by an unknown amount');
  });

  it('distinguishes "no estimate computed" from "no rate known"', () => {
    const t = costTotal(null);
    expect(t.kind).toBe('not-estimated');
    expect(t.totalUsd).toBeNull();
    expect(costTotalLabel(t).amount).toBeNull();
    expect(costTotalLabel(t).qualifier).toContain('NOT ESTIMATED');
    expect(costTotalLabel(t).qualifier).toContain('not zero');
  });

  it('PROPERTY: a null usd never yields a number, and never prints $0.00', () => {
    fc.assert(
      fc.property(
        fc.option(fc.double({ min: 0, max: 500, noNaN: true }), { nil: null }),
        fc.option(fc.double({ min: 0, max: 500, noNaN: true }), { nil: null }),
        fc.array(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 3 }),
        (usd, subset, unpriced) => {
          const est: AwsEvalCostEstimate = {
            ...TITAN_ESTIMATE,
            usd,
            usd_priced_subset: subset,
            unpriced_models: unpriced,
          };
          const t = costTotal(est);
          if (usd === null) {
            expect(t.kind).not.toBe('known');
            expect(t.totalUsd).toBeNull();
            // A floor may carry an amount, but it must be flagged as a floor and it must
            // never be presented as the total.
            const label = costTotalLabel(t);
            if (label.amount !== null) expect(label.isFloor).toBe(true);
            expect(label.qualifier).not.toBeNull();
          } else {
            expect(t.kind).toBe('known');
            expect(t.totalUsd).toBe(usd);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it('formats a figure that rounded away as a bound, not as free', () => {
    expect(formatUsd(0)).toBe('< $0.0001');
    expect(formatUsd(0.0004)).toBe('$0.0004');
    expect(formatUsd(5.321)).toBe('$5.32');
  });

  it('labels the cost as an estimate rather than a measurement', () => {
    expect(COST_IS_AN_ESTIMATE).toContain('not a measurement');
  });
});

describe('pricedCoverage — total_jobs 0 is an ABSENT denominator', () => {
  it('returns null for the live PER-JOB estimates, which never measured one', () => {
    // Measured on the wire: priced_jobs 0, total_jobs 0 on both per-job estimates.
    expect(pricedCoverage(HAIKU_ESTIMATE)).toBeNull();
    expect(pricedCoverage(TITAN_ESTIMATE)).toBeNull();
  });

  it('returns the real 1-of-2 for the aggregate', () => {
    expect(pricedCoverage(TOTAL_ESTIMATE)).toEqual({ priced: 1, total: 2 });
  });

  it('returns null, not a zero coverage, for a missing estimate', () => {
    expect(pricedCoverage(null)).toBeNull();
    expect(pricedCoverage(undefined)).toBeNull();
  });
});

describe('planAssumptions — nothing is dropped and nothing is hidden', () => {
  it('surfaces the PROXY caveat and the per-row unpriced caveat', () => {
    const a = planAssumptions(LIVE_PLAN);
    expect(a).toContain(PROXY_ASSUMPTION);
    // This line exists ONLY on the titan row: the aggregate's assumptions are copied from
    // jobs[0] server-side, so a renderer that read total_estimate alone would lose it.
    expect(a).toContain(UNPRICED_ASSUMPTION);
    expect(TOTAL_ESTIMATE.assumptions).not.toContain(UNPRICED_ASSUMPTION);
    expect(a).toHaveLength(3);
  });

  it('returns an empty list, not a fabricated one, with no plan', () => {
    expect(planAssumptions(null)).toEqual([]);
  });
});

describe('planSummary — the pinned dataset, and a record count that can be null', () => {
  it('reports the live plan exactly', () => {
    const s = planSummary(LIVE_PLAN)!;
    expect(s.jobCount).toBe(2);
    expect(s.recordCount).toBe(150);
    expect(s.metricCount).toBe(4);
    expect(s.metricNames).toEqual(METRICS);
    expect(s.datasetS3Uri).toBe(DATASET);
    expect(s.datasetVersionId).toBe(VERSION);
    expect(s.datasetPinned).toBe(true);
    expect(s.datasetUniform).toBe(true);
    expect(s.submittable).toBe(2);
    expect(s.skippedExisting).toBe(0);
    expect(s.failed).toBe(0);
    expect(s.modelInferenceCalls).toBe(300);
    expect(s.judgeInferenceCalls).toBe(1200);
    // The live deployment really has no eval role, and the PLAN says so.
    expect(s.roleArnConfigured).toBe(false);
    expect(s.applied).toBe(false);
  });

  it('an UNREADABLE dataset makes the record count null even when a job carries one', () => {
    // Crosses the branch: the job still has record_count 150, so a summary that trusted
    // the row would publish 150 records for a dataset it never read.
    const s = planSummary({ ...LIVE_PLAN, dataset_readable: false })!;
    expect(s.recordCount).toBeNull();
    expect(s.datasetReadable).toBe(false);
  });

  it('an unversioned bucket is NOT pinned — a mutable dataset is not a drift series', () => {
    const s = planSummary({
      ...LIVE_PLAN,
      jobs: LIVE_PLAN.jobs.map(j => ({ ...j, dataset_version_id: null })),
    })!;
    expect(s.datasetVersionId).toBeNull();
    expect(s.datasetPinned).toBe(false);
    // Pinning and uniformity are separate claims: these jobs AGREE (all unversioned),
    // they simply cite nothing immutable. Collapsing the two would report "the jobs
    // disagree about the dataset" for a bucket that merely has versioning off.
    expect(s.datasetUniform).toBe(true);
  });

  it('is not uniform when the jobs cite different versions of the dataset', () => {
    const s = planSummary({
      ...LIVE_PLAN,
      jobs: [LIVE_PLAN.jobs[0], { ...LIVE_PLAN.jobs[1], dataset_version_id: 'OtherVersionId' }],
    })!;
    expect(s.datasetUniform).toBe(false);
    expect(s.datasetVersionId).toBeNull();
    expect(s.datasetPinned).toBe(false);
  });

  it('refuses a single record count when the jobs disagree about it', () => {
    const s = planSummary({
      ...LIVE_PLAN,
      jobs: [LIVE_PLAN.jobs[0], { ...LIVE_PLAN.jobs[1], record_count: 50 }],
    })!;
    expect(s.recordCount).toBeNull();
  });

  it('counts skipped-existing jobs out of the submittable set', () => {
    const s = planSummary({
      ...LIVE_PLAN,
      jobs: LIVE_PLAN.jobs.map(j => ({ ...j, skipped_existing: true })),
      skipped_count: 2,
    })!;
    expect(s.skippedExisting).toBe(2);
    expect(s.submittable).toBe(0);
  });
});

describe('isNotConfigured — an unset env var is not a broken feature', () => {
  /**
   * The LITERAL live response from this deployment, measured 2026-11-02 23:3x UTC with
   * the body `toSubmitRequest` actually sends (dataset/metrics/judge all null = "use the
   * configured defaults"). HTTP 200, and every field that would otherwise look like a
   * failure is absent rather than zero.
   */
  const NOT_CONFIGURED: AwsEvalJobSubmitResponse = {
    applied: false,
    jobs: [],
    submitted_count: 0,
    skipped_count: 0,
    failed_count: 0,
    total_estimate: null,
    role_arn_configured: false,
    dataset_readable: false,
    live: false,
    source: 'not-configured',
    note:
      'No dataset given and GOVERN_EVAL_PROBE_DATASET_S3_URI is unset, so there is ' +
      'nothing to evaluate against.',
  };

  it('recognises the live not-configured response', () => {
    expect(isNotConfigured(NOT_CONFIGURED)).toBe(true);
    expect(isNotConfigured(LIVE_PLAN)).toBe(false);
    expect(isNotConfigured(null)).toBe(false);
  });

  it('still refuses the apply, and reports no cost rather than a zero one', () => {
    const t = costTotal(NOT_CONFIGURED.total_estimate);
    expect(t.kind).toBe('not-estimated');
    expect(costTotalLabel(t).amount).toBeNull();

    const s = planSummary(NOT_CONFIGURED)!;
    expect(s.jobCount).toBe(0);
    expect(s.submittable).toBe(0);
    expect(s.recordCount).toBeNull();

    const g = applyGate({
      planned: freshPlan(NOT_CONFIGURED, REQ),
      currentRequest: REQ,
      confirmed: true,
      acknowledgedUnknownCost: true,
      roleLevel: 2,
      inFlight: false,
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('no-estimate');
    expect(g.blockers).toContain('nothing-to-submit');
  });
});

describe('itemOutcome — a name collision is idempotency, not an error', () => {
  it('ranks skipped_existing above both error and submitted', () => {
    expect(itemOutcome(item({ skipped_existing: true }))).toBe('skipped-existing');
    expect(itemOutcome(item({ skipped_existing: true, error: 'ValidationException: x' })))
      .toBe('skipped-existing');
    expect(itemOutcome(item({ skipped_existing: true, submitted: true })))
      .toBe('skipped-existing');
  });

  it('names the other three states', () => {
    expect(itemOutcome(item({ submitted: true, job_arn: 'job/abc' }))).toBe('submitted');
    expect(itemOutcome(item({ error: 'AccessDeniedException' }))).toBe('failed');
    expect(itemOutcome(item({}))).toBe('planned');
  });
});

describe('requestKey — a plan may never vouch for inputs it did not cover', () => {
  it('is stable under reordering the selection', () => {
    expect(requestKey(REQ)).toBe(requestKey({ ...REQ, modelIds: [...REQ.modelIds].reverse() }));
    expect(requestKey(REQ)).toBe(
      requestKey({ ...REQ, metricNames: [...REQ.metricNames].reverse() }),
    );
  });

  it('PROPERTY: changes whenever anything the apply would send changes', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 6 }), { minLength: 1, maxLength: 4 }),
        fc.string({ minLength: 1, maxLength: 10 }),
        fc.array(fc.string({ minLength: 1, maxLength: 6 }), { minLength: 1, maxLength: 4 }),
        fc.string({ minLength: 1, maxLength: 10 }),
        fc.string({ minLength: 1, maxLength: 10 }),
        (modelIds, datasetS3Uri, metricNames, judgeModelId, jobNamePrefix) => {
          const base: ProbeRequest = {
            modelIds,
            datasetS3Uri,
            metricNames,
            judgeModelId,
            jobNamePrefix,
          };
          const k = requestKey(base);
          expect(requestKey({ ...base, modelIds: [...modelIds, 'extra-model'] })).not.toBe(k);
          expect(requestKey({ ...base, datasetS3Uri: datasetS3Uri + 'x' })).not.toBe(k);
          expect(requestKey({ ...base, metricNames: [...metricNames, 'Toxicity'] })).not.toBe(k);
          expect(requestKey({ ...base, judgeModelId: judgeModelId + 'x' })).not.toBe(k);
          expect(requestKey({ ...base, jobNamePrefix: jobNamePrefix + 'x' })).not.toBe(k);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('sends the same body shape for plan and for apply', () => {
    expect(toSubmitRequest(REQ)).toEqual({
      model_ids: REQ.modelIds,
      dataset_s3_uri: DATASET,
      metric_names: METRICS,
      judge_model_id: JUDGE,
      job_name_prefix: 'ava-probe',
    });
    // Empty selections become null, which is the backend's "use the configured default",
    // not an empty metric set (which it refuses rather than guessing).
    expect(
      toSubmitRequest({ ...REQ, metricNames: [], datasetS3Uri: null, judgeModelId: null }),
    ).toEqual({
      model_ids: REQ.modelIds,
      dataset_s3_uri: null,
      metric_names: null,
      judge_model_id: null,
      job_name_prefix: 'ava-probe',
    });
  });
});

describe('planGate — a VIEWER sees a reason, not a 403', () => {
  it('disables the free plan for a VIEWER and says why', () => {
    const g = planGate(0, 2, false);
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('role-insufficient');
    expect(g.reason).toContain('OPERATOR');
  });

  it('treats an unreadable role as UNKNOWN, not as permission', () => {
    const g = planGate(null, 2, false);
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('role-unknown');
    expect(g.reason).toContain('UNKNOWN');
  });

  it('allows an OPERATOR with a selection', () => {
    const g = planGate(OPERATOR_ROLE_LEVEL, 2, false);
    expect(g.allowed).toBe(true);
    expect(g.reason).toBeNull();
  });

  it('refuses an empty selection', () => {
    expect(planGate(2, 0, false).blockers).toContain('no-models');
  });
});

describe('applyGate — PLAN, then COST, then CONFIRM, then apply', () => {
  const base = {
    currentRequest: PRICED_REQ,
    confirmed: true,
    acknowledgedUnknownCost: false,
    roleLevel: OPERATOR_ROLE_LEVEL,
    inFlight: false,
  };

  it('allows the full happy path and only the full happy path', () => {
    const g = applyGate({ ...base, planned: freshPlan(PRICED_PLAN, PRICED_REQ) });
    expect(g.blockers).toEqual([]);
    expect(g.allowed).toBe(true);
    expect(g.reason).toBeNull();
  });

  it('refuses with NO plan, however complete everything else is', () => {
    const g = applyGate({ ...base, planned: null });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('no-plan');
    expect(g.reason).toContain('Plan first');
  });

  it('refuses a plan made for DIFFERENT inputs — a cheap plan cannot buy an expensive run', () => {
    const stale = freshPlan(PRICED_PLAN, PRICED_REQ);
    const g = applyGate({
      ...base,
      planned: stale,
      // Two models now selected; the plan priced one.
      currentRequest: REQ,
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('plan-stale');
  });

  it('refuses until the confirmation phrase is typed', () => {
    const g = applyGate({
      ...base,
      confirmed: false,
      planned: freshPlan(PRICED_PLAN, PRICED_REQ),
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('not-confirmed');
  });

  it('requires an explicit acknowledgement when the total is a FLOOR', () => {
    const floorPlan: AwsEvalJobSubmitResponse = {
      ...PRICED_PLAN,
      total_estimate: TOTAL_ESTIMATE,
    };
    const blocked = applyGate({ ...base, planned: freshPlan(floorPlan, PRICED_REQ) });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockers).toContain('unknown-cost-unacknowledged');

    const acked = applyGate({
      ...base,
      acknowledgedUnknownCost: true,
      planned: freshPlan(floorPlan, PRICED_REQ),
    });
    expect(acked.blockers).toEqual([]);
    expect(acked.allowed).toBe(true);
  });

  it('refuses outright when no cost was estimated at all', () => {
    const g = applyGate({
      ...base,
      acknowledgedUnknownCost: true,
      planned: freshPlan({ ...PRICED_PLAN, total_estimate: null }, PRICED_REQ),
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('no-estimate');
  });

  it('refuses on the LIVE plan, which already knows there is no eval role', () => {
    const g = applyGate({
      ...base,
      acknowledgedUnknownCost: true,
      currentRequest: REQ,
      planned: freshPlan(LIVE_PLAN, REQ),
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('no-eval-role');
  });

  it('refuses when every job already exists — nothing to submit, and re-planning is safe', () => {
    const allSkipped: AwsEvalJobSubmitResponse = {
      ...PRICED_PLAN,
      jobs: PRICED_PLAN.jobs.map(j => ({ ...j, skipped_existing: true })),
    };
    const g = applyGate({ ...base, planned: freshPlan(allSkipped, PRICED_REQ) });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('nothing-to-submit');
  });

  it('refuses a second apply of an already-applied plan', () => {
    const g = applyGate({
      ...base,
      planned: freshPlan({ ...PRICED_PLAN, applied: true }, PRICED_REQ),
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('already-applied');
  });

  it('refuses a VIEWER and an UNKNOWN role', () => {
    const viewer = applyGate({
      ...base,
      roleLevel: 0,
      planned: freshPlan(PRICED_PLAN, PRICED_REQ),
    });
    expect(viewer.allowed).toBe(false);
    expect(viewer.blockers).toContain('role-insufficient');

    const unknown = applyGate({
      ...base,
      roleLevel: null,
      planned: freshPlan(PRICED_PLAN, PRICED_REQ),
    });
    expect(unknown.allowed).toBe(false);
    expect(unknown.blockers).toContain('role-unknown');
  });

  it('PROPERTY: no plan, or a plan for other inputs, is NEVER applicable', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        (confirmed, ack, havePlan, roleLevel, inFlight) => {
          // Every plan here is bound to PRICED_REQ; the current request is REQ, which is
          // a different key. So: either there is no plan, or the plan is stale.
          const planned = havePlan ? freshPlan(PRICED_PLAN, PRICED_REQ) : null;
          const g = applyGate({
            planned,
            currentRequest: REQ,
            confirmed,
            acknowledgedUnknownCost: ack,
            roleLevel,
            inFlight,
          });
          expect(g.allowed).toBe(false);
          expect(g.blockers).toContain(havePlan ? 'plan-stale' : 'no-plan');
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('confirmationSatisfied — typing, not a checkbox', () => {
  it('is exact and case-sensitive', () => {
    expect(confirmationSatisfied(CONFIRM_PHRASE)).toBe(true);
    expect(confirmationSatisfied(CONFIRM_PHRASE.toLowerCase())).toBe(false);
    expect(confirmationSatisfied(` ${CONFIRM_PHRASE}`)).toBe(false);
    expect(confirmationSatisfied('')).toBe(false);
  });
});

describe('probeStage — the cost is reviewed before the confirm appears', () => {
  it('walks compose → planning → review → applying → applied', () => {
    const fresh = freshPlan(PRICED_PLAN, PRICED_REQ);
    expect(
      probeStage({ planned: null, currentRequest: PRICED_REQ, planning: false, applying: false }),
    ).toBe('compose');
    expect(
      probeStage({ planned: null, currentRequest: PRICED_REQ, planning: true, applying: false }),
    ).toBe('planning');
    expect(
      probeStage({ planned: fresh, currentRequest: PRICED_REQ, planning: false, applying: false }),
    ).toBe('review');
    expect(
      probeStage({ planned: fresh, currentRequest: PRICED_REQ, planning: false, applying: true }),
    ).toBe('applying');
    expect(
      probeStage({
        planned: freshPlan({ ...PRICED_PLAN, applied: true }, PRICED_REQ),
        currentRequest: PRICED_REQ,
        planning: false,
        applying: false,
      }),
    ).toBe('applied');
  });

  it('falls back to compose when the inputs moved past the plan', () => {
    expect(
      probeStage({
        planned: freshPlan(PRICED_PLAN, PRICED_REQ),
        currentRequest: REQ,
        planning: false,
        applying: false,
      }),
    ).toBe('compose');
  });
});
