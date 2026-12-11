/**
 * A FAILED READ MUST NOT PUBLISH A NUMBER, A COLOUR, OR A RECOMMENDATION.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT CLASS, AND WHY A BADGE IS NOT THE FIX
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Every Govern backend response carries the honest-degrade triple `live` / `source` /
 * `note`, and `live` is a statement about THE READ — never about the row count. A measured
 * zero is `live: true` with `total: 0`. On a FAILED read the response still arrives fully
 * formed, carrying well-typed ZEROS.
 *
 * Four surfaces rendered those zeros while gating only the BADGE on `live`. A badge
 * qualifies provenance; it does not stop `$0.00` reading as "nothing was spent" or a green
 * check reading as "all within limits". Measured, per surface:
 *
 *   finops/BudgetVariance.tsx   `costSummary?.total || 0` made actual spend 0, so variance
 *                               became `-totalBudgeted` and variance % became a flat
 *                               **-100.0%** for ANY non-zero budget. `varianceStatus` then
 *                               resolved to `success` (emerald), the Variance tile showed
 *                               an emerald down-arrow over the entire approved budget, and
 *                               the Insights list rendered **"Spend is 100% under budget.
 *                               Consider reallocating unused capacity."** — an instruction
 *                               to move money, derived from a read that did not happen.
 *
 *   finops/CapacityManagement   "At Risk: 0" and "Critical: 0" in the green `success`
 *                               variant, plus an emerald `check-circle` reading **"All 0
 *                               assessed quotas within safe limits"**. That arm was
 *                               reachable PRECISELY on the degrade, because
 *                               `quotas_usage_not_assessed === 0` is falsy and routed past
 *                               the caveated arm written for a partial read. The backend's
 *                               own degrade comment
 *                               (`govern_capacity_service.py:1619-1621`) says those zeros
 *                               are "honest only because `services_measured=0` sits beside
 *                               them" — and `services_measured` appeared on the page in
 *                               exactly one place: the `detail` tooltip of a badge that
 *                               only renders when `live` is true.
 *
 *   FinOps.tsx AgentCostsTab    "Total Bedrock Spend" gated on `data ?`, not on `live`, so
 *                               the degrade's `total_bedrock: 0.0` rendered as **$0.0000**
 *                               in the blue `info` variant with NO BADGE AT ALL (the tab's
 *                               only badge is `{live && <LiveDataBadge />}`). The tile two
 *                               positions along already gated on `forecastLive` and said
 *                               "not measured — not a forecast of zero": same row, two
 *                               rules.
 *
 *   ShadowAI.tsx                "Ungoverned usage consuming $0.00 — N events detected" at
 *                               `text-2xl font-bold text-rose-700`. `shadow_ai.live` is
 *                               defined by the backend as "token counts were actually
 *                               measured", and it was captured into `isLive` and spent
 *                               entirely on the badge. The render condition used
 *                               `shadow_cost_estimate > 0` — a row count as a liveness
 *                               proxy, applied to money.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * METHOD
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * THE PREDICATES ARE EXPORTED PURE FUNCTIONS AND THESE TESTS DRIVE THEM. This repo's
 * record is that a `toContain` over raw source is satisfied by the docblock describing the
 * line — one such gate passed with the call it guarded mutated to the opposite value. So
 * logic is driven, and source scanning is used only for the render-only claims (which
 * expression a JSX attribute reads), always over `codeOnly` so a comment cannot satisfy it.
 *
 * EVERY FIXTURE CROSSES THE BRANCH THE CODE BRANCHES ON. The sibling failure in
 * `test_caller_attribution_surface.test.ts` was a fixture missing `live: true`, so no
 * assertion in the file could ever have noticed that the predicate did not test `live`.
 * The degrade fixtures here are built from the SHAPES THE SERVICES ACTUALLY RETURN, cited
 * by `file:line`, not from a plausible-looking blank object.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';
import type { AwsCostSummary } from '../api/client';
import {
  measuredCostSummary,
  varianceTotals,
  varianceVariant,
  varianceAdvice,
  spendAbsenceReason,
} from '../components/govern/finops/BudgetVariance';
import {
  quotaReadTier,
  quotaCountsArePublishable,
  riskCountVariant,
  allClearIsEarned,
  quotaAbsenceReason,
} from '../components/govern/finops/CapacityManagement';
import { attributableBedrockUsd } from '../components/govern/FinOps';
import {
  shadowCostState,
  shadowCostIsPublishable,
  shadowCostCardRenders,
} from '../components/govern/ShadowAI';

const GOVERN = join(process.cwd(), 'src', 'components', 'govern');
const read = (...p: string[]) => readFileSync(join(GOVERN, ...p), 'utf8');

const BUDGET = codeOnly(read('finops', 'BudgetVariance.tsx'));
const CAPACITY = codeOnly(read('finops', 'CapacityManagement.tsx'));
const FINOPS = codeOnly(read('FinOps.tsx'));
const SHADOW = codeOnly(read('ShadowAI.tsx'));
const CLIENT = codeOnly(readFileSync(join(process.cwd(), 'src', 'api', 'client.ts'), 'utf8'));

// ════════════════════════════════════════════════════════════════════════════════════════
// 1. BudgetVariance — the fabricated -100.0% and the recommendation derived from it
// ════════════════════════════════════════════════════════════════════════════════════════

/** A real Cost Explorer answer. $14,000 over six months, 2 months listed. */
const spendOk: AwsCostSummary = {
  total: 14_000,
  currency: 'USD',
  period_start: '2026-05-01',
  period_end: '2026-10-31',
  by_service: [{ service: 'Amazon Bedrock', amount: 14_000 }],
  by_month: [
    { month: '2026-09-01', amount: 6_000 },
    { month: '2026-10-01', amount: 8_000 },
  ],
  live: true,
  source: 'cost-explorer',
};

/**
 * THE SERVER DEGRADE, AND THE SHAPE IS THE WHOLE POINT: well-typed zeros, an empty month
 * series, and a `note` that names the cause. A blank-looking fixture would not reproduce
 * the trap — `total: 0` is what the arithmetic turned into -100.0%.
 */
const spendDegraded: AwsCostSummary = {
  total: 0,
  currency: 'USD',
  period_start: '2026-05-01',
  period_end: '2026-10-31',
  by_service: [],
  by_month: [],
  live: false,
  source: 'unavailable',
  note: 'ce:GetCostAndUsage was denied for this account, so no spend was measured.',
};

/** A MEASURED zero bill. Must stay publishable: a quiet month is a measurement. */
const spendMeasuredZero: AwsCostSummary = { ...spendOk, total: 0, by_service: [], by_month: [] };

describe('BudgetVariance: `live` gates the figure, not just the badge', () => {
  it('publishes a cost summary the server says it read', () => {
    expect(measuredCostSummary(spendOk)).not.toBeNull();
    expect(measuredCostSummary(spendOk)?.total).toBe(14_000);
  });

  it('WITHHOLDS the degrade, whose zeros are well typed and look like data', () => {
    // The fixture must reproduce the trap rather than dodge it.
    expect(spendDegraded.total, 'the degrade must carry a zero, not an absent field').toBe(0);
    expect(measuredCostSummary(spendDegraded)).toBeNull();
  });

  it('WITHHOLDS an absent response, distinctly from a degraded one', () => {
    expect(measuredCostSummary(null)).toBeNull();
  });

  it('KEEPS a measured zero — `live` is about the read, never the number', () => {
    // The direction that is easy to over-correct. `|| 0` was wrong partly because it
    // rewrote a real 0 into the same value as a failure; refusing to render a real 0 is
    // the same conflation with the sign flipped.
    const kept = measuredCostSummary(spendMeasuredZero);
    expect(kept).not.toBeNull();
    expect(kept?.total).toBe(0);
  });
});

describe('BudgetVariance: variance arithmetic propagates "unmeasured" instead of absorbing it', () => {
  it('computes a real variance when both sides are measured', () => {
    const t = varianceTotals(10_000, 14_000);
    expect(t.actual).toBe(14_000);
    expect(t.variance).toBe(4_000);
    expect(t.variancePct).toBeCloseTo(40, 6);
  });

  it('THE DEFECT, PINNED AS A VALUE: an unmeasured actual must not become -100.0%', () => {
    // `0 - 10000` over `10000` is exactly -100, for ANY non-zero budget, which is why the
    // old headline was always the same number and always looked deliberate.
    const t = varianceTotals(10_000, null);
    expect(t.variancePct).toBeNull();
    expect(t.variance).toBeNull();
    expect(t.actual).toBeNull();
    // And the budget side is NOT withheld: it was measured from the business-case list.
    expect(t.budgeted).toBe(10_000);
    // Paired positive assertion. `not.toBe(-100)` ALONE would pass over a deleted field
    // (vitest's `not.toBe` is blind to `undefined`), so the null is asserted as a value
    // above and the arithmetic is asserted here.
    expect(varianceTotals(10_000, 0).variancePct).toBeCloseTo(-100, 6);
  });

  it('a measured zero spend still produces the real -100%', () => {
    // The two cases the old code could not tell apart, now distinguishable: a zero bill
    // against a budget genuinely IS 100% under, and that finding survives.
    expect(varianceTotals(10_000, 0).variancePct).toBeCloseTo(-100, 6);
    expect(varianceTotals(10_000, null).variancePct).toBeNull();
  });

  it('no DENOMINATOR is also null, not "exactly on budget"', () => {
    // The old expression returned 0 here, i.e. 0% variance — a verdict, from no budget.
    const t = varianceTotals(0, 14_000);
    expect(t.variancePct).toBeNull();
    expect(t.variance).toBe(14_000);
  });
});

describe('BudgetVariance: the COLOUR is withheld with the number', () => {
  it('an unmeasured variance is muted, NOT the emerald success band', () => {
    // -100 < -10, so the old `varianceStatus` memo returned 'success' on every failed
    // read. A reader scanning a KPI row for colour never reaches the badge.
    expect(varianceVariant(null)).toBe('muted');
    expect(varianceVariant(null)).not.toBe('success');
  });

  it('the real bands still work, on both sides of every boundary', () => {
    expect(varianceVariant(20)).toBe('danger');
    expect(varianceVariant(15.1)).toBe('danger');
    expect(varianceVariant(15)).toBe('warning');
    expect(varianceVariant(5.1)).toBe('warning');
    expect(varianceVariant(5)).toBe('info');
    expect(varianceVariant(-10)).toBe('info');
    expect(varianceVariant(-10.1)).toBe('success');
    expect(varianceVariant(-100)).toBe('success');
  });
});

describe('BudgetVariance: NO RECOMMENDATION comes out of an unmeasured figure', () => {
  it('offers no advice at all when the variance was not measured', () => {
    // The sharpest instance in the whole sweep. "Consider reallocating unused capacity"
    // is an instruction, and it was reachable from a Cost Explorer failure.
    expect(varianceAdvice(null)).toBeNull();
  });

  it('still says "under" for a REAL under-spend', () => {
    expect(varianceAdvice(-40)).toBe('under');
    expect(varianceAdvice(-100)).toBe('under');
  });

  it('says "over" and "within" on the right sides of their boundaries', () => {
    expect(varianceAdvice(16)).toBe('over');
    expect(varianceAdvice(15.1)).toBe('over');
    expect(varianceAdvice(0)).toBe('within');
    expect(varianceAdvice(10)).toBe('within');
    expect(varianceAdvice(-10)).toBe('within');
    expect(varianceAdvice(-11)).toBe('under');
  });

  it('a MEASURED but unremarkable variance is `quiet`, never `null`', () => {
    // FOUND BY THIS GATE, in the first version of `varianceAdvice`. The original Insights
    // list wrote no copy for (10, 15], so the fix returned `null` there — overloading the
    // one value that is supposed to mean "nothing was measured". A reader of
    // `advice === null` could no longer tell a failed read from a dull month, which is
    // this file's entire subject, reintroduced inside its own fix.
    expect(varianceAdvice(12)).toBe('quiet');
    expect(varianceAdvice(15)).toBe('quiet');
    expect(varianceAdvice(-10.5)).toBe('under');
    // The discriminator, asserted directly.
    expect(varianceAdvice(12)).not.toBe(varianceAdvice(null));
    expect(varianceAdvice(null)).toBeNull();
  });

  it('the arms are mutually exclusive, so two verdicts cannot co-render', () => {
    // The old list could render "over budget" and "within 10% of budget" together,
    // because each `&&` was evaluated independently against the same percentage.
    const seen = [20, 10, -20, -5, 0, 15.5, -10.5, 12].map(varianceAdvice);
    expect(seen).toEqual(['over', 'within', 'under', 'within', 'within', 'over', 'under', 'quiet']);
  });
});

describe('BudgetVariance: the degrade surfaces the SERVER\'S note, not a paraphrase', () => {
  it('returns null when spend was measured', () => {
    expect(spendAbsenceReason(spendOk, false)).toBeNull();
    expect(spendAbsenceReason(spendMeasuredZero, false)).toBeNull();
  });

  it('renders the backend note verbatim on a server degrade', () => {
    const reason = spendAbsenceReason(spendDegraded, false);
    expect(reason).toBe(spendDegraded.note);
    // A paraphrase is how a surface stops reporting WHICH AWS call failed.
    expect(reason).toContain('ce:GetCostAndUsage');
  });

  it('a client-side failure gets its own reason, since the server said nothing', () => {
    const reason = spendAbsenceReason(null, false);
    expect(reason).toBeTruthy();
    expect(reason).toContain('did not answer');
    expect(reason).not.toBe(spendDegraded.note);
  });

  it('in flight is a THIRD state, not a failure', () => {
    expect(spendAbsenceReason(null, true)).toContain('Reading');
  });
});

describe('BudgetVariance: the render sites read the nullable values', () => {
  it('`|| 0` is gone from the actual-spend read', () => {
    // The single expression the whole defect came out of. Asserted over `codeOnly` so the
    // docblock that explains it cannot satisfy the test.
    expect(BUDGET).not.toContain('costSummary?.total || 0');
    expect(BUDGET).toContain('measuredCostSummary(costSummary)');
  });

  it('every figure that needs an actual tests for null before rendering', () => {
    // Counted, not context-matched: a count cannot be wrong about what it measures, and
    // the surrounding-window approach has already red-flagged correct code in this repo.
    expect([...BUDGET.matchAll(/totals\.actual === null/g)].length).toBeGreaterThanOrEqual(3);
    expect([...BUDGET.matchAll(/totals\.variance === null/g)].length).toBeGreaterThanOrEqual(3);
    expect([...BUDGET.matchAll(/totals\.variancePct === null/g)].length).toBeGreaterThanOrEqual(3);
  });

  it('the advice list is gated on `advice`, which is null when unmeasured', () => {
    expect(BUDGET).toContain("advice === 'under'");
    expect(BUDGET).toContain("advice === 'over'");
    expect(BUDGET).toContain("advice === 'within'");
    // The raw comparisons that bypassed the gate must not come back.
    expect(BUDGET).not.toContain('totals.variancePct < -10 &&');
    expect(BUDGET).not.toContain('totals.variancePct > 15 &&');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 2. CapacityManagement — the explicit emerald all-clear on a failed read
// ════════════════════════════════════════════════════════════════════════════════════════

/** A COMPLETE read: all five services answered, every row assessed. */
const quotasComplete = {
  live: true,
  services_measured: 5,
  services_attempted: 5,
  quotas_usage_assessed: 12,
  quotas_usage_not_assessed: 0,
  total_monitored: 12,
};

/**
 * A PARTIAL read. `live` is False by the response model's own definition
 * (`services_unmeasured === 0`), yet three services were genuinely measured — so its
 * counts are real FLOORS. Withholding them would be the opposite error, the one the
 * alerts panel's "Partial read" arm already exists to avoid.
 */
const quotasPartial = {
  live: false,
  services_measured: 3,
  services_attempted: 5,
  quotas_usage_assessed: 4,
  quotas_usage_not_assessed: 0,
  total_monitored: 4,
};

/**
 * THE FULL DEGRADE, copied from `govern_capacity_service.py:1623-1628`: no rows, every
 * count 0, `services_measured=0`, `live=False`. Note `quotas_usage_not_assessed: 0` — the
 * value that made the emerald arm reachable, because 0 is falsy.
 */
const quotasDegraded = {
  live: false,
  services_measured: 0,
  services_attempted: 5,
  quotas_usage_assessed: 0,
  quotas_usage_not_assessed: 0,
  total_monitored: 0,
  note: 'bedrock: TooManyRequestsException; sagemaker: AccessDeniedException',
};

/** A COMPLETE read that measured the list but could compare only 4 of 92 usages. */
const quotasCompletePartlyAssessed = {
  live: true,
  services_measured: 5,
  services_attempted: 5,
  quotas_usage_assessed: 4,
  quotas_usage_not_assessed: 88,
  total_monitored: 92,
};

describe('CapacityManagement: the quota read has three tiers, not two', () => {
  it('names each tier from the shape the service actually returns', () => {
    expect(quotaReadTier(quotasComplete)).toBe('complete');
    expect(quotaReadTier(quotasPartial)).toBe('partial');
    expect(quotaReadTier(quotasDegraded)).toBe('nothing-measured');
    expect(quotaReadTier(null)).toBe('no-answer');
  });

  it('a PARTIAL read may publish its counts; a degrade may not', () => {
    expect(quotaCountsArePublishable(quotaReadTier(quotasComplete))).toBe(true);
    expect(quotaCountsArePublishable(quotaReadTier(quotasPartial))).toBe(true);
    expect(quotaCountsArePublishable(quotaReadTier(quotasDegraded))).toBe(false);
    expect(quotaCountsArePublishable(quotaReadTier(null))).toBe(false);
  });

  it('the partial tier is decided by `services_measured`, not by `live`', () => {
    // Both fixtures carry `live: false`. If the tier collapsed to a boolean, these two
    // would be the same answer and the partial arm would be unreachable.
    expect(quotasPartial.live).toBe(false);
    expect(quotasDegraded.live).toBe(false);
    expect(quotaReadTier(quotasPartial)).not.toBe(quotaReadTier(quotasDegraded));
  });
});

describe('CapacityManagement: a risk count never paints green without a complete read', () => {
  it('THE DEFECT: a zero from a failed read is muted, not `success`', () => {
    expect(riskCountVariant('nothing-measured', 0, 'warning')).toBe('muted');
    expect(riskCountVariant('no-answer', 0, 'danger')).toBe('muted');
  });

  it('a zero from a PARTIAL read is also not green — it is a floor', () => {
    // A quota that breached inside an unread service cannot be in the count.
    expect(riskCountVariant('partial', 0, 'warning')).toBe('muted');
  });

  it('a zero from a COMPLETE read earns the green it always had', () => {
    expect(riskCountVariant('complete', 0, 'warning')).toBe('success');
    expect(riskCountVariant('complete', 0, 'danger')).toBe('success');
  });

  it('a non-zero count keeps its own severity, including on a partial read', () => {
    expect(riskCountVariant('complete', 2, 'warning')).toBe('warning');
    expect(riskCountVariant('complete', 2, 'danger')).toBe('danger');
    expect(riskCountVariant('partial', 2, 'danger')).toBe('danger');
  });

  it('an UNPUBLISHABLE tier is muted even with a non-zero count', () => {
    // ADDED AFTER A SURVIVOR. The mutation `if (!quotaCountsArePublishable(tier)) return
    // 'muted'` -> `if (false)` passed 66/66, because every fixture above passed count 0 —
    // and with count 0 the final `tier === 'complete' ? 'success' : 'muted'` returns
    // 'muted' anyway, so the guard was indistinguishable from its own absence. The call
    // site coerces `null` to 0, which is exactly why no fixture crossed it.
    //
    // The guard still earns its place: it is the one that holds if a future call site
    // hands over a raw count instead of the nulled one, and a count from a read that
    // measured nothing must never paint amber or rose either. Crossed explicitly now.
    expect(riskCountVariant('nothing-measured', 5, 'warning')).toBe('muted');
    expect(riskCountVariant('no-answer', 5, 'danger')).toBe('muted');
  });
});

describe('CapacityManagement: the all-clear must be EARNED', () => {
  it('a complete read with every row assessed earns it', () => {
    expect(allClearIsEarned(quotasComplete)).toBe(true);
  });

  it('THE DEFECT: the degrade does NOT earn it, though 0 unassessed looks like it should', () => {
    // The trap, asserted as a value first: the old arm keyed on
    // `(quotas_usage_not_assessed ?? 0) > 0`, and 0 routed straight into the emerald
    // `check-circle` with "All 0 assessed quotas within safe limits".
    expect(quotasDegraded.quotas_usage_not_assessed).toBe(0);
    expect(allClearIsEarned(quotasDegraded)).toBe(false);
  });

  it('an absent response does not earn it either', () => {
    expect(allClearIsEarned(null)).toBe(false);
  });

  it('a PARTIAL read does not earn it, even with every measured row assessed', () => {
    expect(quotasPartial.quotas_usage_not_assessed).toBe(0);
    expect(quotasPartial.quotas_usage_assessed).toBeGreaterThan(0);
    expect(allClearIsEarned(quotasPartial)).toBe(false);
  });

  it('a complete read with unassessed rows does not earn it', () => {
    // The original 92-vs-4 defect. Still refused.
    expect(allClearIsEarned(quotasCompletePartlyAssessed)).toBe(false);
  });

  it('a VACUOUS all-clear is refused: "all 0 assessed quotas" states nothing', () => {
    // Bound to a const rather than passed as an inline literal: `QuotaPayload` is a narrow
    // `Pick` that deliberately does NOT include `total_monitored` (the predicate does not
    // read it), and TypeScript's excess-property check fires on an object LITERAL even
    // when the extra key comes from a spread override. Keeping the full coherent shape
    // matters more than shrinking the fixture to fit the parameter type -- a fixture that
    // omits fields the real response carries is how a test stops resembling production.
    const vacuous = { ...quotasComplete, quotas_usage_assessed: 0, total_monitored: 0 };
    expect(allClearIsEarned(vacuous)).toBe(false);
  });
});

describe('CapacityManagement: the absence carries the backend reason', () => {
  it('returns null whenever the counts are publishable', () => {
    expect(quotaAbsenceReason(quotasComplete, false)).toBeNull();
    expect(quotaAbsenceReason(quotasPartial, false)).toBeNull();
  });

  it('renders the service note verbatim on a degrade, naming the AWS error codes', () => {
    const reason = quotaAbsenceReason(quotasDegraded, false);
    expect(reason).toBe(quotasDegraded.note);
    expect(reason).toContain('TooManyRequestsException');
  });

  it('a client failure says a failed read is not an all-clear', () => {
    const reason = quotaAbsenceReason(null, false);
    expect(reason).toContain('not an all-clear');
  });
});

describe('CapacityManagement: the render sites stopped resolving absence to zero', () => {
  it('`?? 0` is gone from the three KPI counts', () => {
    expect(CAPACITY).not.toContain('quotasData?.total_monitored ?? 0');
    expect(CAPACITY).not.toContain('quotasData?.at_risk_count ?? 0');
    expect(CAPACITY).not.toContain('quotasData?.critical_count ?? 0');
  });

  it('the KPI variants come from the predicate, not from a bare `count > 0` ternary', () => {
    expect(CAPACITY).not.toContain("atRiskCount > 0 ? 'warning' : 'success'");
    expect(CAPACITY).not.toContain("criticalCount > 0 ? 'danger' : 'success'");
    expect([...CAPACITY.matchAll(/riskCountVariant\(quotaTier,/g)].length).toBe(2);
  });

  it('the sidebar all-clear is gated on the predicate', () => {
    expect(CAPACITY).toContain('allClearIsEarned(quotasData)');
    expect(CAPACITY).not.toContain('(quotasData?.quotas_usage_not_assessed ?? 0) > 0');
  });

  it('the measured/attempted denominator now reaches the KPI row, not just a tooltip', () => {
    // SCOPED TO THE QUOTAS PAYLOAD, which is the whole point. A bare /services_measured/
    // count was already satisfied at HEAD — measured: 4 hits, but THREE of them were
    // `alertsData.services_measured` on a different payload and only ONE was
    // `quotasData?.services_measured`, inside the header badge's `detail`, which does not
    // render when `live` is false. So the unscoped count was a gate that could not fail.
    //
    // The backend's degrade comment says the at-risk/critical zeros are honest "only
    // because `services_measured=0` sits beside them". For that to be true of the SCREEN,
    // the quotas payload's own field has to be rendered where the counts are.
    const quotasRefs = [...CAPACITY.matchAll(/quotasData[?!]*\.services_measured/g)].length;
    expect(quotasRefs).toBeGreaterThanOrEqual(3);
    // And the floor wording has to travel with it, or the denominator is decoration.
    expect(CAPACITY).toContain('floor — not an all-clear');
  });

  it('the pre-existing alerts gates are intact — this change must not have moved them', () => {
    // Guard against collateral damage to `test_measured_counts_reach_the_surface.test.ts`,
    // whose assertions this file's edits sit directly beside.
    expect(CAPACITY).toContain('const [alertsData, setAlertsData]');
    expect(CAPACITY).toContain('alertsLoading && !alertsData');
    expect(CAPACITY).not.toContain('loading && !alertsData');
    expect(CAPACITY).toContain('live={alertsData.live}');
    expect(CAPACITY).toContain('live={historyData.live}');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 3. FinOps.tsx AgentCostsTab — $0.0000 with no badge, and an unbacked claim
// ════════════════════════════════════════════════════════════════════════════════════════

describe('FinOps: the attributability claim is arithmetic over two measured fields', () => {
  it('reports the attributable remainder when the split was measured', () => {
    expect(attributableBedrockUsd({ bedrock_total_measured: 2199.36, bedrock_untagged: 2100 }))
      .toBeCloseTo(99.36, 6);
  });

  it('returns NULL when the split was never measured, not zero', () => {
    /*
     * THE DISTINCTION THE NULLABLE CONTRACT EXISTS FOR, and the previous version of this
     * function returned 0 here.
     *
     * `/agentcore-costs` reads CloudWatch AgentCore metrics plus a Cost Explorer COMPUTE
     * figure and never computes the Bedrock tagged/untagged split. It was publishing `0.0`
     * for both fields, which is indistinguishable from "Cost Explorer returned no Bedrock
     * spend" - two completely different facts. CLAUDE.md recorded this as "DECLARED BUT NOT
     * MEASURABLE".
     *
     * `Math.max(0, null - null)` is 0 in JavaScript, so the old function would have reported
     * `$0 attributable` for a read that measured nothing - reintroducing the collapse one
     * layer above the fields that exist to prevent it.
     */
    expect(attributableBedrockUsd({ bedrock_total_measured: null, bedrock_untagged: null }))
      .toBeNull();
    // And null in EITHER half is enough, because a half-measured split is not a measurement.
    expect(attributableBedrockUsd({ bedrock_total_measured: 2199.36, bedrock_untagged: null }))
      .toBeNull();
    expect(attributableBedrockUsd({ bedrock_total_measured: null, bedrock_untagged: 100 }))
      .toBeNull();
  });

  it('a MEASURED zero is still zero, and is distinguishable from unmeasured', () => {
    /* The third state, which is why `null` was needed rather than reusing 0: Cost Explorer
     * genuinely returning no Bedrock spend is a real measurement and must not read as an
     * absent one. */
    expect(attributableBedrockUsd({ bedrock_total_measured: 0, bedrock_untagged: 0 })).toBe(0);
    expect(attributableBedrockUsd({ bedrock_total_measured: null, bedrock_untagged: null }))
      .not.toBe(0);
  });

  it('reports zero attributable when the whole measured total is untagged', () => {
    // The reference-account state, and the one the old hard-coded sentence asserted.
    expect(attributableBedrockUsd({ bedrock_total_measured: 2199.36, bedrock_untagged: 2199.36 }))
      .toBe(0);
  });

  it('goes NON-ZERO the moment any spend becomes attributable, which the old string could not', () => {
    // This is the whole reason the claim had to become a derivation: a hard-coded "none of
    // it attributable" is false from the first tagged dollar and nothing would notice.
    expect(attributableBedrockUsd({ bedrock_total_measured: 100, bedrock_untagged: 1 })).toBe(99);
  });

  it('never renders a credit from a backend inconsistency', () => {
    expect(attributableBedrockUsd({ bedrock_total_measured: 10, bedrock_untagged: 40 })).toBe(0);
  });
});

describe('FinOps: the two measured fields are declared, so the frontend can read them', () => {
  it('`AwsAgentCostResponse` carries bedrock_total_measured and bedrock_untagged', () => {
    // They exist on the backend model (`models/govern_cost.py:437`, `:444`) and were
    // missing here, which is why the surface could only assert the claim.
    const iface = CLIENT.slice(CLIENT.indexOf('export interface AwsAgentCostResponse'));
    const body = iface.slice(0, iface.indexOf('}') + 1);
    expect(body).toContain('bedrock_total_measured: number');
    expect(body).toContain('bedrock_untagged: number');
  });
});

describe('FinOps: the summary tiles gate on `live`, agreeing with the forecast tile', () => {
  it('Total Bedrock Spend no longer gates on mere arrival of a response', () => {
    // `data ?` only means a response arrived. The degrade arm
    // (`govern_cost_service.py:3668`) returns a full, well-typed response.
    expect(FINOPS).not.toContain('value={data ? usd(data.total_bedrock)');
    expect(FINOPS).toContain('value={live && data ? usd(data.total_bedrock)');
    expect(FINOPS).toContain("variant={live && data ? 'info' : 'muted'}");
  });

  it('Total Agents and Total Invocations are gated too', () => {
    expect(FINOPS).not.toContain('value={totalAgents.toString()}');
    expect(FINOPS).not.toContain('value={totalInvocations.toLocaleString()}');
    expect(FINOPS).toContain("value={live && data ? totalAgents.toString() : '—'}");
  });

  it('the table totals no longer resolve an absent payload to $0', () => {
    expect(FINOPS).not.toContain('usd(data?.total_bedrock ?? 0)');
    expect(FINOPS).not.toContain('usd(data?.total_compute ?? 0)');
    expect(FINOPS).not.toContain('usd(data?.total ?? 0)');
  });

  it('the empty-table arm distinguishes a failed read from a measured absence', () => {
    expect(FINOPS).toContain('The agent cost read did not answer');
    // "No agent cost data available" asserted an absence on a read that never happened.
    expect(FINOPS).not.toContain("'No agent cost data available'");
  });

  it('the hard-coded attributability sentence is derived now', () => {
    // CARDINALITY PINS, AFTER TWO SURVIVORS. Both of these were `toContain` and both
    // passed over a mutation, for the same documented reason: one `toContain` is
    // satisfied by EITHER copy of a construct that exists twice.
    //
    //   `? attributableBedrockUsd(data) > 0.005` -> `? false` kept the sibling
    //   `attributableBedrockUsd(data).toLocaleString(...)` on the next line, so the bare
    //   substring still matched while the decision had been hard-coded.
    //
    //   `data.bedrock_total_measured > 0` exists at two indentations (the headline and
    //   the sub-line). Replacing one left the other matching.
    //
    // So both are counted, and the WHOLE construct is asserted rather than the fragment.
    //
    // ─────────────────────────────────────────────────────────────────────────────────────
    // RE-POINTED 2026-11-30, AND THE ORIGINAL COUNTS WERE PINNING A SHAPE RATHER THAN THE
    // PROPERTY. `bedrock_total_measured` / `bedrock_untagged` became `number | null` because
    // `/agentcore-costs` never measured the split and was publishing `0.0` for it - and
    // `null > 0` is quietly `false` in JavaScript, so six call sites were correct only by
    // coercion. The refactor narrows explicitly and computes `attributableBedrockUsd` ONCE
    // instead of three times, so `attributableBedrockUsd(data)` now appears once and the
    // threshold test reads `attributable > 0.005` against a narrowed local.
    //
    // THE COUNTS ARE KEPT, because the lesson behind them is unchanged: a bare `toContain`
    // is satisfied by either copy of a construct that exists twice. What changed is WHICH
    // constructs exist. The property is identical - both branches must require a MEASURED
    // split, and neither the wording nor the explanation may go unconditional.
    // ─────────────────────────────────────────────────────────────────────────────────────

    // The threshold decision still exists and is not hard-coded.
    expect([...FINOPS.matchAll(/attributable > 0\.005/g)].length).toBe(1);
    // Computed exactly once. Two or more means the refactor regressed to recomputing it,
    // which is how the old shape ended up calling it three times.
    expect([...FINOPS.matchAll(/attributableBedrockUsd\(data\)/g)].length).toBe(1);
    // AND ITS NULL RESULT IS HANDLED. This is the new half of the property: the function can
    // now return null, and a caller that ignored that would render "none of it attributable"
    // for a read that measured nothing - the exact collapse the nullable contract prevents.
    expect(FINOPS).toMatch(/attributable === null/);

    // BOTH BRANCHES STILL REQUIRE THE MEASURED SPLIT, via explicit null checks rather than
    // relying on `null > 0` evaluating false. Counted across both the headline (which uses a
    // narrowed `measured` local) and the sub-line (which tests the field directly).
    const headlineGuard = [...FINOPS.matchAll(/measured === null \|\| measured <= 0/g)].length;
    const sublineGuard = [...FINOPS.matchAll(/data\.bedrock_total_measured !== null/g)].length;
    expect(headlineGuard, 'the headline branch no longer requires a measured split').toBe(1);
    expect(sublineGuard, 'the sub-line branch no longer requires a measured split').toBe(1);
    // The sub-line must also require the UNTAGGED half, or it formats a null as currency.
    expect(FINOPS).toMatch(/data\.bedrock_untagged !== null/);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 4. ShadowAI — "$0.00" in rose-700 under a Demo pill
// ════════════════════════════════════════════════════════════════════════════════════════

/**
 * THE DEGRADE THAT MATTERS, and it is NOT an empty payload.
 *
 * `live = tokens.available` (`govern_developer_ai_service.py:1649`): CloudTrail answered
 * and counted 1,234 real ungoverned events, while the Bedrock invocation-log token read
 * failed — so `cost_estimate` is `sum(... if m.cost is not None)` over nothing, i.e. 0.0.
 *
 * `unapproved_models: []` is the load-bearing detail. With a non-empty model list,
 * `allCostUnmeasured` is true and the old code's unmeasured arm caught it. An EMPTY list
 * makes `allCostUnmeasured` false by construction (`models.length > 0 && ...`), which is
 * how the third arm ran and printed a dollar figure.
 */
const shadowCostUnread = {
  shadow_cost_estimate: 0,
  total_shadow_events: 1234,
};

const shadowMeasured = { shadow_cost_estimate: 412.5, total_shadow_events: 1234 };

describe('ShadowAI: the dollar figure is gated on the TOKEN read, not the event count', () => {
  it('THE DEFECT: a failed token read publishes no cost, even with real events', () => {
    const state = shadowCostState({
      live: false,
      data: shadowCostUnread,
      allCostUnmeasured: false,
      unmeasuredCostModels: 0,
    });
    expect(state).toBe('cost-unread');
    expect(shadowCostIsPublishable(state)).toBe(false);
  });

  it('reproduces the exact arm that escaped: empty model list, so allCostUnmeasured is FALSE', () => {
    // Asserted as a value so the fixture cannot quietly stop crossing the branch.
    const models: { cost: number | null }[] = [];
    const unmeasured = models.filter((m) => m.cost == null).length;
    const allUnmeasured = models.length > 0 && unmeasured === models.length;
    expect(allUnmeasured).toBe(false);
    expect(unmeasured).toBe(0);
    // With both exclusion signals clear, nothing but `live` can withhold the figure.
    expect(shadowCostState({
      live: false, data: shadowCostUnread, allCostUnmeasured: allUnmeasured, unmeasuredCostModels: unmeasured,
    })).toBe('cost-unread');
  });

  it('publishes a measured total when tokens were read and every model was priced', () => {
    const state = shadowCostState({
      live: true, data: shadowMeasured, allCostUnmeasured: false, unmeasuredCostModels: 0,
    });
    expect(state).toBe('measured');
    expect(shadowCostIsPublishable(state)).toBe(true);
  });

  it('publishes a FLOOR when tokens were read but some model had no cost', () => {
    const state = shadowCostState({
      live: true, data: shadowMeasured, allCostUnmeasured: false, unmeasuredCostModels: 2,
    });
    expect(state).toBe('floor');
    expect(shadowCostIsPublishable(state)).toBe(true);
  });

  it('keeps the all-unmeasured arm, which is a different fact from a failed read', () => {
    const state = shadowCostState({
      live: true, data: shadowCostUnread, allCostUnmeasured: true, unmeasuredCostModels: 3,
    });
    expect(state).toBe('all-unmeasured');
    expect(shadowCostIsPublishable(state)).toBe(false);
  });

  it('an absent payload is its own state and renders no card', () => {
    expect(shadowCostState({
      live: true, data: null, allCostUnmeasured: false, unmeasuredCostModels: 0,
    })).toBe('no-answer');
    expect(shadowCostCardRenders(null)).toBe(false);
  });

  it('`live` outranks the exclusion counts: a failed read is never a floor', () => {
    // Ordering matters. If `allCostUnmeasured` were checked first, a degrade with a
    // non-empty model list would report 'all-unmeasured' and blame the MODELS for a
    // failure of the READ — the same misdirection as reporting a denied tag read as an
    // untagged agent.
    expect(shadowCostState({
      live: false, data: shadowCostUnread, allCostUnmeasured: true, unmeasuredCostModels: 3,
    })).toBe('cost-unread');
  });

  it('the card still appears on a degrade, because the event count IS measured', () => {
    // Withholding a real CloudTrail measurement would be the opposite error.
    expect(shadowCostCardRenders(shadowCostUnread)).toBe(true);
    expect(shadowCostUnread.shadow_cost_estimate).toBe(0);
  });

  it('a genuinely quiet window renders no card', () => {
    expect(shadowCostCardRenders({ shadow_cost_estimate: 0, total_shadow_events: 0 })).toBe(false);
  });
});

describe('ShadowAI: the render site reads the state, and matches its own live sibling', () => {
  it('every dollar on the cost card is behind `shadowCostIsPublishable`', () => {
    expect(SHADOW).toContain('shadowCostIsPublishable(costState)');
    // The bare row-count condition that used to be the only gate.
    expect(SHADOW).not.toContain('apiData && (apiData.shadow_cost_estimate > 0 || apiData.total_shadow_events > 0) && (');
  });

  it('the rose alarm colour is conditional, not unconditional', () => {
    expect(SHADOW).not.toContain('<div className="text-2xl font-bold text-rose-700">');
  });

  it('the degrade arm surfaces `apiNote`, the server\'s own reason', () => {
    expect(SHADOW).toContain("costState === 'cost-unread'");
    expect(SHADOW).toContain('apiNote');
  });

  it('the state is computed from `shadow_ai.live`, NOT from the fetch succeeding', () => {
    // ADDED AFTER A SURVIVOR. Mutating the call site from `live: isLive` to
    // `live: apiData !== null` passed 66/66: every test above DRIVES the predicate with a
    // `live` argument of its own, so nothing observed which value the component feeds it.
    // A pure predicate can be perfectly covered while its only call site is unverified —
    // and that mutation is the original defect restored exactly, since "a response
    // arrived" is precisely what `live` is not.
    //
    // `isLive` is set from `shadow.live` in the fetch effect (asserted below), so pinning
    // the argument pins the whole chain.
    expect(SHADOW).toContain('const costState = shadowCostState({\n    live: isLive,');
    expect(SHADOW).toContain('setIsLive(shadow.live)');
    expect(SHADOW).not.toContain('live: apiData !== null');
  });

  it('the correct sibling implementation in this same file is untouched', () => {
    // `:812` onward — the shape this change was written to match. If it regresses, the
    // reference for the pattern is gone.
    expect(SHADOW).toContain('{live && data && (');
    expect(SHADOW).toContain('Live invocation telemetry unavailable');
  });
});
