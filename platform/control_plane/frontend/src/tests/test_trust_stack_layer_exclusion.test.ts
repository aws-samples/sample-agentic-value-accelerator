/**
 * Honesty invariants for the Trust Stack layer-readiness arithmetic.
 *
 * The defect these guard is ONE RULE, stated two ways:
 *
 *   An unmeasured dimension is EXCLUDED from a score. It is never defaulted to a
 *   constant, and it is never zeroed.
 *
 * What shipped instead: three module constants (L1_BASELINE = 80, L2_BASELINE = 85,
 * L3_BASELINE = 65) were what a layer scored when it had no live signal, and the headline
 * averaged all three UNCONDITIONALLY:
 *
 *     Math.round((readiness[1].score + readiness[2].score + readiness[3].score) / 3)
 *
 * so a layer with nothing behind it contributed a literal 85 to a published 87%. Two
 * layers down and the headline was 83% off the back of one measurement. The same rule is
 * already enforced in data/useDataReadiness.ts (`summarizeReadiness`, the `scored` filter)
 * and data/dataReadinessEngine.ts (`measuredDimensions`) — applying it there moved the
 * readiness figure from 67/6 to 60/5, deliberately.
 *
 * Secondary defects, each with its own block below:
 *  - Layer 1 graded `active/(active+draft+failed)` over DynamoDB TEMPLATE rows, which with
 *    0 drafts and 0 failures could only ever read 100%, plus a two-valued step
 *    (`activePolicies > 0 ? 1 : 0.4`) masquerading as a ratio.
 *  - Layer 3 pushed a literal `1` for "runtime telemetry present" — a presence flag
 *    scoring a perfect 100 for one of two graded dimensions.
 *  - Layer 3's control dimension divided by `controlStats.total`, an 11-entry array of AVA
 *    platform-capability toggles, instead of the 826 framework controls the estate has.
 *
 * vitest here runs with no jsdom and no React Testing Library, so the component body
 * cannot be rendered. The derivation is extracted into pure exported functions
 * (`buildLayerDimensions` / `gradeLayer` / `computeLayerReadiness` / `poolLayerReadiness`)
 * precisely so these rules are verifiable — the established pattern in this suite.
 *
 * Measured against the live backend on 2026-10-22, with the account masked. Assertions are
 * written against explicit synthetic inputs so they keep holding when the estate changes,
 * except in the final block where reproducing that estate's exact arithmetic is the point.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  buildLayerDimensions,
  gradeLayer,
  computeLayerReadiness,
  poolLayerReadiness,
  type LayerDimension,
  type LayerReadiness,
  type TrustStackSignals,
} from '../components/govern/TrustStack3Layer';

// ───────────────────────────── fixtures ─────────────────────────────

/** Every feed unread. Nothing in this estate has been measured. */
const nothingRead = (): TrustStackSignals => ({
  bedrockGuardrails: { ready: 0, total: 0, live: false },
  guardrailCoverage: { total: 0, measured: 0, protected: 0, live: false },
  operateDelivery: { complete: 0, total: 0, live: false },
  policies: { active: 0, total: 0 },
  useCases: { total: 0, inProduction: 0, riskScored: 0, loaded: false },
  deployments: { active: 0, total: 0, loaded: false },
  compliance: null,
  approvals: { completed: 0, total: 0 },
  fleetGovernance: { pctCompliant: null, live: false },
});

/**
 * The shape measured from the live backend on 2026-10-22 (account masked):
 *  - 7 deployed Bedrock guardrails, every one READY (telemetry live)
 *  - fleet of 38 agents; 31 have unreadable policy attachment (AgentCore publishes no
 *    guardrail field), leaving 7 measured, all 7 of which are unprotected
 *  - 2 policy records, both active
 *  - 10 use cases, 7 in Production, all 10 risk-scored
 *  - 0 deployments, 0 service-approval runs
 *  - 826 framework controls, 24 assessed (2.9%)
 *  - fleet pct_compliant = 0 (0 of the 27 agents whose governance is determinable)
 */
const measuredEstate = (overrides: Partial<TrustStackSignals> = {}): TrustStackSignals => ({
  bedrockGuardrails: { ready: 7, total: 7, live: true },
  guardrailCoverage: { total: 38, measured: 7, protected: 0, live: true },
  // OPERATE / Track. live:false by default so existing assertions about the three
  // original layers are untouched; the Operate tests below override it explicitly.
  operateDelivery: { complete: 0, total: 0, live: false },
  policies: { active: 2, total: 2 },
  useCases: { total: 10, inProduction: 7, riskScored: 10, loaded: true },
  deployments: { active: 0, total: 0, loaded: false },
  compliance: { assessedControls: 24, totalControls: 826 },
  approvals: { completed: 0, total: 0 },
  fleetGovernance: { pctCompliant: 0, live: true },
  ...overrides,
});

const dim = (dims: LayerDimension[], id: string): LayerDimension => {
  const found = dims.find(d => d.id === id);
  if (!found) throw new Error(`no dimension ${id}`);
  return found;
};

/** A hand-built dimension, for arithmetic that should not depend on the signal mapping. */
const d = (id: string, ratio: number, measured: boolean): LayerDimension =>
  ({ id, label: id, ratio, measured, basis: id });

/** A hand-built layer result, for pooling tests. */
const layer = (score: number | null): LayerReadiness => ({
  score,
  live: score != null,
  gradedCount: score == null ? 0 : 1,
  totalCount: 1,
  dimensions: [],
  basis: '',
});

// ─────────── 1. THE RULE: exclusion, not defaulting and not zeroing ───────────

describe('gradeLayer: an unmeasured dimension is excluded from both numerator and denominator', () => {
  it('returns null — not 0, not a baseline — when no dimension was measured', () => {
    const graded = gradeLayer([d('a', 0.9, false), d('b', 0.8, false)]);
    // The three deleted constants were 80 / 85 / 65. None of them, and not 0 either:
    // a 0% readiness bar asserts a measured total failure derived from zero measurements.
    expect(graded.score).toBeNull();
    expect(graded.score).not.toBe(0);
    expect(graded.live).toBe(false);
    expect(graded.gradedCount).toBe(0);
    expect(graded.totalCount).toBe(2);
    expect(graded.basis).toMatch(/none measured/i);
  });

  it('averages ONLY the measured dimensions', () => {
    // 1.0 and 0.0 measured, 0.9 excluded. Mean of the two measured = 50, not 63.
    const graded = gradeLayer([d('a', 1.0, true), d('b', 0.0, true), d('c', 0.9, false)]);
    expect(graded.score).toBe(50);
    expect(graded.gradedCount).toBe(2);
    expect(graded.totalCount).toBe(3);
  });

  it('ignores the ratio carried by an unmeasured dimension, whatever it holds', () => {
    // An unmeasured dimension keeps whatever the arithmetic produced. It must not leak in.
    const withJunk = gradeLayer([d('a', 0.5, true), d('junk', 1.0, false)]);
    const withOtherJunk = gradeLayer([d('a', 0.5, true), d('junk', 0.0, false)]);
    expect(withJunk.score).toBe(50);
    expect(withOtherJunk.score).toBe(50);
  });

  it('keeps a MEASURED zero as a score of 0, distinguishable from null', () => {
    // The inverse defect, and the nastier one: a real, measured governance failure
    // disappearing because it looks like absence. 0 of 7 agents protected IS a finding.
    const graded = gradeLayer([d('a', 0, true)]);
    expect(graded.score).toBe(0);
    expect(graded.score).not.toBeNull();
    expect(graded.live).toBe(true);
  });

  it('rounds, and clamps a ratio outside 0..1 rather than publishing >100%', () => {
    expect(gradeLayer([d('a', 2 / 3, true)]).score).toBe(67);
    expect(gradeLayer([d('a', 1.5, true)]).score).toBe(100);
    expect(gradeLayer([d('a', -0.5, true)]).score).toBe(0);
  });

  it('INVARIANT: the score is null exactly when nothing was measured', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ ratio: fc.double({ min: 0, max: 1, noNaN: true }), measured: fc.boolean() }), { maxLength: 8 }),
      (specs) => {
        const dims = specs.map((s, i) => d(`d${i}`, s.ratio, s.measured));
        const graded = gradeLayer(dims);
        const anyMeasured = specs.some(s => s.measured);
        expect(graded.score === null).toBe(!anyMeasured);
        expect(graded.live).toBe(anyMeasured);
        // And the score can never exceed the best measured dimension or undercut the worst,
        // which is what a smuggled-in default would break.
        if (anyMeasured) {
          const measured = specs.filter(s => s.measured).map(s => s.ratio);
          expect(graded.score!).toBeLessThanOrEqual(Math.round(Math.max(...measured) * 100));
          expect(graded.score!).toBeGreaterThanOrEqual(Math.round(Math.min(...measured) * 100));
        }
      },
    ), { numRuns: 300 });
  });
});

describe('poolLayerReadiness: an ungraded layer leaves the headline entirely', () => {
  it('is null when no layer was graded', () => {
    const pooled = poolLayerReadiness({ 1: layer(null), 2: layer(null), 3: layer(null) });
    expect(pooled.score).toBeNull();
    expect(pooled.gradedLayers).toEqual([]);
    expect(pooled.ungradedLayers).toEqual([1, 2, 3]);
    expect(pooled.totalLayers).toBe(3);
  });

  it('divides by the number of GRADED layers, not by 3', () => {
    // One layer at 60, two ungraded. 60 — not 20 (/3), and not blended with a baseline.
    const pooled = poolLayerReadiness({ 1: layer(60), 2: layer(null), 3: layer(null) });
    expect(pooled.score).toBe(60);
    expect(pooled.gradedLayers).toEqual([1]);
    expect(pooled.ungradedLayers).toEqual([2, 3]);
  });

  it('reproduces the exact regression: a baseline-substituted layer inflated the headline', () => {
    // Layer 2 unmeasured. Under the old code it was substituted with L2_BASELINE = 85 and
    // averaged in unconditionally.
    const L2_BASELINE = 85;
    const l1 = 67;
    const l3 = 1;
    const withBaseline = Math.round((l1 + L2_BASELINE + l3) / 3);
    const excluded = poolLayerReadiness({ 1: layer(l1), 2: layer(null), 3: layer(l3) }).score;

    expect(withBaseline).toBe(51);
    expect(excluded).toBe(34);
    // 17 points of published readiness coming from a constant, for a layer that measured
    // nothing. That is the whole defect, in one assertion.
    expect(withBaseline - excluded!).toBe(17);
  });

  it('keeps a measured 0 layer in the pool', () => {
    // 0 is a measurement, so it must drag the headline down rather than vanish.
    expect(poolLayerReadiness({ 1: layer(100), 2: layer(0) }).score).toBe(50);
  });

  it('INVARIANT: the headline is null exactly when every layer is ungraded', () => {
    fc.assert(fc.property(
      fc.array(fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }), { minLength: 1, maxLength: 5 }),
      (scores) => {
        const byLayer: Record<number, LayerReadiness> = {};
        scores.forEach((s, i) => { byLayer[i + 1] = layer(s); });
        const pooled = poolLayerReadiness(byLayer);
        const anyGraded = scores.some(s => s != null);
        expect(pooled.score === null).toBe(!anyGraded);
        expect(pooled.gradedLayers.length + pooled.ungradedLayers.length).toBe(scores.length);
      },
    ), { numRuns: 200 });
  });
});

// ─────────── 2. the gates: a dimension is measured only when its OWN source answered ───────────

describe('buildLayerDimensions: every gate reads the payload that produced its own number', () => {
  it('grades nothing at all when no feed answered', () => {
    const dims = buildLayerDimensions(nothingRead());
    for (const id of [1, 2, 3]) {
      expect(dims[id].length).toBeGreaterThan(0);
      expect(dims[id].filter(x => x.measured)).toEqual([]);
    }
    const readiness = computeLayerReadiness(nothingRead());
    expect([readiness[1].score, readiness[2].score, readiness[3].score]).toEqual([null, null, null]);
    expect(poolLayerReadiness(readiness).score).toBeNull();
  });

  it('gates deployed-guardrail health on bedrockLive, never on template rows', () => {
    // The old Layer 1 dimension read the aggregator's DynamoDB template counts. Seven
    // template rows with no drafts and no failures is 7/7 = 100% whether or not a single
    // guardrail was ever deployed.
    const templatesOnly = buildLayerDimensions(measuredEstate({
      bedrockGuardrails: { ready: 7, total: 7, live: false },
    }));
    expect(dim(templatesOnly[1], 'guardrail-deployment-health').measured).toBe(false);
    expect(dim(templatesOnly[1], 'guardrail-deployment-health').basis).toMatch(/not read/i);

    const deployed = buildLayerDimensions(measuredEstate());
    expect(dim(deployed[1], 'guardrail-deployment-health').measured).toBe(true);
  });

  it('excludes deployed-guardrail health when the count is NULL, even if live', () => {
    // `useGuardrailMetrics` now returns `null` rather than 0 for a count whose store it
    // could not read. `null` must take the same not-read arm as an absent read: a ratio of
    // `null / null` would be NaN and `ready ?? 0` would grade the layer at 0% READY, which
    // is a finding the estate never produced.
    const nullCount = buildLayerDimensions(measuredEstate({
      bedrockGuardrails: { ready: null, total: null, live: true },
    }));
    expect(dim(nullCount[1], 'guardrail-deployment-health').measured).toBe(false);
    expect(dim(nullCount[1], 'guardrail-deployment-health').ratio).toBe(0);
    expect(dim(nullCount[1], 'guardrail-deployment-health').basis).toMatch(/not read/i);

    // Half-measured is still not measured: a null numerator over a real denominator would
    // read as "none of the 7 deployed guardrails is READY".
    const halfNull = buildLayerDimensions(measuredEstate({
      bedrockGuardrails: { ready: null, total: 7, live: true },
    }));
    expect(dim(halfNull[1], 'guardrail-deployment-health').measured).toBe(false);
    expect(dim(halfNull[1], 'guardrail-deployment-health').ratio).toBe(0);
  });

  it('excludes fleet guardrail coverage when NO agent attachment could be read', () => {
    // The three-bucket rule from core/guardrail_coverage.py: an agent whose attachment is
    // unknown is in neither bucket. `measured: 0` means nobody could be asked, and
    // "0 unprotected" would be the opposite claim.
    const unreadable = buildLayerDimensions(measuredEstate({
      guardrailCoverage: { total: 38, measured: 0, protected: 0, live: true },
    }));
    expect(dim(unreadable[1], 'agent-guardrail-coverage').measured).toBe(false);

    const notLive = buildLayerDimensions(measuredEstate({
      guardrailCoverage: { total: 38, measured: 7, protected: 7, live: false },
    }));
    expect(dim(notLive[1], 'agent-guardrail-coverage').measured).toBe(false);
  });

  it('scores fleet guardrail coverage over READABLE agents only, and says how many it skipped', () => {
    const dims = buildLayerDimensions(measuredEstate());
    const cov = dim(dims[1], 'agent-guardrail-coverage');
    expect(cov.measured).toBe(true);
    // 0 of the 7 readable agents are protected — a measured zero, not an absence.
    expect(cov.ratio).toBe(0);
    // 38 total, 7 measured: the 31 unreadable agents are stated rather than silently
    // folded into either bucket.
    expect(cov.basis).toMatch(/0\/7/);
    expect(cov.basis).toMatch(/31 unreadable/);
  });

  it('replaces the two-valued policy step with a real ratio', () => {
    // `activePolicies > 0 ? 1 : 0.4` had exactly two reachable values and no denominator.
    const half = buildLayerDimensions(measuredEstate({ policies: { active: 1, total: 2 } }));
    expect(dim(half[1], 'policy-activation').ratio).toBe(0.5);
    const third = buildLayerDimensions(measuredEstate({ policies: { active: 1, total: 3 } }));
    expect(dim(third[1], 'policy-activation').ratio).toBeCloseTo(1 / 3, 10);
    // An empty store is not a 0.4.
    expect(dim(buildLayerDimensions(measuredEstate({ policies: { active: 0, total: 0 } }))[1], 'policy-activation').measured)
      .toBe(false);
    // And it must not claim to measure enforcement, because the policy layer enforces nothing.
    expect(dim(half[1], 'policy-activation').basis).toMatch(/not enforcement/i);
  });

  it('treats an empty use-case list as NOT READ rather than as a 0% lifecycle', () => {
    const empty = buildLayerDimensions(measuredEstate({
      useCases: { total: 0, inProduction: 0, riskScored: 0, loaded: false },
    }));
    expect(dim(empty[2], 'lifecycle-to-production').measured).toBe(false);
    expect(dim(empty[2], 'risk-scored-coverage').measured).toBe(false);
    // Which, with no deployments either, leaves Layer 2 with nothing to grade.
    expect(gradeLayer(empty[2]).score).toBeNull();
  });

  it('excludes deployment health when there are no deployments to divide by', () => {
    expect(dim(buildLayerDimensions(measuredEstate())[2], 'deployment-health').measured).toBe(false);
    const some = buildLayerDimensions(measuredEstate({
      deployments: { active: 3, total: 4, loaded: true },
    }));
    expect(dim(some[2], 'deployment-health').measured).toBe(true);
    expect(dim(some[2], 'deployment-health').ratio).toBe(0.75);
  });

  it('grades Layer 3 controls against the 826-control estate, not an 11-item checklist', () => {
    const dims = buildLayerDimensions(measuredEstate());
    const controls = dim(dims[3], 'controls-assessed');
    expect(controls.measured).toBe(true);
    // 24/826 = 2.9%. The old dimension was 6/11 = 55% — the same slot, two orders of
    // magnitude apart, because the denominator was a count of AVA platform toggles.
    expect(Math.round(controls.ratio * 1000) / 10).toBe(2.9);
    expect(controls.basis).toMatch(/826/);
    expect(Math.round((6 / 11) * 100)).toBe(55);
  });

  it('excludes the control dimension on the mock compliance path', () => {
    // The mock COMPLIANCE_FRAMEWORKS fallback has no notion of "assessed", so there is
    // nothing honest to grade.
    const mockPath = buildLayerDimensions(measuredEstate({ compliance: null }));
    expect(dim(mockPath[3], 'controls-assessed').measured).toBe(false);
    expect(dim(mockPath[3], 'controls-assessed').basis).toMatch(/mock/i);
  });

  it('has NO runtime-telemetry-presence dimension', () => {
    // Layer 3 used to push a literal `1` for `totalInvocations > 0` — a binary presence
    // flag taking a perfect 100 for one of its two graded dimensions, which lifted the
    // layer from 55% to 77%. There is no signal field it could read any more, and no
    // dimension id for it.
    const allIds = [1, 2, 3].flatMap(id => buildLayerDimensions(measuredEstate())[id].map(x => x.id));
    expect(allIds.filter(id => /telemetry|invocation|presence/.test(id))).toEqual([]);
    expect(Object.keys(measuredEstate())).not.toContain('runtimeTelemetry');
  });

  it('gates fleet governance on the fleet payload, and keeps its measured zero', () => {
    const notLive = buildLayerDimensions(measuredEstate({
      fleetGovernance: { pctCompliant: 90, live: false },
    }));
    expect(dim(notLive[3], 'fleet-governance').measured).toBe(false);

    const nullPct = buildLayerDimensions(measuredEstate({
      fleetGovernance: { pctCompliant: null, live: true },
    }));
    expect(dim(nullPct[3], 'fleet-governance').measured).toBe(false);

    // 0% compliant IS measured. It must not be mistaken for the unmeasured case above.
    const zero = buildLayerDimensions(measuredEstate());
    expect(dim(zero[3], 'fleet-governance').measured).toBe(true);
    expect(dim(zero[3], 'fleet-governance').ratio).toBe(0);
  });

  it('INVARIANT: no combination of signals produces a measured dimension with no source', () => {
    fc.assert(fc.property(
      fc.record({
        gReady: fc.nat({ max: 20 }), gTotal: fc.nat({ max: 20 }), gLive: fc.boolean(),
        covTotal: fc.nat({ max: 100 }), covMeasured: fc.nat({ max: 100 }), covProtected: fc.nat({ max: 100 }), covLive: fc.boolean(),
        polActive: fc.nat({ max: 20 }), polTotal: fc.nat({ max: 20 }),
        ucTotal: fc.nat({ max: 50 }), ucProd: fc.nat({ max: 50 }), ucRisk: fc.nat({ max: 50 }), ucLoaded: fc.boolean(),
        depActive: fc.nat({ max: 20 }), depTotal: fc.nat({ max: 20 }), depLoaded: fc.boolean(),
        compAssessed: fc.nat({ max: 900 }), compTotal: fc.nat({ max: 900 }), compPresent: fc.boolean(),
        apDone: fc.nat({ max: 20 }), apTotal: fc.nat({ max: 20 }),
        fleetPct: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }), fleetLive: fc.boolean(),
        opComplete: fc.nat({ max: 40 }), opTotal: fc.nat({ max: 40 }), opLive: fc.boolean(),
      }),
      (s) => {
        const sig: TrustStackSignals = {
          bedrockGuardrails: { ready: Math.min(s.gReady, s.gTotal), total: s.gTotal, live: s.gLive },
          operateDelivery: {
            complete: Math.min(s.opComplete, s.opTotal),
            total: s.opTotal,
            live: s.opLive,
          },
          guardrailCoverage: {
            total: s.covTotal,
            measured: Math.min(s.covMeasured, s.covTotal),
            protected: Math.min(s.covProtected, s.covMeasured, s.covTotal),
            live: s.covLive,
          },
          policies: { active: Math.min(s.polActive, s.polTotal), total: s.polTotal },
          useCases: {
            total: s.ucTotal,
            inProduction: Math.min(s.ucProd, s.ucTotal),
            riskScored: Math.min(s.ucRisk, s.ucTotal),
            loaded: s.ucLoaded,
          },
          deployments: { active: Math.min(s.depActive, s.depTotal), total: s.depTotal, loaded: s.depLoaded },
          compliance: s.compPresent
            ? { assessedControls: Math.min(s.compAssessed, s.compTotal), totalControls: s.compTotal }
            : null,
          approvals: { completed: Math.min(s.apDone, s.apTotal), total: s.apTotal },
          fleetGovernance: { pctCompliant: s.fleetPct, live: s.fleetLive },
        };
        const dims = buildLayerDimensions(sig);

        // Every measured dimension had a live/loaded source AND a non-zero denominator.
        // This is the property the deleted baselines violated by construction.
        expect(dim(dims[1], 'guardrail-deployment-health').measured).toBe(
          sig.bedrockGuardrails.live
          && sig.bedrockGuardrails.ready !== null
          && sig.bedrockGuardrails.total !== null
          && sig.bedrockGuardrails.total > 0,
        );
        expect(dim(dims[1], 'agent-guardrail-coverage').measured).toBe(sig.guardrailCoverage.live && sig.guardrailCoverage.measured > 0);
        expect(dim(dims[1], 'policy-activation').measured).toBe(sig.policies.total > 0);
        expect(dim(dims[2], 'lifecycle-to-production').measured).toBe(sig.useCases.loaded && sig.useCases.total > 0);
        expect(dim(dims[2], 'deployment-health').measured).toBe(sig.deployments.loaded && sig.deployments.total > 0);
        expect(dim(dims[3], 'controls-assessed').measured).toBe(!!sig.compliance && sig.compliance.totalControls > 0);
        expect(dim(dims[3], 'fleet-governance').measured).toBe(sig.fleetGovernance.live && sig.fleetGovernance.pctCompliant != null);
        expect(dim(dims[3], 'approval-completion').measured).toBe(sig.approvals.total > 0);

        // And no measured ratio escapes 0..1, so no layer can read over 100%.
        for (const id of [1, 2, 3]) {
          for (const x of dims[id].filter(y => y.measured)) {
            expect(x.ratio).toBeGreaterThanOrEqual(0);
            expect(x.ratio).toBeLessThanOrEqual(1);
          }
          const graded = gradeLayer(dims[id]);
          if (graded.score != null) {
            expect(graded.score).toBeGreaterThanOrEqual(0);
            expect(graded.score).toBeLessThanOrEqual(100);
          }
        }
      },
    ), { numRuns: 300 });
  });
});

// ─────────── 3. the measured estate, end to end ───────────

describe('the live backend shape measured on 2026-10-22', () => {
  const readiness = computeLayerReadiness(measuredEstate());

  it('grades Layer 1 at 67% over three dimensions, no longer 100% by construction', () => {
    // 7/7 deployed guardrails READY (1.0) + 0/7 agents protected (0.0) + 2/2 policies
    // active (1.0), mean 0.667. The old grader scored this layer 100: 7/7 template rows,
    // a two-valued step that returned 1, and 2/2 policies — three dimensions that could
    // not disagree with each other.
    expect(readiness[1].score).toBe(67);
    expect(readiness[1].gradedCount).toBe(3);
    expect(readiness[1].totalCount).toBe(3);
  });

  it('grades Layer 2 at 85% over TWO of three dimensions', () => {
    // 7/10 in production (0.7) + 10/10 risk-scored (1.0), mean 0.85. There are no
    // deployments, so deployment health is excluded.
    //
    // Note this 85 is a COINCIDENCE: it equals the deleted L2_BASELINE exactly. That is
    // precisely why the old code was so hard to catch by eye — a measured 85 and a
    // defaulted 85 rendered identically. The gradedCount is what distinguishes them now.
    expect(readiness[2].score).toBe(85);
    expect(readiness[2].gradedCount).toBe(2);
    expect(readiness[2].totalCount).toBe(3);
  });

  it('grades Layer 3 at 1% over TWO of three dimensions', () => {
    // 24/826 controls assessed (0.029) + 0% fleet governance compliance (0.0), mean 0.0145
    // → 1%. No approval runs, so that dimension is excluded. The old grader scored this
    // layer 77: 6/11 platform toggles (0.545) plus a literal 1 for telemetry existing.
    expect(readiness[3].score).toBe(1);
    expect(readiness[3].gradedCount).toBe(2);
    expect(readiness[3].totalCount).toBe(3);

    const oldL3 = Math.round(((6 / 11) + 1) / 2 * 100);
    expect(oldL3).toBe(77);
  });

  it('publishes 51% where the old code published 87%', () => {
    const pooled = poolLayerReadiness(readiness);
    // Still 51: the pooled score averages only GRADED layers, so adding the ungraded
    // Operate layer on 2026-11-02 did not move it. That is the promise made when the
    // layer was added — it does not touch the headline until a measured rung is plumbed
    // in deliberately. `test_trust_stack_layer_exclusion` > 'the Operate layer' asserts
    // both halves of that.
    expect(pooled.score).toBe(51);
    expect(pooled.gradedLayers).toEqual([1, 2, 3]);
    // Operate is ungraded on this fixture (operateDelivery.live is false), so the stack
    // is now 4 layers with 3 graded. This used to assert `[]` when there were only 3.
    expect(pooled.ungradedLayers).toEqual([4]);
    expect(pooled.totalLayers).toBe(4);

    // The old headline, reproduced from the same estate: L1 100 (by construction),
    // L2 85, L3 77. A 36-point over-statement, every point of it from a dimension that
    // either had no real denominator or was a presence flag.
    expect(Math.round((100 + 85 + 77) / 3)).toBe(87);
    expect(87 - pooled.score!).toBe(36);
  });

  it('never claims more layers graded than it measured', () => {
    // The `anyLive` boolean that drove the header chip and the exported evidence basis was
    // unconditionally true, because both of its gates leaned on things that are never
    // empty (a hardcoded 11-element array; a static frontier-agents JSON). With every feed
    // down, the count is 0.
    const dead = poolLayerReadiness(computeLayerReadiness(nothingRead()));
    expect(dead.gradedLayers).toEqual([]);
    expect(dead.score).toBeNull();
  });
});

// ─────────────────── Operate — TRACK it, CAP it, ALERT on it ───────────────────
//
// The fourth layer, added 2026-11-02. The other three grade POSTURE; nothing graded
// whether the running estate can be CHANGED, which is why three ADMIN-gated acts in this
// product were reachable from no UI at all until that date.
//
// Two of its three rungs are deliberately UNGRADED rather than scored 0, and that is the
// property these tests defend. "No cap is configured" and "no cap exists" are different
// claims; AWS offers no native per-tenant hard cap, and this codebase's rule is that a
// control firing at an invented threshold is worse than no control.
describe('the Operate layer', () => {
  const OPERATE = 4;

  it('has exactly three rungs, named for AWS\'s own verbs', () => {
    const dims = buildLayerDimensions(nothingRead())[OPERATE];
    expect(dims.map(d => d.id)).toEqual([
      'operate-track-delivery',
      'operate-cap-ceilings',
      'operate-alert-coverage',
    ]);
  });

  it('grades Track from measured delivery coverage', () => {
    const dims = buildLayerDimensions(
      measuredEstate({ operateDelivery: { complete: 22, total: 31, live: true } }),
    )[OPERATE];
    const track = dims.find(d => d.id === 'operate-track-delivery')!;
    expect(track.measured).toBe(true);
    expect(track.ratio).toBeCloseTo(22 / 31, 5);
    // The live reading on 2026-11-02, so the fixture is the real distribution.
    expect(track.basis).toContain('22/31');
  });

  it('does NOT grade Track when the delivery read did not answer', () => {
    const dims = buildLayerDimensions(
      measuredEstate({ operateDelivery: { complete: 0, total: 0, live: false } }),
    )[OPERATE];
    const track = dims.find(d => d.id === 'operate-track-delivery')!;
    expect(track.measured).toBe(false);
    expect(track.basis).toContain('NOT ASSESSED');
    // "unknown rather than zero" is the distinction the whole file turns on.
    expect(track.basis).toMatch(/unknown rather than zero/i);
  });

  it('does not grade Track on an empty fleet — zero runtimes is not 100% wired', () => {
    const dims = buildLayerDimensions(
      measuredEstate({ operateDelivery: { complete: 0, total: 0, live: true } }),
    )[OPERATE];
    expect(dims.find(d => d.id === 'operate-track-delivery')!.measured).toBe(false);
  });

  it('leaves Cap and Alert UNGRADED, not zero', () => {
    // If either of these ever reports measured:true with ratio 0, the layer starts
    // asserting "you have no caps" / "you have no alarms" on no evidence.
    const dims = buildLayerDimensions(
      measuredEstate({ operateDelivery: { complete: 22, total: 31, live: true } }),
    )[OPERATE];
    for (const id of ['operate-cap-ceilings', 'operate-alert-coverage']) {
      expect(dims.find(d => d.id === id)!.measured).toBe(false);
    }
  });

  it('says WHY Cap is ungraded, naming the hold rather than implying absence', () => {
    const cap = buildLayerDimensions(nothingRead())[OPERATE]
      .find(d => d.id === 'operate-cap-ceilings')!;
    expect(cap.basis).toContain('NOT GRADED');
    expect(cap.basis).toMatch(/no threshold is invented/i);
    expect(cap.basis).toMatch(/no native per-tenant hard cap/i);
  });

  it('says WHICH read Alert is waiting on', () => {
    const alert = buildLayerDimensions(nothingRead())[OPERATE]
      .find(d => d.id === 'operate-alert-coverage')!;
    expect(alert.basis).toContain('DescribeAlarms');
    expect(alert.basis).toContain('existing_ai_alarms');
  });

  it('reports 1 of 3 graded on a live estate, so it cannot flatter on arrival', () => {
    const r = computeLayerReadiness(
      measuredEstate({ operateDelivery: { complete: 22, total: 31, live: true } }),
    )[OPERATE];
    expect(r.gradedCount).toBe(1);
    expect(r.totalCount).toBe(3);
    // Scored off the one measured rung only — the two ungraded ones are excluded, not
    // averaged in as zeros, which would report ~24% instead of ~71%.
    expect(r.score).toBeCloseTo((22 / 31) * 100, 1);
  });

  it('reports a null score when nothing in Operate was measured', () => {
    const r = computeLayerReadiness(nothingRead())[OPERATE];
    expect(r.score).toBeNull();
    expect(r.live).toBe(false);
    expect(r.gradedCount).toBe(0);
  });

  it('is excluded from the pooled score while unmeasured', () => {
    // The promise made when the layer was added: it does not move the headline until a
    // measured rung is plumbed in deliberately.
    const pooled = poolLayerReadiness(computeLayerReadiness(measuredEstate()));
    expect(pooled.gradedLayers).not.toContain(OPERATE);
  });

  it('joins the pooled score once Track is measured', () => {
    const pooled = poolLayerReadiness(
      computeLayerReadiness(
        measuredEstate({ operateDelivery: { complete: 22, total: 31, live: true } }),
      ),
    );
    expect(pooled.gradedLayers).toContain(OPERATE);
  });
});
