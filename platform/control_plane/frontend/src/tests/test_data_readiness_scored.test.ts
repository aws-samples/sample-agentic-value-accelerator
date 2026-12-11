/**
 * Honesty invariants for the AI Data Readiness ladder and the Data Quality view.
 *
 * These guard a specific class of defect: a FABRICATED INPUT reaching a headline figure.
 * Not an arithmetic slip — a category error, where "we could not read this source" is
 * silently converted into a number and then pooled with real measurements.
 *
 * The four shapes of it, all of which shipped:
 *
 *   1. `live: res.value.live ?? true` — an absent `live` field became a Live badge. The
 *      backend not saying it measured something is not the backend saying it did.
 *   2. Step-ladders whose bottom rung is a NON-ZERO 20, with no `scored` gate. A failed
 *      fetch defaults to `{active: 0}` / `{totalCalls: 0}` and scored 20 on the strength
 *      of nothing having been read.
 *   3. A hard `: 0` for "AWS Config is not enabled", which pools as a measured total
 *      compliance failure. "Nobody looked" and "everything failed" are opposite claims.
 *   4. A constant TARGET (PII_COVERAGE_TARGET = 20) rendered as a measured denominator
 *      under a Live badge. A percentage whose denominator is invented is not a
 *      measurement — and the numerator of 24 exceeded it, which is the giveaway.
 *
 * Plus the inverse defect, which is rarer and nastier: a genuine measured FAILURE
 * disappearing because 0 is falsy (`r.score ? ... : '-'`).
 *
 * Measured against the live backend on 2026-10-22, Glue Data Quality returns
 * `live: false` with zero rules for this account, so the `quality` dimension is the one
 * that is actually gated out in practice today. The assertions below are written against
 * explicit synthetic inputs rather than that account's numbers, so they keep holding when
 * the estate changes — except where an exact arithmetic result is the point, in which
 * case the input is constructed inline right next to it.
 *
 * vitest here runs with no jsdom and no React Testing Library, so the hook bodies cannot
 * be rendered. The derivations are extracted into pure exported functions
 * (`parseReadinessSignals` / `buildReadinessDimensions` / `summarizeReadiness` /
 * `parseQualitySignals` / `deriveQuality`) precisely so these rules are verifiable.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  parseReadinessSignals,
  buildReadinessDimensions,
  summarizeReadiness,
  READINESS_OVERALL_TARGET,
  type RawData,
  type ReadinessResponses,
  type SettledPayload,
} from '../components/govern/data/useDataReadiness';
import {
  parseQualitySignals,
  deriveQuality,
  EMPTY_QUALITY,
} from '../components/govern/data/useDataQuality';
import { PII_COVERAGE_TARGET, pooledScore } from '../components/govern/data/dataReadinessEngine';

// ───────────────────────────── fixtures ─────────────────────────────

const ok = (value: unknown): SettledPayload => ({ status: 'fulfilled', value });
const failed = (): SettledPayload => ({ status: 'rejected', reason: new Error('unreachable') });

/** Every one of the seven feeds unreachable. */
const allRejected = (): ReadinessResponses => ({
  guardrails: failed(),
  invocation: failed(),
  trail: failed(),
  config: failed(),
  security: failed(),
  approvals: failed(),
  quality: failed(),
});

/**
 * The shape measured from the live backend on 2026-10-22 (account masked): 11 guardrail
 * templates / 7 active / 24 distinct PII types, 2341 logged invocations, 4 CloudTrail AI
 * callers, 13-of-21 Config rules compliant, Security Hub live with 266 findings, an EMPTY
 * service-approval list, and Glue Data Quality NOT live.
 */
const measuredResponses = (): ReadinessResponses => ({
  guardrails: ok([
    ...Array.from({ length: 7 }, (_, i) => ({
      status: 'active',
      pii_entities: [{ type: `PII_${i}` }, { type: `PII_${i + 7}` }, { type: `PII_${i + 14}` }],
      content_filters: [{ type: 'VIOLENCE' }, { type: 'HATE' }, { type: 'SEXUAL' }],
    })),
    ...Array.from({ length: 4 }, () => ({ status: 'deleted', pii_entities: [], content_filters: [] })),
  ]),
  invocation: ok({ total_calls: 2341, live: true }),
  trail: ok({ total_callers: 4, live: true }),
  config: ok({ total_rules: 21, compliant: 13, live: true }),
  security: ok({ total_findings: 266, critical: 8, high: 93, live: true }),
  approvals: ok([]),
  quality: ok({ live: false, rules: [], total_rules: 0, passing: 0, pass_rate: null }),
});

/** A RawData where every signal is live and benign, for targeted overrides. */
const liveRaw = (overrides: Partial<RawData> = {}): RawData => ({
  guardrails: { total: 5, active: 5, piiTypes: ['A', 'B'], metrics: { blocked: 0, allowed: 0, total: 0 }, live: true },
  invocationLogs: { totalCalls: 5000, live: true },
  cloudTrail: { totalCallers: 3, live: true },
  configCompliance: { totalRules: 10, compliantRules: 10, live: true },
  security: { totalFindings: 0, critical: 0, high: 0, live: true },
  serviceApprovals: { total: 9, completed: 9, live: true },
  dataQuality: { live: true, passRate: 95, totalRules: 20, passing: 19 },
  ...overrides,
});

const dim = (dims: ReturnType<typeof buildReadinessDimensions>, id: string) => {
  const found = dims.find(d => d.id === id);
  if (!found) throw new Error(`no dimension ${id}`);
  return found;
};

// ─────────── 1. `live` defaults to false, never true ───────────

describe('parseReadinessSignals: an absent `live` field is NOT a live signal', () => {
  const noLiveField = (): ReadinessResponses => ({
    ...allRejected(),
    // Each payload carries its data but never claims `live`. This is the exact case
    // `?? true` mishandled: a response that never asserted it was measured.
    invocation: ok({ total_calls: 9999 }),
    trail: ok({ total_callers: 42 }),
    config: ok({ total_rules: 100, compliant: 100 }),
    security: ok({ total_findings: 0, critical: 0, high: 0 }),
  });

  it('defaults invocation / trail / config / security to live=false', () => {
    const raw = parseReadinessSignals(noLiveField());
    expect(raw.invocationLogs.live).toBe(false);
    expect(raw.cloudTrail.live).toBe(false);
    expect(raw.configCompliance.live).toBe(false);
    expect(raw.security.live).toBe(false);
  });

  it('still parses the DATA from such a response — the values are kept, only the claim is not', () => {
    const raw = parseReadinessSignals(noLiveField());
    expect(raw.invocationLogs.totalCalls).toBe(9999);
    expect(raw.cloudTrail.totalCallers).toBe(42);
    expect(raw.configCompliance.totalRules).toBe(100);
  });

  it('honours an explicit live=true and an explicit live=false', () => {
    const t = parseReadinessSignals({
      ...allRejected(),
      invocation: ok({ total_calls: 1, live: true }),
      trail: ok({ total_callers: 1, live: true }),
      config: ok({ total_rules: 1, compliant: 1, live: true }),
      security: ok({ total_findings: 1, critical: 0, high: 0, live: true }),
    });
    expect([t.invocationLogs.live, t.cloudTrail.live, t.configCompliance.live, t.security.live])
      .toEqual([true, true, true, true]);

    const f = parseReadinessSignals({
      ...allRejected(),
      invocation: ok({ total_calls: 1, live: false }),
      trail: ok({ total_callers: 1, live: false }),
      config: ok({ total_rules: 1, compliant: 1, live: false }),
      security: ok({ total_findings: 1, critical: 0, high: 0, live: false }),
    });
    expect([f.invocationLogs.live, f.cloudTrail.live, f.configCompliance.live, f.security.live])
      .toEqual([false, false, false, false]);
  });

  it('a rejected fetch is never live', () => {
    const raw = parseReadinessSignals(allRejected());
    expect(raw.invocationLogs.live).toBe(false);
    expect(raw.cloudTrail.live).toBe(false);
    expect(raw.configCompliance.live).toBe(false);
    expect(raw.security.live).toBe(false);
    expect(raw.guardrails.live).toBe(false);
    expect(raw.serviceApprovals.live).toBe(false);
    expect(raw.dataQuality.live).toBe(false);
  });

  it('does not inflate the "N/7 signals live" counter when nothing claimed liveness', () => {
    // This is what `?? true` published: four of seven signals badged live off payloads
    // that never said so.
    const summary = summarizeReadiness(buildReadinessDimensions(parseReadinessSignals(noLiveField())));
    expect(summary.liveSourcesCount).toBe(0);
    expect(summary.totalSourcesCount).toBe(7);
  });
});

// ─────────── 2 & 3. the `scored` gates ───────────

describe('scored gates: an unread source is excluded, not scored', () => {
  it('every dimension is unscored when every feed is unreachable, and the headline is null', () => {
    const dims = buildReadinessDimensions(parseReadinessSignals(allRejected()));
    expect(dims).toHaveLength(7);
    expect(dims.filter(d => d.scored !== false)).toEqual([]);

    const summary = summarizeReadiness(dims);
    // `null`, NOT 0. A 0 here is published as "0/100 — Not Ready", a measured verdict of
    // total governance failure derived from zero measurements.
    expect(summary.overallScore).toBeNull();
  });

  it('the step-ladder floors are still 20 — which is exactly why the gate has to exist', () => {
    // Documents the hazard rather than asserting it is gone: the scores below are what
    // used to pool into the headline figure for sources nobody could read.
    const dims = buildReadinessDimensions(parseReadinessSignals(allRejected()));
    expect(dim(dims, 'protection').score).toBe(20);
    expect(dim(dims, 'audit').score).toBe(20);
    expect(dim(dims, 'access').score).toBe(20);
    // ... and the hard zero for an unavailable AWS Config.
    expect(dim(dims, 'compliance').score).toBe(0);
    // All four are kept out of the pool by `scored`.
    for (const id of ['protection', 'audit', 'access', 'compliance']) {
      expect(dim(dims, id).scored).toBe(false);
    }
  });

  it('gates Data Protection on the guardrail feed, not on the active count', () => {
    const unread = buildReadinessDimensions(liveRaw({
      guardrails: { total: 0, active: 0, piiTypes: [], metrics: { blocked: 0, allowed: 0, total: 0 }, live: false },
    }));
    expect(dim(unread, 'protection').scored).toBe(false);

    // A measured zero is different: the feed was read and there genuinely are no
    // guardrails. That is scored (at the floor), because somebody did look.
    const measuredZero = buildReadinessDimensions(liveRaw({
      guardrails: { total: 0, active: 0, piiTypes: [], metrics: { blocked: 0, allowed: 0, total: 0 }, live: true },
    }));
    expect(dim(measuredZero, 'protection').scored).toBe(true);
  });

  it('gates Audit Trail on the telemetry feed', () => {
    expect(dim(buildReadinessDimensions(liveRaw({ invocationLogs: { totalCalls: 0, live: false } })), 'audit').scored)
      .toBe(false);
    expect(dim(buildReadinessDimensions(liveRaw({ invocationLogs: { totalCalls: 0, live: true } })), 'audit').scored)
      .toBe(true);
  });

  it('gates Access Governance on the approvals feed; an empty LIST is a measured zero', () => {
    expect(dim(buildReadinessDimensions(liveRaw({ serviceApprovals: { total: 0, completed: 0, live: false } })), 'access').scored)
      .toBe(false);

    // /service-approval/runs returns a bare array with no honest-degrade triple, so a
    // successful fetch of `[]` IS a measurement: there are no approval runs.
    const raw = parseReadinessSignals({ ...allRejected(), approvals: ok([]) });
    expect(raw.serviceApprovals.live).toBe(true);
    expect(dim(buildReadinessDimensions(raw), 'access').scored).toBe(true);
  });

  it('gates Compliance Posture on there being evaluated Config rules', () => {
    // AWS Config live but with nothing evaluated: the `: 0` branch means "not enabled".
    const none = buildReadinessDimensions(liveRaw({
      configCompliance: { totalRules: 0, compliantRules: 0, live: true },
    }));
    expect(dim(none, 'compliance').scored).toBe(false);
    expect(dim(none, 'compliance').score).toBe(0);
    expect(dim(none, 'compliance').sourceDetail).toMatch(/not measured/i);

    // Rules evaluated and the feed asserts liveness: a real ratio, scored.
    const some = buildReadinessDimensions(liveRaw({
      configCompliance: { totalRules: 21, compliantRules: 13, live: true },
    }));
    expect(dim(some, 'compliance').scored).toBe(true);
    expect(dim(some, 'compliance').score).toBe(62);

    // Rules present but the feed never claimed to be measured — the fix-1 case. Scoring
    // it would readmit "the backend did not say" into the headline number.
    const notLive = buildReadinessDimensions(liveRaw({
      configCompliance: { totalRules: 21, compliantRules: 13, live: false },
    }));
    expect(dim(notLive, 'compliance').scored).toBe(false);
  });

  it('keeps the Security and Data Quality gates that were already in place', () => {
    expect(dim(buildReadinessDimensions(liveRaw({ security: { totalFindings: 0, critical: 0, high: 0, live: false } })), 'security').scored)
      .toBe(false);
    expect(dim(buildReadinessDimensions(liveRaw({ dataQuality: { live: false, passRate: null, totalRules: 0, passing: 0 } })), 'quality').scored)
      .toBe(false);
    // Live catalog but no pass-rate is still not a measurement.
    expect(dim(buildReadinessDimensions(liveRaw({ dataQuality: { live: true, passRate: null, totalRules: 0, passing: 0 } })), 'quality').scored)
      .toBe(false);
  });

  it('INVARIANT: a scored dimension is always backed by a live signal', () => {
    // The whole point, as a property rather than a list of cases: no combination of
    // signals can produce a dimension that contributes a score without a live source.
    const boolArb = fc.boolean();
    fc.assert(fc.property(
      fc.record({
        gActive: fc.nat({ max: 10 }),
        gPii: fc.nat({ max: 30 }),
        gLive: boolArb,
        calls: fc.nat({ max: 5000 }),
        callsLive: boolArb,
        cfgTotal: fc.nat({ max: 50 }),
        cfgOk: fc.nat({ max: 50 }),
        cfgLive: boolArb,
        findings: fc.nat({ max: 500 }),
        crit: fc.nat({ max: 20 }),
        high: fc.nat({ max: 100 }),
        secLive: boolArb,
        apTotal: fc.nat({ max: 20 }),
        apDone: fc.nat({ max: 20 }),
        apLive: boolArb,
        dqLive: boolArb,
        dqRate: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
      }),
      (s) => {
        const dims = buildReadinessDimensions({
          guardrails: {
            total: s.gActive, active: s.gActive,
            piiTypes: Array.from({ length: s.gPii }, (_, i) => `T${i}`),
            metrics: { blocked: 0, allowed: 0, total: 0 }, live: s.gLive,
          },
          invocationLogs: { totalCalls: s.calls, live: s.callsLive },
          cloudTrail: { totalCallers: 0, live: false },
          configCompliance: { totalRules: s.cfgTotal, compliantRules: Math.min(s.cfgOk, s.cfgTotal), live: s.cfgLive },
          security: { totalFindings: s.findings, critical: s.crit, high: s.high, live: s.secLive },
          serviceApprovals: { total: s.apTotal, completed: Math.min(s.apDone, s.apTotal), live: s.apLive },
          dataQuality: { live: s.dqLive, passRate: s.dqRate, totalRules: 0, passing: 0 },
        });
        for (const d of dims) {
          if (d.scored !== false) expect(d.live).toBe(true);
        }
        // And the headline is null exactly when nothing is scored — never 0 by accident.
        const summary = summarizeReadiness(dims);
        const anyScored = dims.some(d => d.scored !== false);
        expect(summary.overallScore === null).toBe(!anyScored);
      },
    ), { numRuns: 300 });
  });
});

// ─────────── 4. the constant denominator ───────────

describe('PII coverage: a constant target is not a measured denominator', () => {
  it('leaves the PII Coverage dimension unscored even with a rich guardrail catalog', () => {
    const dims = buildReadinessDimensions(liveRaw({
      guardrails: {
        total: 11, active: 7,
        piiTypes: Array.from({ length: 24 }, (_, i) => `PII_${i}`),
        metrics: { blocked: 0, allowed: 0, total: 0 }, live: true,
      },
    }));
    const pii = dim(dims, 'pii');
    // The count is measured and the signal is live — but the PERCENTAGE divides it by
    // PII_COVERAGE_TARGET, a constant in this module, so it must not enter the headline.
    expect(pii.live).toBe(true);
    expect(pii.scored).toBe(false);
    expect(pii.thresholdBasis).toMatch(/PII_COVERAGE_TARGET/);
    // The giveaway that the denominator was never a population: 24 of 20.
    expect(24).toBeGreaterThan(PII_COVERAGE_TARGET);
  });

  it('never scores the pii dimension, for any PII count', () => {
    fc.assert(fc.property(fc.nat({ max: 60 }), (n) => {
      const dims = buildReadinessDimensions(liveRaw({
        guardrails: {
          total: n, active: n, piiTypes: Array.from({ length: n }, (_, i) => `T${i}`),
          metrics: { blocked: 0, allowed: 0, total: 0 }, live: true,
        },
      }));
      expect(dim(dims, 'pii').scored).toBe(false);
    }));
  });

  it('renders the Data Quality PII metric with NO denominator', () => {
    const derived = deriveQuality({
      guardrails: [
        { template_id: 'g1', name: 'G1', status: 'active', pii_entities: [{ type: 'SSN' }, { type: 'EMAIL' }], content_filters: [] },
        { template_id: 'g2', name: 'G2', status: 'active', pii_entities: [{ type: 'EMAIL' }, { type: 'PHONE' }], content_filters: [] },
      ],
      configCompliance: { totalRules: 0, compliantRules: 0, live: false },
      glueQuality: { rules: [], live: false },
    });
    const pii = derived.metrics.find(m => m.label === 'PII Types Protected');
    expect(pii).toBeDefined();
    // 3 DISTINCT types across both guardrails — a measured numerator.
    expect(pii!.value).toBe(3);
    // `null`, not PII_COVERAGE_TARGET. This was rendered as "3 / 20 types" beside a
    // green live dot under a Live badge.
    expect(pii!.total).toBeNull();
    expect(pii!.note).toMatch(/no denominator/i);
  });

  it('no quality metric carries the constant target as its total', () => {
    const derived = deriveQuality({
      guardrails: [{ template_id: 'g', name: 'G', status: 'active', pii_entities: [{ type: 'SSN' }], content_filters: [] }],
      // Deliberately set the Config denominator TO the constant: that total is still
      // legitimate, because it is a count of really-evaluated rules. The rule being
      // tested is about provenance, so it is asserted on the PII metric specifically.
      configCompliance: { totalRules: PII_COVERAGE_TARGET, compliantRules: 5, live: true },
      glueQuality: { rules: [], live: false },
    });
    expect(derived.metrics.find(m => m.label === 'PII Types Protected')!.total).toBeNull();
    expect(derived.metrics.find(m => m.label === 'Config Compliance')!.total).toBe(PII_COVERAGE_TARGET);
  });
});

// ─────────── 5. a measured failure must not vanish ───────────

describe('Glue Data Quality rows: 0 is a measurement, not a missing value', () => {
  const glueRaw = (rules: any[]) => ({
    guardrails: [],
    configCompliance: { totalRules: 0, compliantRules: 0, live: false },
    glueQuality: { rules, live: true },
  });

  it('renders a real score of 0 as "0%", not as the not-measured dash', () => {
    const derived = deriveQuality(glueRaw([
      { rule_name: 'Completeness', dataset: 'tbl', score: 0, status: 'fail', last_run: '2026-10-22' },
    ]));
    const row = derived.rules.find(r => r.name === 'Completeness');
    // `r.score ? ... : '-'` made a total, measured quality failure look unmeasured.
    expect(row!.actual).toBe('0%');
    expect(row!.status).toBe('fail');
  });

  it('still shows the dash when there genuinely is no score', () => {
    const derived = deriveQuality(glueRaw([
      { rule_name: 'NoScore', dataset: 'tbl', status: 'fail' },
      { rule_name: 'NullScore', dataset: 'tbl', score: null, status: 'fail' },
    ]));
    expect(derived.rules.find(r => r.name === 'NoScore')!.actual).toBe('-');
    expect(derived.rules.find(r => r.name === 'NullScore')!.actual).toBe('-');
  });

  it('rounds non-zero scores as before', () => {
    const derived = deriveQuality(glueRaw([
      { rule_name: 'Validity', dataset: 'tbl', score: 0.876, status: 'pass' },
    ]));
    expect(derived.rules.find(r => r.name === 'Validity')!.actual).toBe('88%');
  });
});

// ─────────── 6. null is not zero ───────────

describe('null vs a measured zero', () => {
  it('the empty quality shape has a null pass rate', () => {
    expect(EMPTY_QUALITY.passRate).toBeNull();
    expect(EMPTY_QUALITY.totalChecks).toBe(0);
  });

  it('derives a null pass rate when there are no checks to pool', () => {
    const derived = deriveQuality({
      guardrails: [],
      configCompliance: { totalRules: 0, compliantRules: 0, live: false },
      glueQuality: { rules: [], live: false },
    });
    expect(derived.totalChecks).toBe(0);
    // Not 0 — "0% of checks pass" claims every check failed.
    expect(derived.passRate).toBeNull();
  });

  it('keeps a MEASURED zero pass rate as 0, distinguishable from null', () => {
    const derived = deriveQuality({
      // One active guardrail with 1 PII type: the ≥10-types check runs and fails.
      guardrails: [{ template_id: 'g', name: 'G', status: 'active', pii_entities: [{ type: 'SSN' }], content_filters: [] }],
      configCompliance: { totalRules: 0, compliantRules: 0, live: false },
      glueQuality: { rules: [], live: false },
    });
    expect(derived.totalChecks).toBe(1);
    expect(derived.passedChecks).toBe(0);
    expect(derived.passRate).toBe(0);
    expect(derived.passRate).not.toBeNull();
  });

  it('summarizeReadiness returns null for an empty dimension set', () => {
    expect(summarizeReadiness([]).overallScore).toBeNull();
    expect(summarizeReadiness([]).status).toBe('not-ready');
  });

  it('parseQualitySignals defaults both `live` flags to false', () => {
    const raw = parseQualitySignals({
      guardrails: failed(),
      config: ok({ total_rules: 7, compliant: 7 }),
      glue: ok({ rules: [{ rule_name: 'r' }] }),
    });
    expect(raw.configCompliance.live).toBe(false);
    expect(raw.glueQuality.live).toBe(false);
    expect(raw.configCompliance.totalRules).toBe(7);
  });
});

// ─────────── the measured account, end to end ───────────

describe('the live backend shape measured on 2026-10-22', () => {
  it('pools only the five scored dimensions', () => {
    const dims = buildReadinessDimensions(parseReadinessSignals(measuredResponses()));

    const scored = dims.filter(d => d.scored !== false).map(d => d.id).sort();
    // PII Coverage (constant denominator) and Data Quality (Glue DQ not live) are out.
    expect(scored).toEqual(['access', 'audit', 'compliance', 'protection', 'security']);
    expect(dims.filter(d => d.scored === false).map(d => d.id).sort()).toEqual(['pii', 'quality']);

    const summary = summarizeReadiness(dims);
    // 7 active guardrails → 95; 2341 invocations → 95; 13/21 Config → 62; 8 critical
    // findings → 30; zero approvals → the 20 floor. Pooled: 302/500.
    expect(summary.overallScore).toBe(pooledScore(dims.filter(d => d.scored !== false)));
    expect(summary.overallScore).toBe(60);
    // Glue DQ is the only non-live signal for this account.
    expect(summary.liveSourcesCount).toBe(6);
    expect(summary.totalSourcesCount).toBe(7);
    expect(summary.status).toBe('partially-ready');
    expect(summary.overallTarget).toBe(READINESS_OVERALL_TARGET);
  });

  it('would have published 67 before the gates, by counting the invented PII percentage', () => {
    // The regression this work removes, stated as arithmetic: the pre-fix pool also
    // included PII Coverage at a capped 100 — 24 measured types over a constant 20.
    const dims = buildReadinessDimensions(parseReadinessSignals(measuredResponses()));
    const withPii = dims.filter(d => d.scored !== false || d.id === 'pii');
    expect(dim(dims, 'pii').score).toBe(100);
    expect(pooledScore(withPii)).toBe(67);
    expect(summarizeReadiness(dims).overallScore).toBe(60);
  });

  it('reports Glue Data Quality as not measured for this account', () => {
    const raw = parseReadinessSignals(measuredResponses());
    expect(raw.dataQuality.live).toBe(false);
    expect(raw.dataQuality.passRate).toBeNull();
    const quality = dim(buildReadinessDimensions(raw), 'quality');
    expect(quality.scored).toBe(false);
    expect(quality.sourceDetail).toMatch(/not measured/i);
  });
});
