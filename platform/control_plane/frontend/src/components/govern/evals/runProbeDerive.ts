/**
 * runProbeDerive — the rules that stand between an operator and an irreversible bill.
 *
 * `POST /api/v1/govern/evals/jobs` is the ONLY call in the Govern model module that
 * spends money, and Bedrock has no dry run: running the evaluation IS the cost. There is
 * no undo, no refund and no partial stop that recovers the inference already paid for.
 * Everything that decides whether the apply button is live, and everything that decides
 * what number the operator reads before pressing it, lives in this file rather than in
 * the component — because `tsc` cannot tell a null from a zero, and only a value
 * assertion over a real payload can. `RunProbeAction.tsx` renders; it decides nothing.
 *
 * THE FOUR CLAIMS THIS MODULE REFUSES TO LET THE UI MAKE
 *
 *  1. "The run costs $0.00." A null `usd` means the TOTAL IS UNKNOWN, because at least
 *     one model involved has no published rate. `costTotal` returns a tagged union whose
 *     `totalUsd` is `null` on every arm but `known`, so there is no field to coerce and
 *     `?? 0` has nothing to land on.
 *
 *  2. "The run costs $1.76." — when $1.76 is `usd_priced_subset`, the priced JOBS only.
 *     That is a FLOOR and the real total is higher by an unknown amount. The backend
 *     records the defect that earned this rule: an earlier version added each priced job
 *     into its running total and then silently froze it when the first unpriced model
 *     appeared, reporting $1.65 where the priced jobs summed to $5.34 — a partial sum
 *     wearing the name of a total. `costTotal` gives the floor its own arm (`'floor'`)
 *     and `costTotalLabel` prefixes it with `at least`.
 *
 *  3. "1 of 2 jobs priced" — on a payload that never measured the denominator. MEASURED
 *     2026-11-02 against the live endpoint (`POST .../evals/jobs?apply=false`, two
 *     models, 150-record dataset): the PER-JOB `estimate` objects came back with
 *     `priced_jobs: 0`, `total_jobs: 0`, `usd_priced_subset: null`, while only
 *     `total_estimate` carried the real `1` / `2` / `1.7559`. A naive renderer would
 *     publish "0 of 0 priced" per row, which reads as "nothing is priced". `0` there is
 *     an ABSENT denominator. `pricedCoverage` returns `null` for it.
 *
 *  4. "Apply." — before a plan for THESE inputs has been seen. `applyGate` requires a
 *     plan whose recorded request key still equals the current request's, so changing
 *     the model selection after planning invalidates the plan rather than letting a
 *     cheap plan vouch for an expensive apply. Same shape as
 *     `agentKillSwitchDerive.previewKey`, for the same reason.
 *
 * WHAT IS A MEASUREMENT HERE AND WHAT IS NOT. The record count, the dataset S3 version
 * id and the metric names are READ (S3 HeadObject/GetObject + the request echo) and may
 * sit under a Live badge. Every dollar figure is an ESTIMATE derived from those reads
 * plus a 4-chars-per-token rule of thumb and a proxy for the output length, and may not.
 * `COST_IS_AN_ESTIMATE` is the label the component must use instead.
 *
 * Provenance of every number quoted above: measured by me at 2026-11-02 22:59 UTC via
 * `curl -X POST 'http://localhost:8000/api/v1/govern/evals/jobs?apply=false'` against the
 * running backend container, models `anthropic.claude-haiku-4-5-20251001-v1:0` and
 * `amazon.titan-embed-text-v2:0`, dataset `fsi-drift-probe-150-v1.jsonl`. The fixtures in
 * `src/tests/test_run_probe_derive.test.ts` are that response, trimmed.
 */

import type {
  AwsEvalCostEstimate,
  AwsEvalJobPlanItem,
  AwsEvalJobSubmitRequest,
  AwsEvalJobSubmitResponse,
} from '../../../api/client';
import { ROLE } from '../rbacGate';

// ---------------------------------------------------------------------------
// Role
// ---------------------------------------------------------------------------

/**
 * `POST /govern/evals/jobs` is `require_role(Role.OPERATOR)`, on BOTH the plan and the
 * apply direction — a plan is free but still 403s for a VIEWER, which is why the plan
 * button is gated too.
 *
 * The LEVEL itself is no longer declared here. It was `= 1` in this file and `= 1` again in
 * `writes/modelWriteDerive.ts`, two transcriptions of the same Python IntEnum, and
 * `test_govern_rbac_ui_gating.test.ts` now asserts the one surviving copy in `rbacGate.ts`
 * equals `core/rbac.py` rather than trusting either transcription.
 */
export const OPERATOR_ROLE_LEVEL: number = ROLE.OPERATOR;

/** The label the cost block must carry. An estimate is not a measurement and this is the
 *  string that says so where a Live badge would otherwise be read as vouching for it. */
export const COST_IS_AN_ESTIMATE =
  'Estimate, not a measurement — derived from the dataset, not from a bill';

// ---------------------------------------------------------------------------
// The total, and the three ways it can fail to be one
// ---------------------------------------------------------------------------

/**
 * How a cost figure may be rendered.
 *
 * `totalUsd` is non-null on EXACTLY ONE arm. That is the point: there is no single
 * numeric field a careless `?? 0` can turn into a free run, and no arm on which the
 * floor and the total share a name.
 */
export type CostTotal =
  | {
      /** Every model involved has a published rate, so this is the whole estimate. */
      kind: 'known';
      totalUsd: number;
      floorUsd: null;
      unpricedModels: string[];
    }
  | {
      /** `usd` is null AND a priced subset exists. The real total is HIGHER than
       *  `floorUsd` by an unknown amount. */
      kind: 'floor';
      totalUsd: null;
      floorUsd: number;
      unpricedModels: string[];
    }
  | {
      /** `usd` is null and not one job is priced, so there is no floor either. */
      kind: 'unknown';
      totalUsd: null;
      floorUsd: null;
      unpricedModels: string[];
    }
  | {
      /** No estimate object at all — the dataset could not be read, so the call counts
       *  and the cost were never computed. Distinct from `unknown`, which had inputs and
       *  no rates. */
      kind: 'not-estimated';
      totalUsd: null;
      floorUsd: null;
      unpricedModels: string[];
    };

export function costTotal(est: AwsEvalCostEstimate | null | undefined): CostTotal {
  if (!est) {
    return { kind: 'not-estimated', totalUsd: null, floorUsd: null, unpricedModels: [] };
  }
  const unpricedModels = est.unpriced_models ?? [];
  // `usd != null` is the ONLY gate on the priced arm. Deliberately not
  // `unpriced_models.length === 0`: that would re-derive the backend's decision in the
  // client and the two could disagree. The backend owns "is this a total".
  if (est.usd !== null && est.usd !== undefined) {
    return { kind: 'known', totalUsd: est.usd, floorUsd: null, unpricedModels };
  }
  const subset = est.usd_priced_subset;
  if (subset !== null && subset !== undefined) {
    return { kind: 'floor', totalUsd: null, floorUsd: subset, unpricedModels };
  }
  return { kind: 'unknown', totalUsd: null, floorUsd: null, unpricedModels };
}

/** `$1.76`, or `< $0.0001` for a figure that rounded away. Never called with null — the
 *  arms of `CostTotal` make that unrepresentable. */
export function formatUsd(usd: number): string {
  if (usd === 0) return '< $0.0001';
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * The money sentence, split so the component cannot render the number without the
 * qualifier that makes it honest.
 *
 * `amount` is `null` on every arm that has no figure, so there is nothing to print; a
 * component that prints `amount ?? '$0.00'` is the defect this shape exists to make
 * visible in review.
 */
export interface CostTotalLabel {
  /** The dollar figure, or null when there is none to show. */
  amount: string | null;
  /** Goes BEFORE the amount. `'at least'` on the floor arm. */
  prefix: string | null;
  /** Goes after, and is never empty on a non-`known` arm. */
  qualifier: string | null;
  /** True when this figure is a lower bound rather than a total. */
  isFloor: boolean;
}

export function costTotalLabel(t: CostTotal): CostTotalLabel {
  switch (t.kind) {
    case 'known':
      return {
        amount: formatUsd(t.totalUsd),
        prefix: null,
        qualifier: null,
        isFloor: false,
      };
    case 'floor':
      return {
        amount: formatUsd(t.floorUsd),
        prefix: 'at least',
        qualifier:
          `the TOTAL IS UNKNOWN — this is the priced jobs only, and the real cost is ` +
          `HIGHER by an unknown amount` +
          (t.unpricedModels.length
            ? ` (no published rate for ${t.unpricedModels.join(', ')})`
            : ''),
        isFloor: true,
      };
    case 'unknown':
      return {
        amount: null,
        prefix: null,
        qualifier:
          `UNKNOWN — not one job in this plan has a published rate` +
          (t.unpricedModels.length ? ` (${t.unpricedModels.join(', ')})` : '') +
          `, so no figure can be given. This is not zero.`,
        isFloor: false,
      };
    case 'not-estimated':
      return {
        amount: null,
        prefix: null,
        qualifier:
          'NOT ESTIMATED — the dataset could not be read, so the call counts and the ' +
          'cost were never computed. This is not zero.',
        isFloor: false,
      };
  }
}

/**
 * The priced-subset denominator, or `null` when the payload did not measure one.
 *
 * `total_jobs === 0` is ABSENCE, not a measured zero: the live per-job `estimate` objects
 * carry `0`/`0` because the backend only fills these on `total_estimate`. Returning a
 * `{priced: 0, total: 0}` here is what would let the UI publish "0 of 0 priced".
 */
export interface PricedCoverage {
  priced: number;
  total: number;
}

export function pricedCoverage(
  est: AwsEvalCostEstimate | null | undefined,
): PricedCoverage | null {
  if (!est) return null;
  const total = est.total_jobs;
  if (typeof total !== 'number' || total <= 0) return null;
  const priced = typeof est.priced_jobs === 'number' ? est.priced_jobs : 0;
  return { priced, total };
}

/**
 * Every assumption behind the figure, deduped, in first-seen order — the per-job ones
 * AND the aggregate's. None is dropped: the per-job lists are where the unpriced-model
 * sentence lives (the aggregate's `assumptions` is copied from `jobs[0]` server-side, so
 * reading only the aggregate loses the other jobs' caveats entirely — measured: the
 * titan row's "no published rate for …" line appears on that row and nowhere else).
 */
export function planAssumptions(resp: AwsEvalJobSubmitResponse | null | undefined): string[] {
  if (!resp) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (list: string[] | undefined) => {
    for (const a of list ?? []) {
      if (!seen.has(a)) {
        seen.add(a);
        out.push(a);
      }
    }
  };
  push(resp.total_estimate?.assumptions);
  for (const j of resp.jobs ?? []) push(j.estimate?.assumptions);
  return out;
}

// ---------------------------------------------------------------------------
// What the plan says, separated into read and chosen
// ---------------------------------------------------------------------------

/**
 * The plan, reduced to the facts the surface states.
 *
 * Nothing here is a count substituted for a failed read. `recordCount` is `null` when the
 * dataset was unreadable OR when the jobs disagree about it, because "150 records" under
 * a plan whose jobs name two different datasets is a sentence about nothing.
 */
export interface PlanSummary {
  jobCount: number;
  /** The dataset every job shares, or null when they do not share one. */
  datasetS3Uri: string | null;
  /** The pinned S3 VersionId. null = the bucket is unversioned or the jobs disagree. */
  datasetVersionId: string | null;
  /** True only when a real version id is pinned. A drift series whose dataset can change
   *  underneath it is not a series. */
  datasetPinned: boolean;
  /** False when the plan's jobs do not all name the same dataset object + version. */
  datasetUniform: boolean;
  /** null = NOT MEASURED (dataset unreadable, or non-uniform across jobs). Never 0. */
  recordCount: number | null;
  /** null = the metric sets differ between jobs, so there is no single count. */
  metricCount: number | null;
  /** The shared metric set, or [] when the jobs disagree. */
  metricNames: string[];
  judgeModelId: string | null;
  /** Jobs the backend will actually create on an apply. */
  submittable: number;
  /** Jobs whose name already exists. Idempotency: nothing was submitted for them. */
  skippedExisting: number;
  /** Jobs the backend already refused. Only ever non-zero on an applied response. */
  failed: number;
  modelInferenceCalls: number | null;
  judgeInferenceCalls: number | null;
  datasetReadable: boolean;
  roleArnConfigured: boolean;
  applied: boolean;
}

function uniqueOrNull<T>(values: T[], key: (v: T) => string): T | null {
  if (values.length === 0) return null;
  const first = key(values[0]);
  for (const v of values) if (key(v) !== first) return null;
  return values[0];
}

export function planSummary(
  resp: AwsEvalJobSubmitResponse | null | undefined,
): PlanSummary | null {
  if (!resp) return null;
  const jobs = resp.jobs ?? [];

  const uri = uniqueOrNull(
    jobs.map(j => j.dataset_s3_uri ?? ''),
    v => v,
  );
  const version = uniqueOrNull(
    jobs.map(j => j.dataset_version_id ?? ''),
    v => v,
  );
  const datasetUniform = jobs.length > 0 && uri !== null && version !== null;

  const metricSets = jobs.map(j => (j.metric_names ?? []).slice());
  const sharedMetrics = uniqueOrNull(metricSets, m => m.join('\u0000'));

  // The record count is only a fact when the dataset was READ. `dataset_readable: false`
  // vetoes it even if a job happens to carry a number, because then the number came from
  // somewhere other than the dataset.
  let recordCount: number | null = null;
  if (resp.dataset_readable) {
    const counts = jobs
      .map(j => j.record_count)
      .filter((n): n is number => typeof n === 'number');
    if (counts.length === jobs.length && jobs.length > 0) {
      recordCount = uniqueOrNull(counts, n => String(n));
    }
  }

  const est = resp.total_estimate;

  return {
    jobCount: jobs.length,
    datasetS3Uri: uri || null,
    datasetVersionId: version || null,
    datasetPinned: !!version,
    datasetUniform,
    recordCount,
    metricCount: sharedMetrics ? sharedMetrics.length : null,
    metricNames: sharedMetrics ?? [],
    judgeModelId: uniqueOrNull(jobs.map(j => j.judge_model_id ?? ''), v => v) || null,
    submittable: jobs.filter(j => !j.skipped_existing && !j.error && !j.submitted).length,
    skippedExisting: jobs.filter(j => j.skipped_existing).length,
    failed: jobs.filter(j => !!j.error).length,
    modelInferenceCalls: est ? est.model_inference_calls : null,
    judgeInferenceCalls: est ? est.judge_inference_calls : null,
    datasetReadable: !!resp.dataset_readable,
    roleArnConfigured: !!resp.role_arn_configured,
    applied: !!resp.applied,
  };
}

/**
 * True when the backend refused to plan because this deployment is not wired up, rather
 * than because anything went wrong.
 *
 * MEASURED 2026-11-02 on the running container: `docker compose config | grep GOVERN_EVAL`
 * returns nothing, so `GOVERN_EVAL_PROBE_DATASET_S3_URI`, `GOVERN_EVAL_ROLE_ARN`,
 * `GOVERN_EVAL_OUTPUT_S3_URI` and `GOVERN_EVAL_JUDGE_MODEL_ID` are all unset. A default
 * plan therefore answers HTTP 200 with `source: 'not-configured'`, `total_estimate: null`
 * and `jobs: []`, and names the missing variable in `note`.
 *
 * Without this arm the surface would stack three unrelated-looking blockers (no estimate,
 * no eval role, nothing to submit) over an empty table, which reads as a broken feature
 * instead of an unset environment variable. The client deliberately does NOT substitute a
 * dataset URI of its own: the dataset decides the drift baseline, and inventing one here
 * is the same class of defect as inventing a number.
 */
export function isNotConfigured(resp: AwsEvalJobSubmitResponse | null | undefined): boolean {
  return !!resp && resp.source === 'not-configured';
}

/**
 * What happened — or would happen — to one job.
 *
 * `skipped-existing` is checked FIRST and unconditionally. A name collision means
 * NOTHING was submitted and nothing was billed; it is the idempotency guard working, and
 * presenting it as an error teaches the operator to retry the one thing a retry must not
 * do. It outranks `error` even when both are set, because the item was never attempted.
 */
export type ItemOutcome = 'skipped-existing' | 'submitted' | 'failed' | 'planned';

export function itemOutcome(item: AwsEvalJobPlanItem): ItemOutcome {
  if (item.skipped_existing) return 'skipped-existing';
  if (item.submitted) return 'submitted';
  if (item.error) return 'failed';
  return 'planned';
}

// ---------------------------------------------------------------------------
// Plan → cost → confirm → apply, enforced rather than described
// ---------------------------------------------------------------------------

/** The inputs that decide both the plan and the bill. */
export interface ProbeRequest {
  modelIds: string[];
  datasetS3Uri: string | null;
  metricNames: string[];
  judgeModelId: string | null;
  jobNamePrefix: string;
}

/**
 * A stable key over everything that changes what an apply would submit, and therefore
 * what it would cost.
 *
 * Model ids and metric names are SORTED, so reordering a selection does not spuriously
 * invalidate a plan, but adding or removing one does. Fields are joined on NUL, which
 * cannot occur in an S3 URI, a model id or a metric name, so no combination of values can
 * forge another combination's key.
 */
export function requestKey(req: ProbeRequest): string {
  return [
    [...req.modelIds].sort().join(','),
    req.datasetS3Uri ?? '',
    [...req.metricNames].sort().join(','),
    req.judgeModelId ?? '',
    req.jobNamePrefix,
  ].join('\u0000');
}

/** The request as the API wants it. One place, so plan and apply cannot diverge. */
export function toSubmitRequest(req: ProbeRequest): AwsEvalJobSubmitRequest {
  return {
    model_ids: req.modelIds,
    dataset_s3_uri: req.datasetS3Uri || null,
    metric_names: req.metricNames.length ? req.metricNames : null,
    judge_model_id: req.judgeModelId || null,
    job_name_prefix: req.jobNamePrefix,
  };
}

/**
 * A plan, bound to the request it answered for.
 *
 * The binding is the whole mechanism. Holding the response alone would let a plan priced
 * for one haiku job authorise an apply over eight models, because the response does not
 * carry the operator's current selection — and the canonicalised `model_id` the backend
 * echoes is not always the id the request sent, so comparing those is not a substitute.
 */
export interface PlannedState {
  requestKey: string;
  response: AwsEvalJobSubmitResponse;
}

export type PlanBlocker = 'role-unknown' | 'role-insufficient' | 'no-models' | 'in-flight';

export type ApplyBlocker =
  | 'role-unknown'
  | 'role-insufficient'
  | 'no-plan'
  | 'plan-stale'
  | 'no-eval-role'
  | 'no-estimate'
  | 'unknown-cost-unacknowledged'
  | 'nothing-to-submit'
  | 'not-confirmed'
  | 'in-flight'
  | 'already-applied';

export interface Gate<B extends string> {
  allowed: boolean;
  /** Every reason, not just the first — a surface that fixes one and finds another is
   *  worse than one that lists both. */
  blockers: B[];
  /** The sentence to render in place of an enabled button. null iff allowed. */
  reason: string | null;
}

const PLAN_BLOCKER_TEXT: Record<PlanBlocker, string> = {
  'role-unknown':
    'Your role could not be read, so the planner is disabled. This is UNKNOWN, not a ' +
    'refusal — the identity read failed rather than returning VIEWER.',
  'role-insufficient':
    'Planning an evaluation needs the OPERATOR role. The endpoint refuses a VIEWER even ' +
    'for a free plan, so this is disabled rather than offered and then rejected.',
  'no-models': 'Select at least one model to evaluate. One model is one job.',
  'in-flight': 'A request is already in flight.',
};

const APPLY_BLOCKER_TEXT: Record<ApplyBlocker, string> = {
  'role-unknown':
    'Your role could not be read, so running is disabled. UNKNOWN is not permission.',
  'role-insufficient': 'Running an evaluation needs the OPERATOR role.',
  'no-plan':
    'Plan first. Nothing may be submitted until a plan for these exact inputs has ' +
    'returned its cost — Bedrock has no dry run, so the run IS the spend.',
  'plan-stale':
    'The inputs changed after this plan was made, so its cost does not describe what ' +
    'would now be submitted. Re-plan.',
  'no-eval-role':
    'No Bedrock evaluation service role is configured (GOVERN_EVAL_ROLE_ARN), so the ' +
    'submit would be refused. Reported on the plan so it is not a surprise here.',
  'no-estimate':
    'This plan carries no cost estimate, because the dataset could not be read. ' +
    'Confirming a spend with no figure in front of you is not a decision.',
  'unknown-cost-unacknowledged':
    'The total cost is UNKNOWN or a floor, not a figure. Acknowledge that explicitly ' +
    'before running.',
  'nothing-to-submit':
    'Every job in this plan already exists, so there is nothing to submit. Re-planning ' +
    'is safe; running would do nothing.',
  'not-confirmed': 'Type the confirmation to run.',
  'in-flight': 'A request is already in flight.',
  'already-applied':
    'This plan has already been applied. Re-applying would create a second set of jobs ' +
    'under new names, which is a second bill.',
};

export function planGate(roleLevel: number | null, modelCount: number, inFlight: boolean): Gate<PlanBlocker> {
  const blockers: PlanBlocker[] = [];
  if (roleLevel === null || roleLevel === undefined) blockers.push('role-unknown');
  else if (roleLevel < OPERATOR_ROLE_LEVEL) blockers.push('role-insufficient');
  if (modelCount <= 0) blockers.push('no-models');
  if (inFlight) blockers.push('in-flight');
  return {
    allowed: blockers.length === 0,
    blockers,
    reason: blockers.length ? blockers.map(b => PLAN_BLOCKER_TEXT[b]).join(' ') : null,
  };
}

export interface ApplyGateInput {
  planned: PlannedState | null;
  currentRequest: ProbeRequest;
  /** The operator typed the confirmation phrase. */
  confirmed: boolean;
  /** The operator separately acknowledged that the total is unknown or a floor. Only
   *  consulted when it IS unknown or a floor. */
  acknowledgedUnknownCost: boolean;
  /** From `userApi.getCurrentUser().role_level`. null = the read failed = UNKNOWN. */
  roleLevel: number | null;
  inFlight: boolean;
}

/**
 * The gate on the one irreversible button.
 *
 * Reads only its inputs, so every arm is assertable over a value. The ordering property
 * the test pins: for ANY input whose `planned` is null or whose key no longer matches the
 * current request, `allowed` is false — whatever the role, the confirmation or the
 * acknowledgements say.
 */
export function applyGate(input: ApplyGateInput): Gate<ApplyBlocker> {
  const blockers: ApplyBlocker[] = [];
  const { planned, currentRequest, roleLevel } = input;

  if (roleLevel === null || roleLevel === undefined) blockers.push('role-unknown');
  else if (roleLevel < OPERATOR_ROLE_LEVEL) blockers.push('role-insufficient');

  if (!planned) {
    blockers.push('no-plan');
  } else {
    if (planned.requestKey !== requestKey(currentRequest)) blockers.push('plan-stale');
    if (planned.response.applied) blockers.push('already-applied');
    if (!planned.response.role_arn_configured) blockers.push('no-eval-role');

    const total = costTotal(planned.response.total_estimate);
    if (total.kind === 'not-estimated') {
      blockers.push('no-estimate');
    } else if (total.kind !== 'known' && !input.acknowledgedUnknownCost) {
      blockers.push('unknown-cost-unacknowledged');
    }

    const summary = planSummary(planned.response);
    if (!summary || summary.submittable <= 0) blockers.push('nothing-to-submit');
  }

  if (!input.confirmed) blockers.push('not-confirmed');
  if (input.inFlight) blockers.push('in-flight');

  return {
    allowed: blockers.length === 0,
    blockers,
    reason: blockers.length ? blockers.map(b => APPLY_BLOCKER_TEXT[b]).join(' ') : null,
  };
}

/** The phrase the operator must type. Exact and case-sensitive, matching the kill
 *  switch's convention: a checkbox is a reflex, typing is a decision. */
export const CONFIRM_PHRASE = 'RUN AND BILL';

export function confirmationSatisfied(typed: string): boolean {
  return typed === CONFIRM_PHRASE;
}

/**
 * Where the operator is in the sequence. Derived, never stored, so no state transition
 * can skip a step.
 *
 * `'review'` exists as its own stage because the cost must be in front of the operator
 * BEFORE the confirmation control appears, not beside it.
 */
export type ProbeStage = 'compose' | 'planning' | 'review' | 'applying' | 'applied';

export function probeStage(input: {
  planned: PlannedState | null;
  currentRequest: ProbeRequest;
  planning: boolean;
  applying: boolean;
}): ProbeStage {
  if (input.applying) return 'applying';
  if (input.planning) return 'planning';
  if (!input.planned) return 'compose';
  if (input.planned.requestKey !== requestKey(input.currentRequest)) return 'compose';
  if (input.planned.response.applied) return 'applied';
  return 'review';
}
