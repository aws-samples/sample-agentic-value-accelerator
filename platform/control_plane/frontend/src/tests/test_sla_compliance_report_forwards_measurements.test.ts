/**
 * THE COMPLIANCE CARD DISCARDED TWO MEASURED NUMBERS AND RENDERED "not measured".
 *
 * `mapComplianceReport` hardcoded `overallCompliance: null, slasMet: null` under a docblock
 * saying they "derive from measurements that do not exist". That was true when written and
 * false once the evaluator started grading. Measured against the live demo store on
 * 2026-11-24: the response carried `overall_compliance_pct: 33.3` over three graded SLAs
 * (one compliant at 40,166ms against a 45,000ms ceiling, two breached at 52,418ms and
 * 201,827ms), and the card showed a muted dash for both while the real values sat in the
 * same object.
 *
 * THIS IS THE HONESTY RULE RUNNING BACKWARDS, which is why no existing gate caught it. The
 * module's gates hunt for a fabricated number under a Live badge. Discarding a measured one
 * misstates provenance in exactly the same way -- it tells the operator nothing is known
 * when something is -- and `null` is the shape a careful author reaches for, so it reads as
 * caution rather than as a defect.
 *
 * THE DENOMINATOR IS GRADED SLAs, NOT TARGETS DEFINED. An SLA whose `current_value` is null
 * was not graded; counting it as "not met" would publish a measurement failure as a missed
 * target. `overall_compliance_pct` already uses that denominator server-side, so any other
 * population here would contradict the percentage beside it. The excluded targets are
 * surfaced as `ungradedCount` rather than dropped, because every other figure on the card
 * is computed over the graded set and their absence is otherwise invisible.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const OPS = join(__dirname, '..', 'components', 'govern', 'operations');
const DATA = codeOnly(readFileSync(join(OPS, 'useSLAData.ts'), 'utf8'));
const CENTER = codeOnly(readFileSync(join(OPS, 'SLACenter.tsx'), 'utf8'));

// The mapper's body, so an assertion cannot be satisfied by an identical line elsewhere in
// a 1000+ line file. Sliced from the function signature to its closing `];`.
function mapperBody(): string {
  const start = DATA.indexOf('function mapComplianceReport');
  expect(start, 'mapComplianceReport must exist').toBeGreaterThan(-1);
  const end = DATA.indexOf('\n}', start);
  expect(end).toBeGreaterThan(start);
  return DATA.slice(start, end);
}

describe('mapComplianceReport forwards what the evaluator measured', () => {
  it('no longer hardcodes the two measured fields to null', () => {
    const body = mapperBody();
    // The exact defect, pinned by name so a revert is caught rather than reasoned about.
    expect(body).not.toMatch(/overallCompliance:\s*null\s*,/);
    expect(body).not.toMatch(/slasMet:\s*null\s*,/);
  });

  it('forwards the backend compliance share rather than recomputing it', () => {
    const body = mapperBody();
    // Forwarded: a second client-side derivation would drift from the percentage it is
    // rendered next to, which is worse than either value alone.
    expect(body).toContain('report.overall_compliance_pct');
  });

  it('counts met SLAs over the GRADED set, not over every target', () => {
    const body = mapperBody();
    // A graded SLA is one the evaluator returned a value for.
    expect(body).toMatch(/current_value !== null/);
    expect(body).toContain("status === 'compliant'");
    // The denominator must be the graded set. `report.slas.length` as slasTotal is the
    // defect: it counts ungraded targets as missed ones.
    expect(body).toMatch(/slasTotal:\s*graded\.length/);
    expect(body).not.toMatch(/slasTotal:\s*report\.slas\.length/);
  });

  it('keeps slasMet null rather than 0 when nothing was graded', () => {
    // "0 of 0 met" reads as total failure; the absence of a measurement is not a zero.
    expect(mapperBody()).toMatch(/graded\.length === 0 \? null/);
  });

  it('surfaces the targets it excluded instead of dropping them silently', () => {
    const body = mapperBody();
    expect(body).toMatch(/ungradedCount:\s*report\.slas\.length - graded\.length/);
    // THE CAPTION IS ASSERTED BY ITS RENDERED TEXT, NOT BY THE FIELD NAME. A
    // `toContain('report.ungradedCount')` SURVIVED deleting it from the caption, because
    // the "SLAs Graded" tooltip references the same field -- one `toContain` is satisfied
    // by either site. These two strings only exist in the caption, and the caption is the
    // part that is visible without hovering, so the exclusion cannot go silent.
    expect(CENTER).toContain('not evaluable, excluded');
    expect(CENTER).toContain('defined but not evaluable');
  });
});

describe('the compliance share is coloured on its own scale', () => {
  it('treats only 100% as all-clear, not an availability-shaped 99.5', () => {
    // 99.5/99.0 boundaries on a share-of-targets number: with three targets the reachable
    // values are 0 / 33.3 / 66.7 / 100, so every value except 100 was red and the amber
    // band was unreachable below twenty targets. A single breach and a total collapse
    // rendered identically.
    expect(CENTER).toMatch(/report\.overallCompliance >= 100 \?/);
    expect(CENTER).not.toMatch(/report\.overallCompliance >= 99\.5/);
    expect(CENTER).not.toMatch(/report\.overallCompliance >= 99\.0/);
  });

  it('still routes null past every threshold comparison', () => {
    // `null >= 100` is false but `null <= x` is true in JS, so the null arm must come
    // first. This property predates the rescale and must survive it.
    const idxNull = CENTER.indexOf('report.overallCompliance === null');
    const idxCmp = CENTER.indexOf('report.overallCompliance >= 100');
    expect(idxNull).toBeGreaterThan(-1);
    expect(idxCmp).toBeGreaterThan(idxNull);
  });
});

describe('the breach-record count says which breach number it is', () => {
  it('is not labelled with the bare word that collided with the status column', () => {
    // Measured live 2026-11-24: 0 breach RECORDS beside 2 BREACHED targets, both true --
    // nothing writes a breach record yet. Labelled "Breaches", that pair reads as a
    // contradiction and the explanation was only in a tooltip.
    expect(CENTER).toContain('label="Breach Records"');
    expect(CENTER).not.toContain('label="Breaches"');
  });

  it('the graded-count card is not labelled as a total of all targets', () => {
    expect(CENTER).toContain('label="SLAs Graded"');
    expect(CENTER).not.toContain('label="Total SLAs"');
  });

  it('drops the title that asserted no SLA has a measured value', () => {
    // That string was rendered as a tooltip while three SLAs had measured values.
    const raw = readFileSync(join(OPS, 'SLACenter.tsx'), 'utf8');
    expect(raw).not.toContain('which no SLA has yet');
  });
});
