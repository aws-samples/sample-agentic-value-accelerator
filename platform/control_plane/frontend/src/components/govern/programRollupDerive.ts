/**
 * programRollupDerive — what the "Your governance program" ring is allowed to say.
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * THE DEFECT THIS EXISTS TO FIX
 * ──────────────────────────────────────────────────────────────────────────────
 * `ProgramProgress` rendered a ring captioned **"Completeness across the six-step
 * program, graded from live platform signals"** off `programCompleteness(graded)`.
 * Two separate misstatements, both introduced the moment `gradeProgram` started
 * EXCLUDING unmeasured steps:
 *
 * 1. THE CAPTION NAMED THE WRONG DENOMINATOR. `programCompletenessBasis` averages the
 *    steps that could be GRADED, not the six steps. With four steps not-assessed the
 *    ring printed the mean of the surviving two and still called it "across the
 *    six-step program" — a completeness claim over four steps nobody looked at.
 *
 * 2. A FULLY FABRICATED ROLL-UP RENDERED `0%` AND "Ad-hoc". `programCompleteness` is
 *    `programCompletenessBasis(...).completeness ?? 0` — deliberately numeric, with the
 *    nullable answer carried alongside in `basis.fabricated`, exactly as the aggregator
 *    kept `trustScore` numeric beside `trustScoreBasis`. `ProgramProgress` read the
 *    number and dropped the basis, so a total backend outage produced `0%` in red and
 *    `maturityFor(0)` → the `Ad-hoc` stage, labelled "No formal AI governance". That is
 *    a GRADE WHERE NONE WAS EARNED: it reads as a measured finding about the customer's
 *    program when the only finding is that AVA read nothing. It is the same renderer
 *    trap as `ScorecardStrip`'s ternary falling through to `NO GO`, and as
 *    `nextBestAction` returning null making this very panel declare the program
 *    complete — a reassuring (or here, damning) verdict assembled out of an absence.
 *
 * House rule: an unmeasured input is EXCLUDED — never defaulted, never zeroed, never
 * graded. So the ring has a fourth state, and this module is where it is decided.
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * WHY A SEPARATE PURE MODULE
 * ──────────────────────────────────────────────────────────────────────────────
 * vitest here runs with no jsdom, so `ProgramProgress` cannot be rendered and the two
 * rules above are not verifiable in a component body. Deriving them here makes them
 * assertable — the established pattern in this module (`policyDriftDerive`,
 * `governanceSourceLiveness`, `dataGovernanceDerive`). See
 * `src/tests/test_program_rollup_not_assessed.test.ts`.
 *
 * `governProgram.ts` is deliberately NOT changed: `programCompletenessBasis` was already
 * exported and tested for precisely this consumer, and `programCompleteness`'s `?? 0`
 * remains correct for any caller that genuinely wants a number. The fix belongs in the
 * renderer, which is the thing that was making the claim.
 */
import {
  MATURITY_STAGES,
  maturityFor,
  programCompletenessBasis,
  type GradedStep,
  type MaturityStage,
} from './governProgram';
import type { ScoreBasis } from './governanceSourceLiveness';

/**
 * Slate-500 — the same value `governProgram` uses for a not-assessed step's colour, so
 * "nobody looked" is one colour across the step chips and the ring. Never emerald (a
 * reassuring verdict) and never the red `0%` arm (a damning one).
 */
export const ROLLUP_NOT_ASSESSED_COLOR = '#64748b';

/** Em dash. What the ring centre prints instead of a percentage. */
export const NOT_ASSESSED_DISPLAY = '—';

export interface ProgramRollup {
  /** At least one step could be graded. `false` ⇒ render the not-assessed state. */
  assessed: boolean;
  /**
   * 0..100 over the GRADED steps only, or `null` when none could be graded.
   * `null` is not 0 and must never be coalesced to one for display.
   */
  completeness: number | null;
  /** The ring centre: `"67%"` or `"—"`. */
  display: string;
  /**
   * Arc length as a 0..1 fraction. `0` when not assessed, which draws an EMPTY ring —
   * the same pixels a measured 0% would draw, which is why `display` and `caption`
   * carry the distinction and the arc alone never does.
   */
  fraction: number;
  /** Ring stroke colour. Slate when not assessed. */
  color: string;
  /**
   * The computed maturity stage, or `null` when nothing was graded. `maturityFor(0)`
   * returns the `Ad-hoc` stage, so passing an unmeasured roll-up through it manufactures
   * a maturity verdict; this returns `null` instead and the ladder renders no active rung.
   */
  maturity: MaturityStage | null;
  /** `"Managed"`, or `"Not assessed"`. Safe to render directly. */
  maturityLabel: string;
  /** Colour for `maturityLabel`. Slate when not assessed. */
  maturityColor: string;
  /** Steps that contributed to the average. */
  stepsGraded: number;
  /** Steps attempted — the six of the program spine. */
  stepsTotal: number;
  /** Titles of the steps left out of the average, in order. */
  excluded: string[];
  /** Steps whose grade is exactly `complete`. A subset of `stepsGraded`. */
  stepsComplete: number;
  /** Steps whose grade is exactly `partial`. */
  stepsPartial: number;
  /**
   * What the ring averages, in words, with the real denominator. Rendered verbatim as
   * the caption so the sentence cannot drift from the arithmetic.
   */
  caption: string;
  /** The underlying basis, so a consumer can report the split itself. */
  basis: ScoreBasis;
}

/** `["Discover", "Assess"]` → `"Discover and Assess"`; 3+ → `"A, B and C"`. */
function listNames(names: string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The caption. Three arms, and the not-assessed arm says what is NOT being claimed.
 *
 * Every arm names the denominator the average was actually taken over, because that is
 * the specific thing the old wording got wrong.
 */
function captionFor(graded: number, total: number, excluded: string[]): string {
  if (graded === 0) {
    return total === 0
      ? 'Not assessed — there are no program steps to grade.'
      : `Not assessed — none of the ${total} program steps could be graded, because no ` +
        'signal behind any of them was measured. This is not 0% completeness: nothing ' +
        'was measured in either direction.';
  }
  if (excluded.length === 0) {
    return `Average completeness across all ${total} program steps, graded from live platform signals.`;
  }
  return (
    `Average completeness across the ${graded} of ${total} program steps that could be ` +
    `graded, from live platform signals. ${listNames(excluded)} ` +
    `${excluded.length === 1 ? 'is' : 'are'} EXCLUDED — not measured, so not counted as 0%.`
  );
}

/**
 * Colour by the same cuts `maturityFor` uses (90 / 60 / 25), so the ring colour and the
 * maturity rung can never disagree. Slate for not assessed.
 */
function colorFor(completeness: number | null): string {
  if (completeness === null) return ROLLUP_NOT_ASSESSED_COLOR;
  if (completeness >= 90) return '#10b981';
  if (completeness >= 60) return '#3b82f6';
  if (completeness >= 25) return '#f59e0b';
  return '#ef4444';
}

/**
 * Reduce the graded steps into everything the ring, the maturity ladder and the
 * collapsed summary bar are allowed to render.
 *
 * Pure: same input → same output. No React, no DOM.
 */
export function programRollup(graded: GradedStep[]): ProgramRollup {
  const { completeness, basis } = programCompletenessBasis(graded);
  // `completeness === null` and `basis.fabricated` are the same fact from two directions;
  // read the value, and assert the invariant rather than trusting either alone.
  const assessed = completeness !== null;
  const maturity = assessed ? maturityFor(completeness) : null;

  return {
    assessed,
    completeness,
    display: assessed ? `${completeness}%` : NOT_ASSESSED_DISPLAY,
    fraction: assessed ? Math.max(0, Math.min(1, completeness / 100)) : 0,
    color: colorFor(completeness),
    maturity,
    maturityLabel: maturity ? maturity.label : 'Not assessed',
    maturityColor: maturity ? maturity.color : ROLLUP_NOT_ASSESSED_COLOR,
    stepsGraded: basis.termsMeasured,
    stepsTotal: basis.termsTotal,
    excluded: basis.excluded,
    stepsComplete: graded.filter(g => g.grade === 'complete').length,
    stepsPartial: graded.filter(g => g.grade === 'partial').length,
    caption: captionFor(basis.termsMeasured, basis.termsTotal, basis.excluded),
    basis,
  };
}

/**
 * The maturity ladder's rungs, with the active one marked.
 *
 * Extracted so "no rung is active when nothing was graded" is assertable. A ladder that
 * highlights `Ad-hoc` for an unread program is the fabricated-verdict defect wearing a
 * different widget.
 */
export function maturityLadder(
  rollup: ProgramRollup,
): { stage: MaturityStage; active: boolean }[] {
  return MATURITY_STAGES.map(stage => ({
    stage,
    active: rollup.maturity !== null && stage.key === rollup.maturity.key,
  }));
}
