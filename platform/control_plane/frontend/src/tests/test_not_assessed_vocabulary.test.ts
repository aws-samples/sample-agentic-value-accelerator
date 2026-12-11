/**
 * An UNASSESSED control must not render as NOT APPLICABLE, and 0/0 must not render as 0%.
 *
 * Both defects came from the same change. Thirty-five `aws-rai-lens` controls moved from
 * seeded `pass` literals to `not-started` once the backend was found to be measuring none
 * of them (see test_compliance_unearned_pass.test.ts), and two surfaces then started lying
 * in the opposite direction:
 *
 *  1. `STATUS_CONFIG['not-started'].label` was the string `'N/A'`, so the Compliance Center
 *     stats row read "N/A 35". "Not applicable" says the obligation does not bind this
 *     estate; these are thirty-five applicable responsible-AI obligations that nobody has
 *     assessed. One config drives four surfaces there (filter tiles, per-control badge,
 *     status dropdown, CSV Status column), so the wrong word appeared in an exported audit
 *     artifact too.
 *
 *  2. The framework percentage was `Math.round((pass / (total - notStarted)) * 100) || 0`.
 *     With every control `not-started` that is 0/0 → NaN → `|| 0`, publishing a 0%
 *     headline in 3xl type. A reader cannot tell it from a framework where every control
 *     WAS assessed and none passed — the strongest possible failure claim, asserted about
 *     an estate nobody looked at.
 *
 * Both are one-token regressions ('N/A' is shorter than 'Not Assessed'; `|| 0` is shorter
 * than a null check) and both are invisible on screen once reintroduced, which is why the
 * word and the null are pinned here rather than left to review.
 *
 * Pure imports only — Vitest in this repo has no jsdom, which is why the label map and the
 * percentage live in controlBasis.ts rather than inline in ComplianceCenter.tsx.
 */

import { describe, it, expect } from 'vitest';
import {
  CONTROL_STATUS_LABELS,
  checklistCompletenessPct,
  tallyChecklist,
} from '../components/govern/controlBasis';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';

describe('an unassessed control is not labelled not-applicable', () => {
  it('spells not-started as "Not Assessed"', () => {
    expect(CONTROL_STATUS_LABELS['not-started']).toBe('Not Assessed');
  });

  it('never uses an "N/A" or "not applicable" wording for not-started', () => {
    const label = CONTROL_STATUS_LABELS['not-started'].toLowerCase();
    // Both spellings of the wrong claim, plus the abbreviation that started it.
    expect(label).not.toContain('n/a');
    expect(label).not.toContain('not applicable');
    expect(label).not.toContain('inapplicable');
  });

  it('keeps the other three labels, so the fix did not reword the whole vocabulary', () => {
    expect(CONTROL_STATUS_LABELS['pass']).toBe('Compliant');
    expect(CONTROL_STATUS_LABELS['in-progress']).toBe('In Progress');
    expect(CONTROL_STATUS_LABELS['fail']).toBe('Gap');
  });
});

describe('checklistCompletenessPct: 0/0 is null, not 0%', () => {
  it('returns null when every control is not-started', () => {
    // The aws-rai-lens shape: 35 controls, 0 pass, 35 not-started.
    expect(checklistCompletenessPct(0, 35, 35)).toBeNull();
  });

  it('returns null rather than 0 for an empty framework', () => {
    expect(checklistCompletenessPct(0, 0, 0)).toBeNull();
  });

  it('distinguishes "nothing assessed" from "assessed and all failing"', () => {
    const nothingAssessed = checklistCompletenessPct(0, 35, 35);
    const allAssessedAllFailing = checklistCompletenessPct(0, 35, 0);
    // The defect was that these two were the same value.
    expect(nothingAssessed).toBeNull();
    expect(allAssessedAllFailing).toBe(0);
    expect(nothingAssessed).not.toBe(allAssessedAllFailing);
  });

  it('is arithmetically unchanged for a partly assessed framework', () => {
    // 12 assessed of 35, 0 passing — the state once the twelve joined rows merge.
    expect(checklistCompletenessPct(0, 35, 23)).toBe(0);
    // A measured pass rate still rounds the way it always did.
    expect(checklistCompletenessPct(3, 10, 0)).toBe(30);
    expect(checklistCompletenessPct(1, 4, 1)).toBe(33);
    expect(checklistCompletenessPct(7, 7, 0)).toBe(100);
  });

  it('never returns NaN, which is what the `|| 0` guard existed to swallow', () => {
    for (const [pass, total, notStarted] of [
      [0, 0, 0],
      [0, 5, 5],
      [0, 5, 9], // notStarted > total: nonsense input, still must not produce a number
    ] as const) {
      const result = checklistCompletenessPct(pass, total, notStarted);
      expect(result === null || Number.isFinite(result)).toBe(true);
    }
  });
});

describe('the real catalog still exercises both branches', () => {
  it('has NO framework with anything assessed, so the null arm is the catalog answer', () => {
    const perFramework = COMPLIANCE_CENTER_FRAMEWORKS.map((fw) => {
      const t = tallyChecklist([fw]);
      return { id: fw.id, pct: checklistCompletenessPct(t.pass, t.total, t.notStarted) };
    });
    const unassessed = perFramework.filter((f) => f.pct === null);
    // Was "at least one" (aws-rai-lens). It is now ALL FIFTEEN: every seeded status became
    // `'not-started'` on 2026-10-26, because the catalog states the obligation and never a
    // verdict. Asserted as the full set, by id, so a framework re-acquiring a seeded pass
    // fails here and names itself.
    expect(unassessed.map((f) => f.id).sort()).toEqual(
      COMPLIANCE_CENTER_FRAMEWORKS.map((fw) => fw.id).sort()
    );
  });

  // PAIRED PRESENCE ASSERTION. The test above now passes for a reason that would ALSO hold
  // if `checklistCompletenessPct` were stubbed to `() => null`, and the test it replaced
  // ("leaves the other frameworks with a real percentage") was the thing keeping the number
  // arm honest. Deleting it outright would have left the non-null branch unexercised — an
  // absence assertion with nothing to prove the function can still answer.
  //
  // So the number arm is proven here instead, on the shape the catalog takes AFTER a merge
  // point supplies verdicts, which is the only way a real percentage is ever reached now.
  it('still returns a real percentage once verdicts are merged in', () => {
    const base = COMPLIANCE_CENTER_FRAMEWORKS[0];
    const ids = base.categories.flatMap((c) => c.controls).map((c) => c.id);
    expect(ids.length).toBeGreaterThan(3);

    // Stand in for useComplianceAttestations' merge: give four controls a stored verdict,
    // three passing, and leave the rest not-assessed.
    const merged = {
      categories: base.categories.map((cat) => ({
        controls: cat.controls.map((c) => {
          const i = ids.indexOf(c.id);
          if (i === 0 || i === 1 || i === 2) return { ...c, status: 'pass' };
          if (i === 3) return { ...c, status: 'fail' };
          return c;
        }),
      })),
    };

    const t = tallyChecklist([merged]);
    expect(t.notStarted).toBe(t.total - 4);
    expect(t.applicable).toBe(4);
    const pct = checklistCompletenessPct(t.pass, t.total, t.notStarted);
    // 3 of the 4 assessed pass. The unassessed remainder is in NEITHER side of the
    // fraction, which is what makes 75 the honest figure rather than 3/total.
    expect(pct).toBe(75);
  });
});
