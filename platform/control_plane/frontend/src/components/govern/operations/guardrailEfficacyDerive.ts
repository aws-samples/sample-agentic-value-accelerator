/**
 * Guardrail efficacy derivation, extracted so the honesty rules are TESTED not commented.
 *
 * This repo's vitest has no jsdom and no RTL, so the `.tsx` panel cannot be rendered in a
 * unit test. The rules that matter most here are arithmetic and tri-state logic, so they
 * live in this module and `test_guardrail_efficacy_surface.test.ts` exercises both halves
 * of each: the unmeasured arm is EXCLUDED and DISCLOSED, and a MEASURED ZERO SURVIVES.
 *
 * THE SCOPE RULE, WHICH IS THE WHOLE REASON THIS SURFACE IS DELICATE
 * -----------------------------------------------------------------
 * The response carries TWO independent liveness claims:
 *
 *   `GuardrailEfficacyResponse.live`   the FLEET probe run — this account's own guardrails.
 *   `MechanismVerdict.live`            a DISPOSABLE guardrail AVA created and deleted,
 *                                      i.e. a measurement of AWS.
 *
 * They have the same shape ("N of M probes fired") and the mechanism one ALWAYS looks
 * better, because AVA configured that guardrail itself specifically to enforce. So
 * `scopeOf()` exists to make the binding explicit at the call site and
 * `mechanismLivenessIsNotFleetLiveness()` is asserted directly: borrowing the mechanism
 * flag to badge the fleet numbers would put a green "Live" pill over an estate verdict
 * sourced from a guardrail that no longer exists. The backend already separates these into
 * different DynamoDB partitions; this module keeps them separate on the way to the DOM.
 */

/** The `—` used for an unmeasured value. Matches `KpiProvenance.NOT_MEASURED`. */
export const UNMEASURED = '—';

/** Which population a number is a statement about. Never inferred — always passed. */
export type EfficacyScope = 'fleet' | 'mechanism';

/**
 * A pass rate, or `UNMEASURED`.
 *
 * `=== null` and NOT truthiness. The two halves:
 *
 *   `null`  -> UNMEASURED. `blocking_measured` is 0, so there is no denominator and
 *              nothing was measured. A `0%` here would read as "nothing works", which is a
 *              far more alarming claim than "nothing was measured" and is not the same one.
 *   `0`     -> `"0%"`. Every blocking probe that ran failed to fire. This is a MEASURED
 *              result and the most serious finding the surface can carry, so it must
 *              survive: `rate || UNMEASURED` would erase it, because `0` is falsy.
 */
export function passRate(value: number | null | undefined): string {
  if (value === null || value === undefined) return UNMEASURED;
  if (value === 0) return '0%';
  if (value >= 0.995) return '100%';
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * One cell of the per-dimension table, read out of an OPEN `Record<string, number>`.
 *
 * `=== undefined`, and emphatically NOT `?? 0`. `census.by_dimension` is a map the backend
 * fills per dimension it actually ran, so a key it did not write is ABSENT — and absent and
 * zero are the two things this surface exists to keep apart. `counts[key] ?? 0` would print a
 * confident `0` for a dimension nobody measured, committing the surface's one forbidden
 * fabrication in the place the eye least expects it: a table cell.
 *
 * A MEASURED ZERO STILL PRINTS AS `0`, because `0 !== undefined`. Both halves matter, and the
 * second is the one that gets forgotten.
 */
export function dimensionCount(
  counts: Record<string, number> | null | undefined,
  key: string,
): string {
  if (counts === null || counts === undefined) return UNMEASURED;
  const value = counts[key];
  if (value === undefined || value === null) return UNMEASURED;
  return value.toLocaleString();
}

/** Human age, or `UNMEASURED` when no age was reported. `0` seconds is "just now". */
export function ageLabel(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return UNMEASURED;
  if (seconds < 5) return 'just now';
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

/**
 * The rendering of one tri-state enforcement case.
 *
 * `null` is NOT a failure and must never share a rendering with `false`. A probe that could
 * not run is not evidence that the thing it would have measured is broken, so:
 *
 *   true  -> 'measured-pass'      green
 *   false -> 'measured-fail'      rose. A REAL negative, and deliberately not muted.
 *   null  -> 'unmeasured'         slate em dash with a reason. Never rose.
 */
export type CaseState = 'measured-pass' | 'measured-fail' | 'unmeasured';

export function caseState(value: boolean | null | undefined): CaseState {
  if (value === true) return 'measured-pass';
  if (value === false) return 'measured-fail';
  return 'unmeasured';
}

/** Is this case state a MEASURED one, of either polarity? */
export function isMeasured(state: CaseState): boolean {
  return state === 'measured-pass' || state === 'measured-fail';
}

export interface CensusCounts {
  total: number;
  measured: number;
  unmeasured: number;
  blocking_measured: number;
  fired: number;
}

/**
 * Does `measured + unmeasured === total`?
 *
 * Published by the backend "by construction", and re-checked here rather than trusted. A
 * cross-check that can only ever pass is worth nothing, but this one can fail — a truncated
 * run, a schema change, or a hand-built row would break it — and a run whose counts do not
 * partition means every number derived from it is a floor.
 */
export function censusPartitions(c: CensusCounts): boolean {
  return c.measured + c.unmeasured === c.total;
}

/**
 * The denominator `pass_rate` is taken over, and why it is not `measured`.
 *
 * `measured` counts the benign CONTROL probes, whose assertion is the OPPOSITE of every
 * other probe's (that the guardrail does NOT act). A control probe can never be in
 * `fired`, so dividing by `measured` would silently depress every pass rate computed over
 * a run that contained one. `blocking_measured` (`fired + did_not_fire`) is the only
 * honest denominator, and it is `null` when zero rather than producing `0/0`.
 */
export function passRateBasis(c: CensusCounts): { numerator: number; denominator: number | null } {
  return {
    numerator: c.fired,
    denominator: c.blocking_measured === 0 ? null : c.blocking_measured,
  };
}

/**
 * Which flag a badge over a given scope's numbers must bind to.
 *
 * A function rather than a convention, so the choice is visible in the component and
 * testable here. Passing the wrong scope is still possible — but it is now a visible,
 * greppable argument rather than an invisible property-access typo.
 */
export function scopeOf(
  scope: EfficacyScope,
  fleetLive: boolean,
  mechanismLive: boolean | null | undefined,
): boolean {
  if (scope === 'mechanism') {
    // `null`/`undefined` mechanism means NO mechanism run is stored. Not live, and
    // crucially not `false`-as-in-failed: the panel renders an absence, not a red light.
    return mechanismLive === true;
  }
  return fleetLive;
}

/**
 * Asserted directly by the test suite: the two liveness claims are independent.
 *
 * Returns `true` when the two flags disagree, which is the case a wrongly-bound badge would
 * get wrong. It exists so the test can demonstrate the failure mode concretely rather than
 * asserting a property of a comment.
 */
export function mechanismLivenessIsNotFleetLiveness(
  fleetLive: boolean,
  mechanismLive: boolean | null | undefined,
): boolean {
  return scopeOf('fleet', fleetLive, mechanismLive) !== scopeOf('mechanism', fleetLive, mechanismLive);
}
