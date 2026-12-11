/**
 * Attribution bucket arithmetic, extracted so it can be TESTED on both halves.
 *
 * This repo's vitest has no jsdom and no React Testing Library, so a `.tsx` panel cannot be
 * rendered in a unit test — only pure modules are reachable. The honesty rules here are
 * exactly the ones that need a test rather than a comment (an unmeasured count is excluded,
 * a MEASURED ZERO survives, a share names its denominator), so they live in a module the
 * tests can reach instead of inline in `AgentAttribution.tsx`.
 *
 * WHICH DENOMINATOR, AND WHY IT IS NOT `total`
 * -------------------------------------------
 *   in_inventory + measured_absence + unreadable === total   (the partition)
 *   scope_measured = in_inventory + measured_absence         (attribution established)
 *
 * "N of the fleet are unattributed" divided by `total` quietly counts every UNREADABLE agent
 * as attributed, because it puts them in the denominator and not the numerator. `total`
 * includes the agents nothing could look at; `scope_measured` is the set the numerator is
 * drawn from, so it is the only honest denominator for the first two buckets. When
 * `unreadable > 0` those two counts are FLOORS, and `completeness()` says so.
 */

/** The `—` used for an unmeasured value. Matches `KpiProvenance.NOT_MEASURED`. */
export const UNMEASURED = '—';

/**
 * Format a nullable count.
 *
 * `=== null` / `=== undefined`, never truthiness: `0` is falsy, so `n || UNMEASURED` would
 * print an em dash over a measured zero — and in this payload a measured zero is the best
 * news there is (`measured_absence: 0` means no shadow agent, `unreadable: 0` means every
 * agent was established).
 */
export function fmtOpt(n: number | null | undefined): string {
  if (n === null || n === undefined) return UNMEASURED;
  return n.toLocaleString();
}

/**
 * A percentage, or `UNMEASURED`.
 *
 * Returns UNMEASURED when either side is unmeasured OR the denominator is zero. The
 * zero-denominator guard is not defensive padding: `0 / 0` is `NaN` and `NaN.toFixed(1)`
 * renders the literal string `"NaN"`, and `1 / 0` is `Infinity`. Neither belongs on a
 * governance screen, and neither would be caught by a null check alone.
 *
 * A numerator of `0` over a real denominator correctly returns `"0.0%"`.
 */
export function share(
  numerator: number | null | undefined,
  denominator: number | null | undefined,
): string {
  if (numerator === null || numerator === undefined) return UNMEASURED;
  if (denominator === null || denominator === undefined) return UNMEASURED;
  if (denominator === 0) return UNMEASURED;
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

/** The three counts plus the total, as the status payload reports them. */
export interface AttributionCounts {
  total: number | null;
  in_inventory: number | null;
  measured_absence: number | null;
  unreadable: number | null;
  scope_measured: number | null;
}

/**
 * Do the three buckets account for every agent?
 *
 * `false` when ANY input is unmeasured, because an unanswerable question is not a passing
 * one — this must never return `true` by arithmetic over nulls. In JS `null + null === 0`,
 * so a naive sum would have `0 === 0` evaluate TRUE for a read that measured nothing and
 * report a perfect partition over an empty measurement.
 */
export function partitions(c: AttributionCounts): boolean {
  if (
    c.total === null
    || c.in_inventory === null
    || c.measured_absence === null
    || c.unreadable === null
  ) {
    return false;
  }
  return c.in_inventory + c.measured_absence + c.unreadable === c.total;
}

export type CompletenessState =
  /** `unreadable` is a measured 0 — every agent's attribution was established. */
  | 'complete'
  /** `unreadable > 0` — the first two counts are FLOORS over `scope_measured`. */
  | 'floor'
  /** `unreadable` was not measured — it is unknown whether the counts cover the fleet. */
  | 'unknown';

/**
 * Which of the three completeness states this payload is in.
 *
 * A three-valued return rather than a boolean, because `complete` and `unknown` are the two
 * that a boolean would merge — and merging them is the bug: `!hasUnreadable` is TRUE both
 * when every agent was established and when nobody looked, since `null > 0` is FALSE in JS.
 * The first deserves a green "complete"; the second must never get one.
 */
export function completeness(unreadable: number | null | undefined): CompletenessState {
  if (unreadable === null || unreadable === undefined) return 'unknown';
  if (unreadable > 0) return 'floor';
  return 'complete';
}

/**
 * The denominator a share of the first two buckets should be taken over, and its name.
 *
 * Returns `scope_measured` whenever it is measured. Never silently falls back to `total`:
 * substituting the fleet total when `scope_measured` is absent would inflate the
 * denominator, which deflates the unattributed share — an error in the reassuring
 * direction, which is the one that must not be made silently.
 */
export function denominator(c: AttributionCounts): { value: number | null; label: string } {
  if (c.scope_measured === null || c.scope_measured === undefined) {
    return { value: null, label: 'attribution established (not measured)' };
  }
  return { value: c.scope_measured, label: 'attribution established' };
}
