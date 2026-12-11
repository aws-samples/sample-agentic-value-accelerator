/**
 * Two of the frameworks in the MRM explorer are NOT regulations, and neither has an
 * effective date. Both carried one anyway.
 *
 * WHAT WAS WRONG
 * --------------
 *   - `MRMFrameworkExplorer.tsx` `aws-rai`        `effectiveDate: '2023-01-01'`
 *   - `MRMFrameworkExplorer.tsx` `cri-fs-ai-rmf`  `effectiveDate: '2026-02-01'`
 *   - `governanceAssessmentFramework.ts` `CRI_FS_AI_RMF` `effectiveDate: '2024-01-01'`
 *
 * The card renders that field as the literal string "Effective: <date>" beside the issuing
 * body, so all three read on screen as compliance deadlines. None of the three values
 * appears in any publication by either body, and the third is IMPOSSIBLE rather than merely
 * unsourced: the CRI FS AI RMF launched 12 February 2026, so a 2024 effective date precedes
 * the instrument's own existence by two years — on the LARGEST framework in the catalog
 * (274 of 826 controls).
 *
 * Underneath the wrong values sat a category error that is the real defect. AWS Responsible
 * AI is vendor guidance and the CRI FS AI RMF is voluntary guidance from a standards
 * development organization; neither body has the authority to set an effective date, so
 * there is no correct value to substitute. `effectiveDate` was a required `string` on the
 * `Framework` interface, which left inventing one as the only way to satisfy the type.
 *
 * Resolved against the primary sources — AWS's Well-Architected Responsible AI Lens and the
 * Cyber Risk Institute's own framework page and launch release — and the verified facts live
 * in exactly one module each, `components/govern/awsRaiProvenance.ts` and
 * `components/govern/criFsAiRmfProvenance.ts`.
 *
 * WHAT THESE TESTS PIN
 * --------------------
 * Each wrong claim was a single string on a single line, nothing in CI regenerates them, and
 * a re-added one is invisible on screen: a reader cannot tell an invented effective date from
 * a real one without fetching the source. So the refuted claims are asserted ABSENT, by
 * substring, over the real catalogs.
 *
 * The load-bearing facts:
 *   - Neither instrument has an effective date, and where a date IS rendered it is a
 *     PUBLICATION date carrying an explicit label. A correct date under the word "Effective"
 *     is still a false claim, so the label is pinned alongside the value.
 *   - CRI publishes 230 Control Objectives; AVA's catalog carries 274. Both figures are
 *     correct statements of different things, and 274 must never be presented as CRI's.
 *   - CRI names only the NIST AI RMF; the mapping to SR 26-2, OSFI E-23 and the EU AI Act is
 *     AVA's. `test_sr26_provenance_propagation.test.ts` pins that SR 26-2 has no effective
 *     date to align to in the first place.
 *   - The CRI documentation URL must be the live slug. The 404 one was the second dead
 *     framework link found in two days, after OSFI E-23's.
 */

import { describe, expect, it } from 'vitest';

import {
  AWS_RAI_CONTROL_DECOMPOSITION_IS_AVA,
  AWS_RAI_DATE_LABEL,
  AWS_RAI_ISSUER,
  AWS_RAI_KEY_DATES,
  AWS_RAI_LENS_PUBLISHED,
  AWS_RAI_NO_EFFECTIVE_DATE,
  AWS_RAI_PRODUCT_DATES_UNVERIFIED,
  AWS_RAI_PROVENANCE_NOTE,
  AWS_RAI_REFUTED_CLAIMS,
} from '../components/govern/awsRaiProvenance';
import {
  CRI_FS_AI_RMF_CONTROL_DECOMPOSITION_IS_AVA,
  CRI_FS_AI_RMF_DATE_LABEL,
  CRI_FS_AI_RMF_HARMONISATION_IS_AVA,
  CRI_FS_AI_RMF_ISSUER,
  CRI_FS_AI_RMF_KEY_DATES,
  CRI_FS_AI_RMF_NO_EFFECTIVE_DATE,
  CRI_FS_AI_RMF_PROVENANCE_NOTE,
  CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVES,
  CRI_FS_AI_RMF_REFUTED_CLAIMS,
  CRI_FS_AI_RMF_SOURCE_URL,
  CRI_FS_AI_RMF_VERIFIED_PUBLISHED,
} from '../components/govern/criFsAiRmfProvenance';
import { REGULATORY_FRAMEWORKS, getFrameworkStats } from '../components/govern/assessment/governanceAssessmentFramework';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';

const criAssessment = () => REGULATORY_FRAMEWORKS.find((f) => f.id === 'CRI_FS_AI_RMF')!;
const criCatalog = () => COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'cri-fs-ai-rmf')!;
const awsCatalog = () => COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'aws-rai-lens')!;

/** Every control id in a catalog framework, flattened. */
const controlIds = (fw: { categories: { controls: { id: string }[] }[] }) =>
  fw.categories.flatMap((c) => c.controls.map((ctrl) => ctrl.id));

describe('the provenance modules are the single source of truth', () => {
  it('AWS: states the one verified date and labels it a publication date', () => {
    // Verified twice on the instrument: the lens landing page header carries
    // "Publication date: November 19, 2025" and its Document revisions table records
    // "Initial release ... November 19, 2025".
    expect(AWS_RAI_LENS_PUBLISHED).toBe('2025-11-19');
    // The label is pinned, not just the value. The original defect was a correct-shaped
    // date under the wrong word, so a surface that renders the date without this label
    // reintroduces the claim even with the right digits.
    expect(AWS_RAI_DATE_LABEL).toBe('RAI Lens published');
    expect(AWS_RAI_DATE_LABEL.toLowerCase()).not.toContain('effective');
    expect(AWS_RAI_KEY_DATES).toHaveLength(1);
    expect(AWS_RAI_KEY_DATES[0].date).toBe(AWS_RAI_LENS_PUBLISHED);
  });

  it('CRI: states the verified launch date and labels it a publication date', () => {
    // CRI's launch press release carries this date and announces "the official launch".
    expect(CRI_FS_AI_RMF_VERIFIED_PUBLISHED).toBe('2026-02-12');
    expect(CRI_FS_AI_RMF_DATE_LABEL).toBe('Published');
    expect(CRI_FS_AI_RMF_DATE_LABEL.toLowerCase()).not.toContain('effective');
    expect(CRI_FS_AI_RMF_KEY_DATES).toHaveLength(1);
    expect(CRI_FS_AI_RMF_KEY_DATES[0].date).toBe(CRI_FS_AI_RMF_VERIFIED_PUBLISHED);
  });

  it('says plainly that neither instrument HAS an effective date', () => {
    // Stated rather than left blank: a reader who expects a deadline and finds nothing
    // fills the gap with an assumption, which is how the placeholders got there.
    for (const note of [AWS_RAI_NO_EFFECTIVE_DATE, CRI_FS_AI_RMF_NO_EFFECTIVE_DATE]) {
      expect(note.toLowerCase()).toContain('no effective');
    }
    // And names WHY, so the absence is not mistaken for missing research.
    expect(AWS_RAI_NO_EFFECTIVE_DATE).toContain('vendor guidance');
    expect(CRI_FS_AI_RMF_NO_EFFECTIVE_DATE).toContain('voluntary');
  });

  it('names the issuing bodies as what they are, not as regulators', () => {
    // Both fields render beside a date on a card titled "MRM Framework Explorer", so an
    // unqualified org name reads as a regulator.
    expect(AWS_RAI_ISSUER).toContain('not a regulation');
    expect(CRI_FS_AI_RMF_ISSUER).toContain('standards development organization');
    expect(CRI_FS_AI_RMF_ISSUER).toContain('FSSCC');
  });

  it('keeps CRI\'s 230 and AVA\'s 274 apart, and both are the real numbers', () => {
    expect(CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVES).toBe(230);
    // The catalog count is AVA's and is measured here rather than asserted, so this fails
    // if the decomposition changes without the note being revisited.
    expect(controlIds(criCatalog())).toHaveLength(274);
    expect(CRI_FS_AI_RMF_CONTROL_DECOMPOSITION_IS_AVA).toContain('230');
    expect(CRI_FS_AI_RMF_CONTROL_DECOMPOSITION_IS_AVA).toContain('274');
    expect(CRI_FS_AI_RMF_CONTROL_DECOMPOSITION_IS_AVA).toContain('AVA');
  });

  it('attributes AVA\'s decomposition of the AWS lens to AVA', () => {
    // The lens publishes questions and best practices (RAISP…-BP… ids), not controls.
    expect(controlIds(awsCatalog())).toHaveLength(35);
    expect(AWS_RAI_CONTROL_DECOMPOSITION_IS_AVA).toContain('AVA');
    expect(AWS_RAI_CONTROL_DECOMPOSITION_IS_AVA).toContain('35');
  });

  it('attributes the multi-regulation crosswalk to AVA, because CRI names only NIST', () => {
    expect(CRI_FS_AI_RMF_HARMONISATION_IS_AVA).toContain('NIST AI RMF');
    expect(CRI_FS_AI_RMF_HARMONISATION_IS_AVA).toContain('AVA');
  });

  it('keeps an audit record of the product dates that were removed unverified', () => {
    // Removed, not re-dated from memory — and named, so a later reader does not reinstate
    // them believing the removal was an oversight.
    expect(AWS_RAI_PRODUCT_DATES_UNVERIFIED).toContain('2023-04-13');
    expect(AWS_RAI_PRODUCT_DATES_UNVERIFIED).toContain('2023-09-28');
    expect(AWS_RAI_PRODUCT_DATES_UNVERIFIED).toContain('2024-04-23');
  });

  it('points at a live CRI URL, not the 404 one', () => {
    expect(CRI_FS_AI_RMF_SOURCE_URL).toBe(
      'https://cyberriskinstitute.org/artificial-intelligence-risk-management/'
    );
    // The dead slug, asserted absent. Curling the URL is now part of the fact-check
    // because this was the second dead framework link in two days.
    expect(CRI_FS_AI_RMF_SOURCE_URL).not.toContain('/fs-ai-rmf/');
  });
});

describe('the refuted claims are absent from the catalogs that render them', () => {
  it('the CRI assessment row carries NO effectiveDate at all', () => {
    // Absent, not re-dated. The field is named `effectiveDate`, so a publication date in
    // it would still be a false claim however accurate the digits.
    expect(criAssessment().effectiveDate).toBeUndefined();
  });

  it('the impossible 2024-01-01 is gone, and so is every other refuted CRI value', () => {
    const serialized = JSON.stringify(criAssessment());
    for (const refuted of CRI_FS_AI_RMF_REFUTED_CLAIMS) {
      expect(serialized).not.toContain(refuted);
    }
    // Called out separately from the loop because this one is not merely unsourced: it
    // predates the framework's launch by two years.
    expect(serialized).not.toContain('2024-01-01');
  });

  it('the CRI assessment row no longer calls a voluntary framework US-only without saying so', () => {
    // `regions: ['US']` is deliberately NOT widened — it feeds getFrameworkStats() region
    // counts and the wizard's framework offering, so changing it would move scored output
    // as a side effect of a fact-check. The contradiction is disclosed in prose instead,
    // following OSFI E-23's un-flipped `mandatory`. This pins the disclosure, so removing
    // it without widening `regions` fails.
    expect(criAssessment().applicability).toContain('not');
    expect(criAssessment().applicability.toLowerCase()).toContain('globally');
  });

  it('the CRI framework stays voluntary, so no gap is escalated against it', () => {
    // `mandatory` is not cosmetic: gapSeverity() escalates a gap one band when any
    // framework a question declares is mandatory. CRI is a standards body with no
    // supervisory authority, so `false` is correct and must stay.
    expect(criAssessment().mandatory).toBe(false);
    // Pinned by the same figure the OSFI fix pinned, so neither fact-check moved a score.
    expect(getFrameworkStats().mandatory).toBe(5);
  });

  it('the AWS refuted claims appear nowhere in the explorer\'s own constants', () => {
    // These are asserted over the provenance module's exports rather than the component,
    // because the component is JSX. The module is what the component now renders, so a
    // value absent here cannot reach the screen through it.
    const surfaces = [
      AWS_RAI_PROVENANCE_NOTE,
      AWS_RAI_NO_EFFECTIVE_DATE,
      AWS_RAI_CONTROL_DECOMPOSITION_IS_AVA,
      ...AWS_RAI_KEY_DATES.map((d) => `${d.date} ${d.event}`),
    ].join(' ');
    for (const refuted of AWS_RAI_REFUTED_CLAIMS) {
      expect(surfaces).not.toContain(refuted);
    }
  });

  it('no provenance note promises an EU AI Act correspondence AWS never claimed', () => {
    // '2024-11-01 Bedrock Guardrails enhanced for EU AI Act' asserted that an AWS feature
    // release was made FOR a named regulation. Same defect class as SR 26-2's removed AI
    // scope: a regulatory claim attributed to a party that never made it.
    expect(AWS_RAI_PROVENANCE_NOTE).not.toContain('EU AI Act');
    expect(AWS_RAI_KEY_DATES.map((d) => d.event).join(' ')).not.toContain('EU AI Act');
  });

  it('the phantom CRI "Control Objective Reference Guide" is gone', () => {
    // It was a dated keyDate AND an attributed evidence source. CRI publishes a Risk and
    // Control Matrix (xlsx) and a Guidebook (docx), both v1.0; no such guide exists.
    const surfaces = [
      CRI_FS_AI_RMF_PROVENANCE_NOTE,
      CRI_FS_AI_RMF_NO_EFFECTIVE_DATE,
      ...CRI_FS_AI_RMF_KEY_DATES.map((d) => `${d.date} ${d.event}`),
    ].join(' ');
    expect(surfaces).not.toContain('Control Objective Reference Guide');
  });
});

describe('the one-line notes assert only what the sources carry', () => {
  it('the AWS note calls it vendor guidance and dates only the lens', () => {
    expect(AWS_RAI_PROVENANCE_NOTE).toContain('19 November 2025');
    expect(AWS_RAI_PROVENANCE_NOTE).toContain('not a regulation');
    expect(AWS_RAI_PROVENANCE_NOTE).toContain('AVA');
  });

  it('the CRI note dates the launch, counts 230, and disclaims the 274', () => {
    expect(CRI_FS_AI_RMF_PROVENANCE_NOTE).toContain('12 February 2026');
    expect(CRI_FS_AI_RMF_PROVENANCE_NOTE).toContain('230');
    expect(CRI_FS_AI_RMF_PROVENANCE_NOTE).toContain('274');
    expect(CRI_FS_AI_RMF_PROVENANCE_NOTE).toContain('FSSCC');
  });
});
