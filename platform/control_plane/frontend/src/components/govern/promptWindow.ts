/**
 * The Prompt Governance stat strip's TIME WINDOW, in one place.
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * Two reasons, and the second is the one that forced it:
 *
 * 1. The strip had a `<select>` bound to `timeRange` that was read NOWHERE else. The two
 *    telemetry calls hardcoded `telemetry(7)` and `telemetry(30)` inside a `[]`-deps
 *    `useEffect`, and no tile carried a window label. No interaction was needed to see it:
 *    the selector defaulted to "Last 24 hours", so the FIRST PAINT read "Last 24 hours"
 *    above a 7-day figure and a 30-day figure. Measured on this estate, under one badge
 *    claiming the whole strip is measured: Total Calls 2,464 (7d) beside PII Block 8,048
 *    (30d) — 3.3x more PII blocks than total calls, arithmetically impossible, and it
 *    reads as a defect in the guardrail rather than in the strip.
 *
 * 2. `PromptGovernance.tsx` CANNOT BE IMPORTED BY VITEST. It pulls in
 *    `LiveGuardrailValidation.tsx`, which imports `@/lib/utils`, and `vitest.config.ts`
 *    declares no `resolve.alias` for `@` — so the import throws
 *    "Cannot find package '@/lib/utils'" and the suite collects zero tests. A gate that
 *    cannot load is not a gate, so the logic lives here where it is reachable. This is the
 *    same reasoning `governanceSourceLiveness.ts` gives for existing.
 *
 * The window label deliberately comes from a PAYLOAD, never from the selector: the two
 * endpoints cache independently, so the window a number actually covers is only knowable
 * from the `window_days` that number's own response carries.
 */

/**
 * The windows the selector offers, with the `days` each one sends to the API.
 *
 * `days` is what both `governInvocationSafetyApi.telemetry` and
 * `governGuardrailsApi.telemetry` take, so an option that cannot be expressed in whole
 * days cannot be offered. That is why the old "Last 1 hour" option is GONE rather than
 * renamed — it could not have been honoured even after the selector was wired.
 */
export const PROMPT_WINDOWS = [
  { key: '1d', label: 'Last 24 hours', days: 1 },
  { key: '7d', label: 'Last 7 days', days: 7 },
  { key: '30d', label: 'Last 30 days', days: 30 },
] as const;

export type PromptWindowKey = (typeof PROMPT_WINDOWS)[number]['key'];

/** The default window: 7d, which is what the invocation read already used. */
export const DEFAULT_PROMPT_WINDOW: PromptWindowKey = '7d';

/** Days for a window key. */
export function promptWindowDays(key: PromptWindowKey): number {
  const found = PROMPT_WINDOWS.find(w => w.key === key);
  // Unreachable while `key` is typed. It throws rather than defaulting because a silent
  // default is how the selector's value and the requested window came apart: the
  // `onChange` handler casts the raw `<select>` string, so a key outside the union can
  // reach this function, and substituting 7 there would re-create the original defect
  // with the selector apparently wired.
  if (!found) throw new Error(`unknown prompt-governance window: ${String(key)}`);
  return found.days;
}

/**
 * The window label for ONE tile, taken from that tile's OWN payload.
 *
 * `null` means the payload named no window, which is NOT the same as the window we asked
 * for and must not be rendered as it. A non-positive or non-finite value is treated the
 * same way: `window_days: 0` is not "zero days", it is an absent measurement.
 */
export function promptWindowLabel(windowDays: number | null | undefined): string | null {
  if (windowDays == null || !Number.isFinite(windowDays) || windowDays <= 0) return null;
  return windowDays === 1 ? 'last 24h' : `last ${windowDays}d`;
}
