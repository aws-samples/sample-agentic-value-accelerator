/**
 * THE OTHER FOUR CATALOG LITERALS: the seeded apparatus covered exactly one field.
 *
 * `seededStatus` / `bucketOf` / `MockDataBadge` / dashed cards — the whole quarantine
 * built after 759 authored verdicts reached an 86% headline — covered `status` and nothing
 * else. `mockData.ts` also authors `evidence`, `owner`, `lastReviewed` and `dueDate` on the
 * same 826 rows ("596 test cases, dual framework validation", owner "QA", lastReviewed
 * "2026-04-15"), and BOTH merge points fell back to those literals with `||`:
 *
 *     evidence: att.notes || ctrl.evidence,          // useComplianceAttestations
 *     evidence: evaluation.evidence || control.evidence,   // useControlEvaluation
 *
 * Setting a control to Compliant from the row dropdown sends `{status, notes}` ONLY, so
 * `owner` is None server-side. The row then rendered a hand-authored evidence string and a
 * hand-authored owner inside a SOLID EMERALD card, counted into `basis.backed` under the
 * Measured Coverage Live badge, and exported with Provenance="Measured" — including into
 * the CSV column the exporter's own comment calls the only evidence column.
 *
 * `lastReviewed` was the narrowest limb: the backend populates `last_reviewed` only on a
 * NEW-row PASS, so the catalog date surfaced on fail / in-progress / not-started and on
 * ANY status for an existing row (that branch requires `reviewed_by`, which the frontend
 * never sends).
 *
 * THE CONTRACT ASSERTED HERE, a biconditional so it is checkable against the screen:
 * a catalog literal is displayed IF AND ONLY IF `bucketOf(control) !== 'measured'`, and
 * when displayed it is labelled "Illustrative".
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeOnly } from './sourceText';
import {
  controlDisplayFields,
  type ControlDisplayInput,
} from '../components/govern/useComplianceAttestations';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (f: string) => codeOnly(readFileSync(join(GOVERN, f), 'utf8'));
const attestationsSrc = read('useComplianceAttestations.ts');
const evaluationSrc = read('useControlEvaluation.ts');
const centerSrc = read('ComplianceCenter.tsx');

/** The four literals exactly as mockData.ts authors them for SR 26-2 DEV-3. */
const CATALOG: Pick<
  ControlDisplayInput,
  'seededEvidence' | 'seededOwner' | 'seededLastReviewed' | 'seededDueDate'
> = {
  seededEvidence: '596 test cases, dual framework validation',
  seededOwner: 'QA',
  seededLastReviewed: '2026-04-15',
  seededDueDate: '2026-06-01',
};

describe('a MEASURED row never displays a catalog literal', () => {
  it('an attested row with only {status, notes} shows no owner, date or due date', () => {
    // This is the EXACT shipped shape: the row dropdown sends status + notes, so the
    // backend record has a note and nothing else.
    const row: ControlDisplayInput = {
      ...CATALOG,
      basis: 'attested',
      evidence: 'Attested via the compliance centre on 2026-10-30',
      owner: undefined,
      lastReviewed: undefined,
      dueDate: undefined,
    };
    const df = controlDisplayFields(row);
    expect(df.evidence.provenance).toBe('measured');
    // THE DEFECT: these three used to be 'QA' / '2026-04-15' / '2026-06-01'.
    expect(df.owner.value).toBeUndefined();
    expect(df.owner.provenance).toBe('absent');
    expect(df.lastReviewed.value).toBeUndefined();
    expect(df.dueDate.value).toBeUndefined();
    expect(df.anyIllustrative).toBe(false);
  });

  it('a measured row whose evaluator supplied no evidence reports ABSENT, not the literal', () => {
    const row: ControlDisplayInput = { ...CATALOG, basis: 'measured' };
    const df = controlDisplayFields(row);
    expect(df.evidence.value).toBeUndefined();
    expect(df.evidence.value).not.toBe(CATALOG.seededEvidence);
    expect(df.evidence.provenance).toBe('absent');
    expect(df.anyIllustrative).toBe(false);
  });

  it('a measured row keeps every value the backend DID supply', () => {
    const row: ControlDisplayInput = {
      ...CATALOG,
      basis: 'measured',
      evidence: '2 CloudTrail trails, both logging',
      owner: 'platform-sec@example.com',
      lastReviewed: '2026-11-01',
      dueDate: '2026-12-01',
    };
    const df = controlDisplayFields(row);
    expect(df.evidence.value).toBe('2 CloudTrail trails, both logging');
    expect(df.owner.value).toBe('platform-sec@example.com');
    expect(df.lastReviewed.value).toBe('2026-11-01');
    expect(df.dueDate.value).toBe('2026-12-01');
    expect(df.evidence.provenance).toBe('measured');
    expect(df.anyIllustrative).toBe(false);
  });

  it('an empty or whitespace backend value is not a measured value', () => {
    const df = controlDisplayFields({ ...CATALOG, basis: 'attested', owner: '   ' });
    expect(df.owner.provenance).toBe('absent');
    expect(df.owner.value).toBeUndefined();
  });
});

describe('a NON-measured row displays the literal, labelled illustrative', () => {
  it('a seeded row shows all four as illustrative', () => {
    const df = controlDisplayFields({ ...CATALOG, basis: 'seeded', seededStatus: 'pass' });
    expect(df.evidence.provenance).toBe('illustrative');
    expect(df.evidence.value).toBe(CATALOG.seededEvidence);
    expect(df.owner.provenance).toBe('illustrative');
    expect(df.lastReviewed.provenance).toBe('illustrative');
    expect(df.dueDate.provenance).toBe('illustrative');
    expect(df.anyIllustrative).toBe(true);
  });

  it('an UNASSESSED row (no seeded verdict either) still labels the literal', () => {
    const df = controlDisplayFields(CATALOG);
    expect(df.owner.provenance).toBe('illustrative');
    expect(df.anyIllustrative).toBe(true);
  });

  it('a row whose probe could not answer does NOT get a measured label', () => {
    // `basisUnreadable` buckets as `unassessed`, so the literal shows — labelled.
    const df = controlDisplayFields({ ...CATALOG, basisUnreadable: true });
    expect(df.evidence.provenance).toBe('illustrative');
  });

  it('a row with no literals and no backend values reports absent, not empty strings', () => {
    const df = controlDisplayFields({});
    expect(df.evidence).toEqual({ value: undefined, provenance: 'absent' });
    expect(df.owner).toEqual({ value: undefined, provenance: 'absent' });
    expect(df.anyIllustrative).toBe(false);
  });
});

describe('the bucket, not the field, decides whether a literal may show', () => {
  it('flipping basis from seeded to measured retracts every literal', () => {
    const seeded = controlDisplayFields({ ...CATALOG, basis: 'seeded', seededStatus: 'pass' });
    const measured = controlDisplayFields({ ...CATALOG, basis: 'measured', seededStatus: 'pass' });
    // The DIFFERENTIAL is the assertion: same four literals, opposite verdicts.
    expect(seeded.anyIllustrative).toBe(true);
    expect(measured.anyIllustrative).toBe(false);
    expect(seeded.owner.value).toBe('QA');
    expect(measured.owner.value).toBeUndefined();
  });

  it("'attested' counts as measured for this purpose, exactly as bucketOf says", () => {
    expect(controlDisplayFields({ ...CATALOG, basis: 'attested' }).anyIllustrative).toBe(false);
  });
});

describe('neither merge point falls back to a catalog literal', () => {
  it('the attestation merge assigns the four fields from the backend record alone', () => {
    expect(attestationsSrc).not.toContain('att.notes || ctrl.evidence');
    expect(attestationsSrc).not.toContain('att.owner || ctrl.owner');
    expect(attestationsSrc).not.toContain('|| ctrl.lastReviewed');
    expect(attestationsSrc).not.toContain('|| ctrl.dueDate');
    // ...and it quarantines them instead, on BOTH arms.
    expect(attestationsSrc).toContain('seededEvidence: ctrl.evidence');
    expect(attestationsSrc).toContain('seededOwner: ctrl.owner');
    const quarantineUses = attestationsSrc.split('...quarantined').length - 1;
    expect(quarantineUses).toBe(2);
  });

  it('the evaluation merge assigns evidence and lastReviewed from the evaluator alone', () => {
    expect(evaluationSrc).not.toContain('evaluation.evidence || control.evidence');
    expect(evaluationSrc).not.toContain('|| control.lastReviewed');
    expect(evaluationSrc).toContain('evidence: evaluation.evidence || undefined');
  });
});

describe('the exports keep the two kinds of value in separate columns', () => {
  it('the CSV has its own Illustrative columns for all four fields', () => {
    for (const h of [
      "'Illustrative Owner'",
      "'Illustrative Due Date'",
      "'Illustrative Last Reviewed'",
      "'Illustrative Evidence'",
    ]) {
      expect(centerSrc).toContain(h);
    }
  });

  it('the CSV never writes a raw control field into the measured columns', () => {
    expect(centerSrc).not.toContain("ctrl.owner || ''");
    expect(centerSrc).not.toContain("ctrl.dueDate || ''");
    expect(centerSrc).not.toContain("ctrl.lastReviewed || ''");
    expect(centerSrc).not.toContain("ctrl.evidence || ''");
  });

  it('the JSON export splits them too', () => {
    expect(centerSrc).toContain('illustrativeEvidence:');
    expect(centerSrc).toContain('illustrativeOwner:');
  });

  it('the row metadata grid renders through the resolver, not the raw fields', () => {
    expect(centerSrc).not.toContain('{control.owner && (');
    expect(centerSrc).not.toContain('{control.evidence && (');
    expect(centerSrc).toContain('controlDisplayFields(control)');
    expect(centerSrc).toContain('<IllustrativeTag />');
  });
});
