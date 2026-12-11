/**
 * THE WIDE ONES: four `?? 0` sites whose fix was a CONTRACT change, not a guard.
 *
 * A repo-wide census of `?? 0` / `|| 0` fixed the narrow sites and deliberately deferred
 * the ones whose blast radius crossed a type boundary. This file pins the contracts those
 * fixes established. It deliberately binds to the REAL exported derivations rather than
 * re-implementing them, because a test against a copy of the logic proves nothing about
 * the logic that ships.
 *
 * Every test comes in a PAIR, and the pairing is the point:
 *
 *   1. an UNMEASURED input is EXCLUDED and DISCLOSED — `null`, never `0`; and
 *   2. a MEASURED ZERO SURVIVES and still reads as `0`.
 *
 * The second half is the one that gets forgotten, and it is half the invariant. A fix that
 * only satisfies (1) has replaced a fabricated zero with a destroyed one.
 *
 * Also pinned here are the specific JS operator behaviours each fix depends on. They are
 * asserted rather than assumed, following `test_nullish_zero_sweep.test.ts`: every one of
 * them is a trap that shipped in this module at least once, and three of them are the
 * actual mechanism of the defects fixed alongside these contracts.
 *
 * vitest here runs with no jsdom and no RTL, so the TSX renderers (ModelComparison's cost
 * ranking, FinOps's provider list, ReportsLanding's findings line) are not reachable from
 * this file. Their nullable contracts are enforced by `npm run typecheck` making the null
 * unavoidable at every call site, and their rendered output was verified by driving the
 * dev server. The derivations below are extracted and exported precisely so that the
 * arithmetic — the part a renderer cannot be trusted to re-check — is verifiable here.
 */

import { describe, it, expect } from 'vitest';
import {
  deriveAgentInventory,
  assessedCoveragePct,
  type InventoryContribution,
} from '../components/govern/useGovernanceAggregator';
import { sumFindingsOverMeasured } from '../components/govern/operations/useReportsLiveData';
import {
  gradeProgram,
  type ProgramSignals,
} from '../components/govern/governProgram';
import {
  GOVERNANCE_SOURCE_IDS,
  GOVERNANCE_SOURCES,
  readSource,
  reduceSourceLiveness,
  type GovernanceSourceId,
  type GovernanceSourceOutcome,
  type GovernanceSourceLiveness,
} from '../components/govern/governanceSourceLiveness';
import { getRiskTierColors } from '../components/govern/riskScoring';
import type { FrameworkSummary } from '../api/client';

// ───────────────────────────── Fixtures ─────────────────────────────

const ECONNREFUSED = 'connect ECONNREFUSED 127.0.0.1:59999';

function answered(id: GovernanceSourceId, live = true): GovernanceSourceOutcome {
  const hasTriple = GOVERNANCE_SOURCES[id].hasLivenessTriple;
  return readSource(
    id,
    { status: 'fulfilled', value: { live, source: 'test', note: null } },
    hasTriple ? p => p : undefined,
  );
}

function rejected(id: GovernanceSourceId, message: string): GovernanceSourceOutcome {
  return readSource(id, { status: 'rejected', reason: new Error(message) });
}

/** Every source answered unless overridden. */
function liveness(
  overrides: Partial<Record<GovernanceSourceId, GovernanceSourceOutcome>> = {},
): GovernanceSourceLiveness {
  return reduceSourceLiveness(GOVERNANCE_SOURCE_IDS.map(id => overrides[id] ?? answered(id)));
}

/** Only the named sources answered; every other source rejected. */
function onlyAnswered(...ids: GovernanceSourceId[]): GovernanceSourceLiveness {
  return reduceSourceLiveness(
    GOVERNANCE_SOURCE_IDS.map(id =>
      ids.includes(id) ? answered(id) : rejected(id, ECONNREFUSED),
    ),
  );
}

const contribution = (
  name: string,
  measured: boolean,
  count: number,
): InventoryContribution => ({ name, measured, count });

/** A framework row carrying exactly the fields a test is about. */
function framework(over: Partial<FrameworkSummary> = {}): FrameworkSummary {
  return {
    framework_id: 'fw-1',
    framework_name: 'SR 26-2',
    total_controls: 16,
    pass_count: 0,
    in_progress_count: 0,
    fail_count: 0,
    not_started_count: 16,
    coverage_pct: 0,
    ...over,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 0. The operator behaviours these fixes depend on.
// ═══════════════════════════════════════════════════════════════════════

describe('the JS semantics each contract change relies on', () => {
  it('`?? 0` keeps a measured zero but invents one from null; `|| 0` destroys both', () => {
    // This asymmetry is why `|| 0` is the dangerous form on a nullable numeric: it is
    // wrong in BOTH directions at once.
    const measuredZero: number | null = 0;
    const unmeasured: number | null = null;

    expect(measuredZero ?? 999).toBe(0); // correct: a real zero survives
    expect(unmeasured ?? 999).toBe(999); // the fabrication: null becomes a number

    expect(measuredZero || 999).toBe(999); // WRONG: a real zero is discarded
    expect(unmeasured || 999).toBe(999); // indistinguishable from the line above

    // Which is exactly why the only safe test is an explicit one.
    expect(measuredZero === null).toBe(false);
    expect(unmeasured === null).toBe(true);
  });

  it('`null < 80` is TRUE, so a coverage gate silently banded an undeterminable framework', () => {
    // The mechanism of the `frameworksNeedingAttention` defect. `assessedPctOf(f) < 80`
    // looked like it excluded a null; it included it, and named the framework on an
    // executive surface as needing attention.
    expect((null as unknown as number) < 80).toBe(true);
    expect((null as unknown as number) <= 2).toBe(true);
    expect((null as unknown as number) < 1).toBe(true);
    // `undefined` compares the opposite way, which is why the two are not interchangeable.
    expect((undefined as unknown as number) < 80).toBe(false);
  });

  it('a null cost scores BEST on a `100 - cost/500` efficiency axis', () => {
    // The mechanism of the ModelComparison defect: 0 is the best possible cost, so a
    // failed cost join did not merely show a wrong number, it WON the ranking.
    const costEfficiency = (cost: number) => Math.max(0, 100 - cost / 500);
    expect(costEfficiency(null as unknown as number)).toBe(100); // the fabrication
    expect(costEfficiency(0)).toBe(100); // a genuinely free model: identical score
    expect(costEfficiency(5000)).toBe(90);
    // Identical outputs from a measurement failure and a real $0 is precisely why the
    // discriminator has to live in the TYPE, not in the arithmetic.
  });

  it('`(null - null) / null` is NaN, which renders as the string "NaN"', () => {
    // The mechanism of the "Risk Reduction: NaN%" row.
    const reduction = (inherent: number, residual: number) =>
      Math.round(((inherent - residual) / inherent) * 100);
    expect(
      Number.isNaN(reduction(null as unknown as number, null as unknown as number)),
    ).toBe(true);
    expect(`${reduction(null as unknown as number, null as unknown as number)}%`).toBe('NaN%');
    // And a real pair still computes.
    expect(reduction(80, 20)).toBe(75);
  });

  it('template-interpolating a null numeric renders the literal text "null"', () => {
    // The mechanism of the "null/100" score cells: `format: (v: number) => `${v}/100``
    // received null at runtime because the value reached it through an `as never` cast.
    const v: number | null = null;
    expect(`${v}/100`).toBe('null/100');
    expect(`${v}%`).toBe('null%');
    expect(`$${v}`).toBe('$null');
  });

  it('an empty array is truthy, so `[]` cannot report its own read failure', () => {
    // Why `deriveAgentInventory` takes a `measured` flag per source instead of trusting
    // `.length`: three of the four agent sources are arrays that are `[]` on failure.
    expect(Boolean([])).toBe(true);
    expect([].length === 0).toBe(true);
    // "none exist" and "the endpoint is down" produce the identical value.
  });

  it('getRiskTierColors(null) returns the LOW band palette, not a neutral one', () => {
    // Pinned because it is a reassuring fall-through that is invisible at the call site:
    // `getRiskTierConfigByName` ends in `|| RISK_TIER_CONFIG[3]`, and index 3 is `Low`.
    // ModelComparison now tests the tier for null BEFORE asking for colours; this test
    // fails loudly if that shared fallback is ever changed, which would let the guard be
    // removed as redundant.
    const low = getRiskTierColors('Low');
    const fromNull = getRiskTierColors(null as never);
    expect(fromNull).toEqual(low);
    expect(fromNull.bg).not.toContain('slate');
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 1. summary.totalAgents — a floor over four independent sources.
// ═══════════════════════════════════════════════════════════════════════

describe('deriveAgentInventory — the GovernanceSummary agent count', () => {
  it('UNMEASURED: nothing answered, so the total is null and declares itself fabricated', () => {
    const inv = deriveAgentInventory([
      contribution('AWS agent discovery', false, 0),
      contribution('Frontier agents', false, 0),
      contribution('AgentCore harnesses', false, 0),
      contribution('Agent-shaped deployments', false, 0),
    ]);
    expect(inv.total).toBeNull();
    expect(inv.total).not.toBe(0); // the whole point: not a confident empty estate
    expect(inv.basis.fabricated).toBe(true);
    expect(inv.basis.termsMeasured).toBe(0);
    expect(inv.basis.excluded).toHaveLength(4);
  });

  it('MEASURED ZERO: a source that answered "none" yields 0, and 0 is not null', () => {
    const inv = deriveAgentInventory([
      contribution('AWS agent discovery', true, 0),
      contribution('Frontier agents', false, 0),
      contribution('AgentCore harnesses', false, 0),
      contribution('Agent-shaped deployments', false, 0),
    ]);
    expect(inv.total).toBe(0);
    expect(inv.total).not.toBeNull();
    expect(inv.basis.fabricated).toBe(false);
    expect(inv.basis.termsMeasured).toBe(1);
    // An account that genuinely runs no agents is a real finding and must render as 0.
  });

  it('an UNMEASURED source contributes nothing even when it carries a stale count', () => {
    // Guards against the obvious wrong implementation: summing `count` unconditionally.
    const inv = deriveAgentInventory([
      contribution('AWS agent discovery', true, 7),
      contribution('Frontier agents', false, 999),
    ]);
    expect(inv.total).toBe(7);
  });

  it('PARTIAL: the total is a FLOOR and ships the count that says so', () => {
    const inv = deriveAgentInventory([
      contribution('AWS agent discovery', true, 38),
      contribution('Frontier agents', true, 2),
      contribution('AgentCore harnesses', false, 0),
      contribution('Agent-shaped deployments', false, 0),
    ]);
    expect(inv.total).toBe(40);
    expect(inv.basis.termsMeasured).toBe(2);
    expect(inv.basis.termsTotal).toBe(4);
    expect(inv.basis.termsMeasured).toBeLessThan(inv.basis.termsTotal); // => render as >=
    expect(inv.basis.excluded).toEqual(['AgentCore harnesses', 'Agent-shaped deployments']);
    expect(inv.basis.fabricated).toBe(false);
  });

  it('three buckets: measured + excluded == total, for every combination', () => {
    // `measured + unmeasured == total` is the invariant that stops a bucket going missing.
    for (let mask = 0; mask < 16; mask++) {
      const contributions = [0, 1, 2, 3].map(i =>
        contribution(`s${i}`, (mask & (1 << i)) !== 0, i + 1),
      );
      const inv = deriveAgentInventory(contributions);
      expect(inv.basis.termsMeasured + inv.basis.excluded.length).toBe(inv.basis.termsTotal);
      expect(inv.basis.termsTotal).toBe(4);
      expect(inv.basis.fabricated).toBe(inv.basis.termsMeasured === 0);
      if (inv.basis.termsMeasured === 0) {
        expect(inv.total).toBeNull();
      } else {
        expect(inv.total).not.toBeNull();
      }
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 2. The one GovernanceSummary consumer of the nullable agent fields.
// ═══════════════════════════════════════════════════════════════════════

/**
 * `gradeProgram` is the only consumer that reads `summary.bedrockAgents` and
 * `summary.agentcoreRuntimes`, and it ADDS them. `null + null` is `0` in JS and
 * `5 + null` is `5`, so this is the one call site where the widening could have
 * turned a dead read into a measured zero or a silent undercount.
 *
 * The observable is the `discover` step: `grade: 'not-assessed'` when no agent source
 * produced a measurement, versus a measured verdict when one did.
 */
function signals(over: {
  bedrockAgents?: number | null;
  agentcoreRuntimes?: number | null;
  sourceLiveness?: GovernanceSourceLiveness;
}): ProgramSignals {
  return {
    summary: {
      bedrockAgents: over.bedrockAgents ?? null,
      agentcoreRuntimes: over.agentcoreRuntimes ?? null,
      totalModels: 0,
      frameworksCovered: 0,
      frameworksTotal: 0,
      frameworksNeedingAttention: [],
      guardrailsActive: 0,
      monthlySpend: 0,
    },
    useCases: [],
    deployments: [],
    frontierAgents: [],
    harnesses: [],
    useCaseRiskHeatmap: [],
    policyMetricsTotal: { activePolicies: 0 },
    guardrailMetricsTotal: { totalInvocations: 0 },
    controlChecklist: [],
    complianceAssurance: null,
    sourceLiveness: over.sourceLiveness ?? liveness(),
  };
}

const stepNamed = (graded: ReturnType<typeof gradeProgram>, id: string) =>
  graded.find(s => s.id === id)!;

describe('gradeProgram — nullable bedrockAgents / agentcoreRuntimes', () => {
  it('UNMEASURED: both null with only the AWS source answering grades not-assessed', () => {
    // The AWS discovery read is the ONLY agent source that answered, and it answered with
    // nulls, so nothing about the estate was measured. The old `s.bedrockAgents +
    // s.agentcoreRuntimes` would have made this `0 + 0 = 0` — a measured empty estate.
    const graded = gradeProgram(
      signals({
        bedrockAgents: null,
        agentcoreRuntimes: null,
        sourceLiveness: onlyAnswered('awsAgents'),
      }),
    );
    const discover = stepNamed(graded, 'discover');
    expect(discover.grade).toBe('not-assessed');
    expect(discover.assessed).toBe(false);
    expect(discover.basis.fabricated).toBe(true);
    expect(discover.metric).not.toMatch(/^0 assets in view/);
  });

  it('MEASURED ZERO: both 0 means the AWS payload DID produce a measurement', () => {
    // The other half, isolated on the one observable that speaks only about this payload:
    // `unmeasured` is `reads.filter(r => r.value === null)`, so the awsAgents source
    // appears there when the read produced nothing and is absent when it measured a zero.
    //
    // Holding the liveness identical between the two halves is deliberate — it makes the
    // field values the only variable. Note the step GRADE is `not-assessed` in both cases
    // and is therefore NOT the discriminator here: four of the five sources are dead, and
    // `anyPresent` correctly refuses to conclude "the estate is empty" from one measured
    // zero while anything is still unread. That monotonicity rule is asserted below.
    const measuredZero = gradeProgram(
      signals({
        bedrockAgents: 0,
        agentcoreRuntimes: 0,
        sourceLiveness: onlyAnswered('awsAgents'),
      }),
    );
    const unmeasuredRead = gradeProgram(
      signals({
        bedrockAgents: null,
        agentcoreRuntimes: null,
        sourceLiveness: onlyAnswered('awsAgents'),
      }),
    );
    const idsOf = (g: ReturnType<typeof gradeProgram>) =>
      stepNamed(g, 'discover').unmeasured.map(o => o.id);

    expect(idsOf(measuredZero)).not.toContain('awsAgents'); // 0 is a measurement
    expect(idsOf(unmeasuredRead)).toContain('awsAgents'); // null is not
    // The two states are distinguishable, which is the entire contract.
    expect(idsOf(measuredZero)).not.toEqual(idsOf(unmeasuredRead));
  });

  it('MEASURED ZERO, every source answered: a genuinely empty estate is a real verdict', () => {
    // With nothing unread, a measured zero across all five sources is allowed to settle
    // the question — and it must NOT come back as not-assessed, or an account that really
    // runs no agents could never be told so.
    const graded = gradeProgram(
      signals({ bedrockAgents: 0, agentcoreRuntimes: 0, sourceLiveness: liveness() }),
    );
    const discover = stepNamed(graded, 'discover');
    expect(discover.unmeasured.map(o => o.id)).not.toContain('awsAgents');
    expect(discover.grade).not.toBe('not-assessed');
    expect(discover.assessed).toBe(true);
    expect(discover.metric).toBe('no estate scan yet');
  });

  it('HALF-NULL: one field measured and one not yields no number, not an undercount', () => {
    // `5 + null === 5` in JS, so coalescing either operand would have published 5 as the
    // agent count off a payload that only half-answered. Both fields come from the SAME
    // payload, so either being null means that payload did not answer.
    const graded = gradeProgram(
      signals({
        bedrockAgents: 5,
        agentcoreRuntimes: null,
        sourceLiveness: onlyAnswered('awsAgents'),
      }),
    );
    const discover = stepNamed(graded, 'discover');
    expect(discover.grade).toBe('not-assessed');
    expect(discover.metric).not.toMatch(/5 assets in view/);
  });

  it('a measured non-zero count still grades as measured and reports the number', () => {
    const graded = gradeProgram(
      signals({
        bedrockAgents: 7,
        agentcoreRuntimes: 31,
        sourceLiveness: onlyAnswered('awsAgents'),
      }),
    );
    const discover = stepNamed(graded, 'discover');
    expect(discover.assessed).toBe(true);
    expect(discover.metric).toMatch(/38 assets in view/);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 3. Framework assessed coverage — derived, never defaulted.
// ═══════════════════════════════════════════════════════════════════════

describe('assessedCoveragePct — optional fields, required fallback', () => {
  it('UNMEASURED FIELDS: derives from the required counts instead of defaulting to 0', () => {
    // The defect: `(f.assessed_count ?? 0) / total` reported 0% assessed for a framework
    // that merely did not publish the optional field, which put it below every coverage
    // gate and named it as needing attention. `pass + in_progress + fail` are required.
    const f = framework({
      total_controls: 16,
      pass_count: 4,
      in_progress_count: 2,
      fail_count: 2,
      not_started_count: 8,
      assessed_count: undefined,
      assessed_pct: undefined,
    });
    expect(assessedCoveragePct(f)).toBe(50); // 8 of 16, derived
    expect(assessedCoveragePct(f)).not.toBe(0);
  });

  it('MEASURED ZERO: a framework with controls and none assessed really is 0%', () => {
    // The other half. 0% assessed is a true and important finding and must survive.
    const f = framework({
      total_controls: 16,
      pass_count: 0,
      in_progress_count: 0,
      fail_count: 0,
      not_started_count: 16,
    });
    expect(assessedCoveragePct(f)).toBe(0);
    expect(assessedCoveragePct(f)).not.toBeNull();
  });

  it('UNDETERMINABLE: no controls means no denominator, so null and not 0', () => {
    const f = framework({
      total_controls: 0,
      pass_count: 0,
      in_progress_count: 0,
      fail_count: 0,
      not_started_count: 0,
    });
    expect(assessedCoveragePct(f)).toBeNull();
    // And the null must be tested explicitly by the caller, because `null < 80` is true.
    const pct = assessedCoveragePct(f);
    expect((pct as unknown as number) < 80).toBe(true); // the trap
    expect(pct !== null && pct < 80).toBe(false); // the guard that defeats it
  });

  it('an explicit assessed_pct is used verbatim, including a real 0', () => {
    expect(assessedCoveragePct(framework({ assessed_pct: 3 }))).toBe(3);
    // `?? ` not `||`, so a server-reported 0% is not re-derived.
    expect(assessedCoveragePct(framework({ assessed_pct: 0, pass_count: 9 }))).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 4. Findings summed across two independent sources.
// ═══════════════════════════════════════════════════════════════════════

describe('sumFindingsOverMeasured — the "5/7 live" findings line', () => {
  it('UNMEASURED: neither source answered, so both totals are null', () => {
    const r = sumFindingsOverMeasured([
      { measured: false, total: undefined, critical: undefined },
      { measured: false, total: undefined, critical: undefined },
    ]);
    expect(r.total).toBeNull();
    expect(r.critical).toBeNull();
    expect(r.total).not.toBe(0);
    expect(r.measured).toBe(0);
    expect(r.attempted).toBe(2);
  });

  it('MEASURED ZERO: an empty Security Hub reports 0, which `|| 0` could not express', () => {
    // The old expression was `(securityPosture?.total_findings || 0) + ...`. For a source
    // that answered "no findings", `0 || 0` is 0 — identical to the dead-read result. The
    // two states were literally the same value; only the type can tell them apart now.
    const r = sumFindingsOverMeasured([
      { measured: true, total: 0, critical: 0 },
      { measured: false, total: undefined, critical: undefined },
    ]);
    expect(r.total).toBe(0);
    expect(r.total).not.toBeNull();
    expect(r.critical).toBe(0);
    expect(r.measured).toBe(1);
  });

  it('PARTIAL: the sum covers only the source that answered and reports 1 of 2', () => {
    const r = sumFindingsOverMeasured([
      { measured: true, total: 447, critical: 12 },
      { measured: false, total: undefined, critical: undefined },
    ]);
    expect(r.total).toBe(447);
    expect(r.critical).toBe(12);
    expect(r.measured).toBe(1);
    expect(r.attempted).toBe(2);
    expect(r.measured).toBeLessThan(r.attempted); // => render with a floor marker
  });

  it('an unmeasured source does not contribute even if it carries a count', () => {
    const r = sumFindingsOverMeasured([
      { measured: true, total: 10, critical: 1 },
      { measured: false, total: 500, critical: 50 },
    ]);
    expect(r.total).toBe(10);
    expect(r.critical).toBe(1);
  });

  it('FULLY MEASURED: both answered, so the total is a total and not a floor', () => {
    const r = sumFindingsOverMeasured([
      { measured: true, total: 447, critical: 12 },
      { measured: true, total: 3, critical: 1 },
    ]);
    expect(r.total).toBe(450);
    expect(r.critical).toBe(13);
    expect(r.measured).toBe(r.attempted);
  });

  it('three buckets: measured + unmeasured == attempted', () => {
    for (const a of [true, false]) {
      for (const b of [true, false]) {
        const sources = [
          { measured: a, total: 1, critical: 0 },
          { measured: b, total: 1, critical: 0 },
        ];
        const r = sumFindingsOverMeasured(sources);
        const unmeasured = sources.filter(s => !s.measured).length;
        expect(r.measured + unmeasured).toBe(r.attempted);
        expect(r.total === null).toBe(r.measured === 0);
      }
    }
  });
});
