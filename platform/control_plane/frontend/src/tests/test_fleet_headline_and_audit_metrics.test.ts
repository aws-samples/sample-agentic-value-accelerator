/**
 * Honesty invariants for the Agent Fleet Governance headline and the Audit & Incidents
 * metric rows. Four defects, all of the same family: a value that was never measured
 * rendered as a measured one.
 *
 * 1. FLEET HEADLINE PUBLISHED "0 / GRADE F" OVER A MEASURED 70.9 / C.
 *    FleetOverview passed `controlStats.percentage` — the 11-item AVA platform control
 *    checklist — into FleetPostureSection's `score`, under a badge pair reading "AWS
 *    Scoping Matrix / OWASP". On a load where the aggregator's reads degraded, the
 *    checklist read 0/11, so the hero published an F. `/govern/fleet` never called
 *    `posture-score/score` at all. `score` is now nullable and a null renders an em dash
 *    with NO grade — the one thing a letter grade must never be emitted from.
 *
 * 2. A GRADE OFF 30% OF THE MODEL, UNQUALIFIED. The posture payload grades on
 *    `measured_weight_pct` (30.0 on the reference estate, because dimensions scored from
 *    seeded input are EXCLUDED rather than averaged in). A C at 30% coverage is a
 *    different statement from a C at 100%, so the coverage caption is mandatory below 100.
 *
 * 3. AN EMPTY LIVE READ FELL BACK TO THE FIXTURE. `GET /govern/audit/events` returns `[]`
 *    with HTTP 200 on this account. auditMetrics tested `liveEvents.length > 0` and
 *    treated empty-as-absent, so the mock INCIDENT_SUMMARY ("3 open", 14/(14+3) = 82.4%
 *    resolved) rendered under a green LiveDataBadge whose own tooltip read "Metrics
 *    computed from 0 live events". A successful empty read is a MEASURED ZERO.
 *
 * 4. THE RESOLUTION RATE WAS NOT A RESOLUTION RATE. It was
 *    `resolved / (open + resolved)` where `resolved = incidents.length - open` and `open`
 *    counted events whose `action` names a flag/alert/page — so every incident event
 *    lacking those three words counted as RESOLVED. The same file documents twice that an
 *    AuditEvent carries no resolution state, and correctly nulls MTTR on that basis. It is
 *    null on both paths now, like MTTR.
 *
 * 5. `OPEN INCIDENTS 3 / Off Track` CONTRADICTED `OPEN INCIDENTS —` ON ANOTHER TAB, AT THE
 *    SAME INSTANT. `/govern/operations/operator?tab=incidents` read the incident lifecycle
 *    store, found it unreachable, and honestly rendered an em dash with "Incident store not
 *    reachable — no count taken". `/govern/audit` → Metrics substring-matched
 *    flag/alert/paged against audit-event `action` strings, published 3, and GRADED it
 *    `expected 0 / actual 3 / Off Track`. One quantity, one measured instant, two
 *    irreconcilable answers — and the fabricated one was the one carrying a verdict.
 *
 *    A fall-through must not land on a verdict, and `Off Track` is not the safe direction:
 *    an alarming false verdict is as dishonest as a false pass and costs an on-call
 *    engineer a morning. The row now reads the store (the system of record) through
 *    OpsOverview's own `status !== 'Resolved'` predicate, and withholds — `actual: null`,
 *    `rag: 'na'`, no verdict — when the store does not answer. The substring count survives
 *    only as an explicitly labelled FLOOR inside the row's `note`.
 *
 *    BOTH HALVES ARE TESTED BELOW, and the second is the one that gets forgotten: a store
 *    that ANSWERS and holds zero unresolved incidents renders a real `0`, green, On Track.
 *    Withholding a true zero is its own lie, and `total: 0` is exactly what `useIncidents`
 *    sets on the failure path, so the gate is the payload's `reachable` flag and never a
 *    count.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies cannot
 * be rendered. The derivations are exported as pure functions for exactly this reason —
 * the established pattern in this suite (see test_trust_stack_layer_exclusion.test.ts).
 *
 * Measured against the live backend on 2026-10-22: posture 70.9 / C at
 * measured_weight_pct 30.0, audit events `[]`, agentcore/agents total 38 (7 bedrock +
 * 31 agentcore runtimes), guardrails/telemetry 7 READY.
 */

import { describe, it, expect } from 'vitest';
import {
  resolveFleetHeadline,
  pillarCoverage,
  type PosturePillarKey,
} from '../components/govern/FleetPostureSection';
import {
  auditMetricRows,
  auditEvidenceFeed,
  summarizeIncidentStore,
  type IncidentStoreReading,
} from '../components/govern/metrics/auditMetrics';
import { RAG_META } from '../components/govern/metrics/metricContract';
import { INCIDENT_SUMMARY, type AuditEvent } from '../components/govern/mockData';
import type { Incident } from '../api/client';

// ─────────────────────── 1 + 2. Fleet headline ───────────────────────

describe('resolveFleetHeadline — a grade is never emitted from an absent read', () => {
  it('renders an em dash and NO grade when no posture score was read', () => {
    const h = resolveFleetHeadline(null, null);
    expect(h.measured).toBe(false);
    expect(h.score).toBeNull();
    expect(h.grade).toBe('—');
    // The specific regression: a missing score must not become an F.
    expect(h.grade).not.toBe('F');
  });

  it('still renders an em dash when the read failed but coverage happens to be known', () => {
    const h = resolveFleetHeadline(null, 100);
    expect(h.measured).toBe(false);
    expect(h.grade).toBe('—');
    expect(h.showCoverage).toBe(false);
  });

  it('reproduces the reference estate: 70.9 at 30% weight is a C, and says 30%', () => {
    const h = resolveFleetHeadline(70.9, 30.0);
    expect(h.measured).toBe(true);
    expect(h.score).toBe(70.9);
    expect(h.grade).toBe('C');
    expect(h.showCoverage).toBe(true);
    expect(h.coverageLabel).toBe('30% graded');
  });

  it('does NOT hide the caption at full coverage, it just stops being required', () => {
    const h = resolveFleetHeadline(70.9, 100);
    expect(h.grade).toBe('C');
    expect(h.showCoverage).toBe(false);
  });

  it('treats a MEASURED zero as a real zero — F is the honest grade for it', () => {
    const h = resolveFleetHeadline(0, 100);
    expect(h.measured).toBe(true);
    expect(h.grade).toBe('F');
  });

  it('bands the grade on the documented thresholds', () => {
    expect(resolveFleetHeadline(90, 100).grade).toBe('A');
    expect(resolveFleetHeadline(89.9, 100).grade).toBe('B');
    expect(resolveFleetHeadline(80, 100).grade).toBe('B');
    expect(resolveFleetHeadline(70, 100).grade).toBe('C');
    expect(resolveFleetHeadline(60, 100).grade).toBe('D');
    expect(resolveFleetHeadline(59.9, 100).grade).toBe('F');
  });

  it('never claims coverage it was not given', () => {
    expect(resolveFleetHeadline(70.9, null).coverageLabel).toBeNull();
    expect(resolveFleetHeadline(70.9, null).showCoverage).toBe(false);
  });
});

describe('pillarCoverage — an undeclared pillar is excluded, not zeroed', () => {
  it('counts only pillars with a live or illustrative signal behind them', () => {
    // The reference state: the resource-tag scan was not live, so registry/access have
    // nothing behind them and `security` is the only live pillar.
    const live: PosturePillarKey[] = ['security'];
    const illustrative: PosturePillarKey[] = ['visualization', 'interoperability'];
    const c = pillarCoverage(live, illustrative);
    expect(c.total).toBe(5);
    expect(c.measured).toBe(3);
    expect(c.unmeasured.sort()).toEqual(['access', 'registry']);
  });

  it('reports full coverage when the tag scan IS live', () => {
    const c = pillarCoverage(
      ['registry', 'access', 'security'],
      ['visualization', 'interoperability'],
    );
    expect(c.measured).toBe(5);
    expect(c.unmeasured).toEqual([]);
  });

  it('reports zero measured when nothing is declared — never 5', () => {
    const c = pillarCoverage([], []);
    expect(c.measured).toBe(0);
    expect(c.unmeasured).toHaveLength(5);
  });
});

// ─────────────────────── 3 + 4. Audit metric rows ───────────────────────

function row(rows: ReturnType<typeof auditMetricRows>, id: string) {
  const r = rows.find(x => x.id === id);
  if (!r) throw new Error(`missing row ${id}`);
  return r;
}

const INCIDENT_EVENT: AuditEvent = {
  id: 'evt-1',
  ts: '2026-10-22T10:00:00Z',
  category: 'incident',
  severity: 'high',
  actor: 'tester',
  summary: 'Latency breach on agent-7',
  action: 'noted in the weekly review',
} as AuditEvent;

const FLAGGED_EVENT: AuditEvent = {
  ...INCIDENT_EVENT,
  id: 'evt-2',
  action: 'paged the on-call',
} as AuditEvent;

/** Three events, all three matching the heuristic — the shape that published a graded 3. */
const THREE_MATCHING_EVENTS: AuditEvent[] = [
  FLAGGED_EVENT,
  { ...FLAGGED_EVENT, id: 'evt-3', action: 'flagged for review' } as AuditEvent,
  { ...FLAGGED_EVENT, id: 'evt-4', action: 'alerted the owner' } as AuditEvent,
];

// ── Incident lifecycle store fixtures (defect 5) ──────────────────────────────
// Only the two fields the predicate and the severity split read, which is what
// `IncidentStoreReading.rows` asks for. A full `Incident` is 20 fields of noise here.
type StoreRow = Pick<Incident, 'status' | 'severity'>;

const OPEN_CRITICAL: StoreRow = { status: 'Investigating', severity: 'Critical' };
const OPEN_HIGH: StoreRow = { status: 'Identified', severity: 'High' };
const OPEN_MEDIUM: StoreRow = { status: 'Monitoring', severity: 'Medium' };
const RESOLVED_CRITICAL: StoreRow = { status: 'Resolved', severity: 'Critical' };

/**
 * The FAILURE shape, copied from `useIncidents`'s catch block: it sets `incidents: []`,
 * `total: 0` and `isLive: false`. So the unreachable read arrives carrying real zeros, and
 * anything that gated on a count rather than on `reachable` would publish one.
 */
const UNREACHABLE: IncidentStoreReading = { rows: [], reachable: false, total: 0 };

/** A store that answered. `total` defaults to the page size, i.e. not paginated. */
const reachable = (rows: StoreRow[], total?: number): IncidentStoreReading => ({
  rows,
  reachable: true,
  total: total ?? rows.length,
});

describe('auditMetricRows — an empty live read is a measured zero, never the fixture', () => {
  // The open-incident assertions that used to live here asserted the DEFECT: that an
  // audit-event read produced the graded `actual` for `audit.open-incidents` (0 for an empty
  // read, 1 for a 'paged' action, `INCIDENT_SUMMARY.open` for no read at all). That row no
  // longer derives from this feed at all — see the four describes below. What remains here
  // is the evidence feed, where empty-vs-absent still decides between a measured empty trail
  // and seeded rows in an examiner-facing log.
  it('returns an empty evidence feed for an empty live read, not the seed', () => {
    expect(auditEvidenceFeed(6, [])).toEqual([]);
    expect(auditEvidenceFeed(6, undefined).length).toBeGreaterThan(0);
  });
});

// ─────────── 5a. The unmeasured half: no number, and above all NO verdict ───────────

describe('audit.open-incidents — an unreachable store yields no number and no verdict', () => {
  it('withholds the count when the incident store did not answer', () => {
    const r = row(auditMetricRows([], UNREACHABLE), 'audit.open-incidents');
    expect(r.actual).toBeNull();
    expect(r.variance).toBeNull();
    expect(r.variancePct).toBeNull();
  });

  it('grades NEITHER Off Track NOR On Track when the store did not answer', () => {
    const r = row(auditMetricRows([], UNREACHABLE), 'audit.open-incidents');
    expect(r.rag).toBe('na');
    expect(RAG_META[r.rag].label).toBe('No Data');
    // The verdict that shipped, and its reassuring twin. A fall-through gets neither.
    expect(RAG_META[r.rag].label).not.toBe('Off Track');
    expect(RAG_META[r.rag].label).not.toBe('On Track');
  });

  it('withholds the count when no store read is passed at all', () => {
    expect(row(auditMetricRows([], undefined), 'audit.open-incidents').actual).toBeNull();
    expect(row(auditMetricRows(undefined, undefined), 'audit.open-incidents').actual).toBeNull();
  });

  it('never substitutes the seeded INCIDENT_SUMMARY count on the cold path', () => {
    const r = row(auditMetricRows(undefined, undefined), 'audit.open-incidents');
    expect(r.actual).toBeNull();
    // INCIDENT_SUMMARY.open is 3 — the same 3 the heuristic produced, from the other path.
    expect(r.actual).not.toBe(INCIDENT_SUMMARY.open);
    expect(r.rag).toBe('na');
  });

  it('does not leak the failure path\'s own total:0 through as a measured zero', () => {
    const r = row(auditMetricRows([], UNREACHABLE), 'audit.open-incidents');
    expect(r.actual).not.toBe(0);
    expect(r.actual).toBeNull();
  });

  it('names the lifecycle store as the system of record, and says no count was taken', () => {
    const r = row(auditMetricRows([], UNREACHABLE), 'audit.open-incidents');
    expect(r.source).toMatch(/did not answer/);
    expect(r.note).toMatch(/NOT MEASURED/);
    expect(r.note).toMatch(/system of record/i);
    expect(r.note).toMatch(/govern\/operations\/incidents/);
  });
});

// ─────── 5b. The MEASURED-ZERO half — the one that gets forgotten ───────

describe('audit.open-incidents — a measured zero survives and renders as a real 0', () => {
  it('reports a real 0, not an em dash, when the store answers and holds nothing', () => {
    const r = row(auditMetricRows([], reachable([])), 'audit.open-incidents');
    expect(r.actual).toBe(0);
    expect(r.actual).not.toBeNull();
  });

  it('grades the measured zero On Track — green is the correct verdict here', () => {
    const r = row(auditMetricRows([], reachable([])), 'audit.open-incidents');
    expect(r.rag).toBe('green');
    expect(RAG_META[r.rag].label).toBe('On Track');
  });

  it('treats a store holding only Resolved rows as a measured zero', () => {
    const r = row(
      auditMetricRows([], reachable([RESOLVED_CRITICAL, RESOLVED_CRITICAL])),
      'audit.open-incidents',
    );
    expect(r.actual).toBe(0);
    expect(r.rag).toBe('green');
  });

  it('says in the note that the zero is a measurement and not a missing read', () => {
    const r = row(auditMetricRows([], reachable([])), 'audit.open-incidents');
    expect(r.note).toMatch(/measurement, not a missing read/i);
  });

  it('keeps the measured zero even when the audit heuristic would have claimed otherwise', () => {
    // The contradiction, inverted: the heuristic sees 'paged' and would say 1; the store
    // answered and holds nothing. The system of record wins and the 0 is real.
    const r = row(auditMetricRows([FLAGGED_EVENT], reachable([])), 'audit.open-incidents');
    expect(r.actual).toBe(0);
    expect(r.rag).toBe('green');
  });
});

// ─────── 5c. The measured-nonzero half, on OpsOverview's own predicate ───────

describe('audit.open-incidents — the measured count uses OpsOverview\'s predicate', () => {
  it('counts rows whose status is not Resolved and excludes the resolved ones', () => {
    const r = row(
      auditMetricRows([], reachable([OPEN_CRITICAL, OPEN_HIGH, OPEN_MEDIUM, RESOLVED_CRITICAL])),
      'audit.open-incidents',
    );
    expect(r.actual).toBe(3);
  });

  it('reproduces the 6-vs-5 population: every status is 6, status !== Resolved is 5', () => {
    // The shape measured during the D3 fix: 6 rows as {open:2, resolved:1, monitoring:1,
    // investigating:1, identified:1}. Counting the response `total` gave 6; the predicate
    // gives 5, and 5 is what the Incidents tab shows.
    const sixRows: StoreRow[] = [
      { status: 'New', severity: 'High' },
      { status: 'New', severity: 'Low' },
      { status: 'Resolved', severity: 'High' },
      { status: 'Monitoring', severity: 'Medium' },
      { status: 'Investigating', severity: 'Medium' },
      { status: 'Identified', severity: 'Low' },
    ];
    const r = row(auditMetricRows([], reachable(sixRows)), 'audit.open-incidents');
    expect(r.actual).toBe(5);
    expect(r.actual).not.toBe(6);
  });

  it('bands red when a Critical is open and amber when none is', () => {
    expect(row(auditMetricRows([], reachable([OPEN_CRITICAL])), 'audit.open-incidents').rag)
      .toBe('red');
    expect(row(auditMetricRows([], reachable([OPEN_HIGH])), 'audit.open-incidents').rag)
      .toBe('amber');
  });

  it('bands on OPEN severities only — a closed critical must not paint the row red', () => {
    const r = row(
      auditMetricRows([], reachable([OPEN_HIGH, RESOLVED_CRITICAL])),
      'audit.open-incidents',
    );
    expect(r.actual).toBe(1);
    expect(r.rag).toBe('amber');
  });

  it('discloses a paginated count as a FLOOR rather than under-reporting silently', () => {
    const r = row(
      auditMetricRows([], reachable([OPEN_HIGH, OPEN_MEDIUM], 50)),
      'audit.open-incidents',
    );
    expect(r.actual).toBe(2);
    expect(r.note).toMatch(/FLOOR, not a complete count/);
  });

  it('does not claim a floor when the page holds the whole store', () => {
    const r = row(auditMetricRows([], reachable([OPEN_HIGH])), 'audit.open-incidents');
    expect(r.note).not.toMatch(/FLOOR, not a complete count/);
  });

  it('names the lifecycle endpoint in the source string on the measured path', () => {
    expect(row(auditMetricRows([], reachable([])), 'audit.open-incidents').source)
      .toMatch(/govern\/operations\/incidents/);
    // ...and no longer credits the audit-event endpoint for this number.
    expect(row(auditMetricRows([], reachable([])), 'audit.open-incidents').source)
      .not.toMatch(/audit\/events/);
  });
});

// ─────── 5d. Regression guard: the heuristic can never be the graded value ───────

describe('audit.open-incidents — the flag/alert/paged heuristic cannot be the graded actual', () => {
  it('does not grade a count derived from audit-event action strings', () => {
    // All three events match the heuristic, and nothing else is available. The heuristic
    // still does not get to promote itself into `actual` by being the only thing there.
    const r = row(auditMetricRows(THREE_MATCHING_EVENTS), 'audit.open-incidents');
    expect(r.actual).toBeNull();
    expect(r.rag).toBe('na');
  });

  it('reproduces the exact defect: three paged events + unreachable store is not 3/Off Track', () => {
    const r = row(auditMetricRows(THREE_MATCHING_EVENTS, UNREACHABLE), 'audit.open-incidents');
    expect(r.actual).not.toBe(3);
    expect(r.actual).toBeNull();
    expect(RAG_META[r.rag].label).not.toBe('Off Track');
    // And the honest surface's reading is now this surface's reading too.
    expect(RAG_META[r.rag].label).toBe('No Data');
  });

  it('quotes the heuristic only as an explicitly labelled FLOOR inside the note', () => {
    const r = row(auditMetricRows([INCIDENT_EVENT, FLAGGED_EVENT], UNREACHABLE), 'audit.open-incidents');
    expect(r.note).toMatch(/1 of the audit events read/);
    expect(r.note).toMatch(/FLOOR implied by the evidence feed/);
    expect(r.note).toMatch(/not the graded value/);
  });

  it('does not assert a floor of 0 for an audit feed nobody opened', () => {
    const r = row(auditMetricRows(undefined, UNREACHABLE), 'audit.open-incidents');
    expect(r.note).not.toMatch(/audit events read/);
  });

  it('lets the store overrule the heuristic in BOTH directions', () => {
    // Heuristic 1 / store 0 → 0. Heuristic 0 / store 2 → 2. Neither direction defers.
    expect(row(auditMetricRows([FLAGGED_EVENT], reachable([])), 'audit.open-incidents').actual)
      .toBe(0);
    expect(
      row(
        auditMetricRows([INCIDENT_EVENT], reachable([OPEN_HIGH, OPEN_MEDIUM])),
        'audit.open-incidents',
      ).actual,
    ).toBe(2);
  });
});

// ─────── summarizeIncidentStore: three buckets, nulls instead of zeros ───────

describe('summarizeIncidentStore — nulls for an unmeasured read, three buckets for a measured one', () => {
  it('returns null counts, never zeros, for an unreachable read', () => {
    const s = summarizeIncidentStore(UNREACHABLE);
    expect(s.measured).toBe(false);
    expect(s.open).toBeNull();
    expect(s.criticalOpen).toBeNull();
    expect(s.highOpen).toBeNull();
    expect(s.resolvedInWindow).toBeNull();
    expect(s.fetched).toBeNull();
    expect(s.total).toBeNull();
    expect(s.isFloor).toBe(false);
  });

  it('returns null counts for no read at all', () => {
    const s = summarizeIncidentStore(undefined);
    expect(s.measured).toBe(false);
    expect(s.open).toBeNull();
  });

  it('keeps the three buckets: open + resolved === fetched, and fetched vs total', () => {
    const s = summarizeIncidentStore(reachable([OPEN_CRITICAL, OPEN_HIGH, RESOLVED_CRITICAL], 50));
    expect(s.open).toBe(2);
    expect(s.resolvedInWindow).toBe(1);
    expect((s.open ?? 0) + (s.resolvedInWindow ?? 0)).toBe(s.fetched);
    expect(s.fetched).toBe(3);
    expect(s.total).toBe(50);
    expect(s.isFloor).toBe(true);
  });

  it('reports a reachable empty read as a measured 0', () => {
    const s = summarizeIncidentStore(reachable([]));
    expect(s.measured).toBe(true);
    expect(s.open).toBe(0);
    expect(s.resolvedInWindow).toBe(0);
    expect(s.isFloor).toBe(false);
  });

  it('does not call a complete page a floor, with an absent, null or equal total', () => {
    expect(summarizeIncidentStore({ rows: [OPEN_HIGH], reachable: true }).isFloor).toBe(false);
    expect(summarizeIncidentStore({ rows: [OPEN_HIGH], reachable: true, total: null }).isFloor)
      .toBe(false);
    expect(summarizeIncidentStore({ rows: [OPEN_HIGH], reachable: true, total: 1 }).isFloor)
      .toBe(false);
  });

  it('splits severity over the OPEN rows only', () => {
    const s = summarizeIncidentStore(reachable([OPEN_CRITICAL, OPEN_HIGH, RESOLVED_CRITICAL]));
    expect(s.criticalOpen).toBe(1);
    expect(s.highOpen).toBe(1);
  });
});

describe('auditMetricRows — MTTR and the resolution rate are both unmeasurable here', () => {
  it('nulls MTTR on both paths', () => {
    expect(row(auditMetricRows([]), 'audit.mttr').actual).toBeNull();
    expect(row(auditMetricRows(undefined), 'audit.mttr').actual).toBeNull();
    expect(row(auditMetricRows([INCIDENT_EVENT]), 'audit.mttr').actual).toBeNull();
  });

  it('nulls the resolution rate on both paths, exactly like MTTR', () => {
    for (const events of [undefined, [], [INCIDENT_EVENT], [INCIDENT_EVENT, FLAGGED_EVENT]]) {
      const r = row(auditMetricRows(events as AuditEvent[] | undefined), 'audit.resolution-rate');
      expect(r.actual).toBeNull();
      // 0 was the old empty-denominator answer and 0.824 was the old mock answer. Neither
      // may ever come back.
      expect(r.actual).not.toBe(0);
      expect(r.actual).not.toBeCloseTo(0.824, 3);
    }
  });

  it('renders the unmeasured rate as rag "na" so no colour judges it', () => {
    const r = row(auditMetricRows([]), 'audit.resolution-rate');
    expect(r.rag).toBe('na');
    expect(r.variance).toBeNull();
    expect(r.variancePct).toBeNull();
  });

  it('drops the unsupported "(7d)" window claim from the label', () => {
    expect(row(auditMetricRows([]), 'audit.resolution-rate').label).not.toMatch(/7d/);
  });

  it('explains what would make the rate measurable', () => {
    expect(row(auditMetricRows([]), 'audit.resolution-rate').note)
      .toMatch(/operations\/incidents/);
  });

  it('keeps every row visible — an unmeasured metric is shown, not dropped', () => {
    const ids = auditMetricRows([]).map(r => r.id);
    expect(ids).toEqual(['audit.mttr', 'audit.open-incidents', 'audit.resolution-rate']);
  });
});
