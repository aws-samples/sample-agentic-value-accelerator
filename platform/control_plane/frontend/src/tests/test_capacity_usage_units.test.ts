/**
 * GATES for `capacityUsageDerive.ts` — the client half of the quota unit-mismatch fix.
 *
 * ── WHAT THE BACKEND CHANGED, AND WHY THE CLIENT HAD TO CHANGE TOO ────────────────────
 *
 * `/api/v1/govern/capacity/quotas` reported `L-B83CA9E3` ("ListAgents requests per
 * second", limit 10/s) as `usage: 118, usage_pct: 1180%, status: "critical"` — 118
 * `AWS/Usage` `CallCount` calls summed over an HOUR, divided by a PER-SECOND limit. Those
 * rate quotas are now `status: "not_assessed"` with `usage_pct: null`.
 *
 * Fixing the backend alone would not have changed the screen. Both capacity components
 * RE-DERIVE the percentage client-side from `usage` and `value`, so the 1180% was computed
 * twice independently.
 *
 * ── THE TRAP THESE GATES EXIST FOR ────────────────────────────────────────────────────
 *
 * Every natural way of handling the new null lands on the REASSURING side, silently, with
 * no NaN and no exception:
 *
 *     Math.round((null / 1000) * 100)  === 0        // `null` coerces to 0, not NaN
 *     null < 70                        === true
 *     null >= 90                       === false
 *     (null ?? 0) >= 80                === false
 *     [null, 1].sort((a,b) => b - a)                // null ranks as 0
 *
 * So an unmeasured quota would render "0% used", sort as the healthiest row on the page,
 * and pass every threshold check. In us-east-1 that is 88 of 92 monitored quotas.
 *
 * Each test below puts values on BOTH sides of the branch under test, and the
 * measured-zero cases are the load-bearing ones: a fixture of only non-zero percentages
 * cannot tell a correct implementation from one that coalesces null to 0.
 *
 * vitest in this package runs without jsdom, which is why the logic is a pure module
 * rather than inline in the TSX.
 */

import { describe, expect, it } from 'vitest';
import {
  USAGE_NOT_MEASURED,
  assessedSplit,
  compareByUsagePct,
  effectiveUsagePercent,
  formatUsagePercent,
  formatUsageValue,
  isAtOrAbove,
  notAssessedTitle,
  usagePercent,
  usageStatus,
} from '../components/govern/operations/capacityUsageDerive';

describe('usagePercent', () => {
  it('computes a real percentage when both halves are measured', () => {
    // The live passing row: IAM Roles per account, 344 of 1000.
    expect(usagePercent(344, 1000)).toBe(34);
    expect(usagePercent(9, 10)).toBe(90);
  });

  it('returns null for an unmeasured usage rather than the 0 that JS coercion gives', () => {
    expect(usagePercent(null, 1000)).toBeNull();
    // The arithmetic this guards against, spelled out so the gate documents the trap:
    // without the `=== null` check the expression below is what would be returned.
    expect(Math.round((((null as unknown as number) / 1000) * 100))).toBe(0);
  });

  it('returns null for a limit of 0 rather than NaN', () => {
    // 5 of the 92 monitored quotas in us-east-1 publish a limit of 0.
    expect(usagePercent(0, 0)).toBeNull();
    expect(usagePercent(5, 0)).toBeNull();
    expect(Number.isNaN(0 / 0)).toBe(true);
  });

  it('keeps a MEASURED zero as 0, which is the opposite arm', () => {
    // A CloudWatch datapoint that exists and reads 0 is an observation of an idle quota.
    // `0` is falsy, so any truthiness-based null check would wrongly discard this.
    expect(usagePercent(0, 1000)).toBe(0);
    expect(usagePercent(0, 1000)).not.toBeNull();
  });
});

describe('effectiveUsagePercent — the defect that only driving the UI exposed', () => {
  /**
   * Fixing the backend alone did NOT fix the screen, and this is the gate for that.
   *
   * With `usage` corrected from the hour-long 118 to the peak-60s 6, the component's own
   * `usage / limit` produced "OK — 60% used" for "ListAgents requests per second"
   * (limit 10/s). Measured in the running app: 6 OK chips against a backend reporting 4
   * assessed rows, the two extra being exactly the rate quotas. The red had gone and been
   * replaced by a green number that is equally meaningless.
   *
   * Comparability depends on the metric's recommended statistic and the quota's declared
   * period. Neither reaches the client, so the client cannot re-decide it.
   */
  it('honours an explicit null verdict instead of recomputing from current/limit', () => {
    const rateQuota = { usagePct: null, current: 6, limit: 10 };
    expect(effectiveUsagePercent(rateQuota)).toBeNull();
    // The number it must NOT produce. This is the whole point of the function.
    expect(usagePercent(rateQuota.current, rateQuota.limit)).toBe(60);
    expect(usageStatus(effectiveUsagePercent(rateQuota))).toBe('not_assessed');
    expect(usageStatus(usagePercent(rateQuota.current, rateQuota.limit))).toBe('ok');
  });

  it('uses the server percentage when it has one, even if it differs from the division', () => {
    // The server normalises a per-minute rate quota against its own period, which can
    // legitimately disagree with a naive current/limit on the figures the client sees.
    expect(effectiveUsagePercent({ usagePct: 90, current: 540, limit: 600 })).toBe(90);
    expect(effectiveUsagePercent({ usagePct: 34.4, current: 344, limit: 1000 })).toBe(34.4);
  });

  it('derives for a row with NO server verdict — the seeded demo rows', () => {
    // `undefined` is a third state and must not behave like `null`. These rows are plain
    // (current, limit) pairs with no AWS metric semantics, so deriving is correct.
    expect(effectiveUsagePercent({ current: 450, limit: 1000 })).toBe(45);
    expect(effectiveUsagePercent({ usagePct: undefined, current: 450, limit: 1000 })).toBe(45);
  });

  it('keeps a server-reported measured zero as 0', () => {
    expect(effectiveUsagePercent({ usagePct: 0, current: 0, limit: 1000 })).toBe(0);
    expect(usageStatus(effectiveUsagePercent({ usagePct: 0, current: 0, limit: 1000 }))).toBe('ok');
  });
});

describe('usageStatus', () => {
  it('maps null to not_assessed — neither ok nor critical', () => {
    expect(usageStatus(null)).toBe('not_assessed');
    expect(usageStatus(null)).not.toBe('ok');
    expect(usageStatus(null)).not.toBe('critical');
  });

  it('crosses every band boundary exactly', () => {
    expect(usageStatus(0)).toBe('ok');
    expect(usageStatus(69)).toBe('ok');
    expect(usageStatus(70)).toBe('attention');
    expect(usageStatus(79)).toBe('attention');
    expect(usageStatus(80)).toBe('warning');
    expect(usageStatus(89)).toBe('warning');
    expect(usageStatus(90)).toBe('critical');
    expect(usageStatus(1180)).toBe('critical');
  });

  it('a measured 0 is ok, not not_assessed', () => {
    expect(usageStatus(0)).toBe('ok');
  });
});

describe('formatting', () => {
  it('renders an em dash for an unmeasured figure and 0 for a measured one', () => {
    expect(formatUsageValue(null)).toBe(USAGE_NOT_MEASURED);
    expect(formatUsageValue(0)).toBe('0');
    expect(formatUsagePercent(null)).toBe(USAGE_NOT_MEASURED);
    expect(formatUsagePercent(0)).toBe('0%');
  });

  it('never renders a bare dash with a percent sign appended', () => {
    // `${pct ?? '—'}%` produced a literal "—%", which reads as a formatting bug rather
    // than as a quota with no comparable measurement.
    expect(formatUsagePercent(null)).not.toContain('%');
  });
});

describe('isAtOrAbove', () => {
  it('excludes an unassessed quota from a threshold in both directions', () => {
    expect(isAtOrAbove(null, 80)).toBe(false);
    expect(isAtOrAbove(null, 0)).toBe(false);
    // The point: it is false because the row was EXCLUDED, not because a coercion placed
    // it below the line. A threshold of 0 would include a measured zero.
    expect(isAtOrAbove(0, 0)).toBe(true);
  });

  it('includes a genuine breach', () => {
    expect(isAtOrAbove(90, 90)).toBe(true);
    expect(isAtOrAbove(89.9, 90)).toBe(false);
  });
});

describe('assessedSplit', () => {
  it('partitions: assessed + notAssessed === total', () => {
    // Mirrors the live shape measured in us-east-1: 4 assessed of 92.
    const rows = [
      { usage_pct: 34.4 },
      { usage_pct: 9.5 },
      { usage_pct: 0.2 },
      // A MEASURED zero is ASSESSED. This row is what separates a correct implementation
      // from one that filters on truthiness.
      { usage_pct: 0 },
      { usage_pct: null },
      { usage_pct: null },
    ];
    const split = assessedSplit(rows);
    expect(split.assessed).toBe(4);
    expect(split.notAssessed).toBe(2);
    expect(split.total).toBe(6);
    expect(split.assessed + split.notAssessed).toBe(split.total);
  });

  it('reports zero assessed rather than a healthy all-clear when nothing is comparable', () => {
    const split = assessedSplit([{ usage_pct: null }, { usage_pct: null }]);
    expect(split.assessed).toBe(0);
    expect(split.notAssessed).toBe(2);
  });

  it('closes on an empty list without dividing by zero anywhere', () => {
    expect(assessedSplit([])).toEqual({ assessed: 0, notAssessed: 0, total: 0 });
  });
});

describe('compareByUsagePct', () => {
  it('puts unassessed rows last, behind even a measured 0%', () => {
    // THE MEASURED ZERO IS WHAT MAKES THIS GATE ABLE TO FAIL. With only non-zero
    // percentages in the fixture, a mutant comparator of `(b.usage_pct ?? 0) -
    // (a.usage_pct ?? 0)` produces the identical order and the test passes against it.
    const rows = [
      { usage_pct: null, quota_name: 'ListAgents requests per second' },
      { usage_pct: null, quota_name: 'Agents' },
      { usage_pct: 0, quota_name: 'Idle but measured' },
      { usage_pct: 90, quota_name: 'Users per account' },
    ];
    const sorted = [...rows].sort(compareByUsagePct).map((r) => r.quota_name);
    expect(sorted).toEqual([
      'Users per account',
      'Idle but measured',
      // Unassessed, alphabetical among themselves.
      'Agents',
      'ListAgents requests per second',
    ]);
  });

  it('orders assessed rows worst-first', () => {
    const rows = [
      { usage_pct: 10, quota_name: 'a' },
      { usage_pct: 95, quota_name: 'b' },
      { usage_pct: 50, quota_name: 'c' },
    ];
    expect([...rows].sort(compareByUsagePct).map((r) => r.usage_pct)).toEqual([95, 50, 10]);
  });
});

describe('notAssessedTitle', () => {
  it('prefers the backend reason, which knows which of the four causes applies', () => {
    const reason =
      "AWS recommends the Sum statistic for this quota, which accumulates over whatever " +
      'CloudWatch period is requested, and the quota declares a period of 1s.';
    expect(notAssessedTitle({ not_assessed_reason: reason })).toBe(reason);
  });

  it('falls back without naming a cause it has not established', () => {
    const fallback = notAssessedTitle({ not_assessed_reason: null });
    expect(fallback).toContain('could not be compared to its limit');
    // The old hardcoded tooltip asserted ONE cause for all of them, and it was the wrong
    // one for most: 86 of the 88 unassessed rows do publish a limit.
    expect(fallback).not.toContain('no limit');
  });
});

describe('a 60s peak above a per-second ceiling must not saturate a derived metric', () => {
  /**
   * The second false red, found the same way as the first — by driving the app.
   *
   * After `usage` was corrected from the hour-long 118 to the peak-60s figure, the
   * "Projected Runway" tile rendered a RED "0d". `daysUntilHit` returns 0 whenever
   * `current >= limit`, and for "ListAgents requests per second" the 60s peak was 16
   * against a per-second limit of 10 — so the minimum runway across all quotas was 0.
   *
   * The lesson is the general one: ANY metric derived by comparing `current` to `limit`
   * inherits the unit mismatch, not just the percentage. The guard is the same in every
   * case — exclude rows with no comparable percentage — so this gate pins the predicate
   * rather than each consumer.
   */
  const RATE_ROW = { usagePct: null, current: 16, limit: 10, quota_name: 'ListAgents' };
  const GAUGE_ROW = { usagePct: 34.4, current: 344, limit: 1000, quota_name: 'Roles' };

  it('the rate row is excluded by the comparability predicate every consumer uses', () => {
    const rows = [RATE_ROW, GAUGE_ROW];
    const comparable = rows.filter((q) => effectiveUsagePercent(q) !== null);
    expect(comparable).toEqual([GAUGE_ROW]);
  });

  it('and WITHOUT that predicate it reads as already saturated', () => {
    // The arithmetic that produced the red 0d, spelled out so the gate documents it.
    expect(RATE_ROW.current >= RATE_ROW.limit).toBe(true);
    // Which is exactly the condition `daysUntilHit` turns into a zero-day runway.
    expect(GAUGE_ROW.current >= GAUGE_ROW.limit).toBe(false);
  });

  it('is not at risk either, despite 16 being 160% of 10', () => {
    expect(isAtOrAbove(effectiveUsagePercent(RATE_ROW), 80)).toBe(false);
    expect(usagePercent(RATE_ROW.current, RATE_ROW.limit)).toBe(160);
  });
});

describe('the defect, reconstructed from the real payload', () => {
  /**
   * The exact rows `/api/v1/govern/capacity/quotas` returned before the fix, so the gate
   * is anchored to measured data rather than to invented numbers.
   */
  const BEFORE_FIX = [
    { quota_name: 'ListAgents requests per second', usage: 118, value: 10 },
    { quota_name: 'Rate of DescribeAlarms requests', usage: 27, value: 9 },
    { quota_name: 'Roles per account', usage: 344, value: 1000 },
  ];

  it('shows how the old client-side derivation produced the two criticals', () => {
    const pcts = BEFORE_FIX.map((q) => usagePercent(q.usage, q.value));
    expect(pcts).toEqual([1180, 300, 34]);
    expect(pcts.filter((p) => isAtOrAbove(p, 90)).length).toBe(2);
  });

  it('and that the SAME arithmetic yields no criticals once usage arrives as null', () => {
    // The two rate quotas now carry `usage: <peak in a 60s window>` and `usage_pct: null`
    // from the backend. The client must not re-derive a percentage for them, which it
    // cannot once it reads `usage_pct` instead of dividing `usage` by `value`.
    const afterFix = [
      { usage_pct: null, quota_name: 'ListAgents requests per second' },
      { usage_pct: null, quota_name: 'Rate of DescribeAlarms requests' },
      { usage_pct: 34.4, quota_name: 'Roles per account' },
    ];
    expect(afterFix.filter((q) => isAtOrAbove(q.usage_pct, 90)).length).toBe(0);
    expect(afterFix.filter((q) => isAtOrAbove(q.usage_pct, 80)).length).toBe(0);
    expect(assessedSplit(afterFix)).toEqual({ assessed: 1, notAssessed: 2, total: 3 });
    expect(afterFix.map((q) => usageStatus(q.usage_pct))).toEqual([
      'not_assessed',
      'not_assessed',
      'ok',
    ]);
  });
});
