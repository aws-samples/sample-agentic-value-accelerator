/**
 * THE SUB-CRITERION COUNT MUST BE DERIVED, AND THE TWO POPULATIONS MUST AGREE.
 *
 * WHY THIS GATE EXISTS, measured 2026-11-30. The backend's `Scores` docstring said "all 25
 * sub-criterion scores" while the six dimension models declared 5+5+5+5+3+3 = 26, and
 * `UseCaseDrawer` rendered the wrong number AT THE USER as its step label: "Score 25
 * sub-criteria" over a form with 26 inputs. Four artefacts said 25, nineteen said 26, and one
 * of the nineteen is the approval-gate requirement that acts on it (REQ-07, `_eval_risk_tier`,
 * which refuses to report a risk tier while all 26 are untouched).
 *
 * THE PART THAT MAKES IT A GATE RATHER THAN A FIX. The discrepancy had ALREADY BEEN MEASURED.
 * `components/govern/README.md` carried the correct arithmetic in a parenthesis - someone
 * counted 5+5+5+5+3+3, wrote 26 down, and left both the docstring and the rendered string
 * saying 25. So the failure was never ignorance of the number; it was a correction parked in
 * prose next to the code instead of applied to it. That is CLAUDE.md's rule 4, and the only
 * thing that stops a fourth re-introduction is a check that fails.
 *
 * TWO INDEPENDENT POPULATIONS, which is what makes this more than a cardinality pin:
 *   - `SUB_CRITERIA`    - what the form ITERATES to render inputs.
 *   - `DEFAULT_SCORES`  - what seeds drawer state and what gets POSTed.
 * They are maintained for the app, not for this test, and they must agree. A disagreement
 * means the form renders a criterion with no score behind it (a slider that saves nothing) or
 * holds a score no input can reach (a value the user cannot change). Neither is visible to
 * the typechecker, because both are indexed by string.
 *
 * STATED LIMIT, so this is not oversold: this file CANNOT see the backend. `Scores` in
 * `backend/src/models/prioritization.py` is the real authority, and a Python-side gate is what
 * would pin the two halves together. This checks the frontend is self-consistent and that the
 * rendered label is derived - it would still pass if the backend grew a 27th sub-score.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SCORES,
  SUB_CRITERIA,
  SUB_CRITERION_COUNT,
} from '../components/prioritization/types';

const DRAWER = join(
  process.cwd(), 'src', 'components', 'prioritization', 'UseCaseDrawer.tsx',
);
const TYPES = join(process.cwd(), 'src', 'components', 'prioritization', 'types.ts');

const drawerRaw = readFileSync(DRAWER, 'utf8');
const typesRaw = readFileSync(TYPES, 'utf8');

/** Comments stripped, so no assertion is satisfied by the prose describing the code. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const drawerCode = codeOnly(drawerRaw);
const typesCode = codeOnly(typesRaw);

/**
 * `PrioritizationScores` is a struct of named dimension objects, not an index signature, so
 * it does not overlap `Record<string, …>` and tsc rejects a direct cast (TS2352). Going
 * through `unknown` is the documented escape and is sound HERE because every assertion below
 * is about the object's SHAPE - which is precisely what the nominal type cannot express.
 */
type ScoreMap = Record<string, Record<string, number>>;

const asScoreMap = (s: typeof DEFAULT_SCORES): ScoreMap => s as unknown as ScoreMap;

function leafCount(obj: ScoreMap): number {
  return Object.values(obj).reduce<number>(
    (n, dim) => n + Object.keys(dim).length,
    0,
  );
}

describe('the sub-criterion count is derived from the model', () => {
  it('counts the leaves of DEFAULT_SCORES rather than carrying a literal', () => {
    // Computed here the same way the constant does, but from the IMPORTED object - so if the
    // constant were replaced by a literal that happens to be right today, this still passes
    // and the source assertion below is what catches it. Both are needed.
    expect(SUB_CRITERION_COUNT).toBe(leafCount(asScoreMap(DEFAULT_SCORES)));
  });

  it('and that count is 26 on this model, which is the number REQ-07 reports', () => {
    // A CARDINALITY PIN, and it is deliberate rather than lazy. The derivation above would be
    // satisfied by a model with ANY number of sub-criteria, including zero - `leafCount({})`
    // is 0 and would equal a constant that also computed 0. Pinning the value means a
    // dimension silently losing its fields shows up here, and it ties this file to the
    // backend figure (`gate_service.py` REQ-07: "every one of this use case's 26 sub-scores")
    // that this test cannot otherwise reach.
    expect(SUB_CRITERION_COUNT).toBe(26);
  });

  it('the two independent populations agree', () => {
    // SUB_CRITERIA is what the form iterates; DEFAULT_SCORES is what it saves.
    const criteriaLeaves = Object.values(SUB_CRITERIA).reduce((n, list) => n + list.length, 0);
    expect(
      criteriaLeaves,
      'SUB_CRITERIA and DEFAULT_SCORES disagree, so the scoring form either renders an input ' +
        'that saves nothing or holds a score no input can reach - neither is visible to tsc, ' +
        'because both are indexed by string',
    ).toBe(SUB_CRITERION_COUNT);
  });

  it('and they agree DIMENSION BY DIMENSION, not just in total', () => {
    // A TOTAL CAN BALANCE WHILE BEING WRONG TWICE. Moving a criterion from
    // `strategic_alignment` into `business_value` in one population and not the other keeps
    // both totals at 26 while mismatching two dimensions - the form would render six
    // business-value inputs against five stored scores, and drop one. Checked per key.
    for (const [dimension, list] of Object.entries(SUB_CRITERIA)) {
      const stored = asScoreMap(DEFAULT_SCORES)[dimension];
      expect(stored, `SUB_CRITERIA has dimension '${dimension}' and DEFAULT_SCORES does not`)
        .toBeTruthy();
      expect(
        Object.keys(stored).sort(),
        `dimension '${dimension}': the criteria the form renders and the scores it saves are ` +
          'not the same set',
      ).toEqual(list.map((c) => c.key).sort());
    }
    // Both directions: a dimension present in DEFAULT_SCORES but absent from SUB_CRITERIA
    // would hold scores with no inputs at all, and the loop above cannot see it.
    expect(Object.keys(DEFAULT_SCORES).sort()).toEqual(Object.keys(SUB_CRITERIA).sort());
  });
});

describe('the rendered step label does not carry a hardcoded count', () => {
  it('interpolates SUB_CRITERION_COUNT instead of a literal number', () => {
    expect(
      drawerCode,
      'the scoring step label no longer interpolates SUB_CRITERION_COUNT, so the number the ' +
        'user reads can drift from the form they are filling in - which is exactly the defect ' +
        'this gate was written for ("Score 25 sub-criteria" over 26 inputs)',
    ).toMatch(/Score \$\{SUB_CRITERION_COUNT\} sub-criteria/);
  });

  it('and no literal sub-criteria count is rendered anywhere in the drawer', () => {
    // OVER COMMENT-STRIPPED SOURCE, and that is load-bearing here: this file's own docblock
    // and the drawer's both quote the string "Score 25 sub-criteria" while explaining the fix.
    // A raw-source check would be RED for documenting its own correction, which a good
    // correction must do. That trap is recorded four times in this repo.
    expect(
      drawerCode,
      'a literal sub-criteria count is rendered in the drawer',
    ).not.toMatch(/\d+\s+sub-criteri/i);
  });

  it('the constant itself is computed, not assigned a number', () => {
    // The whole point is that the value comes from the model. An assignment like
    // `SUB_CRITERION_COUNT = 26` would satisfy every numeric assertion above.
    expect(
      typesCode,
      'SUB_CRITERION_COUNT is assigned a literal rather than derived from DEFAULT_SCORES',
    ).toMatch(/SUB_CRITERION_COUNT[^=]*=\s*Object\.values\(DEFAULT_SCORES\)/);
    expect(typesCode).not.toMatch(/SUB_CRITERION_COUNT[^=]*=\s*\d+\s*;/);
  });
});
