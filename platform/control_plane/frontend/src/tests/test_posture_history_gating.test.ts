/**
 * Tests for `resolveHistorySeries` in `components/govern/GovernPostureScore.tsx` — the gate
 * that decides whether the Governance Posture Score card's "30-day trend" sparkline is
 * allowed to plot anything.
 *
 * THE DEFECT UNDER TEST
 * ---------------------
 * `GET /govern/posture-score/history` used to fall back to a generator that produced points
 * from `random.uniform()` with a built-in `+0.3/day` improving slope whenever the
 * in-process history store was empty. The payload was stamped `live: false` — honest — but
 * the component threw the flag away: it mapped `entries` straight onto the chart, and the
 * card's only badge is gated on `scoreData.live`, not `history.live`. So a random walk that
 * always trended upward rendered under a green Live pill.
 *
 * The generator is gone from the backend, but this gate is the load-bearing half. Any future
 * non-live series — a degraded store, a cache miss, a seeded fixture, a reintroduced mock —
 * must land in the not-measured branch rather than on the chart. These assertions are what
 * stop that regression, so they are written against the CONTRACT (`live !== true` ⇒ empty
 * series) rather than against any particular payload shape.
 *
 * The assertions are mostly structural for the same reason the sibling control-basis tests
 * are: the bug class is "a number nobody measured rendered as a measurement", not an
 * arithmetic slip.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { resolveHistorySeries } from '../components/govern/GovernPostureScore';
import type { PostureHistoryResponse, PostureHistoryEntry, PostureGrade } from '../api/client';

const GRADES: PostureGrade[] = ['A', 'B', 'C', 'D', 'F'];

/** A history entry at `daysAgo` with the given score. */
function entry(daysAgo: number, score: number, grade: PostureGrade = 'C'): PostureHistoryEntry {
  const t = new Date(Date.UTC(2026, 9, 22, 12, 0, 0) - daysAgo * 86_400_000);
  return {
    timestamp: t.toISOString(),
    overall_score: score,
    grade,
    dimensions: {} as PostureHistoryEntry['dimensions'],
  };
}

/** A full response wrapper around a list of entries. */
function response(
  entries: PostureHistoryEntry[],
  live: boolean,
  source = 'history-store',
): PostureHistoryResponse {
  const newest = entries[0]?.overall_score ?? 0;
  const oldest = entries[entries.length - 1]?.overall_score ?? 0;
  return {
    entries,
    period_days: 30,
    current_score: newest,
    period_start_score: oldest,
    trend: 'stable',
    trend_delta: 0,
    live,
    source,
  };
}

/**
 * The shape the deleted backend generator produced: 31 daily points, oldest-first, trending
 * upward from ~65, stamped live=false. This is the exact payload that used to reach the
 * chart, so it is the exact payload the gate has to reject.
 */
function fabricatedImprovingSeries(days = 30): PostureHistoryResponse {
  const entries: PostureHistoryEntry[] = [];
  for (let i = days; i >= 0; i--) {
    // base 65 + (days - i) * 0.3, i.e. the generator's deterministic improving slope,
    // without the random noise (the slope is the part that made it a lie).
    entries.push(entry(i, 65 + (days - i) * 0.3));
  }
  return response(entries, false);
}

describe('resolveHistorySeries — the live gate', () => {
  it('plots nothing when the payload is absent', () => {
    const state = resolveHistorySeries(null);
    expect(state.measured).toBe(false);
    expect(state.series).toEqual([]);
    expect(state.label).toBe('30-day trend');
    expect(state.basis).toMatch(/not measured/i);
  });

  it('plots nothing when the payload is undefined', () => {
    expect(resolveHistorySeries(undefined).measured).toBe(false);
    expect(resolveHistorySeries(undefined).series).toEqual([]);
  });

  it('REJECTS the fabricated improving series the backend used to generate', () => {
    const state = resolveHistorySeries(fabricatedImprovingSeries());
    expect(state.measured).toBe(false);
    // The whole point: 31 plottable-looking points, and not one of them reaches the chart.
    expect(state.series).toEqual([]);
  });

  it('rejects a non-live series however many entries it carries', () => {
    fc.assert(
      fc.property(
        fc.array(fc.float({ min: 0, max: 100, noNaN: true }), { minLength: 0, maxLength: 40 }),
        scores => {
          const entries = scores.map((s, idx) => entry(scores.length - idx, s));
          const state = resolveHistorySeries(response(entries, false));
          expect(state.measured).toBe(false);
          expect(state.series).toHaveLength(0);
        },
      ),
    );
  });

  it('treats only the literal boolean true as live — no truthiness', () => {
    // A backend that grew a tri-state, or a fixture with a string, must not slip through.
    for (const notTrue of [false, 0, 1, '', 'true', null, undefined]) {
      const payload = { ...response([entry(1, 70), entry(0, 72)], true), live: notTrue };
      const state = resolveHistorySeries(payload as unknown as PostureHistoryResponse);
      expect(state.measured).toBe(notTrue === true);
      if (notTrue !== true) expect(state.series).toEqual([]);
    }
  });

  it('names the backend source in the not-measured explanation, so the reason is traceable', () => {
    const state = resolveHistorySeries(
      response([], false, 'history-store (empty: no posture calculation has been recorded)'),
    );
    expect(state.basis).toContain('history-store (empty');
    expect(state.basis).toMatch(/live=false/);
  });

  it('is not measured when live=true but no entry carries a usable timestamp', () => {
    const bad = response([{ ...entry(0, 70), timestamp: 'not-a-date' }], true);
    const state = resolveHistorySeries(bad);
    expect(state.measured).toBe(false);
    expect(state.series).toEqual([]);
    expect(state.basis).toMatch(/timestamp/i);
  });

  it('is not measured when live=true but the series is empty', () => {
    const state = resolveHistorySeries(response([], true));
    expect(state.measured).toBe(false);
    expect(state.series).toEqual([]);
  });
});

describe('resolveHistorySeries — a real recorded series', () => {
  it('plots a live series', () => {
    const state = resolveHistorySeries(response([entry(2, 60), entry(1, 65), entry(0, 70)], true));
    expect(state.measured).toBe(true);
    expect(state.series.map(p => p.score)).toEqual([60, 65, 70]);
  });

  it('sorts ascending by time, because the real store is newest-first', () => {
    // `_history.insert(0, entry)` means the backend sends newest first. The sparkline plots
    // in array order, so without this sort an improving posture draws as a declining one.
    const newestFirst = response([entry(0, 80), entry(1, 70), entry(2, 60)], true);
    const state = resolveHistorySeries(newestFirst);
    expect(state.series.map(p => p.score)).toEqual([60, 70, 80]);
  });

  it('sorts ascending from any input order', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 60 }), { minLength: 2, maxLength: 20 }),
        daysAgo => {
          const entries = daysAgo.map(d => entry(d, 50 + d));
          const state = resolveHistorySeries(response(entries, true));
          const times = state.series.map(p => Date.parse(p.timestamp));
          for (let i = 1; i < times.length; i++) {
            expect(times[i]).toBeGreaterThanOrEqual(times[i - 1]);
          }
        },
      ),
    );
  });

  it('drops only the unparseable entries and keeps the rest', () => {
    const mixed = response(
      [entry(2, 60), { ...entry(1, 65), timestamp: '' }, entry(0, 70)],
      true,
    );
    const state = resolveHistorySeries(mixed);
    expect(state.measured).toBe(true);
    expect(state.series.map(p => p.score)).toEqual([60, 70]);
  });

  it('labels the real observed span rather than asserting the requested window', () => {
    // Four hours of recorded points is not a 30-day trend, and must not be captioned as one.
    const now = Date.UTC(2026, 9, 22, 12, 0, 0);
    const entries: PostureHistoryEntry[] = [0, 2, 4].map(h => ({
      timestamp: new Date(now - h * 3_600_000).toISOString(),
      overall_score: 70,
      grade: 'C',
      dimensions: {} as PostureHistoryEntry['dimensions'],
    }));
    const state = resolveHistorySeries(response(entries, true), 30);
    expect(state.measured).toBe(true);
    expect(state.label).not.toContain('30-day');
    expect(state.label).toContain('4h');
    expect(state.basis).toContain('3 recorded posture calculations');
  });

  it('keeps the requested window in the label only while NOT plotting', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 90 }), days => {
        expect(resolveHistorySeries(null, days).label).toBe(`${days}-day trend`);
      }),
    );
  });

  it('a single recorded point is measured but cannot be a trend', () => {
    // `measured` and "enough to draw" are separate questions: the first is provenance, the
    // second is sufficiency, and the sparkline renders different copy for each.
    const state = resolveHistorySeries(response([entry(0, 70)], true));
    expect(state.measured).toBe(true);
    expect(state.series).toHaveLength(1);
    expect(state.basis).toContain('1 recorded posture calculation');
  });

  it('never invents a point: the output length never exceeds the input length', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ d: fc.integer({ min: 0, max: 60 }), s: fc.float({ min: 0, max: 100, noNaN: true }) }), { maxLength: 30 }),
        fc.boolean(),
        fc.constantFrom(...GRADES),
        (rows, live, grade) => {
          const entries = rows.map(r => entry(r.d, r.s, grade));
          const state = resolveHistorySeries(response(entries, live));
          expect(state.series.length).toBeLessThanOrEqual(entries.length);
          // And every plotted score came from the input.
          for (const p of state.series) {
            expect(rows.some(r => r.s === p.score)).toBe(true);
          }
        },
      ),
    );
  });
});
