/**
 * Tests for `components/govern/controlBasis.ts` and the honesty invariants it exists to
 * hold for the Compliance Center.
 *
 * The defect these guard against is not an arithmetic slip, it is a category error:
 * counting seeded status literals as if they were measurements. So the assertions are
 * mostly STRUCTURAL rather than numeric — a test that hardcodes "826 controls, 680 pass"
 * is the same stale-literal pattern that produced the "24 of 806 controls are measured"
 * comment this work had to correct (826 now, and 14 of them, not 24).
 *
 *   1. A control with no provenance fields reads as `seeded`, never as unknown.
 *   2. `backed` is `measured + attested` and nothing else — a seeded row can never be
 *      counted into coverage, whatever its status says.
 *   3. Coverage asks "did we look?", so a measured `fail` counts exactly as a measured
 *      `pass` does. A function that scored instead of counted would fail this.
 *   4. The two tallies are independent: provenance never moves the checklist number, and
 *      status never moves the coverage number. This is what makes them unblendable.
 *   5. THE CATALOG CARRIES NO BASIS. `COMPLIANCE_CENTER_FRAMEWORKS` is reference data;
 *      every one of its controls must tally as `seeded`. If someone hand-annotates a
 *      `basis` into mockData.ts, that is a literal masquerading as a measurement and this
 *      test is the thing that says so.
 *   6. `basisUnreadable` is orthogonal to basis — "an evaluator could not answer" is not
 *      a fourth provenance value and must not inflate `backed`.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  basisOf,
  isBackedByBackend,
  tallyBasis,
  tallyChecklist,
  CONTROL_BASIS_META,
  type ControlBasis,
  type BasisControlLike,
  type BasisFrameworkLike,
} from '../components/govern/controlBasis';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';
import { resolveVerdict } from '../components/govern/useControlEvaluation';
import type { ControlEvaluation } from '../api/client';

const STATUSES = ['pass', 'in-progress', 'fail', 'not-started'] as const;
const BASES: ControlBasis[] = ['measured', 'attested', 'seeded'];

/** A control with an arbitrary status and an arbitrary (possibly absent) basis. */
const arbControl = fc.record({
  status: fc.constantFrom(...STATUSES),
  basis: fc.option(fc.constantFrom(...BASES), { nil: undefined }),
  basisUnreadable: fc.option(fc.boolean(), { nil: undefined }),
});

/** A catalog of 0..4 frameworks, each with 0..4 categories of 0..6 controls. */
const arbFrameworks: fc.Arbitrary<BasisFrameworkLike[]> = fc.array(
  fc.record({
    categories: fc.array(fc.record({ controls: fc.array(arbControl, { maxLength: 6 }) }), {
      maxLength: 4,
    }),
  }),
  { maxLength: 4 }
);

const flatten = (frameworks: BasisFrameworkLike[]): BasisControlLike[] =>
  frameworks.flatMap((fw) => fw.categories.flatMap((cat) => cat.controls));

describe('basisOf', () => {
  it('defaults to seeded for a control carrying no provenance', () => {
    expect(basisOf({})).toBe('seeded');
    expect(basisOf(undefined)).toBe('seeded');
    expect(basisOf(null)).toBe('seeded');
  });

  it('never invents a basis, and never loses one', () => {
    fc.assert(
      fc.property(arbControl, (ctrl) => {
        const basis = basisOf(ctrl);
        expect(BASES).toContain(basis);
        // The only way to read as measured/attested is to have been stamped as such.
        if (ctrl.basis === undefined) expect(basis).toBe('seeded');
        else expect(basis).toBe(ctrl.basis);
      })
    );
  });

  it('treats only measured and attested as backend-backed', () => {
    expect(isBackedByBackend({ basis: 'measured' })).toBe(true);
    expect(isBackedByBackend({ basis: 'attested' })).toBe(true);
    expect(isBackedByBackend({ basis: 'seeded' })).toBe(false);
    expect(isBackedByBackend({})).toBe(false);
  });

  it('has presentation metadata for every basis, and labels seeded as illustrative', () => {
    BASES.forEach((b) => {
      expect(CONTROL_BASIS_META[b].label).toBeTruthy();
      expect(CONTROL_BASIS_META[b].title).toBeTruthy();
    });
    // The seeded label must not read as a measurement of anything.
    expect(CONTROL_BASIS_META.seeded.label.toLowerCase()).not.toContain('measur');
  });
});

describe('tallyBasis', () => {
  it('partitions every control into exactly one basis', () => {
    fc.assert(
      fc.property(arbFrameworks, (frameworks) => {
        const t = tallyBasis(frameworks);
        expect(t.total).toBe(flatten(frameworks).length);
        expect(t.measured + t.attested + t.seeded).toBe(t.total);
        expect(t.backed).toBe(t.measured + t.attested);
        expect(t.backed).toBeLessThanOrEqual(t.total);
      })
    );
  });

  it('never counts a seeded control into coverage, whatever its status says', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...STATUSES), { maxLength: 30 }), (statuses) => {
        const frameworks: BasisFrameworkLike[] = [
          { categories: [{ controls: statuses.map((status) => ({ status })) }] },
        ];
        const t = tallyBasis(frameworks);
        expect(t.backed).toBe(0);
        expect(t.backedPct).toBe(0);
        expect(t.seeded).toBe(statuses.length);
      })
    );
  });

  it('counts a measured fail exactly as it counts a measured pass', () => {
    const asPass: BasisFrameworkLike[] = [
      { categories: [{ controls: [{ status: 'pass', basis: 'measured' }] }] },
    ];
    const asFail: BasisFrameworkLike[] = [
      { categories: [{ controls: [{ status: 'fail', basis: 'measured' }] }] },
    ];
    // Coverage is "did we look?", not "did we pass?". If these ever diverge, the function
    // has started scoring, which is the blended-score defect coming back.
    expect(tallyBasis(asPass).backed).toBe(tallyBasis(asFail).backed);
    expect(tallyBasis(asPass).backedPct).toBe(tallyBasis(asFail).backedPct);
  });

  it('keeps basisUnreadable orthogonal to basis, so it cannot inflate coverage', () => {
    fc.assert(
      fc.property(arbFrameworks, (frameworks) => {
        const t = tallyBasis(frameworks);
        const controls = flatten(frameworks);
        expect(t.unreadable).toBe(controls.filter((c) => c.basisUnreadable).length);
        // Flipping every unreadable flag on changes `unreadable` and nothing else.
        const flagged = frameworks.map((fw) => ({
          categories: fw.categories.map((cat) => ({
            controls: cat.controls.map((c) => ({ ...c, basisUnreadable: true })),
          })),
        }));
        const u = tallyBasis(flagged);
        expect(u.backed).toBe(t.backed);
        expect(u.seeded).toBe(t.seeded);
        expect(u.unreadable).toBe(u.total);
      })
    );
  });

  it('reports 0% rather than NaN for an empty catalog', () => {
    const t = tallyBasis([]);
    expect(t.total).toBe(0);
    expect(t.backedPct).toBe(0);
    expect(Number.isNaN(t.backedPct)).toBe(false);
  });
});

describe('tallyChecklist', () => {
  it('partitions by status and excludes not-started from the denominator', () => {
    fc.assert(
      fc.property(arbFrameworks, (frameworks) => {
        const t = tallyChecklist(frameworks);
        expect(t.total).toBe(flatten(frameworks).length);
        expect(t.pass + t.inProgress + t.fail + t.notStarted).toBe(t.total);
        expect(t.applicable).toBe(t.total - t.notStarted);
        // `passPct` is NULLABLE, and the arms are asserted separately rather than with a
        // range check that both would pass. `expect(null).toBeGreaterThanOrEqual(0)` and
        // `expect(null).toBeLessThanOrEqual(100)` BOTH SUCCEED — null coerces to 0 — so
        // the previous two-line range assertion could not tell a real 0% from a missing
        // denominator, which is the exact confusion the nullable type was introduced to
        // remove. Branching on `applicable` pins which arm must be taken.
        if (t.applicable === 0) {
          expect(t.passPct).toBeNull();
        } else {
          expect(t.passPct).not.toBeNull();
          expect(t.passPct as number).toBeGreaterThanOrEqual(0);
          expect(t.passPct as number).toBeLessThanOrEqual(100);
        }
      })
    );
  });

  it('is unaffected by provenance, as tallyBasis is unaffected by status', () => {
    fc.assert(
      fc.property(arbFrameworks, (frameworks) => {
        const checklist = tallyChecklist(frameworks);
        // Stamp every control `measured` — a provenance change, not a status change.
        const stamped = frameworks.map((fw) => ({
          categories: fw.categories.map((cat) => ({
            controls: cat.controls.map((c) => ({ ...c, basis: 'measured' as ControlBasis })),
          })),
        }));
        expect(tallyChecklist(stamped)).toEqual(checklist);
        // And the coverage tally moved, proving the two really are measuring different things.
        if (checklist.total > 0) {
          expect(tallyBasis(stamped).backed).toBe(checklist.total);
        }
      })
    );
  });
});

describe('resolveVerdict (the measured/no-verdict boundary)', () => {
  it('treats an unreadable evaluator result as no verdict, not as not-started', () => {
    // Verified against the live backend on 2026-10-21: the three catalog controls whose
    // declared `autoDetectSource` has no evaluator (LLM07-1/secrets-manager,
    // LLM10-1/api-gateway, LLM10-2/cost-explorer) come back
    // `{status: 'unknown', confidence: 0, evidence: 'Unknown auto-detection source: ...'}`.
    // The old mapper's default branch turned that into 'not-started', i.e. a grey "N/A"
    // pill that reads as a deliberate not-applicable marking, and the row simultaneously
    // rendered a green LIVE chip saying "(0% confidence)".
    expect(resolveVerdict('unknown').kind).toBe('no-verdict');
    expect(resolveVerdict('error').kind).toBe('no-verdict');
    expect(resolveVerdict('not-evaluated').kind).toBe('no-verdict');
  });

  it('maps every verdict the backend can actually send, including partial', () => {
    expect(resolveVerdict('pass')).toEqual({ kind: 'verdict', status: 'pass' });
    expect(resolveVerdict('fail')).toEqual({ kind: 'verdict', status: 'fail' });
    // `partial` is a real wire value (backend EvaluationStatus.PARTIAL) that the previous
    // mapper had no case for, so it fell through to 'not-started'.
    expect(resolveVerdict('partial')).toEqual({ kind: 'verdict', status: 'in-progress' });
    expect(resolveVerdict('in-progress')).toEqual({ kind: 'verdict', status: 'in-progress' });
  });

  it('never yields pass or fail for anything that is not a pass or a fail', () => {
    const all: ControlEvaluation['status'][] = [
      'pass',
      'fail',
      'partial',
      'unknown',
      'error',
      'in-progress',
      'not-evaluated',
    ];
    all.forEach((s) => {
      const v = resolveVerdict(s);
      if (v.kind === 'verdict') {
        if (v.status === 'pass') expect(s).toBe('pass');
        if (v.status === 'fail') expect(s).toBe('fail');
        // A verdict must never be 'not-started' — that is a checklist marking, not a
        // measurement, and routing a failed read into it is the bug being fixed.
        expect(v.status).not.toBe('not-started');
      }
    });
  });
});

describe('COMPLIANCE_CENTER_FRAMEWORKS (the seeded catalog)', () => {
  it('carries no provenance at all — every control tallies as seeded', () => {
    const t = tallyBasis(COMPLIANCE_CENTER_FRAMEWORKS);
    // If this fails, a `basis` was hand-written into mockData.ts. That turns a seeded
    // literal into a claimed measurement, which is the exact defect the field exists to
    // expose. Derive it at a merge point instead (useControlEvaluation /
    // useComplianceAttestations).
    expect(t.measured).toBe(0);
    expect(t.attested).toBe(0);
    expect(t.backed).toBe(0);
    expect(t.unreadable).toBe(0);
    expect(t.seeded).toBe(t.total);
    expect(t.backedPct).toBe(0);
  });

  it('agrees with itself on the denominator, so no surface can quote a stale total', () => {
    const basis = tallyBasis(COMPLIANCE_CENTER_FRAMEWORKS);
    const checklist = tallyChecklist(COMPLIANCE_CENTER_FRAMEWORKS);
    expect(basis.total).toBe(checklist.total);
    // Sanity floor rather than an exact figure: the catalog grows (hkma-art added 20),
    // and pinning the number here would rot the same way the old comment did.
    expect(basis.total).toBeGreaterThan(800);
  });

  it('carries no verdict of its own, so the checklist % has no denominator', () => {
    const checklist = tallyChecklist(COMPLIANCE_CENTER_FRAMEWORKS);
    // INVERTED ON PURPOSE, 2026-10-26. This used to read
    // `expect(checklist.passPct).toBeGreaterThan(50)` and described the catalog as
    // "mostly seeded passes" — it was 649 `'pass'` literals out of 826, giving a checklist
    // completeness of 86% beside a measured coverage of 0%. The gap was disclosed in two
    // separate tiles and was still read as compliance.
    //
    // Every seeded status is now `'not-started'`, so there is NO assessed row for the
    // fraction to run over and the honest answer is the absence of one.
    expect(checklist.passPct).toBeNull();
    expect(checklist.applicable).toBe(0);
    expect(checklist.notStarted).toBe(checklist.total);
    // And nothing claims a verdict by the other route either: provenance is still 100%
    // seeded, because this catalog is the pre-merge input.
    expect(tallyBasis(COMPLIANCE_CENTER_FRAMEWORKS).backedPct).toBe(0);
  });
});
