/**
 * The null-safe quota-usage arithmetic shared by both capacity surfaces.
 *
 * ── WHY THIS IS A MODULE AND NOT TWO COPIES ───────────────────────────────────────────
 *
 * `/api/v1/govern/capacity/quotas` is rendered by TWO components in two different
 * workspaces — `operations/CapacityPlanning.tsx` (Operations hub, Capacity tab) and
 * `finops/CapacityManagement.tsx` (FinOps hub, Capacity tab). Each had its own private
 * copy of "percentage from usage and limit" and "risk band from percentage", and the two
 * copies disagreed about nulls. Consolidating them is the point: the defect this module
 * exists to prevent is a per-copy one, so one copy is also one place to get it right.
 *
 * ── THE TRAP, WHICH IS QUIET RATHER THAN LOUD ─────────────────────────────────────────
 *
 * `usage` and `usage_pct` became nullable because the backend stopped sending 0 as a
 * stand-in for "not measured" — in us-east-1, 88 of 92 monitored quotas have no usage
 * figure that can be compared to their limit. In JavaScript every natural way of handling
 * that null lands on the REASSURING side:
 *
 *     Math.round((null / 1000) * 100)   // 0   — not NaN. `null` coerces to 0.
 *     null < 70                          // true
 *     null >= 90                         // false
 *     (null ?? 0) >= 80                   // false
 *
 * So an unmeasured quota renders as "0% used", sorts as the healthiest row on the page,
 * and passes every "is this safe" check. There is no NaN and no exception to notice. Each
 * function below therefore tests `=== null` EXPLICITLY and first.
 *
 * A MEASURED zero is a different thing and must survive as 0: a CloudWatch datapoint that
 * exists and reads 0 is a real observation of an idle quota. Every test here is `=== null`
 * rather than a truthiness or `??` check for exactly that reason.
 */

import type { QuotaStatus, ServiceQuota } from '../../../api/client';

/** Em dash for a figure that was not measured. Never "0". */
export const USAGE_NOT_MEASURED = '—';

/**
 * Usage as a whole-number percentage of the limit, or `null` when that share is undefined.
 *
 * Two independent reasons for null, both of which previously produced a number:
 *   - `current === null` — no usage measurement. Coerces to 0 in arithmetic, so this
 *     rendered as a confident "0% used" with full headroom.
 *   - `limit <= 0` — AWS publishes a limit of 0 for some quotas (5 of 92 in us-east-1),
 *     and `0 / 0` is NaN, which reached the screen as "NaN% used".
 */
export function usagePercent(current: number | null, limit: number): number | null {
  if (current === null) return null;
  if (limit <= 0) return null;
  return Math.round((current / limit) * 100);
}

/**
 * The percentage to RENDER for a row, preferring the server's verdict over re-deriving it.
 *
 * ── WHY RE-DERIVING IS NOT SAFE, CAUGHT BY DRIVING THE UI ─────────────────────────────
 *
 * Whether `usage / limit` is a meaningful percentage depends on the metric's recommended
 * STATISTIC and the quota's own PERIOD — `Sum`/`CallCount` over 60s against a per-second
 * ceiling is not a utilisation. Neither of those two facts is in `ServiceQuota`; only the
 * backend, which read them off `ListServiceQuotas`, can decide comparability.
 *
 * Fixing only the backend therefore did NOT fix the screen. With `usage` corrected from
 * the hour-long 118 to a peak-60s 6, the component's own `usage / limit` produced
 * "OK — 60% used" for "ListAgents requests per second" (limit 10/s). The red went away and
 * was replaced by a green number that is just as meaningless. Measured in the running app
 * before this function existed: 6 OK chips where the backend reported 4 assessed rows, the
 * two extra being exactly the rate quotas.
 *
 * So: `usagePct === null` means the SERVER established it is not assessable — honour it,
 * never recompute. `undefined` means the row came from a source that carries no verdict
 * (the seeded demo rows), and deriving is correct there because those rows are plain
 * (current, limit) pairs with no AWS metric semantics behind them.
 */
export function effectiveUsagePercent(row: {
  usagePct?: number | null;
  current: number | null;
  limit: number;
}): number | null {
  if (row.usagePct !== undefined) return row.usagePct;
  return usagePercent(row.current, row.limit);
}

/**
 * Risk band from a percentage. `null` maps to `not_assessed`, never to `ok`.
 *
 * `not_assessed` is deliberately neither reassuring nor alarming. A quota whose usage
 * cannot be compared to its limit is not critical — which is the false red this whole
 * change removes — and it is not healthy either.
 */
export function usageStatus(pct: number | null): QuotaStatus {
  if (pct === null) return 'not_assessed';
  if (pct >= 90) return 'critical';
  if (pct >= 80) return 'warning';
  if (pct >= 70) return 'attention';
  return 'ok';
}

/** A usage figure for display, or the em dash. */
export function formatUsageValue(current: number | null): string {
  return current === null ? USAGE_NOT_MEASURED : current.toLocaleString();
}

/** A percentage for display, or the em dash. A measured 0 renders as "0%". */
export function formatUsagePercent(pct: number | null): string {
  return pct === null ? USAGE_NOT_MEASURED : `${Math.round(pct)}%`;
}

/**
 * The three-bucket split over rows, mirroring the backend's
 * `quotas_usage_assessed` / `quotas_usage_not_assessed`.
 *
 * `assessed` is the only honest denominator for an at-risk or critical count. The KPI
 * tiles used to divide by the ROW count, so they read ">90% usage, of 92 quotas" when 88
 * of those 92 had never been compared to anything.
 */
export function assessedSplit(
  rows: { usage_pct: number | null }[],
): { assessed: number; notAssessed: number; total: number } {
  const assessed = rows.filter((r) => r.usage_pct !== null).length;
  return { assessed, notAssessed: rows.length - assessed, total: rows.length };
}

/**
 * Comparator putting ASSESSED rows first (worst-first), then unassessed rows by name.
 *
 * A plain `b.usage_pct - a.usage_pct` coerces null to 0, which ranks an unmeasured quota
 * as healthier than a measured 1% one and — on the old fabricated 0.0 — made it the
 * healthiest row on the page. Unassessed rows are not ranked at all; they go last in both
 * sort directions, which is why this comparator is not simply negated for ascending.
 */
export function compareByUsagePct(
  a: { usage_pct: number | null; quota_name: string },
  b: { usage_pct: number | null; quota_name: string },
): number {
  if (a.usage_pct === null && b.usage_pct === null) {
    return a.quota_name.localeCompare(b.quota_name);
  }
  if (a.usage_pct === null) return 1;
  if (b.usage_pct === null) return -1;
  return b.usage_pct - a.usage_pct;
}

/**
 * Is this row at or above a risk threshold?
 *
 * Exists so that no caller writes `q.usage_pct >= 80` against a nullable field. The
 * explicit null test means an unassessed quota answers `false` because it was EXCLUDED,
 * not because a coercion put it below the line.
 */
export function isAtOrAbove(pct: number | null, threshold: number): boolean {
  return pct !== null && pct >= threshold;
}

/**
 * Why a row carries no percentage, for a tooltip. Prefers the backend's per-row reason,
 * which knows which of the four causes applies; the fallback never names a specific cause
 * it has not established.
 */
export function notAssessedTitle(q: Pick<ServiceQuota, 'not_assessed_reason'>): string {
  return (
    q.not_assessed_reason ??
    'This quota’s usage could not be compared to its limit, so no percentage is shown.'
  );
}
