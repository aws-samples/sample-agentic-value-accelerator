/**
 * THE RECENT ACTIVITY CARD: three invented alerts under an un-gated green pulse.
 *
 * The Command Center's Recent Activity card had three defects that compounded:
 *
 *   1. `useGovernanceAggregator`'s `activityFeed` memo pushed `ANOMALY_ALERTS` —
 *      three hardcoded cost alerts, "Customer Service spend +38% in 2h" among them —
 *      UNCONDITIONALLY. Every real contributor to that feed (deployments, guardrail
 *      templates, business cases) is empty on this estate, so the feed was never empty
 *      and the invented alerts were the whole card.
 *   2. The card renders without a blocking spinner, so `liveAuditEvents === null` is the
 *      state of the FIRST PAINT, not a failure path. The fallback arm carried an
 *      UNCONDITIONAL emerald `PulseDot` and no badge of any kind — the `LiveDataBadge`
 *      was gated on the audit log having rows, the pulse was not.
 *   3. `ANOMALY_ALERTS[].time` is a relative-time STRING ("2h ago"), so
 *      `new Date(b.ts).getTime() - new Date(a.ts).getTime()` evaluated to `NaN`. A
 *      comparator returning NaN is read as "equal", which both (a) fails to sink the bad
 *      row and (b) makes the ordering intransitive, so the REAL rows around it are
 *      reordered arbitrarily too.
 *
 * A fabricated ALARM is worse than a fabricated metric: it asks someone to act. These are
 * the same three alerts whose removal from the Budgets card is documented in
 * `GovernanceCommandCenter.tsx`.
 *
 * The value assertions below are the load-bearing ones — `tsc` cannot see a pushed
 * literal or a NaN comparator.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeOnly } from './sourceText';
import { sortActivityFeed } from '../components/govern/useGovernanceAggregator';
import { activityFeedArm } from '../components/govern/governanceSourceLiveness';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const aggregatorSrc = codeOnly(readFileSync(join(GOVERN, 'useGovernanceAggregator.ts'), 'utf8'));
const commandCenterSrc = codeOnly(readFileSync(join(GOVERN, 'GovernanceCommandCenter.tsx'), 'utf8'));

describe('sortActivityFeed sinks unparseable timestamps instead of corrupting the order', () => {
  it('sorts newest-first and puts the unparseable row LAST', () => {
    const rows = [
      { id: 'older-real', ts: '2026-01-01T00:00:00Z' },
      { id: 'relative-string', ts: '2h ago' },
      { id: 'newer-real', ts: '2026-03-01T00:00:00Z' },
    ];
    // The exact order matters in both limbs: 'newer-real' must overtake 'older-real'
    // (which the NaN comparator prevented) and 'relative-string' must sink.
    expect(sortActivityFeed(rows).map(r => r.id)).toEqual([
      'newer-real',
      'older-real',
      'relative-string',
    ]);
  });

  it('is not a no-op: an all-parseable feed is still ordered newest-first', () => {
    const rows = [
      { id: 'a', ts: '2026-01-01T00:00:00Z' },
      { id: 'c', ts: '2026-05-01T00:00:00Z' },
      { id: 'b', ts: '2026-03-01T00:00:00Z' },
    ];
    expect(sortActivityFeed(rows).map(r => r.id)).toEqual(['c', 'b', 'a']);
  });

  it('keeps unparseable rows in insertion order rather than inventing one', () => {
    const rows = [
      { id: 'bad-1', ts: '2h ago' },
      { id: 'real', ts: '2026-02-02T00:00:00Z' },
      { id: 'bad-2', ts: '' },
      { id: 'bad-3', ts: 'not a date at all' },
    ];
    expect(sortActivityFeed(rows).map(r => r.id)).toEqual(['real', 'bad-1', 'bad-2', 'bad-3']);
  });
});

describe('activityFeedArm: four states, exactly one of them live', () => {
  const row = { seeded: false };

  it('a not-yet-answered audit read is PENDING, never live', () => {
    const arm = activityFeedArm(null, [row]);
    expect(arm.kind).toBe('reading');
    expect(arm.loading).toBe(true);
    expect(arm.live).toBe(false);
  });

  it('only an audit read that answered WITH rows is live', () => {
    const arm = activityFeedArm([{ id: 'e1' }], []);
    expect(arm.kind).toBe('audit-log');
    expect(arm.live).toBe(true);
    expect(arm.loading).toBe(false);
  });

  it('an audit read that answered EMPTY falls back and is NOT live', () => {
    const arm = activityFeedArm([], [row]);
    expect(arm.kind).toBe('platform-records');
    expect(arm.live).toBe(false);
    expect(arm.loading).toBe(false);
    expect(arm.source).not.toMatch(/^Audit Log$/);
  });

  it('a FAILED audit read is never live and never an empty log', () => {
    expect(activityFeedArm('error', [row]).live).toBe(false);
    expect(activityFeedArm('error', [row]).kind).toBe('platform-records');
    expect(activityFeedArm('error', []).kind).toBe('empty');
    expect(activityFeedArm('error', []).live).toBe(false);
  });

  it('nothing at all is "empty", not a padded card', () => {
    const arm = activityFeedArm([], []);
    expect(arm.kind).toBe('empty');
    expect(arm.live).toBe(false);
  });

  it('a seeded row in the fallback is reported so the card can badge it', () => {
    expect(activityFeedArm([], [{ seeded: false }, { seeded: true }]).anySeededRow).toBe(true);
    expect(activityFeedArm([], [{ seeded: false }, {}]).anySeededRow).toBe(false);
  });

  it('never reports a seeded row on the live arm, which cannot contain one', () => {
    expect(activityFeedArm([{ id: 'e1' }], [{ seeded: true }]).anySeededRow).toBe(false);
  });
});

describe('the invented cost alerts are not in the feed and the NaN comparator is gone', () => {
  it('ANOMALY_ALERTS is never iterated into activityFeed', () => {
    // The only surviving ANOMALY_ALERTS read is `.length` for `summary.costAnomalies`,
    // which `governanceSourceLiveness` declares as a named mock fallback. Iterating it
    // is what put rows on the card.
    expect(aggregatorSrc).not.toContain('ANOMALY_ALERTS.forEach');
    expect(aggregatorSrc).not.toContain('ANOMALY_ALERTS.map');
    expect(aggregatorSrc).not.toContain('ANOMALY_ALERTS.slice');
  });

  it('no raw date subtraction on `ts` survives in either file', () => {
    for (const src of [aggregatorSrc, commandCenterSrc]) {
      expect(src).not.toContain('new Date(b.ts).getTime() - new Date(a.ts).getTime()');
    }
    expect(aggregatorSrc).toContain('sortActivityFeed(items)');
  });

  it('the Recent Activity PulseDot is gated on the same condition as the badge', () => {
    // The pulse must be conditional on `activityArm.live` — the one field that is true
    // only on the audit-log arm.
    expect(commandCenterSrc).toContain('{activityArm.live && <PulseDot');
    expect(commandCenterSrc).toContain('loading={activityArm.loading}');
    expect(commandCenterSrc).toContain('live={activityArm.live}');
  });
});
