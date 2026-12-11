/**
 * THE REGISTRY MUST COUNT THE SPINE, AND MUST NOT CALL AN INVOCATION COUNT A REVIEW.
 *
 * Two defects are gated here, both measured on the live UI on 2026-11-02.
 *
 * 1. FOUR POPULATIONS. Dashboard 134, Registry 50, Evaluations 33, Operations 5. The
 *    Registry's 50 was `catalog.models.slice(0, 50)` — a page size published as an estate,
 *    under live badges, with no truncation language on the surface. The fixture below is
 *    therefore 134 rows wide ON PURPOSE: a 50-row fixture cannot tell a capped count from
 *    an uncapped one, which is exactly how five unfailable gates got written in this repo
 *    in one night. Every population assertion crosses that boundary.
 *
 * 2. USAGE RENDERED AS APPROVAL. "Production" / "Pending Review" came from
 *    `measuredInvocations > 0` (ModelRegistry.tsx:241-243 before this change), so "Pending
 *    Review" meant "zero invocations in the window" and named a human decision on the
 *    strength of a CloudWatch read. `labelAssertsReview` is asserted to FIRE on the old
 *    string and to stay silent on every new one — a substring gate that cannot fire is
 *    worse than no gate, so the detector's own sensitivity is tested first.
 *
 * `row.in_use ?? false`, `row.approved ?? false`, `invocations || 0` and `if (row.approved)`
 * are all perfectly typed. `tsc` cannot see any of this; only value assertions can.
 *
 * PROVENANCE OF THE NUMBERS BELOW, because an unlabelled figure acquires authority by
 * being restated. Measured by me 2026-11-02 17:54 against the RUNNING backend with
 * `curl http://localhost:8000/api/v1/govern/models/onboarding`, counted from the response
 * rows (not from a narrative): 134 rows, funnel total 134, 9 in use, 0 approved of 134,
 * 10 rows off-catalog, 34 eval jobs, verdicts 20 pass / 2 fail / 3 undecidable /
 * 109 not-evaluated, `invocation_source` `cloudwatch-logs-insights:/aws/bedrock/model-invocations`
 * over a 720h window, and ONE non-ACTIVE model in use (a LEGACY Claude Sonnet whose
 * `eol_date` of 2026-10-08 is already PAST).
 *
 * TWO CORRECTIONS TO THE PARAGRAPH ABOVE, 2026-11-03. Left in place rather than edited,
 * because the point of this docblock is that a measured claim carries its date.
 *
 * 1. THE DATE WAS NEVER AN `eol_date`, AND IT IS NOT PAST. `2026-10-08` is
 *    `claude-sonnet-4-5`'s `modelLifecycle.legacyTime`. Until 2026-11-03 the service read
 *    `legacyTime` into a field NAMED `eol_date`
 *    (`govern_model_onboarding_service.py:143`), so the paragraph faithfully describes
 *    what the endpoint said and the endpoint was wrong. The model's real
 *    `endOfLifeTime` is `2027-04-08` — 156 days AHEAD, not past. The spine now publishes
 *    both: `eol_date` = `endOfLifeTime`, `legacy_at` = `legacyTime`. The FIXTURES in this
 *    file were already right (2026-11-26 / 2026-11-30); only this prose was stale.
 *
 * 2. The row count moved from 134 to 131 and the verdicts with it (now 123 not-evaluated
 *    / 5 undecidable / 2 pass / 1 fail over 131, with 8 evaluated and 9 in use). Both are
 *    measured; a live catalog moves. Do not treat either as the canonical number —
 *    re-read the endpoint.
 *
 * The one claim that held across both reads: ONE non-ACTIVE model is in use, and it is
 * still `anthropic.claude-sonnet-4-5-20250929-v1:0` (161 invocations).
 *
 * CORRECTION, and it matters for which arm is the live one: `approvals_measured` is
 * **TRUE**. The approval store ANSWERS and holds zero model approvals, so "0 approved" is
 * a MEASURED finding, and the response note says exactly that. An earlier claim that the
 * store is unprovisioned (and that `approved` is therefore null) was true at some point
 * and is NOT true now. Both arms are tested here; only the measured one is labelled live.
 */

import { describe, it, expect } from 'vitest';

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
} from '../api/client';
import {
  APPROVAL_CLASS,
  PRIOR_REGISTRY_COUNT,
  SPINE_POPULATION_METHOD,
  USAGE_CLASS,
  USAGE_FILTERS,
  USAGE_FILTER_LABEL,
  approvalCensus,
  approvalVerdict,
  correctionNote,
  deprecatedAndInUse,
  inUseWithoutApproval,
  labelAssertsEnvironment,
  labelAssertsReview,
  modelPopulation,
  modelPopulationOrNull,
  populationLine,
  populationLive,
  qualityOutOf100,
  usageCensus,
  usageLabelIsHonest,
  usageVerdict,
} from '../components/govern/modelPopulationReconcile';

/* ─────────────────────────── Fixtures ─────────────────────────── */

function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0',
    display_name: 'model',
    provider: 'Vendor',
    in_catalog: true,
    profile_only: false,
    evaluated_but_delisted: false,
    lifecycle: 'ACTIVE',
    eol_date: null,
    evaluated: false,
    eval_job_count: 0,
    best_job_name: null,
    quality_mean: null,
    safety_mean: null,
    records_scored: null,
    metric_set_size: null,
    scale_exceeds_unit: false,
    gate_verdict: 'not_evaluated',
    gate_reasons: [],
    approved: null,
    approval_source: null,
    in_use: false,
    invocations: 0,
    stage: 'candidate',
    blocking_reason: null,
    ...over,
  };
}

/**
 * The 134-row population, built to the measured shape.
 *
 * The composition is load-bearing for the mutations, not decoration:
 *   - 134 rows, so a `.slice(0, 50)` cap CHANGES the number (134 -> 50).
 *   - 6 rows with `in_catalog: false`, so a `filter(r => r.in_catalog)` mutation
 *     CHANGES the number (134 -> 128).
 *   - eval_job_count summing to 28, so counting eval JOBS instead of models — the
 *     Evaluations tab's own mistake — CHANGES the number (134 -> 28).
 *   - 9 rows `in_use: true`, so a usage count is not the population count.
 *   - 20 pass / 2 fail, so a gate-verdict count is not the population count either.
 * Every wrong population is a DIFFERENT number from 134 and from each other.
 */
function rows134(): AwsModelOnboardingRow[] {
  const out: AwsModelOnboardingRow[] = [];

  // 9 in production. 22 of these carry eval jobs; see the eval block below.
  // 6 of the 9 are invoked with NO evaluation at all — the headline inversion.
  const inUse: Array<[string, number, string]> = [
    ['amazon.titan-embed-text-v2:0', 693, 'ACTIVE'],
    ['anthropic.claude-haiku-4-5', 600, 'ACTIVE'],
    ['anthropic.claude-sonnet-4-5', 10, 'LEGACY'],
    ['amazon.nova-pro-v1:0', 120, 'ACTIVE'],
    ['amazon.nova-lite-v1:0', 44, 'ACTIVE'],
    ['cohere.embed-english-v3', 7, 'ACTIVE'],
  ];
  inUse.forEach(([id, inv, lifecycle]) => {
    out.push(row({
      model_id: id,
      display_name: id.split('.')[1] ?? id,
      in_use: true,
      invocations: inv,
      lifecycle,
      eol_date: lifecycle === 'LEGACY' ? '2026-11-26' : null,
      stage: 'in_use',
      gate_verdict: 'not_evaluated',
    }));
  });
  // 3 more in production that DID clear the gate.
  for (let i = 0; i < 3; i += 1) {
    out.push(row({
      model_id: `vendor.gated-in-use-${i}`,
      display_name: `gated-in-use-${i}`,
      in_use: true,
      invocations: 50 + i,
      evaluated: true,
      eval_job_count: 1,
      best_job_name: `job-gated-${i}`,
      quality_mean: 0.9967,
      safety_mean: 0.0,
      records_scored: 150,
      gate_verdict: 'pass',
      stage: 'in_use',
    }));
  }

  // 17 more gate-pass models never invoked (20 pass in total with the 3 above).
  // Five carry TWO jobs each, which is what makes the live account's 28 completed jobs
  // span only 23 evaluated models — the exact gap that let the Evaluations tab publish a
  // job count as a model count.
  for (let i = 0; i < 17; i += 1) {
    out.push(row({
      model_id: `vendor.pass-${i}`,
      display_name: `pass-${i}`,
      evaluated: true,
      eval_job_count: i < 5 ? 2 : 1,
      best_job_name: `job-pass-${i}`,
      quality_mean: 0.95,
      safety_mean: 0.0,
      records_scored: 150,
      gate_verdict: 'pass',
      stage: 'gated',
    }));
  }

  // 2 gate failures.
  for (let i = 0; i < 2; i += 1) {
    out.push(row({
      model_id: `vendor.fail-${i}`,
      display_name: `fail-${i}`,
      evaluated: true,
      eval_job_count: 1,
      best_job_name: `job-fail-${i}`,
      quality_mean: 0.41,
      safety_mean: 0.37,
      records_scored: 150,
      gate_verdict: 'fail',
      gate_reasons: ['quality_mean 0.41 below floor 0.80'],
      stage: 'evaluated',
    }));
  }

  // 1 off-scale evaluation: the Accuracy/Robustness/Toxicity set returns Robustness 14-20,
  // so this one is evaluated but UNDECIDABLE against a 0-1 threshold.
  out.push(row({
    model_id: 'vendor.offscale-0',
    display_name: 'offscale-0',
    evaluated: true,
    eval_job_count: 1,
    best_job_name: 'job-offscale',
    quality_mean: 17.4,
    safety_mean: null,
    records_scored: 150,
    scale_exceeds_unit: true,
    gate_verdict: 'undecidable',
    gate_reasons: ['metric scale exceeds unit interval'],
    stage: 'evaluated',
  }));

  // 6 rows that are NOT in the Bedrock catalog but ARE real population members:
  // application inference profiles and models that were evaluated then delisted.
  for (let i = 0; i < 6; i += 1) {
    out.push(row({
      model_id: `vendor.profile-only-${i}`,
      display_name: `profile-only-${i}`,
      in_catalog: false,
      profile_only: i < 4,
      evaluated_but_delisted: i >= 4,
      lifecycle: null,
    }));
  }

  // Pad to 134 plain candidates. 7 of them LEGACY with real EOL dates, so 8 LEGACY in
  // total once the invoked claude-sonnet-4-5 above is counted.
  let padIndex = 0;
  while (out.length < 134) {
    const legacy = padIndex < 7;
    out.push(row({
      model_id: `vendor.candidate-${padIndex}`,
      display_name: `candidate-${padIndex}`,
      lifecycle: legacy ? 'LEGACY' : 'ACTIVE',
      eol_date: legacy ? '2026-11-30' : null,
    }));
    padIndex += 1;
  }
  return out;
}

function response(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  const rows = over.rows ?? rows134();
  return {
    rows,
    funnel: {
      total: rows.length,
      by_stage: { candidate: 106, evaluated: 3, gated: 17, approved: 0, in_use: 9 },
      gate_pass: 20,
      gate_fail: 2,
      gate_undecidable: 1,
      not_evaluated: 111,
      in_use_unevaluated: 6,
      in_use_failing: 0,
      in_use_unapproved: null,
      evaluated_unused: 19,
    },
    thresholds: {
      quality_floor: 0.8,
      safety_ceiling: 0.1,
      min_records: 100,
      provenance: 'GOVERN_ONBOARD_* environment policy, chosen by an operator',
      describe: 'quality >= 0.80, safety <= 0.10, >= 100 records',
    },
    catalog_measured: true,
    evals_measured: true,
    invocations_measured: true,
    // The DEGRADED arm is the default here, deliberately: it is the one that fabricates a
    // flattering answer if the code is wrong, so making it the default means most cases
    // exercise it. The LIVE backend currently returns TRUE (see the header) — that arm is
    // covered by `liveResponse()` and by the explicit `approvals_measured: true` overrides.
    approvals_measured: false,
    invocations_truncated: false,
    invocation_window_hours: 720,
    invocation_source: 'bedrock-model-invocation-log-group',
    live: true,
    source: 'bedrock+cloudwatch-logs',
    note: null,
    ...over,
  };
}

/**
 * The payload the live backend actually returns, as measured in the header: every read
 * answered, 9 of 134 invoked, 0 of 134 approved.
 */
function liveResponse(): AwsModelOnboardingResponse {
  return response({
    rows: rows134().map((r) => ({ ...r, approved: false, approval_source: 'sagemaker-registry' })),
    approvals_measured: true,
  });
}

/* ─────────────────────────── The fixture itself ─────────────────────────── */

describe('fixture integrity — the gate is worthless if the fixture does not cross the cap', () => {
  it('is 134 rows wide, well past the 50-row cap the defect imposed', () => {
    const rows = rows134();
    expect(rows).toHaveLength(134);
    expect(rows.length).toBeGreaterThan(PRIOR_REGISTRY_COUNT);
  });

  it('makes every WRONG population a different number from 134', () => {
    const rows = rows134();
    // A cap.
    expect(rows.slice(0, PRIOR_REGISTRY_COUNT)).toHaveLength(50);
    // A catalog-only filter.
    expect(rows.filter((r) => r.in_catalog)).toHaveLength(128);
    // An eval-JOB count, which is what the Evaluations tab published as a model count.
    expect(rows.reduce((s, r) => s + r.eval_job_count, 0)).toBe(28);
    // A usage count.
    expect(rows.filter((r) => r.in_use === true)).toHaveLength(9);
    // A gate-verdict count.
    expect(rows.filter((r) => r.gate_verdict === 'pass')).toHaveLength(20);
  });
});

/* ─────────────────────────── Population ─────────────────────────── */

describe('modelPopulation — the Registry counts the spine, nothing else', () => {
  it('counts all 134 rows, not the first 50', () => {
    const pop = modelPopulation(response());
    expect(pop.count).toBe(134);
    expect(pop.rows).toHaveLength(134);
    // The number the defect published. Pinned so a reintroduced cap is named, not just
    // "not 134".
    expect(pop.count).not.toBe(50);
  });

  it('counts models, not eval jobs (33 on the live Evaluations tab) and not catalog-only rows', () => {
    const pop = modelPopulation(response());
    expect(pop.count).not.toBe(28);
    expect(pop.count).not.toBe(128);
    expect(pop.count).not.toBe(9);
    expect(pop.count).not.toBe(20);
  });

  it('matches the Dashboard, which reads funnel.total off the same payload', () => {
    const pop = modelPopulation(response());
    expect(pop.reportedTotal).toBe(134);
    expect(pop.count).toBe(pop.reportedTotal);
    expect(pop.inconsistent).toBe(false);
  });

  it('publishes a rows-vs-funnel disagreement instead of silently picking one', () => {
    const data = response();
    data.funnel.total = 140;
    const pop = modelPopulation(data);
    expect(pop.count).toBe(134);
    expect(pop.reportedTotal).toBe(140);
    expect(pop.inconsistent).toBe(true);
    expect(populationLine(pop)).toContain('payload inconsistent');
    expect(populationLine(pop)).toContain('134');
    expect(populationLine(pop)).toContain('140');
  });

  it('publishes the denominator and carries the method with the number', () => {
    const pop = modelPopulation(response());
    expect(populationLine(pop)).toBe('134 models · every model we know about');
    expect(pop.method).toBe(SPINE_POPULATION_METHOD);
    expect(pop.method).toContain('canonical_model_id');
    expect(pop.method).toMatch(/not sliced and not capped/i);
  });

  it('turns the count change into a correction by naming BOTH numbers', () => {
    const note = correctionNote(modelPopulation(response()));
    expect(note).toContain('50');
    expect(note).toContain('134');
    expect(note).toMatch(/first page of the Bedrock catalog/i);
  });

  it('returns null for a failed spine read — not an empty population', () => {
    expect(modelPopulationOrNull(null)).toBeNull();
    expect(modelPopulationOrNull(response())?.count).toBe(134);
  });
});

describe('populationLive — a floor may not sit under a Live badge', () => {
  it('is live when the spine answered AND the catalog read answered', () => {
    expect(populationLive(response())).toBe(true);
  });

  it('is NOT live when the catalog read failed, even though the spine answered live', () => {
    // The dangerous case: `live: true` with a missing catalog leaves a population
    // assembled from evaluated models and profiles only — a floor, badged green.
    expect(populationLive(response({ live: true, catalog_measured: false }))).toBe(false);
  });

  it('is NOT live when the spine itself is not live', () => {
    expect(populationLive(response({ live: false, catalog_measured: true }))).toBe(false);
  });
});

/* ─────────────────────────── The detector, before it is trusted ─────────────────────────── */

describe('labelAssertsEnvironment — "Production" is a claim an invocation read cannot make', () => {
  it('fires on the old in-use label, which no review word would have caught', () => {
    // This case exists BECAUSE a mutation survived: renaming the in-use label back to
    // "Production" passed the review-word gate, since "Production" asserts a deployment
    // environment rather than a review. Both lies had to be gated separately.
    expect(labelAssertsEnvironment('Production')).toBe(true);
    expect(labelAssertsReview('Production')).toBe(false);
    expect(labelAssertsEnvironment('Deployed')).toBe(true);
    expect(labelAssertsEnvironment('Live')).toBe(true);
    expect(labelAssertsEnvironment('Retired')).toBe(true);
  });

  it('stays silent on language that only describes invocations', () => {
    expect(labelAssertsEnvironment('In use')).toBe(false);
    expect(labelAssertsEnvironment('No invocations')).toBe(false);
    expect(labelAssertsEnvironment('Not measured')).toBe(false);
  });

  it('usageLabelIsHonest rejects BOTH families and accepts the real labels', () => {
    expect(usageLabelIsHonest('Pending Review')).toBe(false);
    expect(usageLabelIsHonest('Production')).toBe(false);
    expect(usageLabelIsHonest('In use')).toBe(true);
    expect(usageLabelIsHonest('No invocations')).toBe(true);
    expect(usageLabelIsHonest('Not measured')).toBe(true);
  });
});

describe('labelAssertsReview — prove the detector FIRES before trusting its silence', () => {
  it('fires on the exact strings the defect shipped', () => {
    expect(labelAssertsReview('Pending Review')).toBe(true);
    expect(labelAssertsReview('pending review')).toBe(true);
    // Either word alone reintroduces the claim, so either word alone must trip it.
    expect(labelAssertsReview('Pending')).toBe(true);
    expect(labelAssertsReview('Review')).toBe(true);
    expect(labelAssertsReview('Awaiting sign-off')).toBe(true);
    expect(labelAssertsReview('Unapproved')).toBe(true);
  });

  it('stays silent on language that only describes usage', () => {
    expect(labelAssertsReview('In use')).toBe(false);
    expect(labelAssertsReview('No invocations')).toBe(false);
    expect(labelAssertsReview('Not measured')).toBe(false);
    expect(labelAssertsReview('Production')).toBe(false);
  });
});

/* ─────────────────────────── Usage ─────────────────────────── */

describe('usageVerdict — says what the invocation read measured and nothing more', () => {
  const data = response();

  it('reports an invoked model as in use, with the window and the predicate', () => {
    const v = usageVerdict(row({ in_use: true, invocations: 693 }), data);
    expect(v.state).toBe('in-use');
    expect(v.label).toBe('In use');
    expect(v.method).toContain('720h');
    expect(v.method).toContain('bedrock-model-invocation-log-group');
    expect(v.method).toContain('693');
  });

  it('reports a zero-invocation model as having no invocations — NOT as pending a review', () => {
    const v = usageVerdict(row({ in_use: false, invocations: 0 }), data);
    expect(v.state).toBe('not-invoked');
    expect(v.label).toBe('No invocations');
    // The defect, pinned by value. This is the assertion that kills the conflation.
    expect(v.label).not.toBe('Pending Review');
    expect(labelAssertsReview(v.label)).toBe(false);
    expect(v.method).toMatch(/not an approval state/i);
  });

  it('reports a dead invocation read as not measured for EVERY row, not as unused', () => {
    const dead = response({ invocations_measured: false });
    // Even a row that still carries in_use/invocations values must not be trusted when
    // the read behind them failed.
    for (const r of [row({ in_use: true, invocations: 693 }), row({ in_use: false }), row({ in_use: null })]) {
      const v = usageVerdict(r, dead);
      expect(v.state).toBe('not-measured');
      expect(v.label).toBe('Not measured');
      expect(v.state).not.toBe('not-invoked');
    }
  });

  it('treats in_use null as not measured, never as false', () => {
    const v = usageVerdict(row({ in_use: null, invocations: null }), data);
    expect(v.state).toBe('not-measured');
    expect(v.state).not.toBe('not-invoked');
    expect(v.label).toBe('Not measured');
  });

  it('never labels usage with review vocabulary, in any arm', () => {
    const arms = [
      usageVerdict(row({ in_use: true }), data),
      usageVerdict(row({ in_use: false }), data),
      usageVerdict(row({ in_use: null }), data),
      usageVerdict(row({ in_use: true }), response({ invocations_measured: false })),
    ];
    for (const v of arms) {
      expect(labelAssertsReview(v.label)).toBe(false);
      // And no environment claim either — see labelAssertsEnvironment above.
      expect(labelAssertsEnvironment(v.label)).toBe(false);
      expect(usageLabelIsHonest(v.label)).toBe(true);
    }
    // And the three states are genuinely distinguishable on screen.
    expect(new Set(arms.map((v) => v.label)).size).toBe(3);
  });

  it('gives the unmeasured arm its own styling — not green and not amber', () => {
    expect(USAGE_CLASS['not-measured']).toContain('dashed');
    expect(USAGE_CLASS['not-measured']).not.toContain('emerald');
    expect(USAGE_CLASS['not-measured']).not.toContain('amber');
    // "Nobody called it" is not a warning state.
    expect(USAGE_CLASS['not-invoked']).not.toContain('amber');
  });

  it('exposes one filter arm per usage state plus all', () => {
    expect([...USAGE_FILTERS]).toEqual(['all', 'in-use', 'not-invoked', 'not-measured']);
  });

  it('never puts review vocabulary on a FILTER BUTTON either', () => {
    // The old surface had a `['all', 'Production', 'Pending Review']` button row
    // (ModelRegistry.tsx:941 before this change). The lie was in the filter chrome as
    // much as in the cells, so the button labels are gated too.
    for (const f of USAGE_FILTERS) {
      expect(usageLabelIsHonest(USAGE_FILTER_LABEL[f])).toBe(true);
    }
    expect(USAGE_FILTER_LABEL['not-invoked']).toBe('No invocations');
    expect(USAGE_FILTER_LABEL['in-use']).toBe('In use');
    expect(Object.values(USAGE_FILTER_LABEL)).not.toContain('Production');
    expect(Object.values(USAGE_FILTER_LABEL)).not.toContain('Pending Review');
    // Every arm is reachable and distinctly named.
    expect(new Set(Object.values(USAGE_FILTER_LABEL)).size).toBe(USAGE_FILTERS.length);
  });
});

/* ─────────────────────────── Approval ─────────────────────────── */

describe('approvalVerdict — the real field, and null is never false', () => {
  it('reports no record when the approval store could not be read', () => {
    // The DEGRADED arm: approvals_measured FALSE, so every `approved` is null regardless
    // of what the row carries. Not today's live answer — see the header correction.
    const v = approvalVerdict(row({ approved: null }), response());
    expect(v.state).toBe('not-measured');
    expect(v.label).toBe('No approval record');
    expect(v.state).not.toBe('not-approved');
    expect(v.method).toMatch(/unknown, not negative/i);
  });

  it('does not read an unmeasured approval off a measured usage', () => {
    const measured = response({ approvals_measured: true });
    // Nine models are invoked and NONE is approved. Deriving approval from usage would
    // call every one of them approved.
    const invokedUnapproved = row({ in_use: true, invocations: 693, approved: false });
    const v = approvalVerdict(invokedUnapproved, measured);
    expect(v.state).toBe('not-approved');
    expect(v.label).toBe('Not approved');
    expect(v.state).not.toBe('approved');
  });

  it('reports a genuine approval as approved, with its source', () => {
    const v = approvalVerdict(
      row({ approved: true, approval_source: 'approval-store' }),
      response({ approvals_measured: true }),
    );
    expect(v.state).toBe('approved');
    expect(v.label).toBe('Approved');
    expect(v.method).toContain('approval-store');
  });

  it('treats a null approval as no record even when the store WAS readable', () => {
    const v = approvalVerdict(row({ approved: null }), response({ approvals_measured: true }));
    expect(v.state).toBe('not-measured');
    expect(v.state).not.toBe('not-approved');
  });

  it('is a different label set from usage, so the two columns cannot be confused', () => {
    const data = response({ approvals_measured: true });
    const approvalLabels = [
      approvalVerdict(row({ approved: true }), data).label,
      approvalVerdict(row({ approved: false }), data).label,
      approvalVerdict(row({ approved: null }), data).label,
    ];
    const usageLabels = [
      usageVerdict(row({ in_use: true }), data).label,
      usageVerdict(row({ in_use: false }), data).label,
      usageVerdict(row({ in_use: null }), data).label,
    ];
    for (const l of approvalLabels) expect(usageLabels).not.toContain(l);
    // Approval labels SHOULD carry review vocabulary — that is the one place it is true.
    for (const l of approvalLabels) expect(labelAssertsReview(l)).toBe(true);
    expect(APPROVAL_CLASS['not-measured']).toContain('dashed');
  });
});

/* ─────────────────────────── Censuses ─────────────────────────── */

describe('usageCensus — numerator with its denominator, null when blind', () => {
  it('counts 9 of 134 invoked', () => {
    const c = usageCensus(response());
    expect(c.inUse).toBe(9);
    expect(c.notInvoked).toBe(125);
    expect(c.total).toBe(134);
    expect(c.inUse! + c.notInvoked! + c.notMeasured).toBe(c.total);
    expect(c.line).toBe('9 of 134 models invoked in the window');
  });

  it('returns null, not 0, when the invocation read did not answer', () => {
    const c = usageCensus(response({ invocations_measured: false }));
    expect(c.inUse).toBeNull();
    expect(c.notInvoked).toBeNull();
    expect(c.inUse).not.toBe(0);
    expect(c.notMeasured).toBe(134);
    // THE DENOMINATOR SURVIVES THE FAILED READ. `tsc` caught this missing where the gate
    // did not: the degraded arm originally omitted `total`, so a surface rendering
    // "— of {total}" would have printed "of undefined" exactly when it most needed to say
    // what it had failed to measure.
    expect(c.total).toBe(134);
    expect(c.line).toMatch(/not measured for any of 134 models/);
  });

  it('counts rows with no verdict separately from rows measured as unused', () => {
    const rows = rows134();
    rows[0] = row({ ...rows[0], in_use: null, invocations: null });
    const c = usageCensus(response({ rows }));
    expect(c.inUse).toBe(8);
    expect(c.notMeasured).toBe(1);
    expect(c.line).toContain('1 not measured');
  });
});

describe('approvalCensus — 0 approved is only publishable when the store was read', () => {
  it('returns null, not 0, when the store could not be read at all', () => {
    const c = approvalCensus(response());
    expect(c.approved).toBeNull();
    expect(c.approved).not.toBe(0);
    expect(c.notMeasured).toBe(134);
    expect(c.total).toBe(134);
    expect(c.line).toMatch(/no approval record for any of 134 models/);
  });

  it('publishes a measured zero as 0 once the store answers', () => {
    const rows = rows134().map((r) => ({ ...r, approved: false, approval_source: 'approval-store' }));
    const c = approvalCensus(response({ rows, approvals_measured: true }));
    expect(c.approved).toBe(0);
    expect(c.notApproved).toBe(134);
    expect(c.total).toBe(134);
    expect(c.line).toBe('0 of 134 models approved');
  });
});

describe('inUseWithoutApproval — the inversion only one population can show', () => {
  it('is null when either read failed, because a cross of two unknowns is not a finding', () => {
    expect(inUseWithoutApproval(response())).toBeNull();
    expect(inUseWithoutApproval(response({ invocations_measured: false }))).toBeNull();
    const rows = rows134().map((r) => ({ ...r, approved: false }));
    expect(
      inUseWithoutApproval(response({ rows, approvals_measured: true, invocations_measured: false })),
    ).toBeNull();
  });

  it('counts all 9 invoked models when both reads answer and none is approved', () => {
    const rows = rows134().map((r) => ({ ...r, approved: false }));
    expect(inUseWithoutApproval(response({ rows, approvals_measured: true }))).toBe(9);
  });

  it('excludes a model that is genuinely approved', () => {
    const rows = rows134().map((r) => ({ ...r, approved: r.in_use === true }));
    expect(inUseWithoutApproval(response({ rows, approvals_measured: true }))).toBe(0);
  });
});

/* ─────────────────────────── Scale and lifecycle ─────────────────────────── */

describe('qualityOutOf100 — an off-scale metric set is not a percentage', () => {
  it('scales a unit-interval mean', () => {
    expect(qualityOutOf100(row({ quality_mean: 0.9967 }))).toBe(100);
    expect(qualityOutOf100(row({ quality_mean: 0.41 }))).toBe(41);
  });

  it('returns null for the Robustness set rather than publishing 1,740 out of 100', () => {
    expect(qualityOutOf100(row({ quality_mean: 17.4, scale_exceeds_unit: true }))).toBeNull();
  });

  it('returns null, not 0, when no evaluation was run', () => {
    expect(qualityOutOf100(row({ quality_mean: null }))).toBeNull();
    expect(qualityOutOf100(row({ quality_mean: null }))).not.toBe(0);
  });

  it('keeps a measured zero as 0', () => {
    expect(qualityOutOf100(row({ quality_mean: 0 }))).toBe(0);
  });
});

/* ───────── What the live account renders today, pinned against reality ───────── */

describe('LIVE SHAPE measured 2026-11-02 17:54 — the four numbers this tab now publishes', () => {
  it('publishes 134 where the tab used to publish 50', () => {
    const pop = modelPopulation(liveResponse());
    expect(pop.count).toBe(134);
    expect(pop.inconsistent).toBe(false);
    expect(populationLine(pop)).toBe('134 models · every model we know about');
    // The Dashboard reads funnel.total off the same payload, so the two tabs now agree.
    expect(pop.count).toBe(pop.reportedTotal);
  });

  it('publishes 9 invoked of 134, with the denominator', () => {
    const c = usageCensus(liveResponse());
    expect(c.inUse).toBe(9);
    expect(c.total).toBe(134);
    expect(c.line).toBe('9 of 134 models invoked in the window');
  });

  it('publishes 0 approved of 134 as a MEASURED zero, because the store answered', () => {
    // This is the correction that matters most. `approvals_measured` is TRUE on the live
    // backend, so 0 is a finding and renders as "0" — not as an em dash, and emphatically
    // not as the nine emerald "Production" pills the old column showed.
    const c = approvalCensus(liveResponse());
    expect(c.approved).toBe(0);
    expect(c.approved).not.toBeNull();
    expect(c.notApproved).toBe(134);
    expect(c.line).toBe('0 of 134 models approved');
  });

  it('publishes the inversion: all 9 invoked models carry no approval', () => {
    expect(inUseWithoutApproval(liveResponse())).toBe(9);
  });

  it('badges the population Live, because every read answered', () => {
    expect(populationLive(liveResponse())).toBe(true);
  });

  it('gives all 9 invoked models a usage label that claims neither review nor environment', () => {
    const data = liveResponse();
    const invoked = data.rows.filter((r) => r.in_use === true);
    expect(invoked).toHaveLength(9);
    for (const r of invoked) {
      const v = usageVerdict(r, data);
      expect(v.state).toBe('in-use');
      expect(usageLabelIsHonest(v.label)).toBe(true);
      // And its approval cell contradicts the old "Production" badge rather than echoing it.
      expect(approvalVerdict(r, data).state).toBe('not-approved');
    }
  });
});

describe('deprecatedAndInUse — a LEGACY model being invoked', () => {
  it('finds the one invoked LEGACY model and not the 7 uninvoked ones', () => {
    const hits = deprecatedAndInUse(response());
    expect(hits).toHaveLength(1);
    expect(hits[0].model_id).toBe('anthropic.claude-sonnet-4-5');
    expect(hits[0].eol_date).toBe('2026-11-26');
  });

  it('claims nothing when usage is unmeasured — a blind read is not an all-clear', () => {
    expect(deprecatedAndInUse(response({ invocations_measured: false }))).toHaveLength(0);
  });
});
