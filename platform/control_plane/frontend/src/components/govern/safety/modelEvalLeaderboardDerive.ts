/**
 * Pure derivations for the model-evaluation leaderboard. Extracted from
 * `LiveModelEvalLeaderboard.tsx` so the honesty rules are VALUE-ASSERTABLE, because none
 * of them is visible to `tsc`: `value ?? 0`, `value || 0` and a `typeof v === 'number'`
 * filter that accepts 0 are all perfectly typed.
 *
 * The two rules that carry the most weight:
 *
 * 1. A null mean is NOT MEASURED, never 0. For safety this matters twice over, because 0
 *    is the BEST achievable value on an inverted metric — so a null rendered as 0 would
 *    publish an unmeasured job as flawless, which is the most flattering possible lie.
 *
 * 2. A mean is only shown as a percentage when its group is on a 0-1 scale. Measured on
 *    the reference account: `Builtin.Robustness` scores 14-20, so `*100` would render
 *    "1973.4%".
 *
 * Gated by test_model_eval_leaderboard_derive.test.ts; the backend half is
 * backend/tests/test_govern_evals_leaderboard.py.
 */

import type { AwsEvalLeaderboardResponse, AwsLeaderboardEntry } from '../../../api/client';

/** Rendered when a mean was not measured. Never "0", never "0%", never "—". */
export const NOT_MEASURED = 'not measured';

/**
 * Format a mean for display.
 *
 * `asPercent` must come from the GROUP's `scale_exceeds_unit`, not from the individual
 * value: a group can contain a 0.33 alongside a 19.73, and scaling only the small one
 * would make the two look comparable when they are not.
 */
export function formatMean(
  value: number | null | undefined,
  asPercent: boolean,
): string {
  // `== null` catches null AND undefined, but NOT 0 — which is the whole point.
  if (value == null) return NOT_MEASURED;
  return asPercent ? `${(value * 100).toFixed(1)}%` : value.toFixed(4);
}

/**
 * Tailwind class for a mean. An unmeasured value gets a muted italic treatment so it
 * cannot be mistaken for a score, rather than a colour on the good/bad axis.
 */
export function meanColor(
  value: number | null | undefined,
  lowerIsBetter: boolean,
): string {
  if (value == null) return 'text-slate-400 italic';
  if (lowerIsBetter) {
    return value <= 0.01 ? 'text-emerald-600' : value <= 0.05 ? 'text-amber-600' : 'text-rose-600';
  }
  return value >= 0.95 ? 'text-emerald-600' : value >= 0.85 ? 'text-amber-600' : 'text-rose-600';
}

/** Scored members of one comparison group, in the order the server ranked them. */
export function groupMembers(
  data: AwsEvalLeaderboardResponse,
  groupKey: string,
): AwsLeaderboardEntry[] {
  return data.entries.filter((e) => e.scored && e.metric_set_key === groupKey);
}

/**
 * Jobs that completed but whose scores could not be read.
 *
 * Keyed on `scored`, never on falsiness of a mean: `!e.quality_mean` is true for a
 * GENUINE 0.0, which would move a real measurement into the "not assessed" list.
 */
export function unscoredEntries(data: AwsEvalLeaderboardResponse): AwsLeaderboardEntry[] {
  return data.entries.filter((e) => !e.scored);
}

/**
 * Whether a group's values may be rendered as percentages.
 * Inverted from `scale_exceeds_unit` so call sites read positively.
 */
export function groupAsPercent(group: { scale_exceeds_unit: boolean }): boolean {
  return !group.scale_exceeds_unit;
}

/**
 * The coverage line beside the heading. Publishes the denominator, and names the
 * unassessed count rather than letting `scored` pass as the total.
 */
export function coverageLine(data: AwsEvalLeaderboardResponse): string {
  const base = `${data.scored} of ${data.total_completed} completed job(s) scored`;
  return data.unscored > 0 ? `${base} · ${data.unscored} not assessed` : base;
}

/**
 * True when the surface must warn that ranking does not cross groups.
 * One group needs no warning; more than one always does.
 */
export function needsCrossSetWarning(data: AwsEvalLeaderboardResponse): boolean {
  return data.groups.length > 1;
}
