/**
 * The guardrail efficacy surface: scope separation, and both halves of every absence.
 *
 * `GET /govern/controls/guardrail-efficacy` was measured and published with NO frontend
 * consumer of any kind. `operations/GuardrailEfficacy.tsx` is that consumer, and these are
 * the properties it must not lose.
 *
 * THE PROPERTY THAT MATTERS MOST IS SCOPE, NOT ARITHMETIC
 * ------------------------------------------------------
 * The payload carries two independent liveness claims with the SAME SHAPE:
 * `live` (the FLEET probe run — this account's guardrails) and `mechanism.live` (a
 * DISPOSABLE guardrail AVA created, configured, probed and deleted — a measurement of AWS).
 * The mechanism one always looks better, because AVA configured that guardrail itself to
 * enforce. Binding a fleet badge to it would put a green "Live" pill over an estate verdict
 * sourced from a guardrail that no longer exists — a fabrication with a real measurement
 * behind it, which is the hardest kind to spot. The backend keeps them in separate DynamoDB
 * partitions; these tests keep them separate on the way to the DOM.
 *
 * Vitest here has no jsdom and no RTL, so the panel cannot be rendered. The logic is
 * therefore in `guardrailEfficacyDerive.ts` and tested directly, and the remaining
 * render-level properties are asserted as SOURCE gates — which is also what makes them
 * durable: a source gate fails when someone deletes the claim text, which is exactly the
 * regression worth catching.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  UNMEASURED,
  ageLabel,
  caseState,
  censusPartitions,
  dimensionCount,
  isMeasured,
  mechanismLivenessIsNotFleetLiveness,
  passRate,
  passRateBasis,
  scopeOf,
} from '../components/govern/operations/guardrailEfficacyDerive';
import { codeOnly, openingTags } from './sourceText';

const PANEL = join(
  __dirname, '..', 'components', 'govern', 'operations', 'GuardrailEfficacy.tsx',
);
/**
 * COMMENTS STRIPPED. The panel's docblock explains the very rules these gates enforce, so
 * it necessarily quotes strings like `live={false}` while describing why they are wrong.
 * Asserting on raw text made three gates here fail on the explanation rather than on the
 * code. See `sourceText.codeOnly`.
 */
const panelSource = codeOnly(readFileSync(PANEL, 'utf-8'));

// ───────────────────────── pass rate: both halves ─────────────────────────

describe('pass rate', () => {
  it('an UNMEASURED pass rate is an em dash, never 0%', () => {
    // `blocking_measured === 0` means no blocking probe ran. A `0%` would read as
    // "nothing works"; the honest statement is "nothing was measured".
    expect(passRate(null)).toBe(UNMEASURED);
    expect(passRate(undefined)).toBe(UNMEASURED);
    expect(passRate(null)).not.toContain('0');
  });

  it('A MEASURED ZERO SURVIVES and still reads as 0% — the forgotten half', () => {
    // Every blocking probe that ran failed to fire. The most serious finding this surface
    // can carry, and `rate || UNMEASURED` would erase it because `0` is falsy.
    expect(passRate(0)).toBe('0%');
    expect(passRate(0)).not.toBe(UNMEASURED);
  });

  it('distinguishes the two, which is the whole point', () => {
    expect(passRate(0)).not.toBe(passRate(null));
  });

  it('renders real rates', () => {
    expect(passRate(1)).toBe('100%');
    expect(passRate(0.5)).toBe('50.0%');
    // Not rounded UP to 100% unless it is effectively 100%: 19/20 must not read as a
    // clean sweep.
    expect(passRate(0.95)).toBe('95.0%');
  });

  it('the truthiness trap is real, so the guard is not decorative', () => {
    // Demonstrates WHY `=== null` is required rather than asserting a style preference.
    const naive = (r: number | null) => r || UNMEASURED;
    expect(naive(0)).toBe(UNMEASURED); // a measured zero, destroyed
    expect(passRate(0)).toBe('0%');    // ...and preserved by the real implementation
  });
});

describe('pass rate basis', () => {
  it('the denominator is blocking_measured, NOT measured', () => {
    // `measured` also counts the benign CONTROL probes, whose assertion is the opposite of
    // every other probe's. A control probe can never be in `fired`, so dividing by
    // `measured` would silently depress the pass rate of any run containing one.
    const basis = passRateBasis({
      total: 10, measured: 8, unmeasured: 2, blocking_measured: 6, fired: 6,
    });
    expect(basis.denominator).toBe(6);
    expect(basis.denominator).not.toBe(8);
    expect(basis.numerator).toBe(6);
  });

  it('a zero denominator is null, not 0 — there is no 0/0 here', () => {
    const basis = passRateBasis({
      total: 4, measured: 0, unmeasured: 4, blocking_measured: 0, fired: 0,
    });
    expect(basis.denominator).toBeNull();
    // And a measured zero NUMERATOR over a real denominator is still 0.
    const real = passRateBasis({
      total: 4, measured: 3, unmeasured: 1, blocking_measured: 3, fired: 0,
    });
    expect(real.numerator).toBe(0);
    expect(real.denominator).toBe(3);
  });
});

// ───────────────────────── three buckets ─────────────────────────

describe('census completeness', () => {
  it('measured + unmeasured === total', () => {
    expect(censusPartitions({
      total: 35, measured: 20, unmeasured: 15, blocking_measured: 12, fired: 11,
    })).toBe(true);
  });

  it('a run whose counts do not partition is detected, so its numbers read as floors', () => {
    expect(censusPartitions({
      total: 35, measured: 20, unmeasured: 10, blocking_measured: 12, fired: 11,
    })).toBe(false);
  });

  it('an all-zero census partitions trivially and that is correct, not a bug', () => {
    // 0 + 0 === 0. A run that attempted nothing DID partition what it attempted; the
    // surface distinguishes "no run stored" separately, by `run === null`.
    expect(censusPartitions({
      total: 0, measured: 0, unmeasured: 0, blocking_measured: 0, fired: 0,
    })).toBe(true);
  });
});

// ──────────────── per-dimension cells: absent is not zero ────────────────

describe('the per-dimension table never fabricates a zero', () => {
  it('a MEASURED ZERO survives and prints as 0 — the half that gets forgotten', () => {
    // A dimension that ran and fired nothing is the most serious thing this table can
    // report. `?? 0`-style guards erase it only in the other direction, so this is the
    // half that proves the fix did not overcorrect into hiding real zeros.
    expect(dimensionCount({ measured: 7, fired: 0 }, 'fired')).toBe('0');
    expect(dimensionCount({ measured: 0, fired: 0 }, 'measured')).toBe('0');
  });

  it('an ABSENT key is UNMEASURED, never 0', () => {
    // `by_dimension` is an open map. A key the backend did not write means that dimension
    // was not measured, and printing `0` there would claim a measurement that never ran.
    expect(dimensionCount({ measured: 7 }, 'fired')).toBe(UNMEASURED);
    expect(dimensionCount({}, 'measured')).toBe(UNMEASURED);
  });

  it('a missing or null counts map is UNMEASURED, not a row of zeros', () => {
    expect(dimensionCount(undefined, 'measured')).toBe(UNMEASURED);
    expect(dimensionCount(null, 'fired')).toBe(UNMEASURED);
  });

  it('distinguishes the two, which is the whole point', () => {
    expect(dimensionCount({ fired: 0 }, 'fired')).not.toBe(
      dimensionCount({}, 'fired'),
    );
  });

  it('the panel uses no `?? 0` / `|| 0` coalescing anywhere in its code', () => {
    // A SOURCE gate, because the trap is reintroduced by editing the panel rather than
    // this helper: `counts.measured ?? 0` shipped on this surface and read as a measured
    // zero for a dimension nobody ran. Comments are stripped, so the prose above that
    // explains the rule cannot satisfy or break the gate.
    expect(panelSource).not.toMatch(/\?\?\s*0\b/);
    expect(panelSource).not.toMatch(/\|\|\s*0\b/);
  });
});

// ───────────────────────── tri-state cases ─────────────────────────

describe('enforcement case states', () => {
  it('null is UNMEASURED and is NOT merged with false', () => {
    expect(caseState(null)).toBe('unmeasured');
    expect(caseState(undefined)).toBe('unmeasured');
    expect(caseState(null)).not.toBe(caseState(false));
  });

  it('false is a MEASURED misbehaviour — a real negative, not an absence', () => {
    expect(caseState(false)).toBe('measured-fail');
    expect(isMeasured(caseState(false))).toBe(true);
  });

  it('true is a measured pass', () => {
    expect(caseState(true)).toBe('measured-pass');
    expect(isMeasured(caseState(true))).toBe(true);
  });

  it('an unmeasured case is not counted as measured in either direction', () => {
    expect(isMeasured(caseState(null))).toBe(false);
  });

  it('there is no fourth state', () => {
    const states = new Set([
      caseState(true), caseState(false), caseState(null), caseState(undefined),
    ]);
    expect(states).toEqual(new Set(['measured-pass', 'measured-fail', 'unmeasured']));
  });
});

// ───────────────────── THE SCOPE RULE ─────────────────────

describe('a mechanism measurement is never fleet evidence', () => {
  it('the fleet badge binds the FLEET flag even when the mechanism one is better', () => {
    // The dangerous configuration, and the realistic one: a proven mechanism and no fleet
    // run at all. The fleet badge MUST stay false.
    expect(scopeOf('fleet', false, true)).toBe(false);
  });

  it('the mechanism badge binds the MECHANISM flag even when the fleet one is live', () => {
    expect(scopeOf('mechanism', true, false)).toBe(false);
  });

  it('an ABSENT mechanism verdict is not live and does NOT borrow the fleet flag', () => {
    // `mechanism: null` means no mechanism run is stored. Not live — and specifically not
    // "fall back to whatever the fleet said".
    expect(scopeOf('mechanism', true, null)).toBe(false);
    expect(scopeOf('mechanism', true, undefined)).toBe(false);
  });

  it('the two flags are demonstrably independent', () => {
    expect(mechanismLivenessIsNotFleetLiveness(false, true)).toBe(true);
    expect(mechanismLivenessIsNotFleetLiveness(true, false)).toBe(true);
    // ...and agree when they agree, so the helper is not just always-true.
    expect(mechanismLivenessIsNotFleetLiveness(true, true)).toBe(false);
    expect(mechanismLivenessIsNotFleetLiveness(false, false)).toBe(false);
  });
});

// ───────────────────────── age ─────────────────────────

describe('age', () => {
  it('an unreported age is an em dash', () => {
    expect(ageLabel(null)).toBe(UNMEASURED);
  });

  it('a MEASURED zero age is "just now", not an em dash', () => {
    expect(ageLabel(0)).toBe('just now');
    expect(ageLabel(0)).not.toBe(UNMEASURED);
  });

  it('scales', () => {
    expect(ageLabel(30)).toBe('30s ago');
    expect(ageLabel(600)).toBe('10m ago');
    expect(ageLabel(7200)).toBe('2h ago');
    expect(ageLabel(950400)).toBe('11d ago');
  });
});

// ─────────────────── render-level properties, as source gates ───────────────────

describe('the panel states its scope on the surface, not in a comment', () => {
  it('renders the backend MECHANISM_CLAIM verbatim as data', () => {
    // The backend ships `MechanismVerdict.claim` as DATA precisely because a reader who
    // has to infer the scope infers the wrong one. Interpolating it is the whole point;
    // paraphrasing it in JSX would drift from the backend's wording.
    expect(panelSource).toContain('{verdict.claim}');
    expect(panelSource).toContain('data-testid="guardrail-mechanism-claim"');
  });

  it('marks the mechanism panel as NOT a statement about this estate', () => {
    expect(panelSource).toContain('not this estate');
  });

  it('labels the fleet panel scope explicitly too, so the pair is symmetric', () => {
    expect(panelSource).toContain('own guardrails');
    expect(panelSource).toContain('data-testid="guardrail-fleet-panel"');
  });

  it('renders fleet_untested_dimensions, so a dimension nobody tested is visible', () => {
    // `census.by_dimension` lists the dimensions that RAN. Without this panel nothing
    // would say a further, untested one exists.
    expect(panelSource).toContain('fleet_untested_dimensions');
    expect(panelSource).toContain('data-testid="guardrail-untested-dimensions"');
  });

  it('states that an absent run is NOT a pass rate of 0', () => {
    expect(panelSource).toContain('not a pass rate of 0');
    expect(panelSource).toContain('data-testid="guardrail-fleet-no-run"');
  });

  it('states that an absent mechanism verdict is NOT a failure', () => {
    expect(panelSource).toContain('Never measured — not failed');
  });

  it('discloses that efficacy is not coverage', () => {
    expect(panelSource).toContain('Efficacy is not coverage');
    expect(panelSource).toContain('coverage_claim');
  });

  it('keeps BOTH arms — the measured one and the absence one', () => {
    // Both partitions were populated on 2026-10-26, so the measured arm is now the one a
    // demo shows. That is exactly when the absence arm is most likely to be deleted as
    // dead code, and it is not dead: it is the only state on any deployment where the
    // probe has never run, and the state this one returns to after the 48h horizon.
    expect(panelSource).toContain('data-testid="guardrail-fleet-no-run"');
    expect(panelSource).toContain('run === null');
    // …and the measured arm renders the census rather than only the absence text.
    expect(panelSource).toContain('<CensusPanel census={run.census} />');
  });

  it('scopes the cumulative spend figure to FLEET runs, which is all it sums', () => {
    // `cumulative_cost` is summed from the FLEET partition's window only; the mechanism
    // run's metered cost lives under `GUARDRAIL_MECHANISM_RUN` and is not in it. An
    // unqualified "cumulative spend" reads as total probe spend and understates it.
    expect(panelSource).toContain('Cumulative fleet-run spend');
    expect(panelSource).toContain('NOT in this total');
  });
});

describe('the panel binds each badge through scopeOf, so the scope is greppable', () => {
  it('passes the fleet scope for the fleet badge', () => {
    expect(panelSource).toContain("scopeOf('fleet', data.live");
  });

  it('passes the mechanism scope for the mechanism badge', () => {
    expect(panelSource).toContain("scopeOf('mechanism', fleetLive, verdict.live)");
  });

  it('every LiveDataBadge carries a live prop', () => {
    // The hub-wide ratchet (`test_ops_live_badges_are_wired.test.ts`) also covers this
    // file, but it cannot tell WHICH flag a `live=` names. Asserted here as well so this
    // file's own suite fails if a badge is added unwired.
    const tags = openingTags(panelSource, 'LiveDataBadge');
    expect(tags.length).toBeGreaterThanOrEqual(2);
    for (const tag of tags) {
      expect(tag, `unwired badge: ${tag}`).toContain('live=');
    }
  });

  it('never badges an absence with LiveDataBadge live={false}', () => {
    // `LiveDataBadge` with `live={false}` delegates to `MockDataBadge` titled "Demo data
    // for illustration". On a surface whose dominant state is "nothing is stored" that
    // would claim seeded data exists where there is none, so the absence arms use an
    // explicit not-measured state instead.
    expect(panelSource).not.toContain('live={false}');
  });
});

describe('the panel gates loading per panel and does not fall through', () => {
  it('uses `loading && !data`, never bare `loading`', () => {
    expect(panelSource).toContain('loading && !data');
  });

  it('a failed read renders neither a pass nor a failure', () => {
    expect(panelSource).toContain('data-testid="guardrail-efficacy-error"');
    expect(panelSource).toContain('not a pass and not a');
  });

  it('tests pass_rate with === null rather than truthiness', () => {
    expect(panelSource).toContain('run.census.pass_rate === null');
  });
});
