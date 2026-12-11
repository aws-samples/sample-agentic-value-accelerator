/**
 * agentCorePolicyEngineDerive — the policy population behind `/govern/agentcore/policy-engines`.
 *
 * ## WHY THIS IS A SEPARATE PURE MODULE
 *
 * Vitest here has no jsdom, so an assertion about this arithmetic cannot sit behind the
 * `PolicyAsCode.tsx` import. The thing worth pinning is not the sum; it is the two ways the
 * sum can lie:
 *
 *   1. An unread policy count must stay NULL and never become 0. "ListPolicySummaries was
 *      refused for this engine" and "this engine holds no policies" are different claims,
 *      and the second is a finding — publishing it off the back of a failed read invents a
 *      governance gap. `sumOrNull` exists for exactly this and is the whole reason the
 *      totals are nullable rather than reduced with `?? 0`.
 *   2. No value this module returns may describe traffic. It counts what EXISTS and what
 *      each policy DECLARES. It has no decision count, no allow/deny rate and no coverage
 *      figure, because the endpoint reports none — and a derived "enforcement coverage"
 *      percentage computed from an inventory would be a fabricated number under a Live
 *      badge. There is deliberately no function here that returns a verdict.
 *
 * ## THE ENFORCEMENT VOCABULARY, AND THE TWO AXES THAT GET CONFLATED
 *
 * `enforcementMode` is `ACTIVE | LOG_ONLY` (verified against the botocore service model).
 * ACTIVE means a deny is returned to the caller; LOG_ONLY means the decision is recorded
 * and the request proceeds. `status` is a DIFFERENT axis — the resource lifecycle
 * (CREATING / ACTIVE / UPDATING / DELETING / *_FAILED). Both spell one of their values
 * "ACTIVE", which is how an inventory starts reading as a control: a policy can be
 * `status: ACTIVE` and `enforcementMode: LOG_ONLY` and enforce nothing at all. They are
 * counted separately here and must stay separate on screen.
 *
 * A policy whose mode AWS did not report is held in `unknownMode` and folded into NEITHER
 * side. Guessing it into "enforcing" overstates; guessing it into "log only" understates.
 */

/** The per-policy shape this derive needs. Structural, so no api/client import. */
export interface PolicySummaryLike {
  enforcement_mode?: string | null;
}

/** The per-engine shape this derive needs. */
export interface PolicyEngineLike {
  /** Whether ListPolicySummaries answered for THIS engine. The single gate on every count. */
  policies_read?: boolean;
  policy_count?: number | null;
  enforcing_policy_count?: number | null;
  log_only_policy_count?: number | null;
  unknown_mode_policy_count?: number | null;
  policies_truncated?: boolean;
}

export interface EnforcementTally {
  /** Engines in the roster. Always a count — the roster read is what makes a row exist. */
  engines: number;
  /** Engines whose policy read answered. */
  enginesRead: number;
  /** Policies held, or null when no engine's policies could be read. */
  policies: number | null;
  /** Policies at enforcementMode ACTIVE, or null. A CAPABILITY, not a traffic measurement. */
  enforcing: number | null;
  /** Policies at enforcementMode LOG_ONLY, or null. These deny nothing by design. */
  logOnly: number | null;
  /** Policies whose mode AWS did not report, or null. In neither of the two above. */
  unknownMode: number | null;
  /** True when any count above is bounded by a walk that stopped short. */
  floor: boolean;
}

/**
 * Sum a field across engines, yielding null when no engine contributed a number.
 *
 * `reduce((a, e) => a + (e.x ?? 0), 0)` is the spelling this replaces, and it returns 0 for
 * an estate where every single read was refused — indistinguishable from an estate with no
 * policies. `null` propagates the ignorance instead.
 */
export function sumOrNull<T>(items: readonly T[], pick: (item: T) => unknown): number | null {
  let total: number | null = null;
  for (const item of items) {
    const value = pick(item);
    if (typeof value === 'number' && Number.isFinite(value)) {
      total = (total ?? 0) + value;
    }
  }
  return total;
}

/** `number`, or null. A missing count is unknown, never 0. */
export function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Count the policy population across engines.
 *
 * Only engines with `policies_read === true` contribute. `=== true`, not truthiness: a
 * backend that omits the field has not said the read succeeded, and reading `undefined` as
 * success would let that backend's absent counts be summed as zeros.
 */
export function tallyEnforcement(engines: readonly PolicyEngineLike[]): EnforcementTally {
  const read = engines.filter((e) => e.policies_read === true);
  return {
    engines: engines.length,
    enginesRead: read.length,
    policies: sumOrNull(read, (e) => e.policy_count),
    enforcing: sumOrNull(read, (e) => e.enforcing_policy_count),
    logOnly: sumOrNull(read, (e) => e.log_only_policy_count),
    unknownMode: sumOrNull(read, (e) => e.unknown_mode_policy_count),
    // A floor either because a policy walk stopped short, or because an engine was never
    // read at all. Both make the totals a lower bound, for different reasons.
    floor: engines.some((e) => e.policies_truncated === true) || read.length < engines.length,
  };
}

/**
 * Count the modes from a policy list, for a caller holding policies but no server counts.
 *
 * Used only where the per-engine counts are absent (an older backend that returns the
 * policy array without the summary fields). Returns nulls for an empty input rather than
 * zeros, because "no policies were returned" and "the array was not returned" reach here
 * identically and the weaker claim is the correct one.
 */
export function tallyModes(policies: readonly PolicySummaryLike[] | undefined): {
  enforcing: number | null;
  logOnly: number | null;
  unknownMode: number | null;
} {
  if (!policies || policies.length === 0) {
    return { enforcing: null, logOnly: null, unknownMode: null };
  }
  let enforcing = 0;
  let logOnly = 0;
  let unknownMode = 0;
  for (const p of policies) {
    if (p.enforcement_mode === 'ACTIVE') enforcing += 1;
    else if (p.enforcement_mode === 'LOG_ONLY') logOnly += 1;
    else unknownMode += 1;
  }
  return { enforcing, logOnly, unknownMode };
}
