/**
 * Property-based tests for `components/govern/aiOpsDerive.ts`.
 *
 * The module holds every predicate behind the Command Center's AI Ops zone. Its whole
 * reason to exist is that a component cannot be tested here (no jsdom, no RTL), so the
 * arithmetic moved somewhere a property test can reach it. These tests assert the
 * STRUCTURAL guarantees the module claims in its own header, over generated payloads
 * rather than a hand-picked example:
 *
 *   1. `census().arm === 'live'` only when all six measured predicates hold.
 *   2. First paint is `pending`, never `mock` — a mock badge there would flash
 *      "nothing is connected" at a connected stack.
 *   3. A payload whose every `live` flag is false is INCAPABLE of firing the alarm.
 *   4. `shifts_defined` 0 / null never reads as a coverage gap.
 *   5. A measured `0` is measured. Truthiness is the bug being guarded against.
 *   6. Latency weighting ignores stale `invocations: 0` rows entirely.
 *   7. `onCallArm` is total, and never says `gap` for a source that did not answer.
 *   8. `answered-empty` is distinct from `answered-unmeasured`.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  AI_OPS_SOURCE_KEYS,
  isMeasured,
  measuredPredicates,
  reachablePredicates,
  census,
  openIncidentRows,
  opsAlarm,
  onCallArm,
  weightedAvgLatencyMs,
  runtimeTotals,
  ledgerVerdict,
  type AiOpsPayloads,
  type OnCallArm,
} from '../components/govern/aiOpsDerive';
import type {
  FleetStatusResponse,
  AlertListResponse,
  IncidentListResponse,
  OnCallResponse,
  OnCallPerson,
  SLAListResponse,
  OpsMetricsSummaryResponse,
  AwsAgentRuntimeMetric,
  Incident,
  IncidentSeverity,
  IncidentStatus,
} from '../api/client';

// ---------------------------------------------------------------------------
// Typed payload factories. Defaults are deliberately boring and measured, so
// each test overrides only the one field it is actually about.
// ---------------------------------------------------------------------------

const PERSON: OnCallPerson = {
  id: 'person-1',
  name: 'Primary Responder',
  email: 'responder@example.com',
  role: 'sre',
  escalation_level: 1,
};

function makeFleet(o: {
  live?: boolean;
  pct_healthy?: number | null;
  down?: number;
  total?: number;
} = {}): FleetStatusResponse {
  return {
    summary: {
      total: o.total ?? 10,
      healthy: 10,
      degraded: 0,
      down: o.down ?? 0,
      unknown: 0,
      pct_healthy: o.pct_healthy === undefined ? 100 : o.pct_healthy,
      avg_health_score: 90,
    },
    last_updated: '2026-09-27T00:00:00Z',
    live: o.live ?? true,
    source: 'cloudwatch',
  };
}

function makeAlerts(o: { live?: boolean; critical_count?: number } = {}): AlertListResponse {
  return {
    alerts: [],
    total: 0,
    critical_count: o.critical_count ?? 0,
    high_count: 0,
    live: o.live ?? true,
    source: 'cloudwatch',
  };
}

function makeIncident(
  o: { id?: string; severity?: IncidentSeverity; status?: IncidentStatus; title?: string; tags?: string[] } = {},
): Incident {
  return {
    id: o.id ?? 'inc-1',
    title: o.title ?? 'incident',
    description: '',
    severity: o.severity ?? 'Low',
    status: o.status ?? 'New',
    owner: '',
    createdAt: '2026-09-27T00:00:00Z',
    updatedAt: '2026-09-27T00:00:00Z',
    affectedAgents: [],
    relatedAlerts: [],
    runbooksExecuted: [],
    timeline: [],
    communicationLog: [],
    tags: o.tags ?? [],
  };
}

function makeIncidents(o: { live?: boolean; incidents?: Incident[] } = {}): IncidentListResponse {
  const incidents = o.incidents ?? [];
  return {
    incidents,
    total: incidents.length,
    page: 1,
    page_size: 50,
    mttr_minutes: null,
    mttd_minutes: null,
    live: o.live ?? true,
    source: 'dynamodb',
  };
}

function makeOnCall(o: {
  live?: boolean;
  shifts_defined?: number | null;
  primary?: OnCallPerson | null;
  secondary?: OnCallPerson | null;
} = {}): OnCallResponse {
  return {
    primary: o.primary === undefined ? PERSON : o.primary,
    secondary: o.secondary === undefined ? null : o.secondary,
    shifts_defined: o.shifts_defined === undefined ? 3 : o.shifts_defined,
    live: o.live ?? true,
    source: 'pagerduty',
  };
}

function makeSla(o: { live?: boolean; overall_compliance_pct?: number | null } = {}): SLAListResponse {
  return {
    slas: [],
    total: 0,
    compliant_count: 0,
    at_risk_count: 0,
    breached_count: 0,
    overall_compliance_pct: o.overall_compliance_pct === undefined ? 99 : o.overall_compliance_pct,
    live: o.live ?? true,
    source: 'dynamodb',
  };
}

function makeMetrics(o: {
  live?: boolean;
  mttr_minutes?: number | null;
  mttd_minutes?: number | null;
  cfr_pct?: number | null;
} = {}): OpsMetricsSummaryResponse {
  return {
    summary: {
      mttr_minutes: o.mttr_minutes === undefined ? 42 : o.mttr_minutes,
      mttd_minutes: o.mttd_minutes === undefined ? null : o.mttd_minutes,
      cfr_pct: o.cfr_pct === undefined ? null : o.cfr_pct,
      fleet_health_pct: null,
      incident_count_30d: 0,
      change_count_30d: 0,
      alert_count_24h: 0,
      sla_compliance_pct: null,
      measurement_period_days: 30,
    },
    live: o.live ?? true,
    source: 'dynamodb',
  };
}

/** Every source answering with a measured value — the only shape that may badge Live. */
function allMeasured(): AiOpsPayloads {
  return {
    fleet: makeFleet(),
    alerts: makeAlerts(),
    incidents: makeIncidents(),
    oncall: makeOnCall(),
    sla: makeSla(),
    metrics: makeMetrics(),
  };
}

/** First paint: every hook still resolving, every slot null. */
const EMPTY_PAYLOADS: AiOpsPayloads = {
  fleet: null,
  alerts: null,
  incidents: null,
  oncall: null,
  sla: null,
  metrics: null,
};

/**
 * Every metric on the wire is `number | null`, so the factory must be able to express an EXPLICIT
 * null — `o.invocations ?? 0` could not, which would have made the unmeasured case untestable.
 * Key presence decides: absent means "use the default 0", present-and-null means "unmeasured".
 */
function makeRuntime(o: Partial<AwsAgentRuntimeMetric> = {}): AwsAgentRuntimeMetric {
  const pick = (k: keyof AwsAgentRuntimeMetric, dflt: number | null): number | null =>
    k in o ? (o[k] as number | null) : dflt;
  return {
    runtime_name: o.runtime_name ?? 'rt',
    invocations: pick('invocations', 0),
    avg_latency_ms: pick('avg_latency_ms', 0),
    errors: pick('errors', 0),
    sessions: pick('sessions', 0),
  };
}

/** Sum only the measured values, the way the module does. null when none were measured. */
function expectedSum(rows: AwsAgentRuntimeMetric[], pick: (r: AwsAgentRuntimeMetric) => number | null): number | null {
  const measured = rows.map(pick).filter((v): v is number => typeof v === 'number');
  return measured.length ? measured.reduce((s, v) => s + v, 0) : null;
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const maybe = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | null> => fc.option(a, { nil: null });

/** A nullable metric: sometimes measured (including a measured 0), sometimes null. */
const nullableMetricArb = fc.option(fc.integer({ min: 0, max: 100 }), { nil: null });
const countArb = fc.integer({ min: 0, max: 8 });

const severityArb = fc.constantFrom<IncidentSeverity>('Critical', 'High', 'Medium', 'Low');
const statusArb = fc.constantFrom<IncidentStatus>(
  'New', 'Triaging', 'Investigating', 'Identified', 'Monitoring', 'Resolved',
);
const incidentArb: fc.Arbitrary<Incident> = fc
  .record({ severity: severityArb, status: statusArb })
  .map((o) => makeIncident(o));

const fleetArb = (liveArb: fc.Arbitrary<boolean>) =>
  fc
    .record({ live: liveArb, pct_healthy: nullableMetricArb, down: countArb })
    .map((o) => makeFleet(o));

const alertsArb = (liveArb: fc.Arbitrary<boolean>) =>
  fc.record({ live: liveArb, critical_count: countArb }).map((o) => makeAlerts(o));

const incidentsArb = (liveArb: fc.Arbitrary<boolean>) =>
  fc
    .record({ live: liveArb, incidents: fc.array(incidentArb, { maxLength: 6 }) })
    .map((o) => makeIncidents(o));

const onCallArbFor = (liveArb: fc.Arbitrary<boolean>) =>
  fc
    .record({
      live: liveArb,
      shifts_defined: fc.option(countArb, { nil: null }),
      primary: maybe(fc.constant(PERSON)),
      secondary: maybe(fc.constant(PERSON)),
    })
    .map((o) => makeOnCall(o));

const slaArb = (liveArb: fc.Arbitrary<boolean>) =>
  fc.record({ live: liveArb, overall_compliance_pct: nullableMetricArb }).map((o) => makeSla(o));

const metricsArb = (liveArb: fc.Arbitrary<boolean>) =>
  fc
    .record({
      live: liveArb,
      mttr_minutes: nullableMetricArb,
      mttd_minutes: nullableMetricArb,
      cfr_pct: nullableMetricArb,
    })
    .map((o) => makeMetrics(o));

/** Arbitrary payload set, with `live` free on every source and every slot nullable. */
const payloadsArb: fc.Arbitrary<AiOpsPayloads> = fc.record({
  fleet: maybe(fleetArb(fc.boolean())),
  alerts: maybe(alertsArb(fc.boolean())),
  incidents: maybe(incidentsArb(fc.boolean())),
  oncall: maybe(onCallArbFor(fc.boolean())),
  sla: maybe(slaArb(fc.boolean())),
  metrics: maybe(metricsArb(fc.boolean())),
});

/** Arbitrary payload set where NOTHING answered: every present payload has live: false. */
const degradedPayloadsArb: fc.Arbitrary<AiOpsPayloads> = fc.record({
  fleet: maybe(fleetArb(fc.constant(false))),
  alerts: maybe(alertsArb(fc.constant(false))),
  incidents: maybe(incidentsArb(fc.constant(false))),
  oncall: maybe(onCallArbFor(fc.constant(false))),
  sla: maybe(slaArb(fc.constant(false))),
  metrics: maybe(metricsArb(fc.constant(false))),
});

const RUNS = { numRuns: 300 } as const;

// ===========================================================================

describe('isMeasured — the falsy-zero rule the whole module rests on', () => {
  it('is true for every number including 0, and false for null/undefined', () => {
    fc.assert(
      fc.property(fc.integer({ min: -1000, max: 1000 }), (n) => {
        expect(isMeasured(n)).toBe(true);
      }),
      RUNS,
    );
    expect(isMeasured(0)).toBe(true);
    expect(isMeasured(null)).toBe(false);
    expect(isMeasured(undefined)).toBe(false);
  });
});

describe('Property 1: census().arm is never "live" unless all six measured predicates hold', () => {
  it('arm === "live" implies measuredCount === 6, over generated payloads', () => {
    fc.assert(
      fc.property(payloadsArb, fc.boolean(), (p, allLoading) => {
        const c = census(p, allLoading);
        if (c.arm === 'live') {
          expect(c.measuredCount).toBe(AI_OPS_SOURCE_KEYS.length);
          for (const k of AI_OPS_SOURCE_KEYS) expect(c.measured[k]).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it('is a biconditional: measuredCount === 6 iff arm === "live"', () => {
    fc.assert(
      fc.property(payloadsArb, fc.boolean(), (p, allLoading) => {
        const c = census(p, allLoading);
        expect(c.arm === 'live').toBe(c.measuredCount === AI_OPS_SOURCE_KEYS.length);
      }),
      RUNS,
    );
  });

  it('a single unmeasured source demotes the whole zone off Live', () => {
    expect(census(allMeasured(), false).arm).toBe('live');
    // fleet answered but its ratio has no denominator — Live is no longer honest.
    expect(census({ ...allMeasured(), fleet: makeFleet({ pct_healthy: null }) }, false).arm).toBe('mixed');
    // one source of six dark: the OR-bug shape. Must not be 'live'.
    expect(census({ ...allMeasured(), sla: makeSla({ live: false }) }, false).arm).toBe('mixed');
  });

  it('counts are consistent: measured ⊆ reachable, and both ≤ total', () => {
    fc.assert(
      fc.property(payloadsArb, fc.boolean(), (p, allLoading) => {
        const c = census(p, allLoading);
        for (const k of AI_OPS_SOURCE_KEYS) {
          if (c.measured[k]) expect(c.reachable[k]).toBe(true);
        }
        expect(c.measuredCount).toBeLessThanOrEqual(c.reachableCount);
        expect(c.reachableCount).toBeLessThanOrEqual(c.total);
        expect(c.total).toBe(6);
      }),
      RUNS,
    );
  });
});

describe('Property 2: first paint is "pending", never "mock"', () => {
  it('all slots null + allLoading → pending', () => {
    const c = census(EMPTY_PAYLOADS, true);
    expect(c.arm).toBe('pending');
    expect(c.arm).not.toBe('mock');
    expect(c.reachableCount).toBe(0);
  });

  it('while loading with nothing reachable, the arm is pending for EVERY generated payload', () => {
    fc.assert(
      fc.property(degradedPayloadsArb, (p) => {
        const c = census(p, true);
        expect(c.reachableCount).toBe(0);
        expect(c.arm).toBe('pending');
        expect(c.arm).not.toBe('mock');
      }),
      RUNS,
    );
  });

  it('once loading is over and still nothing answered, the arm is mock', () => {
    fc.assert(
      fc.property(degradedPayloadsArb, (p) => {
        expect(census(p, false).arm).toBe('mock');
      }),
      RUNS,
    );
  });

  it('a source that answered but measured nothing reads connected-unmeasured, not mock', () => {
    const p: AiOpsPayloads = {
      ...EMPTY_PAYLOADS,
      fleet: makeFleet({ live: true, pct_healthy: null }),
    };
    expect(census(p, false).arm).toBe('connected-unmeasured');
    expect(census(p, true).arm).toBe('connected-unmeasured');
  });
});

describe('Property 3: a degraded source is structurally incapable of raising the alarm', () => {
  it('firing is false for EVERY payload whose live flags are all false', () => {
    fc.assert(
      fc.property(degradedPayloadsArb, (p) => {
        const a = opsAlarm(p);
        expect(a.firing).toBe(false);
        expect(a.critical).toBe(false);
        expect(a.coverageGap).toBe(false);
        expect(a.criticalAlerts).toBe(0);
        expect(a.criticalOpenIncidents).toBe(0);
        expect(a.agentsDown).toBe(0);
        expect(a.tab).toBeNull();
      }),
      RUNS,
    );
  });

  it('firing is exactly (a critical count > 0) OR a confirmed coverage gap, for any payload', () => {
    fc.assert(
      fc.property(payloadsArb, (p) => {
        const a = opsAlarm(p);
        const anyCritical = a.criticalAlerts > 0 || a.criticalOpenIncidents > 0 || a.agentsDown > 0;
        expect(a.critical).toBe(anyCritical);
        expect(a.firing).toBe(anyCritical || a.coverageGap);
        // a firing strip always has somewhere to deep-link to, and a quiet one never does
        expect(a.tab !== null).toBe(a.firing);
      }),
      RUNS,
    );
  });

  it('no nullable ratio can reach the alarm: a 0%-healthy live fleet with 0 down stays quiet', () => {
    fc.assert(
      fc.property(nullableMetricArb, nullableMetricArb, (pct, mttr) => {
        const p: AiOpsPayloads = {
          ...allMeasured(),
          fleet: makeFleet({ live: true, pct_healthy: pct, down: 0 }),
          metrics: makeMetrics({ live: true, mttr_minutes: mttr }),
        };
        expect(opsAlarm(p).firing).toBe(false);
      }),
      RUNS,
    );
  });

  it('counts only come from live sources, and open incidents exclude Resolved', () => {
    const rows = [
      makeIncident({ id: 'a', severity: 'Critical', status: 'Resolved' }),
      makeIncident({ id: 'b', severity: 'Critical', status: 'Investigating' }),
    ];
    expect(opsAlarm({ ...allMeasured(), incidents: makeIncidents({ incidents: rows }) }).criticalOpenIncidents).toBe(1);
    expect(
      opsAlarm({ ...allMeasured(), incidents: makeIncidents({ live: false, incidents: rows }) }).criticalOpenIncidents,
    ).toBe(0);
    expect(openIncidentRows(makeIncidents({ live: false, incidents: rows }))).toEqual([]);
    expect(openIncidentRows(null)).toEqual([]);
    expect(openIncidentRows(makeIncidents({ incidents: rows })).map((i) => i.id)).toEqual(['b']);
  });
});

describe('Property 4: coverageGap requires shifts_defined > 0 with nobody covering', () => {
  it('0 and null never read as a gap, whatever the roster looks like', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<number | null>(0, null),
        maybe(fc.constant(PERSON)),
        maybe(fc.constant(PERSON)),
        (shifts, primary, secondary) => {
          const p: AiOpsPayloads = {
            ...allMeasured(),
            oncall: makeOnCall({ live: true, shifts_defined: shifts, primary, secondary }),
          };
          expect(opsAlarm(p).coverageGap).toBe(false);
        },
      ),
      RUNS,
    );
  });

  it('true only when > 0 with no primary AND no secondary', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        maybe(fc.constant(PERSON)),
        maybe(fc.constant(PERSON)),
        fc.boolean(),
        (shifts, primary, secondary, live) => {
          const p: AiOpsPayloads = {
            ...allMeasured(),
            oncall: makeOnCall({ live, shifts_defined: shifts, primary, secondary }),
          };
          const expected = live && primary === null && secondary === null;
          expect(opsAlarm(p).coverageGap).toBe(expected);
        },
      ),
      RUNS,
    );
  });

  it('a confirmed gap is the one clause that fires with no critical count, and it targets oncall', () => {
    const p: AiOpsPayloads = {
      ...allMeasured(),
      fleet: makeFleet({ down: 0 }),
      alerts: makeAlerts({ critical_count: 0 }),
      incidents: makeIncidents({ incidents: [] }),
      oncall: makeOnCall({ shifts_defined: 4, primary: null, secondary: null }),
    };
    const a = opsAlarm(p);
    expect(a.coverageGap).toBe(true);
    expect(a.critical).toBe(false);
    expect(a.firing).toBe(true);
    expect(a.tab).toBe('oncall');
  });
});

describe('Property 5: measuredPredicates and the falsy-zero trap', () => {
  it('a measured 0 is measured — pct_healthy: 0 and shifts_defined: 0 are both true', () => {
    const m = measuredPredicates({
      ...allMeasured(),
      fleet: makeFleet({ live: true, pct_healthy: 0 }),
      oncall: makeOnCall({ live: true, shifts_defined: 0 }),
      sla: makeSla({ live: true, overall_compliance_pct: 0 }),
      metrics: makeMetrics({ live: true, mttr_minutes: 0, mttd_minutes: null, cfr_pct: null }),
    });
    expect(m.fleet).toBe(true);
    expect(m.oncall).toBe(true);
    expect(m.sla).toBe(true);
    expect(m.metrics).toBe(true);
  });

  it('null is NOT measured, even from a live source', () => {
    const m = measuredPredicates({
      ...allMeasured(),
      fleet: makeFleet({ live: true, pct_healthy: null }),
      oncall: makeOnCall({ live: true, shifts_defined: null }),
      sla: makeSla({ live: true, overall_compliance_pct: null }),
      metrics: makeMetrics({ live: true, mttr_minutes: null, mttd_minutes: null, cfr_pct: null }),
    });
    expect(m.fleet).toBe(false);
    expect(m.oncall).toBe(false);
    expect(m.sla).toBe(false);
    expect(m.metrics).toBe(false);
  });

  it('measured is decided by typeof, not truthiness, for every generated value', () => {
    fc.assert(
      fc.property(nullableMetricArb, nullableMetricArb, (pct, shifts) => {
        const m = measuredPredicates({
          ...allMeasured(),
          fleet: makeFleet({ live: true, pct_healthy: pct }),
          oncall: makeOnCall({ live: true, shifts_defined: shifts }),
        });
        expect(m.fleet).toBe(typeof pct === 'number');
        expect(m.oncall).toBe(typeof shifts === 'number');
      }),
      RUNS,
    );
  });

  it('alerts/incidents are counts: live alone is the measurement', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), countArb, (aLive, iLive, n) => {
        const m = measuredPredicates({
          ...allMeasured(),
          alerts: makeAlerts({ live: aLive, critical_count: n }),
          incidents: makeIncidents({ live: iLive, incidents: [] }),
        });
        expect(m.alerts).toBe(aLive);
        expect(m.incidents).toBe(iLive);
      }),
      RUNS,
    );
  });

  it('nothing is measured or reachable when a payload slot is still null', () => {
    const m = measuredPredicates(EMPTY_PAYLOADS);
    const r = reachablePredicates(EMPTY_PAYLOADS);
    for (const k of AI_OPS_SOURCE_KEYS) {
      expect(m[k]).toBe(false);
      expect(r[k]).toBe(false);
    }
  });
});

describe('Property 6: weightedAvgLatencyMs ignores stale zero-invocation rows', () => {
  const activeRowArb = fc.record({
    invocations: fc.integer({ min: 1, max: 5000 }),
    avg_latency_ms: fc.integer({ min: 0, max: 60000 }),
  }).map((o) => makeRuntime(o));

  const staleRowArb = fc.record({
    avg_latency_ms: fc.integer({ min: 0, max: 60000 }),
    errors: fc.integer({ min: 0, max: 5 }),
    sessions: fc.integer({ min: 0, max: 5 }),
  }).map((o) => makeRuntime({ ...o, invocations: 0 }));

  it('returns null when no row has invocations > 0', () => {
    fc.assert(
      fc.property(fc.array(staleRowArb, { maxLength: 30 }), (stale) => {
        expect(weightedAvgLatencyMs(stale)).toBeNull();
      }),
      RUNS,
    );
    expect(weightedAvgLatencyMs([])).toBeNull();
    expect(weightedAvgLatencyMs(undefined)).toBeNull();
  });

  it('appending ANY number of invocations: 0 rows never changes the result', () => {
    fc.assert(
      fc.property(
        fc.array(activeRowArb, { minLength: 1, maxLength: 20 }),
        fc.array(staleRowArb, { maxLength: 40 }),
        (active, stale) => {
          const base = weightedAvgLatencyMs(active);
          expect(base).not.toBeNull();
          expect(weightedAvgLatencyMs([...active, ...stale])).toBe(base);
          expect(weightedAvgLatencyMs([...stale, ...active])).toBe(base);
          // interleaved, which is what list_metrics actually returns
          const woven: AwsAgentRuntimeMetric[] = [];
          const n = Math.max(active.length, stale.length);
          for (let i = 0; i < n; i++) {
            if (i < active.length) woven.push(active[i]);
            if (i < stale.length) woven.push(stale[i]);
          }
          expect(weightedAvgLatencyMs(woven)).toBe(base);
        },
      ),
      RUNS,
    );
  });

  it('the result is bounded by the min and max latency of the rows that ran', () => {
    fc.assert(
      fc.property(fc.array(activeRowArb, { minLength: 1, maxLength: 20 }), (active) => {
        const got = weightedAvgLatencyMs(active) as number;
        const lats = active
          .map((a) => a.avg_latency_ms)
          .filter((v): v is number => typeof v === 'number');
        expect(got).toBeGreaterThanOrEqual(Math.floor(Math.min(...lats)));
        expect(got).toBeLessThanOrEqual(Math.ceil(Math.max(...lats)));
      }),
      RUNS,
    );
  });

  it('the stale-row drag the unweighted mean suffers is exactly what this avoids', () => {
    const rows = [
      makeRuntime({ runtime_name: 'hot', invocations: 900, avg_latency_ms: 3000 }),
      ...Array.from({ length: 21 }, (_, i) => makeRuntime({ runtime_name: `stale-${i}` })),
    ];
    const unweighted = (expectedSum(rows, (a) => a.avg_latency_ms) ?? 0) / rows.length;
    expect(Math.round(unweighted)).toBe(136);
    expect(weightedAvgLatencyMs(rows)).toBe(3000);
  });

  it('runtimeTotals sums every row but takes latency from the active ones only', () => {
    fc.assert(
      fc.property(
        fc.array(activeRowArb, { maxLength: 10 }),
        fc.array(staleRowArb, { maxLength: 10 }),
        (active, stale) => {
          const rows = [...active, ...stale];
          const t = runtimeTotals(rows);
          expect(t.totalCount).toBe(rows.length);
          expect(t.activeCount).toBe(active.length);
          expect(t.invocations).toBe(expectedSum(rows, (a) => a.invocations));
          expect(t.errors).toBe(expectedSum(rows, (a) => a.errors));
          expect(t.sessions).toBe(expectedSum(rows, (a) => a.sessions));
          expect(t.avgLatencyMs).toBe(weightedAvgLatencyMs(active));
        },
      ),
      RUNS,
    );
    const empty = runtimeTotals(undefined);
    expect(empty).toEqual({
      activeCount: 0,
      totalCount: 0,
      invocations: null,
      errors: null,
      sessions: null,
      avgLatencyMs: null,
      measuredRows: { invocations: 0, errors: 0, sessions: 0 },
    });
  });

  // ── The unmeasured case: the whole reason these fields became nullable ──
  //
  // `0 + null === 0` in JS, so a plain reduce reports a fleet of entirely unmeasured runtimes as a
  // confident 0 — and for `errors` that is the most reassuring wrong number this surface can emit.

  it('a total is null, never 0, when NOT ONE row carried a measured value', () => {
    const rows = [
      makeRuntime({ runtime_name: 'a', invocations: null, errors: null, sessions: null, avg_latency_ms: null }),
      makeRuntime({ runtime_name: 'b', invocations: null, errors: null, sessions: null, avg_latency_ms: null }),
    ];
    const t = runtimeTotals(rows);
    expect(t.invocations).toBeNull();
    expect(t.errors).toBeNull();
    expect(t.sessions).toBeNull();
    expect(t.avgLatencyMs).toBeNull();
    expect(t.totalCount).toBe(2);
    // A null invocation count is NOT evidence a runtime was idle.
    expect(t.activeCount).toBe(0);
    expect(t.measuredRows).toEqual({ invocations: 0, errors: 0, sessions: 0 });
  });

  it('a partial sum reports its own denominator', () => {
    const rows = [
      makeRuntime({ runtime_name: 'measured', invocations: 10, errors: 3, sessions: 1, avg_latency_ms: 100 }),
      makeRuntime({ runtime_name: 'unmeasured', invocations: null, errors: null, sessions: null, avg_latency_ms: null }),
    ];
    const t = runtimeTotals(rows);
    expect(t.invocations).toBe(10);
    expect(t.errors).toBe(3);
    expect(t.measuredRows).toEqual({ invocations: 1, errors: 1, sessions: 1 });
    expect(t.totalCount).toBe(2);
  });

  it('a measured zero is kept as 0 and never confused with null', () => {
    const t = runtimeTotals([
      makeRuntime({ runtime_name: 'quiet', invocations: 0, errors: 0, sessions: 0, avg_latency_ms: 0 }),
    ]);
    expect(t.invocations).toBe(0);
    expect(t.errors).toBe(0);
    expect(t.measuredRows.errors).toBe(1);
    // No traffic, so there is no latency denominator — but the counts were genuinely measured.
    expect(t.avgLatencyMs).toBeNull();
  });

  it('weightedAvgLatencyMs needs BOTH the weight and the value measured', () => {
    // A measured latency weighted by a null count, and a null latency weighted by a real count,
    // are different bugs with the same symptom. Neither row is usable.
    expect(weightedAvgLatencyMs([makeRuntime({ invocations: null, avg_latency_ms: 500 })])).toBeNull();
    expect(weightedAvgLatencyMs([makeRuntime({ invocations: 10, avg_latency_ms: null })])).toBeNull();
    // Mixed: only the fully-measured row contributes.
    expect(
      weightedAvgLatencyMs([
        makeRuntime({ invocations: 10, avg_latency_ms: 200 }),
        makeRuntime({ invocations: 99, avg_latency_ms: null }),
      ]),
    ).toBe(200);
  });

  it('appending unmeasured rows never changes a measured result', () => {
    fc.assert(
      fc.property(fc.array(activeRowArb, { minLength: 1, maxLength: 10 }), fc.integer({ min: 1, max: 15 }), (active, n) => {
        const base = weightedAvgLatencyMs(active);
        const padded = [
          ...active,
          ...Array.from({ length: n }, (_, i) =>
            makeRuntime({ runtime_name: `null-${i}`, invocations: null, avg_latency_ms: null }),
          ),
        ];
        expect(weightedAvgLatencyMs(padded)).toBe(base);
      }),
      RUNS,
    );
  });
});

describe('Property 7: onCallArm is total, and never says "gap" for a source that did not answer', () => {
  const ARMS: OnCallArm[] = ['covered', 'gap', 'never-configured', 'uncountable', 'not-live'];

  /** The spec, restated from OnCallResponse's own contract rather than from the code. */
  function expectedArm(live: boolean, primary: boolean, secondary: boolean, shifts: number | null): OnCallArm {
    if (!live) return 'not-live';
    if (primary) return 'covered';
    if (shifts === null) return 'uncountable';
    if (shifts === 0) return 'never-configured';
    return secondary ? 'covered' : 'gap';
  }

  it('every input combination maps to exactly one arm, and to the documented one', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
        (live, hasPrimary, hasSecondary, shifts) => {
          const p = makeOnCall({
            live,
            shifts_defined: shifts,
            primary: hasPrimary ? PERSON : null,
            secondary: hasSecondary ? PERSON : null,
          });
          const arm = onCallArm(p);
          expect(ARMS).toContain(arm);
          expect(ARMS.filter((a) => a === arm)).toHaveLength(1);
          expect(arm).toBe(expectedArm(live, hasPrimary, hasSecondary, shifts));
          // deterministic
          expect(onCallArm(p)).toBe(arm);
        },
      ),
      RUNS,
    );
  });

  it('never returns "gap" for a non-live payload', () => {
    fc.assert(
      fc.property(onCallArbFor(fc.constant(false)), (p) => {
        expect(onCallArm(p)).toBe('not-live');
        expect(onCallArm(p)).not.toBe('gap');
      }),
      RUNS,
    );
    expect(onCallArm(null)).toBe('not-live');
  });

  it('all five arms are reachable, and each is pinned to its own shape', () => {
    expect(onCallArm(makeOnCall({ primary: PERSON }))).toBe('covered');
    expect(onCallArm(makeOnCall({ primary: null, secondary: PERSON, shifts_defined: 2 }))).toBe('covered');
    expect(onCallArm(makeOnCall({ primary: null, secondary: null, shifts_defined: 2 }))).toBe('gap');
    expect(onCallArm(makeOnCall({ primary: null, secondary: null, shifts_defined: 0 }))).toBe('never-configured');
    expect(onCallArm(makeOnCall({ primary: null, secondary: null, shifts_defined: null }))).toBe('uncountable');
    expect(onCallArm(makeOnCall({ live: false }))).toBe('not-live');
  });

  it('"gap" and opsAlarm().coverageGap agree on every generated on-call payload', () => {
    fc.assert(
      fc.property(onCallArbFor(fc.boolean()), (oncall) => {
        const gapArm = onCallArm(oncall) === 'gap';
        expect(opsAlarm({ ...allMeasured(), oncall }).coverageGap).toBe(gapArm);
      }),
      RUNS,
    );
  });
});

describe('Property 8: ledgerVerdict separates answered-empty from answered-unmeasured', () => {
  /** Every non-null error shape, including the falsy ones a truthiness check would miss. */
  const errorArb = fc.oneof(
    fc.constant<unknown>(new Error('boom')),
    fc.constant<unknown>('failed'),
    fc.constant<unknown>(''),
    fc.constant<unknown>(0),
    fc.constant<unknown>(false),
    fc.constant<unknown>({ status: 500 }),
  );

  it('read-failed whenever error != null, regardless of live/measured/isCount/count', () => {
    fc.assert(
      fc.property(
        errorArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.option(countArb, { nil: null }),
        (error, live, measured, isCount, count) => {
          expect(ledgerVerdict({ loading: false, error, live, measured, isCount, count })).toBe('read-failed');
        },
      ),
      RUNS,
    );
  });

  it('a live count of 0 is answered-empty; a live ratio with no denominator is answered-unmeasured', () => {
    expect(ledgerVerdict({ loading: false, error: null, live: true, measured: true, isCount: true, count: 0 }))
      .toBe('answered-empty');
    expect(ledgerVerdict({ loading: false, error: null, live: true, measured: false, isCount: false }))
      .toBe('answered-unmeasured');
    expect(ledgerVerdict({ loading: false, error: null, live: true, measured: true, isCount: true, count: 3 }))
      .toBe('measured');
    expect(ledgerVerdict({ loading: false, error: null, live: true, measured: true, isCount: false }))
      .toBe('measured');
  });

  it('answered-empty requires isCount AND count === 0 — a null count is not empty', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.option(countArb, { nil: null }), fc.boolean(), (isCount, count, measured) => {
        const v = ledgerVerdict({ loading: false, error: null, live: true, measured, isCount, count });
        expect(v === 'answered-empty').toBe(isCount && count === 0);
      }),
      RUNS,
    );
    expect(ledgerVerdict({ loading: false, error: null, live: true, measured: true, isCount: true, count: null }))
      .toBe('measured');
  });

  it('a source that did not answer is answered-unmeasured, never answered-empty', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), fc.option(countArb, { nil: null }), (measured, isCount, count) => {
        expect(ledgerVerdict({ loading: false, error: null, live: false, measured, isCount, count }))
          .toBe('answered-unmeasured');
      }),
      RUNS,
    );
  });

  it('loading wins over every other input, including a present error', () => {
    // NOTE: this is narrower than "read-failed whenever error != null" — `loading` is
    // checked first. A row that is refetching after a failure reads 'loading', not
    // 'read-failed'. Pinned here so the precedence is a decision, not an accident.
    fc.assert(
      fc.property(errorArb, fc.boolean(), fc.boolean(), (error, live, measured) => {
        expect(ledgerVerdict({ loading: true, error, live, measured, isCount: true, count: 0 })).toBe('loading');
      }),
      RUNS,
    );
  });

  it('the verdict is always one of the five declared values, for any input combination', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(errorArb, { nil: null }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.option(countArb, { nil: null }),
        (loading, error, live, measured, isCount, count) => {
          const v = ledgerVerdict({ loading, error, live, measured, isCount, count });
          expect(['loading', 'measured', 'answered-empty', 'answered-unmeasured', 'read-failed']).toContain(v);
        },
      ),
      RUNS,
    );
  });
});
