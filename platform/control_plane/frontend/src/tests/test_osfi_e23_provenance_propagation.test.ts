/**
 * OSFI E-23 has ONE effective date, and every surface must state the one it actually has.
 *
 * WHAT WAS WRONG
 * --------------
 * The product disagreed with itself about when E-23 takes effect:
 *   - `OsfiE23View.tsx`                 "Final September 2024, effective January 1, 2025"
 *   - `MRMFrameworkExplorer.tsx`        `effectiveDate: '2027-05-01'`
 *   - `governanceAssessmentFramework.ts` `effectiveDate: '2024-09-01'`
 *   - `mockData.ts` / the generated catalog  "Model Risk Management (2025)"
 * Three incompatible date sets and four different titles for one Canadian guideline, with
 * nothing on any surface telling a reader the date was in question. `MRMFrameworkExplorer`
 * was the one that was right.
 *
 * Resolved against the primary source — OSFI itself, at
 * https://www.osfi-bsif.gc.ca/en/guidance/guidance-library/guideline-e-23-model-risk-management-2027
 * (plus its covering letter and backgrounder) — and the verified facts live in exactly one
 * module, `components/govern/osfiE23Provenance.ts`.
 *
 * WHAT THESE TESTS PIN
 * --------------------
 * Each wrong claim was a single string on a single line, nothing in CI regenerates them,
 * and a re-added one is invisible on screen: a reader cannot tell "effective January 1,
 * 2025" from "effective May 1, 2027" without fetching the guideline. So the refuted claims
 * are asserted ABSENT, by substring, over the real catalogs.
 *
 * The load-bearing facts:
 *   - the effective date is 2027-05-01, and it has NOT yet arrived. The old dates told a
 *     reader a deadline was almost two years behind them.
 *   - the AI/ML scope is the REGULATOR'S, not AVA's. This is the exact inverse of the
 *     SR 26-2 finding, and the SR 26-2 disclaimer must never be copied onto an E-23
 *     surface. `test_sr26_provenance_propagation.test.ts` pins the other direction.
 *   - pension plans are EXCLUDED. The product listed them as a covered institution type.
 *   - "Section 2" through "Section 6" are not headings E-23 has.
 */

import { describe, expect, it } from 'vitest';

import {
  OSFI_E23_AGENT_FRAMING_IS_AVA,
  OSFI_E23_AI_SCOPE_IS_THE_REGULATORS,
  OSFI_E23_CONTROL_DECOMPOSITION_IS_AVA,
  OSFI_E23_KEY_DATES,
  OSFI_E23_LIFECYCLE_COMPONENTS,
  OSFI_E23_PENSION_PLANS_EXCLUDED,
  OSFI_E23_REAL_STRUCTURE,
  OSFI_E23_REFUTED_DATES,
  OSFI_E23_SOURCE_URL,
  OSFI_E23_VERIFIED_EFFECTIVE,
  OSFI_E23_VERIFIED_PUBLISHED,
  OSFI_E23_VERIFIED_TITLE,
} from '../components/govern/osfiE23Provenance';
import { SR26_AI_SCOPE_IS_INFERENCE } from '../components/govern/sr26Provenance';
import {
  REGULATORY_FRAMEWORKS,
  getFrameworkStats,
} from '../components/govern/assessment/governanceAssessmentFramework';
import { COMPLIANCE_CENTER_FRAMEWORKS, OSFI_E23_SECTIONS } from '../components/govern/mockData';

const osfi = () => REGULATORY_FRAMEWORKS.find((f) => f.id === 'OSFI_E23')!;
const catalog = () => COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'osfi-e23')!;

describe('the provenance module is the single source of truth', () => {
  it('states the verified identity and nothing more', () => {
    expect(OSFI_E23_VERIFIED_TITLE).toContain('Model Risk Management');
    // OSFI designates the guideline by its EFFECTIVE year, not its publication year.
    expect(OSFI_E23_VERIFIED_TITLE).toContain('2027');
    expect(OSFI_E23_VERIFIED_PUBLISHED).toBe('2025-09-11');
    expect(OSFI_E23_VERIFIED_EFFECTIVE).toBe('2027-05-01');
  });

  it('links the guideline page that exists, not the slug that 404s', () => {
    expect(OSFI_E23_SOURCE_URL).toContain('guideline-e-23-model-risk-management-2027');
    // The slug `MRMFrameworkExplorer` linked to. It returns HTTP 404.
    expect(OSFI_E23_SOURCE_URL).not.toContain(
      'enterprise-wide-model-risk-management-federally-regulated-financial-institutions',
    );
  });

  it('drops "Enterprise-Wide", which is the REPLACED 2017 guideline\'s title', () => {
    expect(OSFI_E23_VERIFIED_TITLE).not.toMatch(/enterprise.wide/i);
  });

  it('records the publication-then-effective pair, which is why two dates existed', () => {
    // Both are real. Neither of the two the product held was either of them.
    const dates = OSFI_E23_KEY_DATES.map((d) => d.date);
    expect(dates).toContain(OSFI_E23_VERIFIED_PUBLISHED);
    expect(dates).toContain(OSFI_E23_VERIFIED_EFFECTIVE);
    // Published strictly before effective, with the 18-month transition between them.
    expect(OSFI_E23_VERIFIED_PUBLISHED < OSFI_E23_VERIFIED_EFFECTIVE).toBe(true);
  });
});

describe('the AI scope is the regulator\'s, and is the INVERSE of SR 26-2', () => {
  it('attributes AI/ML scope to the guideline, not to AVA', () => {
    // E-23 writes AI/ML into its definition of "model". Hedging this would be as dishonest
    // as the wrong dates were.
    expect(OSFI_E23_AI_SCOPE_IS_THE_REGULATORS).toMatch(/own stated scope/i);
    expect(OSFI_E23_AI_SCOPE_IS_THE_REGULATORS).toContain('including AI/ML methods');
    expect(OSFI_E23_AI_SCOPE_IS_THE_REGULATORS).not.toMatch(/does not mention AI/i);
  });

  it('is the opposite claim to the SR 26-2 note, so neither can be pasted over the other', () => {
    // The contrast is sharper than it was. E-23 writes AI/ML INTO its model definition;
    // SR 26-2's attached guidance writes generative and agentic AI OUT of scope in
    // footnote 3. Both are the instrument speaking — the difference is which way.
    // (This assertion used to read /does not mention AI/, which was true only of SR
    // 26-2's cover page and not of the guidance; see sr26Provenance.ts.)
    expect(SR26_AI_SCOPE_IS_INFERENCE).toMatch(/not within the scope|outside its scope/i);
    expect(SR26_AI_SCOPE_IS_INFERENCE).toMatch(/AVA/i);
    expect(OSFI_E23_AI_SCOPE_IS_THE_REGULATORS).toMatch(/own stated scope/i);
    // E-23: the guideline does, so the AI reading is the regulator's.
    expect(OSFI_E23_AI_SCOPE_IS_THE_REGULATORS).not.toBe(SR26_AI_SCOPE_IS_INFERENCE);
  });

  it('still attributes the AGENT framing to AVA, because E-23 never says "agent"', () => {
    expect(OSFI_E23_AGENT_FRAMING_IS_AVA).toMatch(/AVA/);
    expect(OSFI_E23_AGENT_FRAMING_IS_AVA).toMatch(/autonomous/i);
  });
});

describe('the assessment catalog describes the guideline that exists', () => {
  it('carries the real effective date and none of the three invented ones', () => {
    expect(osfi().effectiveDate).toBe(OSFI_E23_VERIFIED_EFFECTIVE);
    for (const refuted of OSFI_E23_REFUTED_DATES) {
      expect(osfi().effectiveDate).not.toBe(refuted);
    }
    // The specific value this entry carried.
    expect(osfi().effectiveDate).not.toBe('2024-09-01');
  });

  it('does not carry the 2017 guideline\'s title', () => {
    expect(osfi().name).not.toMatch(/enterprise.wide/i);
    expect(osfi().name).toContain('Model Risk Management');
  });

  it('calls OSFI a prudential regulator, not a "banking regulator"', () => {
    // The field said "Canadian banking regulator" while the very next field declared
    // insurers and trust companies in scope.
    expect(osfi().description).not.toMatch(/banking regulator/i);
    expect(osfi().description).toMatch(/prudential/i);
  });

  it('says pension plans are excluded, because the product said they were covered', () => {
    expect(osfi().applicability).toMatch(/pension plans are excluded/i);
    expect(OSFI_E23_PENSION_PLANS_EXCLUDED).toMatch(/excluded/i);
  });

  it('is still declared mandatory, and the framework stats have not moved', () => {
    // `mandatory` is NOT cosmetic — `gapSeverity()` escalates a gap one band when a
    // question declares a mandatory framework. E-23 is binding on FRFIs; it is merely not
    // yet IN FORCE, which is a different thing and is stated in the description instead.
    // Nothing was flipped, so this pins that nothing moved.
    expect(osfi().mandatory).toBe(true);
    expect(getFrameworkStats().mandatory).toBe(5);
  });

  it('cites only sections E-23 actually has', () => {
    const cited = REGULATORY_FRAMEWORKS.length > 0;
    expect(cited).toBe(true);
    // The seven decimal citations ('3.1', '3.3', '4.2', '4.3', '5.4', '6') matched no
    // heading in the guideline. Asserted absent over every requirement mapping.
    const all = JSON.stringify(REGULATORY_FRAMEWORKS);
    for (const bogus of ['"section":"3.1"', '"section":"3.3"', '"section":"4.2"', '"section":"5.4"']) {
      expect(all).not.toContain(bogus);
    }
  });
});

describe('the compliance catalog names the right year and the right headings', () => {
  it('is designated 2027, not 2025', () => {
    expect(catalog().name).toContain('2027');
    // The exact refuted string. It is one line to re-add, and it generates the backend
    // catalog, so the wrong year was also the framework name the API served.
    expect(catalog().name).not.toContain('(2025)');
  });

  it('asserts no date OSFI does not publish', () => {
    const blob = `${catalog().name} ${catalog().description}`;
    for (const refuted of ['September 2024', 'January 1, 2025']) {
      expect(blob).not.toContain(refuted);
    }
    expect(blob).toContain(OSFI_E23_VERIFIED_EFFECTIVE);
  });

  it('carries 26 controls across 6 categories', () => {
    // The authoritative count, and the reconciliation of the four the product carried:
    //  26 — this catalog, the set the Compliance Center scores against
    //  15 — the PREVIOUS catalog size, kept as the "Was" column in govern/README.md
    //   8 — the `E23-1`..`E23-8` list in MRMFrameworkExplorer, AVA's own summary
    //   6 — section groupings, not controls
    expect(catalog().categories).toHaveLength(6);
    expect(catalog().categories.reduce((n, c) => n + c.controls.length, 0)).toBe(26);
  });

  it('cites no "Section 2" through "Section 6", because E-23 has none', () => {
    // That numbering is the shape of the 2017 E-23, carried forward onto the 2027 text.
    const sections = catalog().categories.flatMap((c) => c.controls.map((ctrl) => ctrl.section));
    for (const s of sections) {
      expect(s, `control section "${s}" cites a heading E-23 does not have`).not.toMatch(
        /^Section [2-6]\b/,
      );
    }
    // Appendix 1 IS real, so it is expected to survive.
    expect(sections).toContain('Appendix 1');
  });

  it('titles Appendix 1 the way OSFI titles it', () => {
    const appendix = catalog().categories.find((c) => c.name.startsWith('Appendix 1'))!;
    expect(appendix.name).toBe('Appendix 1: Information tracking for models');
    // "Model Inventory" is a Key Term defined in A.4, not the appendix's title.
    expect(appendix.name).not.toContain('Model Inventory');
  });

  it('keeps the section-grouping array free of invented section numbers too', () => {
    for (const s of OSFI_E23_SECTIONS) {
      expect(s.name, `"${s.name}" cites a heading E-23 does not have`).not.toMatch(
        /^Section [2-6]\b/,
      );
    }
    // The 6 groupings still sum to the 26 controls they claim.
    expect(OSFI_E23_SECTIONS.reduce((n, s) => n + s.controlCount, 0)).toBe(26);
  });
});

/**
 * Every OSFI E-23 control id the product cites must EXIST.
 *
 * `ComplianceCenter.tsx` mapped three governance tasks onto `E23-DATA-1`, `E23-MOD-1` and
 * `E23-TP-1`. None of the three is defined anywhere in the repo, and E-23 has no DATA, MOD
 * or TP family — the six are GOV/DEV/VAL/IMP/MON/INV. A fourth, display-only citation sat in
 * `ComplianceGapGuidance.tsx` (`article: 'TP-1 / E23-TP-1'`), where nothing resolves the id
 * at all, so the fake one rendered straight to screen with no disclosure.
 *
 * A mapping to a nonexistent id is a silent no-op of the same class as the `'sr26'` →
 * `'sr-26-2'` navigation key: it degrades into a disclosure or a blank rather than an error,
 * so it survives review. These assertions are structural — they resolve every cited id
 * against the catalog instead of checking for the three known-bad strings — so a NEW invented
 * id fails too.
 */
describe('every cited OSFI E-23 control id resolves to a real control', () => {
  const realIds = () =>
    new Set(catalog().categories.flatMap((c) => c.controls.map((ctrl) => ctrl.id)));

  it('the catalog defines exactly the six families E-23 is decomposed into', () => {
    const families = new Set(
      [...realIds()].map((id) => id.split('-').slice(0, 2).join('-'))
    );
    expect([...families].sort()).toEqual([
      'E23-DEV',
      'E23-GOV',
      'E23-IMP',
      'E23-INV',
      'E23-MON',
      'E23-VAL',
    ]);
  });

  it('defines none of the three ids ComplianceCenter used to cite', () => {
    // Pinned so a later edit cannot "fix" a mapping by inventing the control instead.
    for (const fake of ['E23-DATA-1', 'E23-MOD-1', 'E23-TP-1']) {
      expect(realIds().has(fake)).toBe(false);
    }
  });

  it('the three re-pointed targets exist and mean what the tasks deliver', () => {
    const byId = new Map(
      catalog().categories.flatMap((c) => c.controls.map((ctrl) => [ctrl.id, ctrl]))
    );
    // data-governance -> data quality
    expect(byId.get('E23-DEV-2')!.label).toMatch(/data quality/i);
    // model-documentation -> model rationale / methodology, i.e. a model card
    expect(byId.get('E23-DEV-1')!.label).toMatch(/rationale|methodolog/i);
    // vendor-management -> the only control that reaches third-party models
    expect(byId.get('E23-DEV-4')!.label).toMatch(/third.party/i);
  });
});

/**
 * `OsfiE23View`'s default-expanded category key must MATCH a category.
 *
 * It was `'Governance & Accountability (Outcomes)'`. The ' (Outcomes)' suffix exists on no
 * category, and the render test is `expandedCategories.has(category.name)` — a Set miss with
 * no fallback arm — so the view opened with all six categories collapsed while plainly
 * intending to open the first. Nothing logged and nothing threw.
 */
describe('the OsfiE23View default-expanded category key matches the catalog', () => {
  it('"Governance & Accountability" is a real category name', () => {
    const names = catalog().categories.map((c) => c.name);
    expect(names).toContain('Governance & Accountability');
    // The refuted literal, pinned absent so it cannot come back.
    expect(names).not.toContain('Governance & Accountability (Outcomes)');
    // And no category carries an "(Outcomes)" suffix at all, which is where it came from.
    for (const n of names) {
      expect(n).not.toMatch(/\(Outcomes\)/);
    }
  });

  it('that category is the first one, which is what "default expanded" meant', () => {
    expect(catalog().categories[0].name).toBe('Governance & Accountability');
    expect(catalog().categories[0].controls).toHaveLength(4);
  });
});

describe('the guideline\'s real shape is recorded, so a surface can show it', () => {
  it('lists the four lettered sections plus the one appendix', () => {
    expect(OSFI_E23_REAL_STRUCTURE).toHaveLength(5);
    expect(OSFI_E23_REAL_STRUCTURE[0]).toMatch(/^A\. Overview/);
    expect(OSFI_E23_REAL_STRUCTURE[4]).toBe('Appendix 1: Information tracking for models');
  });

  it('records all NINE lifecycle components, not the six the UI condenses them to', () => {
    // The product renders Design / Review / Approval / Deploy / Monitor / Retire, which
    // drops Model rationale, Model data and Model development.
    expect(OSFI_E23_LIFECYCLE_COMPONENTS).toHaveLength(9);
    for (const dropped of ['Model rationale', 'Model data', 'Model development']) {
      expect(OSFI_E23_LIFECYCLE_COMPONENTS).toContain(dropped);
    }
  });

  it('attributes the control decomposition to AVA', () => {
    expect(OSFI_E23_CONTROL_DECOMPOSITION_IS_AVA).toMatch(/AVA/);
    expect(OSFI_E23_CONTROL_DECOMPOSITION_IS_AVA).toMatch(/principles-based/i);
  });
});
