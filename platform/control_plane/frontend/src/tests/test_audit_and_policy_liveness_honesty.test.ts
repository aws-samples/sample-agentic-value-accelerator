/**
 * Both halves of four honesty fixes on /govern/audit.
 *
 * THE RULE THESE ALL SERVE: a failed read must never be indistinguishable from a measured
 * zero, AND a measured zero must survive and render as `0`. The second is the half that
 * gets forgotten, so every describe below asserts it explicitly.
 *
 * WHAT WAS WRONG
 * --------------
 * B1  `RISK_TREND_30D` was a pure sine formula plotted as the "30-Day Event Trend" with no
 *     card badge, so it sat under the page's Live header.
 * B3  "Live" meant the HTTP call returned. `GET /govern/audit/events` serves an in-memory
 *     buffer at HTTP 200 when its DynamoDB query throws, and the frontend set
 *     `remoteLoaded = true` either way. MEASURED: three reloads of /govern/audit with
 *     identical data state produced "Live (Audit API)", then "Demo", then
 *     "Live (Audit API)" — nondeterministic liveness, decided by paint timing.
 * B4  All three failure paths behind the Cedar policy endpoint returned ZEROED metrics at
 *     HTTP 200 with no `live` field, so `/govern/audit` rendered
 *     `0 allowed / 0 denied / 0 invocations / 0 ERRORS` beside `Live (Policy API)`.
 * B6  `POST /graduation/seed` wrote hundreds of dated APPROVAL events with no marker, so
 *     they came back indistinguishable from recorded ones.
 */
import { describe, expect, it } from 'vitest';

import { auditBadgeState } from '../components/govern/auditLog';
import { bucketEventsByDay } from '../components/govern/AuditIncidents';
import {
  NOT_MEASURED_DASH,
  isPolicyMetricMeasured,
  policyMetricText,
  policyReadsCaption,
  type PolicyMetricMeasured,
  type PolicyMetricValues,
} from '../components/govern/policyMetricProvenance';
import type { GovernAuditFeed } from '../api/client';

// ─── B3 / B6: the audit badge ────────────────────────────────────────────────────

const feed = (over: Partial<GovernAuditFeed> = {}): GovernAuditFeed => ({
  events: [],
  total: 0,
  seeded: 0,
  measured: 0,
  truncated: false,
  live: true,
  source: 'dynamodb',
  note: null,
  ...over,
});

describe('B3 — the audit badge reports whether the TABLE answered, not whether the call did', () => {
  it('UNMEASURED: no payload at all is not live', () => {
    // `null`, never a zeroed object. A zeroed `GovernAuditFeed` would be indistinguishable
    // from a table that answered empty.
    expect(auditBadgeState(null)).toBe('unmeasured');
  });

  it('UNMEASURED: the in-memory buffer served at HTTP 200 is not live', () => {
    // THE DEFECT, exactly. The call succeeded, rows may even have come back, and the audit
    // table was never read. `remoteLoaded` reported Live for precisely this payload.
    const buffered = feed({ live: false, source: 'memory', total: 4, measured: 4, note: 'Audit store unreachable' });
    expect(auditBadgeState(buffered)).toBe('unmeasured');
  });

  it('UNMEASURED: an unconfigured table is not live either, and is not an empty store', () => {
    expect(auditBadgeState(feed({ live: false, source: 'not-configured' }))).toBe('unmeasured');
  });

  it('MEASURED ZERO: a table that answered EMPTY is LIVE and reports a real 0', () => {
    // THE FORGOTTEN HALF. Gating liveness on `total > 0` would send an empty-but-healthy
    // store to Demo AND put the AUDIT_EVENTS fixture back on screen — a fabricated
    // incident count with a different badge over it.
    const empty = feed({ live: true, source: 'dynamodb', total: 0, measured: 0, seeded: 0 });
    expect(auditBadgeState(empty)).toBe('live');
    expect(empty.total).toBe(0);
    expect(empty.total).not.toBeNull();
  });

  it('MEASURED: a table with recorded rows is live', () => {
    expect(auditBadgeState(feed({ total: 12, measured: 12, seeded: 0 }))).toBe('live');
  });

  it('a truncated page is still live — a floor is a measurement', () => {
    expect(auditBadgeState(feed({ total: 200, measured: 200, truncated: true }))).toBe('live');
  });
});

describe('B6 — seeded audit events are not reported as measured', () => {
  it('SEEDED: a live read carrying demo backfill rows badges as seeded, not live', () => {
    // `live && seeded === 0` is the rule. Measured AND seeded is a Demo badge.
    const mixed = feed({ live: true, total: 300, seeded: 280, measured: 20 });
    expect(auditBadgeState(mixed)).toBe('seeded');
  });

  it('a read that is ENTIRELY seeded is seeded, not live', () => {
    expect(auditBadgeState(feed({ live: true, total: 300, seeded: 300, measured: 0 }))).toBe('seeded');
  });

  it('PAIRED: a single seeded row is enough to drop the Live badge', () => {
    expect(auditBadgeState(feed({ live: true, total: 100, seeded: 1, measured: 99 }))).toBe('seeded');
    expect(auditBadgeState(feed({ live: true, total: 100, seeded: 0, measured: 100 }))).toBe('live');
  });

  it('a seeded count on an UNMEASURED read does not promote it to seeded', () => {
    // Order of checks matters: liveness is decided first, so a buffer full of seeded rows
    // is still "unmeasured" rather than the softer "seeded".
    expect(auditBadgeState(feed({ live: false, source: 'memory', seeded: 5 }))).toBe('unmeasured');
  });

  it('the three buckets partition the response', () => {
    const f = feed({ total: 300, seeded: 280, measured: 20 });
    expect(f.measured + f.seeded).toBe(f.total);
  });
});

// ─── B1: the trend chart is derived, not generated ───────────────────────────────

const ev = (ts: string, severity = 'low') => ({ ts, severity });

describe('B1 — the 30-day trend is bucketed from real events, not a sine formula', () => {
  it('WITHHOLDS the chart when there is no anchor day', () => {
    // No `latestDay` means no window. Anchoring on `new Date()` would publish 30 zeros
    // that measure nothing — the chart renders empty instead.
    expect(bucketEventsByDay([], '').dailyTrend).toEqual([]);
    expect(bucketEventsByDay([ev('2026-05-07 10:00')], '').dailyTrend).toEqual([]);
  });

  it('WITHHOLDS the chart when the anchor day is unparseable', () => {
    expect(bucketEventsByDay([ev('2026-05-07 10:00')], 'not-a-date').dailyTrend).toEqual([]);
  });

  it('MEASURED: counts events on the day they occurred', () => {
    const { dailyTrend } = bucketEventsByDay(
      [ev('2026-05-07 10:00'), ev('2026-05-07 23:15'), ev('2026-05-06 08:00')],
      '2026-05-07',
    );
    expect(dailyTrend).toHaveLength(30);
    expect(dailyTrend[29]).toEqual({ day: '05-07', events: 2, severe: 0 });
    expect(dailyTrend[28]).toEqual({ day: '05-06', events: 1, severe: 0 });
  });

  it('MEASURED ZERO: a day inside the window with no events is a real 0, not a gap', () => {
    // THE FORGOTTEN HALF. The feed was read; that day holds nothing. `?? 0` not `|| 0`.
    const { dailyTrend } = bucketEventsByDay([ev('2026-05-07 10:00')], '2026-05-07');
    expect(dailyTrend[0].events).toBe(0);
    expect(dailyTrend[0].events).not.toBeNull();
    expect(dailyTrend.every(r => typeof r.events === 'number')).toBe(true);
    // ...and every day except the one with an event is zero.
    expect(dailyTrend.filter(r => r.events > 0)).toHaveLength(1);
  });

  it('counts critical and high severity into the second series, and nothing else', () => {
    const { dailyTrend } = bucketEventsByDay(
      [
        ev('2026-05-07 01:00', 'critical'),
        ev('2026-05-07 02:00', 'high'),
        ev('2026-05-07 03:00', 'medium'),
        ev('2026-05-07 04:00', 'low'),
      ],
      '2026-05-07',
    );
    expect(dailyTrend[29]).toEqual({ day: '05-07', events: 4, severe: 2 });
  });

  it('reports how many days the feed actually covers, so the card cannot imply 30', () => {
    const { daysWithEvents } = bucketEventsByDay(
      [ev('2026-05-07 01:00'), ev('2026-05-06 01:00'), ev('2026-05-06 02:00')],
      '2026-05-07',
    );
    expect(daysWithEvents).toBe(2);
    expect(bucketEventsByDay([], '2026-05-07').daysWithEvents).toBe(0);
  });

  it('drops events outside the 30-day window rather than folding them into the edge', () => {
    const { dailyTrend } = bucketEventsByDay(
      [ev('2026-05-07 01:00'), ev('2026-01-01 01:00')],
      '2026-05-07',
    );
    expect(dailyTrend.reduce((n, r) => n + r.events, 0)).toBe(1);
  });

  it('REGRESSION: the retired sine constant is gone from mockData', async () => {
    // It was a pure formula: 72 + 6*sin(i/3), 800 + 300*sin(i/4), 20 + 8*sin(i/5).
    // Deleted rather than badged — a sine wave cannot be made honest by attribution, and
    // an exported one is an invitation to plot it again.
    const mockData = await import('../components/govern/mockData');
    expect('RISK_TREND_30D' in mockData).toBe(false);
  });
});

// ─── B4: Cedar policy metrics ────────────────────────────────────────────────────

const values = (over: Partial<PolicyMetricValues> = {}): PolicyMetricValues => ({
  deny_count: null, allow_count: null, invocations: null, errors: null, ...over,
});
const flags = (over: Partial<PolicyMetricMeasured> = {}): PolicyMetricMeasured => ({
  deny_count: false, allow_count: false, invocations: false, errors: false, ...over,
});

describe('B4 — a Cedar zero is only shown when it was measured', () => {
  it('UNMEASURED: no payload renders an em dash, not 0', () => {
    expect(policyMetricText(null, null, 'deny_count')).toBe(NOT_MEASURED_DASH);
    expect(policyMetricText(null, null, 'allow_count')).toBe(NOT_MEASURED_DASH);
  });

  it('UNMEASURED: a failed read renders an em dash for every metric', () => {
    // THE DEFECT: these four used to come back as `0` at HTTP 200 with no `live` field,
    // so a CloudWatch failure and a quiet account were the same pixels.
    const m = values();
    const f = flags();
    for (const k of ['deny_count', 'allow_count', 'invocations', 'errors'] as const) {
      expect(policyMetricText(m, f, k)).toBe(NOT_MEASURED_DASH);
      expect(isPolicyMetricMeasured(m, f, k)).toBe(false);
    }
  });

  it('MEASURED ZERO: a genuine zero survives and renders as "0"', () => {
    // THE FORGOTTEN HALF, and the exact trap: `0 || '—'` is `'—'`.
    const m = values({ deny_count: 0, allow_count: 0, invocations: 0 });
    const f = flags({ deny_count: true, allow_count: true, invocations: true });
    expect(policyMetricText(m, f, 'deny_count')).toBe('0');
    expect(policyMetricText(m, f, 'allow_count')).toBe('0');
    expect(policyMetricText(m, f, 'invocations')).toBe('0');
    expect(isPolicyMetricMeasured(m, f, 'deny_count')).toBe(true);
  });

  it('MEASURED: a non-zero count renders', () => {
    expect(policyMetricText(values({ deny_count: 3 }), flags({ deny_count: true }), 'deny_count')).toBe('3');
  });

  it('PARTIAL: one metric measured and another not are told apart in the same payload', () => {
    // Never borrow one metric's measurement for another.
    const m = values({ deny_count: 0, allow_count: 7 });
    const f = flags({ deny_count: true, allow_count: true });
    expect(policyMetricText(m, f, 'deny_count')).toBe('0');
    expect(policyMetricText(m, f, 'allow_count')).toBe('7');
    expect(policyMetricText(m, f, 'invocations')).toBe(NOT_MEASURED_DASH);
    expect(policyMetricText(m, f, 'errors')).toBe(NOT_MEASURED_DASH);
  });

  it('a value flagged measured but delivered null still renders a dash, never 0', () => {
    // Defensive: the backend should not do this, but a dash is the safe reading.
    expect(policyMetricText(values({ deny_count: null }), flags({ deny_count: true }), 'deny_count'))
      .toBe(NOT_MEASURED_DASH);
  });

  it('a measured value is NOT reported unmeasured just because it is zero', () => {
    // The inverse of the trap above, asserted separately because they fail independently.
    expect(isPolicyMetricMeasured(values({ errors: 0 }), flags({ errors: true }), 'errors')).toBe(true);
  });
});

describe('B4 — `live` travels with its measured/attempted counts, so a partial reads as a floor', () => {
  it('states the floor when some reads failed', () => {
    expect(policyReadsCaption({ attempted: 3, measured: 1, skipped: 0 })).toBe('1 of 3 reads measured');
  });

  it('discloses skipped reads separately from failed ones', () => {
    // `skipped` sits OUTSIDE `attempted`, so measured + unmeasured === attempted holds.
    expect(policyReadsCaption({ attempted: 2, measured: 2, skipped: 1 }))
      .toBe('2 of 2 reads measured · 1 skipped');
  });

  it('a fully measured read still carries its counts', () => {
    expect(policyReadsCaption({ attempted: 3, measured: 3, skipped: 0 })).toBe('3 of 3 reads measured');
  });

  it('WITHHOLDS the caption entirely when there is no payload', () => {
    // "0 of 0 reads measured" would assert a completed measurement of nothing.
    expect(policyReadsCaption(null)).toBeNull();
  });
});
