/**
 * THE PROGRAM RING: a grade where none was earned, under a caption that named the wrong
 * denominator.
 *
 * `ProgramProgress` rendered a ring captioned "Completeness across the six-step program,
 * graded from live platform signals" off `programCompleteness(graded)`. Two defects, both
 * created the moment `gradeProgram` started EXCLUDING unmeasured steps rather than
 * zeroing them:
 *
 * 1. `programCompletenessBasis` averages the steps that could be GRADED. With four steps
 *    not-assessed the ring printed the mean of the surviving two and still called it
 *    "across the six-step program".
 *
 * 2. `programCompleteness` is `programCompletenessBasis(...).completeness ?? 0`. The
 *    renderer took the number and dropped the basis, so a roll-up in which NOTHING could
 *    be graded rendered `0%` in red and `maturityFor(0)` → the `Ad-hoc` stage, labelled
 *    "No formal AI governance". An unmeasured program was published as a damning verdict
 *    about the customer's program. Same shape as `ScorecardStrip`'s ternary falling
 *    through to `NO GO`, and as `nextBestAction` returning null making this panel
 *    congratulate the reader.
 *
 * vitest here runs with no jsdom, so `ProgramProgress` cannot be rendered. The decisions
 * it now makes live in `programRollupDerive.ts` precisely so they are assertable — the
 * established pattern in this module (`policyDriftDerive`, `governanceSourceLiveness`).
 *
 * `governProgram.ts` is untouched: `programCompletenessBasis` was already exported and
 * tested for exactly this consumer.
 */

import { describe, it, expect } from 'vitest';
import {
  programRollup,
  maturityLadder,
  ROLLUP_NOT_ASSESSED_COLOR,
  NOT_ASSESSED_DISPLAY,
} from '../components/govern/programRollupDerive';
import {
  PROGRAM_STEPS,
  MATURITY_STAGES,
  maturityFor,
  programCompleteness,
  type GradedStep,
  type StepGrade,
} from '../components/govern/governProgram';

/**
 * A `GradedStep` at a chosen grade. Only the fields the roll-up reads matter, so the rest
 * are filled from the real spine definition rather than invented.
 */
function step(index: number, grade: StepGrade, score: number): GradedStep {
  const def = PROGRAM_STEPS[index];
  const notAssessed = grade === 'not-assessed';
  return {
    ...def,
    status: notAssessed ? 'empty' : grade,
    grade,
    assessed: !notAssessed,
    score: notAssessed ? 0 : score,
    basis: {
      termsMeasured: notAssessed ? 0 : 1,
      termsTotal: 1,
      terms: notAssessed ? [] : [def.title],
      excluded: notAssessed ? [def.title] : [],
      fabricated: notAssessed,
    },
    unmeasured: [],
    metric: notAssessed ? 'not measured' : 'measured',
    action: notAssessed ? 'Restore the read' : undefined,
  };
}

/** All six steps not-assessed — the total-outage case. */
const allUnassessed = (): GradedStep[] =>
  PROGRAM_STEPS.map((_, i) => step(i, 'not-assessed', 0));

/** All six complete. */
const allComplete = (): GradedStep[] => PROGRAM_STEPS.map((_, i) => step(i, 'complete', 1));

describe('zero graded steps must render NOT ASSESSED, never 0%', () => {
  it('reports assessed:false and a null completeness, not a zero', () => {
    const r = programRollup(allUnassessed());
    expect(r.assessed).toBe(false);
    expect(r.completeness).toBeNull();
    expect(r.stepsGraded).toBe(0);
    expect(r.stepsTotal).toBe(6);
    expect(r.basis.fabricated).toBe(true);
  });

  it('prints an em dash in the ring centre, and never the string "0%"', () => {
    const r = programRollup(allUnassessed());
    expect(r.display).toBe(NOT_ASSESSED_DISPLAY);
    expect(r.display).not.toBe('0%');
    expect(r.display).not.toContain('0');
  });

  it('draws an empty arc in slate — not the red 0% arm', () => {
    const r = programRollup(allUnassessed());
    expect(r.fraction).toBe(0);
    expect(r.color).toBe(ROLLUP_NOT_ASSESSED_COLOR);
    // The red arm is what a measured 0% gets. It must not be reachable from an
    // unmeasured roll-up.
    expect(r.color).not.toBe('#ef4444');
    expect(programRollup([step(0, 'empty', 0)]).color).toBe('#ef4444');
  });

  it('earns NO maturity stage — Ad-hoc is a verdict, not an absence', () => {
    const r = programRollup(allUnassessed());
    expect(r.maturity).toBeNull();
    expect(r.maturityLabel).toBe('Not assessed');
    expect(r.maturityColor).toBe(ROLLUP_NOT_ASSESSED_COLOR);
    // The value the OLD renderer would have shown, pinned so the regression is named.
    expect(maturityFor(programCompleteness(allUnassessed())).label).toBe('Ad-hoc');
    expect(r.maturityLabel).not.toBe('Ad-hoc');
  });

  it('highlights no rung on the maturity ladder', () => {
    const ladder = maturityLadder(programRollup(allUnassessed()));
    expect(ladder).toHaveLength(MATURITY_STAGES.length);
    expect(ladder.filter(x => x.active)).toHaveLength(0);
  });

  it('says in words that this is not 0% completeness', () => {
    const c = programRollup(allUnassessed()).caption;
    expect(c).toContain('Not assessed');
    expect(c).toContain('none of the 6 program steps could be graded');
    expect(c).toContain('not 0% completeness');
  });
});

describe('the caption must name the denominator that was actually averaged', () => {
  it('claims all six only when all six were graded', () => {
    const r = programRollup(allComplete());
    expect(r.completeness).toBe(100);
    expect(r.stepsGraded).toBe(6);
    expect(r.caption).toBe(
      'Average completeness across all 6 program steps, graded from live platform signals.',
    );
    expect(r.excluded).toEqual([]);
  });

  it('states the shrunken denominator and NAMES the excluded steps when some are unread', () => {
    // Two graded (one complete, one half), four not-assessed. The average is over TWO.
    const graded = [
      step(0, 'complete', 1),
      step(1, 'partial', 0.5),
      step(2, 'not-assessed', 0),
      step(3, 'not-assessed', 0),
      step(4, 'not-assessed', 0),
      step(5, 'not-assessed', 0),
    ];
    const r = programRollup(graded);

    // (100 + 50) / 2 = 75 — over two steps, NOT over six.
    expect(r.completeness).toBe(75);
    expect(r.stepsGraded).toBe(2);
    expect(r.stepsTotal).toBe(6);

    expect(r.caption).toContain('across the 2 of 6 program steps that could be graded');
    expect(r.caption).toContain('EXCLUDED');
    for (const title of ['Assess', 'Govern', 'Monitor', 'Report']) {
      expect(r.caption).toContain(title);
    }

    // THE OLD WORDING, pinned as forbidden: it asserted a completeness over six steps
    // while averaging two.
    expect(r.caption).not.toContain('across the six-step program');
    expect(r.caption).not.toContain('all 6 program steps');
  });

  it('uses the singular verb for exactly one excluded step', () => {
    const graded = PROGRAM_STEPS.map((_, i) =>
      i === 5 ? step(i, 'not-assessed', 0) : step(i, 'complete', 1),
    );
    const r = programRollup(graded);
    expect(r.stepsGraded).toBe(5);
    expect(r.caption).toContain('across the 5 of 6 program steps that could be graded');
    expect(r.caption).toContain('Report is EXCLUDED');
  });

  it('never claims a larger denominator than it averaged, at any mix', () => {
    const grades: StepGrade[] = ['complete', 'partial', 'empty', 'not-assessed'];
    for (const g of grades) {
      for (let n = 0; n <= 6; n++) {
        const graded = PROGRAM_STEPS.map((_, i) =>
          i < n ? step(i, g, g === 'complete' ? 1 : 0.5) : step(i, 'not-assessed', 0),
        );
        const r = programRollup(graded);
        expect(r.stepsGraded).toBeLessThanOrEqual(r.stepsTotal);
        // The only arm allowed to claim "all 6" is the one where nothing was excluded.
        if (r.caption.includes('all 6 program steps')) {
          expect(r.excluded).toEqual([]);
          expect(r.stepsGraded).toBe(6);
        }
        // A null completeness and an "assessed" caption can never co-occur.
        if (r.completeness === null) {
          expect(r.assessed).toBe(false);
          expect(r.caption).toContain('Not assessed');
          expect(r.maturity).toBeNull();
        }
      }
    }
  });
});

describe('step counts come from grade, not from the legacy status field', () => {
  it('does not fold not-assessed steps into "not started"', () => {
    const graded = [
      step(0, 'complete', 1),
      step(1, 'empty', 0),
      step(2, 'not-assessed', 0),
      step(3, 'not-assessed', 0),
      step(4, 'partial', 0.4),
      step(5, 'partial', 0.6),
    ];
    const r = programRollup(graded);
    expect(r.stepsComplete).toBe(1);
    expect(r.stepsPartial).toBe(2);
    // Both not-assessed steps carry `status: 'empty'`, so a status-keyed count would
    // have reported three "not started" steps and hidden the two unread ones.
    expect(graded.filter(s => s.status === 'empty')).toHaveLength(3);
    expect(graded.filter(s => s.grade === 'not-assessed')).toHaveLength(2);
    expect(r.stepsGraded).toBe(4);
  });
});

describe('an empty step list is not a completed program', () => {
  it('reports not-assessed rather than 0% or 100%', () => {
    const r = programRollup([]);
    expect(r.assessed).toBe(false);
    expect(r.completeness).toBeNull();
    expect(r.display).toBe(NOT_ASSESSED_DISPLAY);
    expect(r.maturity).toBeNull();
    expect(r.stepsTotal).toBe(0);
    expect(r.caption).toContain('Not assessed');
  });
});
