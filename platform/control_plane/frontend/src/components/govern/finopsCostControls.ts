/**
 * The gate on `POST /govern/cost/controls` apply=true, as pure functions.
 *
 * WHY THESE ARE NOT INLINE IN THE PANEL
 * -------------------------------------
 * vitest runs this suite with no jsdom and no RTL, so a predicate living in a `.tsx`
 * component cannot be asserted — and `tsc` cannot catch a wrong boolean. These guard a
 * write to the account, so they are asserted by VALUE in
 * `src/tests/test_finops_cost_controls_gate.test.ts`. Same reason
 * `agentKillSwitchDerive.ts` exists beside `AgentKillSwitchPanel.tsx`.
 *
 * WHAT THE GATE IS FOR
 * --------------------
 * `limit_usd` has NO DEFAULT anywhere in this path, on either side, and that is a
 * deliberate design decision rather than an omission: the right number is what the
 * organisation agreed to spend, and a budget at a figure nobody chose produces
 * notifications nobody trusts. Omitting it is a legal request — the budget is reported in
 * `skipped[]` with that reason — so the dry run works without one. Only APPLY is gated.
 *
 * The subscriber email is gated for the mirror-image reason: the backend will happily
 * create a budget with no subscriber, and its own note then says the thresholds "will fire
 * and notify NOBODY". A control that alerts nobody is indistinguishable from no control
 * while looking like one on a dashboard, so the operator states a recipient before the
 * write is enabled.
 */

/** Why `limit_usd` cannot be used for an apply, or null when it can. */
export function limitProblem(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return 'A monthly limit is required to create the budget. There is no default — the right figure is the one your organisation agreed to.';
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return 'Enter a number, in USD.';
  if (n <= 0) return 'A limit must be greater than zero. A $0 budget is breached by the first cent of spend.';
  return null;
}

/** Why the subscriber address cannot be used for an apply, or null when it can. */
export function subscriberProblem(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return 'An address is required to create the budget. Without a subscriber its thresholds fire and notify nobody, which reads like a control and is not one.';
  }
  // Deliberately loose: the authority on a valid address is AWS Budgets, which rejects a
  // bad one with a message this panel surfaces. A strict pattern here would refuse
  // legitimate addresses while adding no safety.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return 'That does not look like an email address.';
  return null;
}

/**
 * `limit_usd` as a number, or null when `limitProblem` rejects it.
 *
 * Never `0` and never `NaN` for an unusable value: the client omits the param entirely
 * when this is null, and the backend treats absent as "skip the budget with its reason".
 * Sending `0` would instead create a budget breached by the first cent of spend.
 */
export function parsedLimit(raw: string): number | null {
  if (limitProblem(raw) !== null) return null;
  return Number(raw.trim());
}

/**
 * True only when a dry run has been seen for THESE EXACT inputs and both fields are
 * usable. The live apply is gated on a preview of the same inputs, so editing the limit
 * or the recipient after previewing invalidates the preview rather than silently applying
 * something nobody previewed — the same rule the kill switch panel enforces with
 * `previewKey`.
 */
export function applyEnabled(args: {
  limitRaw: string;
  subscriberRaw: string;
  previewedKey: string | null;
}): boolean {
  if (limitProblem(args.limitRaw) !== null) return false;
  if (subscriberProblem(args.subscriberRaw) !== null) return false;
  return args.previewedKey === costControlsKey(args.limitRaw, args.subscriberRaw);
}

/** Identity of the inputs a dry run covered. */
export function costControlsKey(limitRaw: string, subscriberRaw: string): string {
  return JSON.stringify([limitRaw.trim(), subscriberRaw.trim()]);
}
