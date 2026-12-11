/**
 * Tests for `operations/incidentProvenance.ts` — D4.
 *
 * The invariant: a seeded row read out of a live table is NOT a measurement, and the badge
 * must say so. Plus the mirror invariant, which is the one that is easy to lose while fixing
 * the first: a genuinely live, genuinely empty store is still a MEASURED zero and must keep
 * its Live badge.
 */

import { describe, expect, it } from 'vitest';
import type { Incident } from '../api/client';
import {
  DEMO_SEED_MARKER,
  DEMO_SEED_TAG,
  DEMO_TITLE_PREFIX,
  displayIncidentTitle,
  incidentProvenance,
  isSeededIncident,
} from '../components/govern/operations/incidentProvenance';

function inc(o: { title?: string; tags?: string[] } = {}): Pick<Incident, 'tags' | 'title'> {
  return { title: o.title ?? 'Runtime init exceeded 30s', tags: o.tags ?? [] };
}

describe('isSeededIncident', () => {
  it('detects the demo-seed tag', () => {
    expect(isSeededIncident(inc({ tags: [DEMO_SEED_TAG] }))).toBe(true);
  });

  it('detects the per-row marker slug tag', () => {
    expect(isSeededIncident(inc({ tags: [`${DEMO_SEED_MARKER}:oncall-gap`] }))).toBe(true);
  });

  it('falls back to the title prefix when the backend forwards no tags', () => {
    // A backend older than the `tags` forwarding sends none. Falling back keeps the old
    // behaviour instead of silently declaring every seeded row genuine.
    expect(isSeededIncident({ title: `${DEMO_TITLE_PREFIX}Only 8 of 29 runtimes`, tags: [] })).toBe(true);
    expect(isSeededIncident({ title: `${DEMO_TITLE_PREFIX}x`, tags: undefined as unknown as string[] })).toBe(true);
  });

  it('does not flag a genuine incident', () => {
    expect(isSeededIncident(inc({ tags: ['sev1', 'agentcore'] }))).toBe(false);
  });

  it('does not flag a title that merely mentions demo', () => {
    expect(isSeededIncident(inc({ title: 'Demo environment is down' }))).toBe(false);
  });
});

describe('displayIncidentTitle', () => {
  it('strips the prefix from a row classified as seeded', () => {
    expect(
      displayIncidentTitle({ title: `${DEMO_TITLE_PREFIX}Only 8 of 29 runtimes`, tags: [DEMO_SEED_TAG] }),
    ).toBe('Only 8 of 29 runtimes');
  });

  it('leaves a genuine title alone', () => {
    expect(displayIncidentTitle(inc({ title: 'Latency breach' }))).toBe('Latency breach');
  });

  it('never strips a prefix it did not replace with a chip', () => {
    // A row with the prefix is classified seeded by the fallback, so it IS stripped — the
    // case that must not happen is stripping from a row that renders no Demo chip, and the
    // two decisions come from the same predicate so they cannot diverge.
    const row = { title: `${DEMO_TITLE_PREFIX}x`, tags: [] };
    expect(isSeededIncident(row)).toBe(true);
    expect(displayIncidentTitle(row)).toBe('x');
  });

  it('does not mutate the stored title', () => {
    // teardown_ai_ops_demo.py matches rows by this prefix. Display-only is load-bearing.
    const row = { title: `${DEMO_TITLE_PREFIX}x`, tags: [DEMO_SEED_TAG] };
    displayIncidentTitle(row);
    expect(row.title).toBe(`${DEMO_TITLE_PREFIX}x`);
  });
});

describe('incidentProvenance', () => {
  it('refuses a Live badge when every row is seeded, even though the store is live', () => {
    // The measured state: 6 rows from DynamoDB, live:true, all six `[DEMO]`.
    const rows = Array.from({ length: 6 }, (_, i) =>
      inc({ title: `${DEMO_TITLE_PREFIX}row ${i}`, tags: [DEMO_SEED_TAG] }),
    );
    const p = incidentProvenance(rows, true, 'dynamodb');
    expect(p.total).toBe(6);
    expect(p.seeded).toBe(6);
    expect(p.measured).toBe(0);
    expect(p.badgeLive).toBe(false);
    expect(p.detail).toContain('ALL 6');
  });

  it('keeps the Live badge for a live store with no seeded rows', () => {
    const p = incidentProvenance([inc(), inc()], true, 'dynamodb');
    expect(p.badgeLive).toBe(true);
    expect(p.seeded).toBe(0);
    expect(p.measured).toBe(2);
  });

  it('a live EMPTY store is a measured zero and keeps its Live badge', () => {
    // The half that is easy to break while fixing the other half. An empty live read is
    // honest and must not be demoted to Demo.
    const p = incidentProvenance([], true, 'dynamodb');
    expect(p.total).toBe(0);
    expect(p.badgeLive).toBe(true);
    expect(p.detail).toContain('measured zero');
  });

  it('a non-live store is never badged live, empty or not', () => {
    expect(incidentProvenance([], false, 'memory').badgeLive).toBe(false);
    expect(incidentProvenance([inc()], false, 'memory').badgeLive).toBe(false);
  });

  it('a mixed list is badged Demo, not Live', () => {
    const p = incidentProvenance(
      [inc({ tags: [DEMO_SEED_TAG] }), inc(), inc()],
      true,
      'dynamodb',
    );
    expect(p.seeded).toBe(1);
    expect(p.measured).toBe(2);
    // A Live pill over a list containing plants makes the real rows indistinguishable.
    expect(p.badgeLive).toBe(false);
  });

  it('three buckets: seeded + measured === total, always', () => {
    const cases: Pick<Incident, 'tags' | 'title'>[][] = [
      [],
      [inc()],
      [inc({ tags: [DEMO_SEED_TAG] })],
      [inc({ tags: [DEMO_SEED_TAG] }), inc(), inc({ title: `${DEMO_TITLE_PREFIX}y` })],
    ];
    for (const rows of cases) {
      for (const live of [true, false]) {
        const p = incidentProvenance(rows, live, 'dynamodb');
        expect(p.seeded + p.measured).toBe(p.total);
        expect(p.total).toBe(rows.length);
      }
    }
  });

  it('the detail never claims more than was measured', () => {
    const seeded = incidentProvenance([inc({ tags: [DEMO_SEED_TAG] })], true, 'dynamodb');
    expect(seeded.detail).toContain('not a measurement');
  });
});
