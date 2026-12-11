/**
 * policyMetricProvenance — the ONE rule for rendering a Cedar policy metric.
 *
 * WHY THIS IS A MODULE AND NOT TWO INLINE TERNARIES
 * ------------------------------------------------
 * Three `except Exception` blocks behind `GET /policies/observability/events` used to log a
 * warning and return ZEROED metrics at HTTP 200 with no `live` field, so a CloudWatch
 * failure was indistinguishable from a measured zero. `/govern/audit` rendered
 * `0 allowed / 0 denied / 0 invocations / 0 ERRORS` beside a badge reading
 * `Live (Policy API)`. Cedar is on no request path in this product, so that confident zero
 * was doubly misleading: it read as "we measured enforcement and there was none to report"
 * when nothing was measured and nothing is enforced.
 *
 * The backend now ships `metrics` (nullable) alongside `metrics_measured` (booleans). The
 * rendering rule is small but it is exactly the kind that drifts when copied: it was
 * written out twice, in `PolicyObservability.tsx` and `policies/PolicyAuditLog.tsx`, and a
 * single `||` slipping into either copy silently reintroduces the defect. One
 * implementation, one test.
 *
 * THE RULE
 * --------
 *   not measured  -> em dash
 *   measured null -> em dash   (defensive: the backend should not do this, but a dash is
 *                               the safe reading and a `0` would be a fabrication)
 *   measured 0    -> "0"       <- THE HALF THAT GETS FORGOTTEN
 *   measured n    -> "n"
 *
 * JS TRAPS THIS AVOIDS, all measured in this repo:
 *   `0 || '—'`  is `'—'`  — hides a real zero behind the dash that means "not measured"
 *   `null > 0`  is false  — silently drops a field instead of reporting it unmeasured
 *   `null ?? 0` is `0`    — turns "not measured" into a measured zero
 */

/** The em dash used for every unmeasured value in this module. */
export const NOT_MEASURED_DASH = '—';

export type PolicyMetricKey = 'deny_count' | 'allow_count' | 'invocations' | 'errors';

export interface PolicyMetricValues {
  deny_count: number | null;
  allow_count: number | null;
  invocations: number | null;
  errors: number | null;
}

export interface PolicyMetricMeasured {
  deny_count: boolean;
  allow_count: boolean;
  invocations: boolean;
  errors: boolean;
}

/**
 * Render one metric, or an em dash when it was not measured.
 *
 * Pass `null` for either argument when no payload arrived at all — that is "not measured",
 * not zero.
 */
export function policyMetricText(
  metrics: PolicyMetricValues | null,
  measured: PolicyMetricMeasured | null,
  key: PolicyMetricKey,
): string {
  if (metrics === null || measured === null) return NOT_MEASURED_DASH;
  // Explicit `!== true` rather than truthiness on the flag itself, so an absent key reads
  // as unmeasured rather than throwing a render.
  if (measured[key] !== true) return NOT_MEASURED_DASH;
  const value = metrics[key];
  // `=== null` explicitly. `!value` would swallow a measured zero.
  if (value === null || value === undefined) return NOT_MEASURED_DASH;
  return String(value);
}

/** True when this metric carries a real measurement (including a measured zero). */
export function isPolicyMetricMeasured(
  metrics: PolicyMetricValues | null,
  measured: PolicyMetricMeasured | null,
  key: PolicyMetricKey,
): boolean {
  if (metrics === null || measured === null) return false;
  return measured[key] === true && metrics[key] !== null && metrics[key] !== undefined;
}

/**
 * The floor caption that must travel with a `live` flag over independent reads.
 *
 * `live` is only true when every attempted read was measured, so the counts are what make
 * a partial result legible as a FLOOR rather than a total. Returns `null` when there is no
 * payload — a caller must render nothing rather than "0 of 0 reads measured", which would
 * assert a completed measurement of nothing.
 */
export function policyReadsCaption(
  payload: { attempted: number; measured: number; skipped?: number } | null,
): string | null {
  if (payload === null) return null;
  const skipped = payload.skipped ?? 0;
  return `${payload.measured} of ${payload.attempted} reads measured`
    + (skipped > 0 ? ` · ${skipped} skipped` : '');
}
