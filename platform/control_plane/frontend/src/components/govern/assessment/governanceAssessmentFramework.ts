/**
 * AI Governance Assessment Framework - Expanded
 *
 * Comprehensive assessment covering:
 * - Maturity levels (1-5) per domain
 * - 12 regulatory frameworks (NIST AI RMF, EU AI Act, SR 26-2, ISO 42001, CRI FS AI RMF, OSFI E-23, etc.)
 *   Counted, not asserted: `FRAMEWORK_COUNT` below is `REGULATORY_FRAMEWORKS.length`. This
 *   comment said 11 while the union carried 12. See ./assessmentFrameworkCatalog for which
 *   of the 12 the Compliance Center can actually attest against — four of them cannot.
 * - 14 governance domains with 5-8 questions each (97 questions in total)
 * - Gap analysis with remediation recommendations
 * - Stakeholder views (Board, Risk, Tech, Legal, Audit)
 * - Integration with Plan module (Organization Design, Operating Model, Use Cases)
 *
 * Domains mapped to AVA modules + regulatory frameworks
 */

import type { ScoreBasis } from '../governanceSourceLiveness';
// The ONE source of truth for what is known about SR 26-2. Imported rather than
// re-stated so this catalog cannot drift back into asserting a title, a date or an AI
// scope the Federal Reserve letter does not carry.
import {
  SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
  SR26_NOT_ENFORCEABLE,
  SR26_VERIFIED_ISSUED,
  SR26_VERIFIED_TITLE,
} from '../sr26Provenance';
// Same rule, same reason, for the two instruments whose dates this catalog disagreed with
// another surface about. The EU AI Act's several dates are told apart in
// ../euAiActProvenance; ISO's month-precision publication date is in ../iso42001Provenance.
import { EU_AI_ACT_DATE_LABEL, EU_AI_ACT_GENERAL_APPLICATION } from '../euAiActProvenance';
import { ISO_42001_DATE_LABEL, ISO_42001_PUBLISHED } from '../iso42001Provenance';

/**
 * The basis shape every blended score in the Govern module publishes.
 *
 * Aliased rather than redefined so the assessment's "3.4 over 9 of 14 domains" and the
 * program's "62% over 4 of 6 steps" are the same claim in the same shape, and a reviewer
 * only has to learn it once. `governanceSourceLiveness` is dependency-free, so this costs
 * nothing at import time.
 */
export type AssessmentScoreBasis = ScoreBasis;

// ─── Maturity Levels ───────────────────────────────────────────────────────

export type MaturityLevel = 1 | 2 | 3 | 4 | 5;

export const MATURITY_LEVELS: Record<MaturityLevel, { label: string; description: string; color: string }> = {
  1: { label: 'Initial', description: 'Ad-hoc, undocumented processes', color: 'rose' },
  2: { label: 'Developing', description: 'Basic processes defined but inconsistent', color: 'orange' },
  3: { label: 'Defined', description: 'Standardized processes across organization', color: 'amber' },
  4: { label: 'Managed', description: 'Measured, controlled, and continuously improved', color: 'blue' },
  5: { label: 'Optimizing', description: 'Industry-leading, automated, and adaptive', color: 'emerald' },
};

// ─── Regulatory Frameworks ─────────────────────────────────────────────────

// Lives here rather than in GovernanceAssessment.tsx so AssessmentResult.assessmentScope
// can reference it without the component and this module importing each other.
export type OperatingRegion = 'north_america' | 'eu' | 'apac' | 'latam' | 'mea' | 'canada';

export type FrameworkId =
  | 'NIST_AI_RMF'
  | 'EU_AI_ACT'
  | 'SR_26_2'
  | 'SR_11_7'
  | 'ISO_42001'
  | 'CRI_FS_AI_RMF'
  | 'OSFI_E23'
  | 'NAIC_AI_BULLETIN'
  | 'MAS_FEAT'
  | 'SG_AI_FRAMEWORK'
  | 'APRA_CPG235'
  | 'HKMA_ART';

export interface RegulatoryFramework {
  id: FrameworkId;
  name: string;
  shortName: string;
  description: string;
  applicability: string;
  regions: string[];
  industries: string[];
  effectiveDate?: string;
  /**
   * What `effectiveDate` actually IS for this instrument. Defaults to 'Effective'.
   *
   * Same mechanism, and for the same reason, as `FrameworkReportsModule`'s and
   * `MRMFrameworkExplorer`'s `dateLabel`: a publication, issuance or adoption date
   * rendered under the word "Effective" is a false claim even when the digits are right.
   * Carried per-framework so the instruments that genuinely DO have an effective date
   * (EU AI Act, OSFI E-23) keep the right word for it, and the voluntary standards
   * (NIST AI RMF, ISO 42001, MAS FEAT, the Singapore framework, the NAIC bulletin, APRA
   * CPG 235) do not borrow it.
   *
   * Set on every entry that carries a date, including the ones where 'Effective' would
   * have been correct, so that a reader never has to guess whether an absent label means
   * "effective" or "nobody checked".
   */
  dateLabel?: string;
  mandatory: boolean;
}

export const REGULATORY_FRAMEWORKS: RegulatoryFramework[] = [
  {
    id: 'NIST_AI_RMF',
    name: 'NIST AI Risk Management Framework',
    shortName: 'NIST AI RMF',
    description: 'Voluntary framework for managing AI risks throughout the AI lifecycle',
    applicability: 'US organizations, federal contractors, global best practice',
    regions: ['US', 'Global'],
    industries: ['All'],
    // The RELEASE date of AI RMF 1.0, not an effective date. NIST AI RMF is voluntary —
    // the `description` field directly above says so — so no effective, compliance or
    // enforcement date exists or could. Same correction as the AWS RAI entry (relabelled
    // "RAI Lens published") and CRI FS AI RMF. The digits were already right; the label
    // was the defect.
    effectiveDate: '2023-01-26',
    dateLabel: 'AI RMF 1.0 released',
    mandatory: false,
  },
  // FACT-CHECKED 2026-10-24 against EUR-Lex, and RE-CHECKED 2026-10-26 against the
  // amending act; full record in ../euAiActProvenance.ts.
  //
  // This row said `effectiveDate: '2026-08-02'` while `MRMFrameworkExplorer` said
  // `'2024-08-01'`, and both were under the word "Effective". Unlike the SR 26-2, OSFI
  // E-23, CRI and AWS RAI date defects, NOTHING HERE WAS WRONG BY VALUE — both digits are
  // real. The Regulation has a STAGED application scheme set by Article 113, so the two
  // surfaces were each naming a different real date with the same wrong word.
  //
  // THE SCHEME WAS AMENDED on 2026-07-27 by Reg. (EU) 2026/1744 (Digital Omnibus on AI,
  // OJ L, 2026/1744), which replaced Art. 113's points (a) and (c) and added a point (d).
  // It now has EIGHT dates, not five:
  //   2024-08-01  entry into force (twentieth day after OJ publication on 2024-07-12)
  //   2025-02-02  Chapters I and II — general provisions and the Art. 5 prohibitions
  //   2025-08-02  notified bodies, GPAI, governance, penalties (except Art. 101)
  //   2026-07-27  Arts. 102-110, the amendments to nine other Union acts  [point (d), NEW]
  //   2026-08-02  GENERAL application
  //   2026-12-02  Art. 5(1) pts (ba)/(bb) and Art. 5(1a)/(1b)            [point (a), NEW]
  //   2027-12-02  Chapter III §§1-3 except Art. 6(5) — Art. 6(2)/Annex III [point (c)(i)]
  //   2028-08-02  Chapter III §§1-3 except Art. 6(5) — Art. 6(1)/Annex I  [point (c)(ii)]
  //
  // Two corrections that matter more than the new digits, because both were stated on this
  // row and both are now false:
  //   - 2026-08-02 NO LONGER carries the Annex III high-risk obligations. The replaced
  //     point (c) defers the whole of Chapter III Sections 1-3 — classification, the
  //     high-risk requirements and the operator obligations — not Art. 6(1) alone.
  //   - 2027-08-02 IS GONE. It was correct until 27 July 2026 and is now superseded by two
  //     dates keyed on which Annex the system is classified under. It is pinned as
  //     superseded in `EU_AI_ACT_SUPERSEDED_DATES`, not merely deleted.
  //
  // The value kept here is still the general application date, imported and labelled, so a
  // reader is told which of the eight they are looking at. It is NOT changed to a high-risk
  // date: there is no single one to change it to, and picking one would be a fabrication.
  //
  // `mandatory` stays TRUE and needs no qualification, unlike OSFI E-23's: the AI Act is
  // binding AND in force, and its general obligations have applied since 2026-08-02. No
  // flag changed, so `getFrameworkStats().mandatory` still reads 5.
  {
    id: 'EU_AI_ACT',
    name: 'EU Artificial Intelligence Act',
    shortName: 'EU AI Act',
    description:
      'Regulation (EU) 2024/1689, as amended by Regulation (EU) 2026/1744 (Digital Omnibus '
      + 'on AI, in force 27 July 2026). Comprehensive AI regulation with risk-based '
      + 'requirements. It has a staged application scheme rather than one effective date: '
      + 'in force since 1 August 2024, prohibitions from 2 February 2025, governance and '
      + 'general-purpose AI from 2 August 2025, general application from 2 August 2026, and '
      + 'the high-risk regime — Chapter III, Sections 1 to 3, except Article 6(5) — from '
      + '2 December 2027 for Annex III systems and 2 August 2028 for Annex I systems. The '
      + '2026 amendment superseded the single 2 August 2027 date for Article 6(1) and moved '
      + 'the Annex III high-risk obligations off 2 August 2026.',
    applicability: 'Organizations operating in or serving EU markets',
    regions: ['EU', 'EEA'],
    industries: ['All'],
    effectiveDate: EU_AI_ACT_GENERAL_APPLICATION,
    dateLabel: EU_AI_ACT_DATE_LABEL,
    mandatory: true,
  },
  {
    id: 'SR_26_2',
    // Title, issuance date and interagency authorship all verified against the Federal
    // Reserve letter — see ../sr26Provenance, which is the single source of truth for
    // this instrument. This row previously read "SR 26-2 Interagency Guidance on AI"
    // with a `2026-07-01` effective date: the letter is a model risk management letter
    // rather than AI guidance, and carries no date other than its 2026-04-17 issuance.
    name: `SR 26-2 ${SR26_VERIFIED_TITLE}`,
    shortName: 'SR 26-2',
    // The AI reading is attributed to AVA rather than to the agencies — and the reason is
    // STRONGER than it used to be stated here. This comment, and the description below,
    // used to say the letter "does not mention AI or ML at all" and that its scope was
    // "silent" on it. Both were read off the COVER NOTE (sr2602.htm); the guidance is the
    // attachment (SR2602a1.pdf) and its footnote 3 mentions AI in order to put generative
    // and agentic AI OUTSIDE scope. The instrument is not silent and it says the opposite,
    // so AVA's agent framing is an extension PAST AN EXPRESS CARVE-OUT, not an inference
    // from silence. `SR26_AI_SCOPE_IS_INFERENCE` is the long form a surface with room
    // should render and `SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED` is the verbatim footnote;
    // this is the one-clause version. Never restate the footnote — import it.
    description:
      'Interagency (Federal Reserve, OCC, FDIC) supervisory guidance on model risk '
      + 'management, superseding SR 11-7 and SR 21-8. The guidance expressly places '
      + 'generative and agentic AI OUTSIDE its scope (footnote 3); applying it to AI and '
      + "autonomous agents is AVA's extension beyond that carve-out, not the letter's "
      + 'scope.',
    // `mandatory` stays TRUE below and is deliberately NOT flipped, following the OSFI
    // E-23, CRI and APRA CPG 235 precedents: `gapSeverity()` reads that flag and
    // `getFrameworkStats().mandatory === 5` is pinned by a test, so flipping it would move
    // scored output as a side effect of a fact-check. TWO contradictions are therefore
    // disclosed here instead of reclassified — the agentic carve-out, and the guidance's
    // own statement that it creates no enforceable standard. Both are imported verbatim.
    applicability:
      'US banking organizations; the letter states it is most relevant to those with '
      + 'over $30 billion in total assets. '
      + SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED
      + ' '
      + SR26_NOT_ENFORCEABLE
      + ' The mandatory flag below therefore overstates its force; it is left set because '
      + 'gap severity and the framework statistics read it.',
    regions: ['US'],
    industries: ['Banking', 'Financial Services'],
    // The ISSUANCE date, the only date the letter attests. Not an effective or
    // compliance date: none is published, and inventing one anchors a reader's planning
    // just as firmly whether or not a hedge travels with it.
    effectiveDate: SR26_VERIFIED_ISSUED,
    dateLabel: 'Issued',
    mandatory: true,
  },
  {
    id: 'SR_11_7',
    // SUPERSEDED, stated in the name because the name is what the picker renders. The
    // wizard previously offered SR 11-7 and SR 26-2 side by side as two live
    // obligations, which is a contradiction: SR 26-2 supersedes and replaces this
    // letter in the agencies' own words.
    name: 'SR 11-7 Model Risk Management (superseded by SR 26-2)',
    shortName: 'SR 11-7',
    description:
      'Federal Reserve guidance on model risk management (4 April 2011). Superseded and '
      + 'replaced by SR 26-2 on 17 April 2026. Retained here only so a stored '
      + 'assessment scoped to it still renders; it is no longer a live obligation.',
    applicability: 'Superseded — assess against SR 26-2 instead',
    regions: ['US'],
    industries: ['Banking', 'Financial Services'],
    effectiveDate: '2011-04-04',
    // The ISSUANCE date of the 2011 letter. Not an effective date, and in any case this
    // instrument no longer binds — see `mandatory` below.
    dateLabel: 'Issued',
    // `false` because the instrument NO LONGER BINDS. This flag is not cosmetic:
    // `gapSeverity` escalates a gap one severity band when any framework the question
    // declares is `mandatory: true`. The effect of this flip is NIL on every gap this
    // catalog can currently produce — all eight questions that declare `SR_11_7` also
    // declare `OSFI_E23` and `HKMA_ART` (and several declare `SR_26_2` or `EU_AI_ACT`),
    // every one of which stays `mandatory: true`, so `anyMandatory` is still satisfied
    // and no band moves. SR_11_7 also stays IN this array, so `FRAMEWORK_MANDATORY.has`
    // still answers for it and no gap becomes `'undetermined'` either. What DOES change,
    // correctly, is that `mandatoryFrameworksForGaps` no longer names a superseded letter
    // as a breached binding obligation, and `getFrameworkStats().mandatory` reads 5
    // instead of 6.
    mandatory: false,
  },
  // FACT-CHECKED 2026-10-24 against the ISO catalogue; full record in
  // ../iso42001Provenance.ts. `effectiveDate: '2023-12-01'` was wrong three ways:
  //   - CATEGORY ERROR. ISO/IEC 42001 is a voluntary international standard with no
  //     effective, compliance or enforcement date; no body could set one. Same correction
  //     as the AWS RAI entry (relabelled "RAI Lens published") and CRI FS AI RMF.
  //   - A WRONG VALUE. ISO's publication date is 2023-12-18, verified from ISO's own
  //     Online Browsing Platform metadata and independently from the co-publisher IEC.
  //     `2023-12-01` is a first-of-month placeholder that appears in no ISO record.
  //   - DISAGREEMENT. `FrameworkReportsModule` carried 2023-12-18 for the same standard,
  //     so one product told a reader two things — and THAT surface was the correct one.
  // Note for a future reader: the ISO catalogue HTML page shows only "Publication date :
  // 2023-12", so reading that page alone makes both values look invented and invites
  // stripping the day from both. That would delete a sourced date. The month display is a
  // rendering choice, not the precision of ISO's data.
  {
    id: 'ISO_42001',
    name: 'ISO/IEC 42001 AI Management System',
    shortName: 'ISO 42001',
    description:
      'Voluntary international standard for AI management systems, published by ISO and '
      + 'IEC (committee ISO/IEC JTC 1/SC 42). It states requirements as clauses 4 to 10 '
      + 'with controls in Annex A, and carries no effective or compliance date — an '
      + 'organisation chooses when to seek certification.',
    applicability: 'Organizations seeking AI certification',
    regions: ['Global'],
    industries: ['All'],
    effectiveDate: ISO_42001_PUBLISHED,
    dateLabel: ISO_42001_DATE_LABEL,
    mandatory: false,
  },
  // FACT-CHECKED 2026-10-23 against CRI; full record in ../criFsAiRmfProvenance.ts.
  // `effectiveDate: '2024-01-01'` was IMPOSSIBLE, not merely unsourced: the FS AI RMF was
  // launched 12 February 2026, so this row told a reader that the largest framework in the
  // catalog (274 of 826 controls) had been binding on them since January 2024 — two years
  // before it existed. It was also the SECOND incompatible CRI date in the product;
  // `MRMFrameworkExplorer` said '2026-02-01'. Neither was real.
  //
  // The field is now ABSENT rather than re-dated, and that is the whole point: CRI
  // publishes no effective date, compliance deadline, enforcement date or transition
  // period, and as voluntary guidance from a standards development organization with no
  // supervisory authority, none could exist. The verified 12 February 2026 LAUNCH date is
  // not substituted in here, because this field is named `effectiveDate` and a publication
  // date under that name is still a false claim. It lives in the provenance module, and
  // `MRMFrameworkExplorer` renders it under an explicit "Published" label.
  //
  // `mandatory` stays FALSE, which was already correct — this is voluntary industry
  // guidance, so `gapSeverity()` must not escalate a gap against it. No flag changed, so
  // `getFrameworkStats().mandatory` still reads 5 and no scored output moved.
  //
  // KNOWN REMAINING INCONSISTENCY, deliberately not changed here: `regions: ['US']`
  // contradicts both CRI (developed "with more than 100 financial institutions across the
  // globe") and the product's own `MRMFrameworkExplorer` entry, which says "Global (FSI
  // Focus)". It is left alone because `regions` feeds `getFrameworkStats()` region counts
  // and the wizard's framework offering, so widening it would move scored output as a side
  // effect of a fact-check. Flagged in `applicability` instead, following the same
  // precedent as OSFI E-23's un-flipped `mandatory`.
  {
    id: 'CRI_FS_AI_RMF',
    name: 'CRI Financial Services AI Risk Management Framework',
    shortName: 'CRI FS AI RMF',
    description:
      'Voluntary framework for AI risk management in financial services, launched '
      + '12 February 2026 by the Cyber Risk Institute (a not-for-profit standards '
      + 'development organization) in coordination with the FSSCC. CRI publishes 230 '
      + 'Control Objectives and states it is structurally aligned with the NIST AI RMF. '
      + 'It carries no effective or compliance date.',
    applicability:
      'Financial institutions seeking comprehensive AI risk guidance. Voluntary, and not '
      + 'US-only despite the region tag below: CRI developed it with more than 100 '
      + 'financial institutions globally.',
    regions: ['US'],
    industries: ['Banking', 'Financial Services', 'Insurance', 'Asset Management'],
    mandatory: false,
  },
  // FACT-CHECKED 2026-10-23 against OSFI; full record in
  // ../osfiE23Provenance.ts. Three things on this entry were wrong:
  //   - `effectiveDate: '2024-09-01'` was the THIRD incompatible E-23 date in the product
  //     (`OsfiE23View` said 2025-01-01, `MRMFrameworkExplorer` said 2027-05-01). OSFI
  //     publishes 2027-05-01 and nothing else; '2024-09-01' appears in no OSFI document.
  //   - `name` carried "Enterprise-Wide Model Risk Management", the title of the 2017
  //     guideline this one REPLACES. The 2027 text is titled "Model Risk Management".
  //   - `description` called OSFI a "banking regulator". It is Canada's federal PRUDENTIAL
  //     regulator and E-23 binds insurers and trust and loan companies too, so "banking"
  //     understated the applicability the very next field declares.
  // `mandatory` stays TRUE and is deliberately not flipped: `gapSeverity()` reads it to
  // mean "a binding obligation rather than a voluntary framework", and E-23 is binding on
  // FRFIs. It is simply not yet IN FORCE, which the description now states so a reader is
  // not told they are in breach today. No flag changed, so no scored output moved.
  {
    id: 'OSFI_E23',
    name: 'OSFI Guideline E-23: Model Risk Management (2027)',
    shortName: 'OSFI E-23',
    description: 'Canadian federal prudential regulator (OSFI) guidance on model risk management; AI/ML models are in scope by the guideline\'s own definition of "model". Published 2025-09-11, binding but not in force until 2027-05-01.',
    applicability: 'Federally regulated financial institutions in Canada, including foreign bank branches and foreign insurance company branches. Pension plans are excluded.',
    regions: ['Canada'],
    industries: ['Banking', 'Insurance', 'Trust Companies'],
    effectiveDate: '2027-05-01',
    // One of only two entries where "Effective" is the RIGHT word: OSFI publishes an
    // effective date and this is it. Stated explicitly rather than left to the default so
    // an absent label never has to be read as "nobody checked".
    dateLabel: 'Effective',
    mandatory: true,
  },
  // FACT-CHECKED 2026-10-24 against the adopted bulletin at content.naic.org (HTTP 200).
  // `effectiveDate: '2023-12-01'` was mislabelled AND was the wrong one of the bulletin's
  // two adoption dates. The document's own front matter reads, verbatim: "Adopted by
  // Executive (EX) Committee and Plenary, December 4, 2023" and "Adopted by the
  // Innovation, Cybersecurity, and Technology (H) Committee, December 1, 2023". The NAIC
  // adoption is the 4th; the 1st is the subcommittee step.
  //
  // The bulletin has NO effective date — the word "effective" does not appear in it at
  // all, and its only date field is the placeholder "DATE: [Insert]" for each adopting
  // state to fill in. `mandatory` was already correctly `false`: this is a MODEL bulletin,
  // a template whose issuing authority, jurisdiction, date and every statutory citation
  // are left as blanks for a state to complete.
  {
    id: 'NAIC_AI_BULLETIN',
    name: 'NAIC Model Bulletin: Use of Artificial Intelligence Systems by Insurers',
    shortName: 'NAIC AI Bulletin',
    description:
      'Guidance for insurers on responsible AI use in underwriting and claims. A MODEL '
      + 'bulletin: it carries no effective date and binds no one until an individual '
      + 'state adopts and issues it, filling in the jurisdiction and statutory citations '
      + 'the template leaves blank.',
    applicability: 'Insurance companies operating in adopting US states',
    regions: ['US'],
    industries: ['Insurance'],
    effectiveDate: '2023-12-04',
    dateLabel: 'Adopted by NAIC Executive (EX) Committee and Plenary',
    mandatory: false,
  },
  // FACT-CHECKED 2026-10-24. `effectiveDate: '2022-05-01'` appears in no MAS publication.
  // The FEAT Principles are dated November 2018 — confirmed from the document's own title
  // page and the embedded creation date (2018-11-11) of the MAS-hosted PDF. Recorded to
  // the month because that is the precision MAS states.
  //
  // VERIFICATION CAVEAT, stated rather than hidden: mas.gov.sg was entirely down for
  // maintenance during this check and returns HTTP 200 with a maintenance page on EVERY
  // path, which is a soft-200 that defeats naive link checking. The November 2018 date was
  // therefore read from the Internet Archive's raw byte capture of the MAS-hosted PDF, not
  // from mas.gov.sg live. The date is verified; the live URL's health is not.
  //
  // FEAT is also not "principles for AI/ML" in its own terms — its subject is "Artificial
  // Intelligence and Data Analytics (AIDA)" and its unit of analysis is the "AIDA-driven
  // decision".
  {
    id: 'MAS_FEAT',
    name: 'MAS FEAT: Fairness, Ethics, Accountability, Transparency',
    shortName: 'MAS FEAT',
    description:
      'Singapore MAS principles for the responsible use of Artificial Intelligence and '
      + 'Data Analytics (AIDA) in financial services — 14 numbered principles across four '
      + 'pillars (Fairness 1-4, Ethics 5-6, Accountability 7-11, Transparency 12-14) in '
      + 'sections 5 to 8. Guidance, with no effective or compliance date.',
    applicability: 'Financial institutions regulated by MAS',
    regions: ['Singapore'],
    industries: ['Banking', 'Insurance', 'Capital Markets', 'Payments'],
    effectiveDate: '2018-11',
    dateLabel: 'Published',
    mandatory: false,
  },
  // FACT-CHECKED 2026-10-24 against the live PDPC PDF (HTTP 200). `'2020-01-01'` was a
  // first-of-month placeholder; the Second Edition's own SUMMARY OF UPDATES table reads,
  // verbatim: "SECOND | 21 January 2020 | Released the Model AI Governance Framework
  // (Second Edition) at the 2020 World Economic Forum Annual Meeting in Davos,
  // Switzerland." The framework describes itself verbatim as "living and voluntary", so it
  // has no effective date.
  {
    id: 'SG_AI_FRAMEWORK',
    name: 'Singapore Model AI Governance Framework (Second Edition)',
    shortName: 'SG AI Framework',
    description:
      'Voluntary national AI governance framework published by the PDPC/IMDA, covering '
      + 'four key areas: internal governance structures and measures; determining the '
      + 'level of human involvement in AI-augmented decision-making; operations '
      + 'management; and stakeholder interaction and communication. It describes itself as '
      + '"living and voluntary" and carries no effective date.',
    applicability: 'Organizations deploying AI in Singapore',
    regions: ['Singapore'],
    industries: ['All'],
    effectiveDate: '2020-01-21',
    dateLabel: 'Second Edition released',
    mandatory: false,
  },
  // FACT-CHECKED 2026-10-24 against the APRA PDF (HTTP 200). FOUR things were wrong, and
  // one of them is the most substantive factual error in this catalog:
  //   - `name` said "Managing Data and Information Risk". The guide's cover reads
  //     "CPG 235 – Managing Data Risk". "and Information" is not in the title; it belongs
  //     to the COMPANION guide, PPG 234, "Management of security risk in information and
  //     information technology".
  //   - `effectiveDate: '2023-07-01'` appears in no APRA document. The cover reads
  //     "September 2013" and the landing page gives 1 September 2013 — a decade earlier.
  //   - `description` said the guide covers "data risk including AI/ML models". IT DOES
  //     NOT. The 17-page guide contains zero occurrences of "artificial intelligence",
  //     "machine learning" or the standalone token "AI", and exactly one of "model" — in a
  //     footnote reading "Data structure is often embodied in data models", a schema sense.
  //     The guide is from September 2013 and predates the terminology. The AI/ML claim is
  //     removed rather than hedged; the AI relevance of the data-risk expectations is
  //     AVA's reading and is attributed as such.
  //   - A prudential practice guide is not a requirement source. Its own "About this
  //     guide" states, verbatim, that PPGs "do not themselves create enforceable
  //     requirements".
  //
  // `mandatory` stays TRUE and is deliberately NOT flipped, following the OSFI E-23 and
  // CRI `regions` precedents: `gapSeverity()` reads this flag, and `getFrameworkStats()
  // .mandatory === 5` is pinned by a test, so flipping it would move scored output as a
  // side effect of a fact-check. The contradiction — binding-looking flag over a
  // non-enforceable practice guide — is disclosed in `applicability` instead.
  {
    id: 'APRA_CPG235',
    name: 'APRA CPG 235: Managing Data Risk',
    shortName: 'APRA CPG 235',
    description:
      'Australian prudential practice guide on data risk, published September 2013. It '
      + 'numbers 68 sequential paragraphs under prose headings and has no numbered '
      + 'sections. It does not mention AI or machine learning anywhere; applying its '
      + "data-risk expectations to AI training and inference data is AVA's reading.",
    applicability:
      'APRA-regulated entities in Australia. Note that a prudential practice guide states '
      + 'APRA\'s view of sound practice and, in APRA\'s own words, does "not themselves '
      + 'create enforceable requirements" — so the mandatory flag below overstates its '
      + 'force. It is left set because gap severity and the framework statistics read it.',
    regions: ['Australia'],
    industries: ['Banking', 'Insurance', 'Superannuation'],
    effectiveDate: '2013-09',
    dateLabel: 'Published',
    mandatory: true,
  },
  {
    id: 'HKMA_ART',
    name: 'HKMA ART: Accountability, Resilience, Trust',
    shortName: 'HKMA ART',
    // `mandatory: true` unlike MAS FEAT and the Singapore framework: this is supervisory
    // guidance issued by circular to all Authorized Institutions, and it supersedes the
    // HKMA's 2019 High-level Principles on A.I. It is applied PROPORTIONATELY to each use
    // case's materiality and risk, which is a scaling rule rather than an opt-out.
    description: 'HKMA Framework for Responsible Adoption of Artificial Intelligence — nine Principles across Accountability, Resilience and Trust. Circular B1/15C; supersedes the 2019 High-level Principles on A.I.',
    applicability: 'All Authorized Institutions regulated by the HKMA',
    regions: ['Hong Kong'],
    industries: ['Banking', 'Insurance', 'Capital Markets', 'Payments'],
    effectiveDate: '2026-10-15',
    dateLabel: 'Circular issued',
    mandatory: true,
  },
];

// ─── Stakeholder Views ─────────────────────────────────────────────────────

export type StakeholderRole = 'board' | 'risk' | 'tech' | 'legal' | 'audit';

export interface StakeholderView {
  role: StakeholderRole;
  name: string;
  description: string;
  focusAreas: string[];
  domainPriorities: Record<string, number>;
  reportingCadence: 'weekly' | 'monthly' | 'quarterly' | 'annual';
  keyQuestions: string[];
}

export const STAKEHOLDER_VIEWS: StakeholderView[] = [
  {
    role: 'board',
    name: 'Board / Executive',
    description: 'Strategic oversight focused on enterprise risk, regulatory exposure, and business alignment',
    focusAreas: [
      'Overall AI risk posture',
      'Regulatory compliance status',
      'Strategic AI investments and ROI',
      'Reputational risk from AI',
      'Competitive positioning',
    ],
    domainPriorities: {
      'risk-management': 5,
      'compliance-audit': 5,
      'incident-management': 4,
      'fairness-bias': 4,
      'human-oversight': 4,
      'agentic-autonomy': 3,
      'inventory-registry': 3,
      'model-governance': 3,
      'transparency-explainability': 3,
      'security-safety': 4,
      'data-governance': 3,
      'multi-agent-governance': 2,
      'shadow-ai': 3,
      'finops-cost': 2,
    },
    reportingCadence: 'quarterly',
    keyQuestions: [
      'What is our overall AI governance maturity?',
      'What regulatory gaps create the highest exposure?',
      'Are we prepared for upcoming regulations (EU AI Act)?',
      'What AI incidents have occurred and what is the trend?',
    ],
  },
  {
    role: 'risk',
    name: 'Risk / Compliance',
    description: 'Control effectiveness, gap remediation, and regulatory alignment',
    focusAreas: [
      'Control testing results',
      'Gap analysis and remediation',
      'Regulatory change impact',
      'Risk treatment status',
      'Policy compliance',
    ],
    domainPriorities: {
      'risk-management': 5,
      'compliance-audit': 5,
      'fairness-bias': 5,
      'human-oversight': 4,
      'incident-management': 5,
      'model-governance': 4,
      'agentic-autonomy': 4,
      'inventory-registry': 4,
      'transparency-explainability': 4,
      'security-safety': 4,
      'data-governance': 4,
      'multi-agent-governance': 3,
      'shadow-ai': 4,
      'finops-cost': 2,
    },
    reportingCadence: 'monthly',
    keyQuestions: [
      'What gaps exist against each applicable framework?',
      'Which controls are failing or inadequate?',
      'What is the remediation status and timeline?',
      'Are third-party AI vendors properly assessed?',
    ],
  },
  {
    role: 'tech',
    name: 'Tech / Engineering',
    description: 'Implementation maturity, tooling capabilities, and automation',
    focusAreas: [
      'Technical implementation status',
      'Tooling and automation gaps',
      'Architecture compliance',
      'Performance and reliability',
      'Technical debt',
    ],
    domainPriorities: {
      'model-governance': 5,
      'security-safety': 5,
      'data-governance': 4,
      'multi-agent-governance': 5,
      'agentic-autonomy': 5,
      'human-oversight': 4,
      'inventory-registry': 4,
      'transparency-explainability': 4,
      'incident-management': 4,
      'shadow-ai': 4,
      'risk-management': 3,
      'compliance-audit': 3,
      'fairness-bias': 4,
      'finops-cost': 4,
    },
    reportingCadence: 'weekly',
    keyQuestions: [
      'What governance tooling is implemented vs needed?',
      'How automated are our governance controls?',
      'What technical debt affects governance posture?',
      'Are guardrails and safety controls in place?',
    ],
  },
  {
    role: 'legal',
    name: 'Legal',
    description: 'Regulatory mapping, liability exposure, and contractual requirements',
    focusAreas: [
      'Regulatory applicability',
      'Liability and indemnification',
      'Contract AI clauses',
      'IP and data rights',
      'Disclosure requirements',
    ],
    domainPriorities: {
      'compliance-audit': 5,
      'transparency-explainability': 5,
      'fairness-bias': 5,
      'human-oversight': 4,
      'incident-management': 5,
      'data-governance': 4,
      'risk-management': 4,
      'inventory-registry': 3,
      'model-governance': 3,
      'security-safety': 3,
      'agentic-autonomy': 3,
      'multi-agent-governance': 2,
      'shadow-ai': 3,
      'finops-cost': 1,
    },
    reportingCadence: 'monthly',
    keyQuestions: [
      'Which regulations apply to our AI systems?',
      'What disclosure obligations do we have?',
      'Are liability risks properly allocated in contracts?',
      'What is our exposure for AI-related litigation?',
    ],
  },
  {
    role: 'audit',
    name: 'Audit',
    description: 'Evidence collection, control testing, and attestation readiness',
    focusAreas: [
      'Evidence availability',
      'Control testing coverage',
      'Attestation readiness',
      'Finding remediation',
      'Audit trail completeness',
    ],
    domainPriorities: {
      'compliance-audit': 5,
      'inventory-registry': 5,
      'model-governance': 5,
      'human-oversight': 4,
      'incident-management': 4,
      'risk-management': 4,
      'data-governance': 4,
      'security-safety': 4,
      'transparency-explainability': 4,
      'fairness-bias': 4,
      'agentic-autonomy': 3,
      'multi-agent-governance': 3,
      'shadow-ai': 4,
      'finops-cost': 2,
    },
    reportingCadence: 'quarterly',
    keyQuestions: [
      'Is evidence sufficient to demonstrate compliance?',
      'What controls have been tested and what are the results?',
      'Are audit trails complete and tamper-evident?',
      'What findings remain open from prior audits?',
    ],
  },
];

// ─── Question Types ────────────────────────────────────────────────────────

export type QuestionCategory = 'maturity' | 'compliance' | 'capability' | 'evidence';

export interface AssessmentQuestion {
  id: string;
  text: string;
  category: QuestionCategory;
  type: 'scale' | 'boolean' | 'multi-select' | 'single-select';
  options?: string[];
  maturityMapping?: Record<MaturityLevel, string>;
  regulatoryRef?: string;
  frameworks?: FrameworkId[];
  weight: number;
  helpText?: string;
  evidenceHint?: string;
  stakeholderRelevance?: StakeholderRole[];
  planModuleLink?: 'organization-design' | 'operating-model' | 'use-cases' | 'business-cases';
}

/**
 * A mapping from an AVA assessment domain to a place in a real instrument.
 *
 * `section` MUST be a heading that exists in the instrument, in the instrument's own
 * notation — or the explicit string `AVA extension (no <instrument> section)` when the
 * subject is not addressed by the instrument at all.
 *
 * FACT-CHECKED 2026-10-24 against primary sources. Sixteen citations across six
 * frameworks named decimal or bare-number sections that do not exist, a defect class that
 * started with MAS FEAT's literal `'Section 3'`. The verified heading schemes are:
 *
 *   CRI FS AI RMF   Four-level dash-dot ids under NIST's functions: Function `GV`, Category
 *                   `GV-1`, Sub-Category `GV-1.1`, Control Objective `GV-1.1.1`. Functions
 *                   are GV / MP / MS / MG only. 230 Control Objectives (CRI's own count:
 *                   Govern 81, Map 47, Measure 59, Manage 43). There are NO bare decimals,
 *                   and the Guidebook has only two numbered sections, so `3.5`, `4.1`,
 *                   `5.1` and `6.1` could not resolve even as section numbers. Stripped of
 *                   a function prefix a decimal is also ambiguous four ways.
 *   MAS FEAT        Sections `1`-`9`, with decimal paragraphs, plus 14 principles numbered
 *                   as plain integers `1`-`14` running continuously across the four
 *                   pillars. There is NO pillar lettering (no `F1`/`A2`/`T1`) and NO annex,
 *                   so `'A.2'`, `'F'` and `'T'` are unresolvable. `'Section 3'` DOES exist
 *                   but is "Scope and Definitions" — a valid-looking pointer to the wrong
 *                   content, which is the more dangerous failure.
 *   SG Model AI GF  Three numbered sections (`1` Preamble, `2` Introduction, `3` Model AI
 *                   Governance Framework) with decimal paragraphs `1.1`-`1.2`,
 *                   `2.1`-`2.15`, `3.1`-`3.63`, plus `ANNEX A`/`ANNEX B`. The four key
 *                   areas are UNNUMBERED headings inside section 3. So `2.1`, `2.2` and
 *                   `3.2` all exist as paragraphs but none is the content AVA cited them
 *                   for, and `3.2` is a flexibility caveat — citing it as an obligation
 *                   inverts its meaning.
 *   APRA CPG 235    Sequential Arabic PARAGRAPHS `1`-`68` under prose headings. The word
 *                   "Section" appears zero times in the guide, so a bare `'3'` resolves to
 *                   a scene-setting paragraph about data being a business asset.
 *   NAIC bulletin   `SECTION 1`-`SECTION 4` in Arabic (not Roman), and inside Section 3 a
 *                   separate scheme restarting at `1.0`-`4.3` under "AIS Program
 *                   Guidelines". SECTION 4 then uses a THIRD scheme. A bare `'4'` is
 *                   ambiguous across three referents and none of them is about
 *                   discrimination.
 *   ISO/IEC 42001   Clauses `4`-`10` with subclauses, plus Annex A controls.
 *
 * Every wrong citation that happened to resolve pointed at a real heading naming a
 * different thing — the same failure mode as the MITRE ATLAS tactic ids, where every
 * fabricated id was a real id for another technique.
 */
export interface RegulatoryMapping {
  framework: FrameworkId;
  requirement: string;
  section: string;
}

export interface GovernanceDomain {
  id: string;
  name: string;
  description: string;
  avaModule: string;
  regulatoryMappings: RegulatoryMapping[];
  questions: AssessmentQuestion[];
  weight: number;
}

// ─── Assessment Response Types ─────────────────────────────────────────────

export interface AssessmentResponse {
  questionId: string;
  value: number | boolean | string[];
  notes?: string;
  evidence?: string[];
  assessedAt: string;
  assessedBy: string;
  /**
   * WHO answered: a person, or AVA's auto-populate pass.
   *
   * A typed field rather than sniffing `assessedBy === 'ava-auto-populate'`, because the
   * score has to be able to say how many of its inputs a human actually stood behind.
   * Optional for backward compatibility with drafts persisted before it existed; those
   * are treated as `'human'`, which is the conservative reading of a stored answer.
   */
  origin?: 'human' | 'auto';
  /** For an auto answer, what was counted out of what. Never set on a human answer. */
  signalBasis?: string;
}

/**
 * What a domain's scores were actually computed from.
 *
 * Carried on the assessment so the denominator travels with the number. A maturity of 3
 * averaged over one answered question is not the same claim as one averaged over four,
 * and once the value is rounded there is no way to tell them apart.
 */
export interface DomainAnswerBasis {
  /** Questions in the domain. */
  questionsTotal: number;
  /** Questions with a recorded response, of any origin. */
  questionsAnswered: number;
  /** ...of which a person answered. */
  answeredByHuman: number;
  /** ...of which AVA pre-filled from a measured signal. */
  answeredByAuto: number;
  /** Scale maturity questions that contributed to `maturityScore`, out of how many. */
  maturityMeasured: number;
  maturityTotal: number;
  /** Compliance questions that contributed to `complianceScore`, out of how many. */
  complianceMeasured: number;
  complianceTotal: number;
}

export interface DomainAssessment {
  domainId: string;
  responses: AssessmentResponse[];
  /**
   * `null` means NOT ASSESSED — no maturity question in this domain was answered.
   *
   * It used to be `1`, i.e. "Initial — ad-hoc, undocumented processes", which is a
   * verdict. A stakeholder-filtered wizard run visits only the domains that view
   * prioritises, so eight of the fourteen domains could reach the results dashboard
   * having never been shown to anyone, each graded Level 1 in rose, each dragging the
   * weighted overall maturity down with a number nobody had answered.
   */
  maturityScore: MaturityLevel | null;
  /**
   * `null` means NOT ASSESSED.
   *
   * It used to be `0` for an unanswered domain ("0% compliant", rendered on a rose bar)
   * and `100` for a domain with no compliance questions ("100% compliant", emerald).
   * Both were inventions, in opposite directions.
   */
  complianceScore: number | null;
  gaps: Gap[];
  /**
   * Optional for backward compatibility with results persisted before it existed. A
   * renderer must treat its absence as "basis unknown", never as "fully measured".
   */
  answerBasis?: DomainAnswerBasis;
}

export interface Gap {
  id: string;
  domainId: string;
  questionId: string;
  currentState: string;
  targetState: string;
  /**
   * `'undetermined'` is a REAL value, not a placeholder: it means the gap is real but its
   * severity could not be derived from the catalog (see `gapSeverity`). It must render as
   * its own neutral state — never silently as `'low'` (which would deflate a gap nobody
   * graded) and never as `'critical'` (inflating severity is the same class of lie).
   */
  severity: 'critical' | 'high' | 'medium' | 'low' | 'undetermined';
  remediation: string;
  /**
   * Derived from `question.weight`, same as severity's base band — so it carries the same
   * `'undetermined'` arm. Without it an unusable weight fell through to `'low'`, printing
   * "Low Effort · 1-3 months" over a gap nobody could grade: a reassuring verdict computed
   * from nothing, which is the arm this repo forbids. `GovernanceAssessment.EFFORT_CONFIG`
   * has a matching neutral entry; do not remove it or the renderer dereferences undefined.
   */
  effort: 'low' | 'medium' | 'high' | 'undetermined';
  timeline: string;
  regulatoryRisk?: string;
  frameworks?: FrameworkId[];
}

export interface AssessmentResult {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  assessor: string;
  organization: string;
  domainAssessments: DomainAssessment[];
  /**
   * Weighted maturity over the domains that could be GRADED, or `null` when none could.
   *
   * A not-assessed domain is EXCLUDED from numerator and denominator, not zeroed and not
   * defaulted to Level 1. The shrinking denominator travels with the number in
   * `maturityBasis` — `termsMeasured` of `termsTotal` — instead of being invisible. This
   * is the `programCompletenessBasis` / `trustScoreBasis` pattern.
   */
  overallMaturity: number | null;
  /** Same rule as `overallMaturity`. `null` when no compliance question was answered. */
  overallCompliance: number | null;
  totalGaps: number;
  criticalGaps: number;
  /**
   * Gaps whose severity `gapSeverity` could not derive. They are in `totalGaps` but in
   * NONE of the critical/high/medium/low buckets, so `criticalGaps` is a floor and not a
   * total whenever this is above zero — which is exactly why it has to be rendered next
   * to it rather than inferred.
   *
   * Optional for backward compatibility with results persisted before it existed. An
   * ABSENT value means "this result predates severity derivation and cannot say", which a
   * renderer must not print as `0`.
   */
  undeterminedSeverityGaps?: number;
  recommendations: Recommendation[];
  /**
   * What `overallMaturity` / `overallCompliance` were computed from. Optional for
   * backward compatibility with results persisted before they existed; absent means the
   * basis is unknown, which a renderer must not read as "complete".
   */
  maturityBasis?: AssessmentScoreBasis;
  complianceBasis?: AssessmentScoreBasis;
  /** Totals across every in-scope domain, so the result can state its own coverage. */
  answerBasis?: DomainAnswerBasis;
  planContext?: PlanModuleContext;
  /**
   * The scope the assessment was actually run under.
   *
   * Persisted WITH the result because the results view needs it after a reload, and the
   * only other source is wizard state seeded from the draft - which handleComplete deletes
   * on the way to the results view. Without this, a rehydrated results view fell back to
   * an empty selection and listed every framework any assessed domain maps to, then the
   * auto-populate pass overwrote it with NIST_AI_RMF / ISO_42001 (which
   * getApplicableFrameworks always seeds), so the "Assessment Scope" banner named
   * frameworks the user never chose. Optional for backward compatibility with results
   * stored before this field existed.
   */
  assessmentScope?: {
    selectedFrameworks: FrameworkId[];
    operatingRegions: OperatingRegion[];
  };
}

export interface Recommendation {
  id: string;
  priority: number;
  title: string;
  description: string;
  domains: string[];
  effort: 'low' | 'medium' | 'high';
  impact: 'low' | 'medium' | 'high';
  timeline: string;
  regulatoryBenefit?: string[];
}

// ─── Plan Module Integration ───────────────────────────────────────────────

/**
 * Facts read out of the Plan module, carried alongside the assessment as CONTEXT.
 *
 * Every field that the auto-populate pass could fail to read is nullable, because the old
 * shape forced a lie: `companySize: number` meant an absent `company_size` had to become
 * `0`, and `regions: string[]` meant a failed read and a genuinely region-less profile
 * were both `[]` — and `[]` then drove the framework recommendations.
 *
 * `useCases` was removed. It was populated from the Plan BUSINESS CASES list, with
 * `byRiskTier: {}` (an empty breakdown presented as a breakdown) and
 * `inProduction: approvedCount` (equating an approved business case with a system running
 * in production). Nothing rendered it, and no read in this module measures use cases.
 */
export interface PlanModuleContext {
  organizationDesignId?: string;
  organizationProfile?: {
    companyName: string | null;
    companySize: number | null;
    industry: string | null;
    /** `null` = not measured. `[]` = measured, and no region is recorded. */
    regions: string[] | null;
  };
  operatingModel?: {
    id: string | null;
    pattern: string | null;
    /** `null`, never 1. Used as displayed context, never as a suggested answer. */
    maturityLevel: number | null;
    /** The operating model's self-scored governance dimension, 0-5. */
    governanceDimension: number | null;
  };
  businessCases?: {
    total: number;
    approved: number;
    /** `null` when no case carried a costed total. Never a sum of coerced zeroes. */
    totalInvestment: number | null;
    /** How many of `total` contributed to `totalInvestment`. */
    investmentCasesCounted: number;
  };
}

// ─── Governance Domains ────────────────────────────────────────────────────

export const GOVERNANCE_DOMAINS: GovernanceDomain[] = [
  // ═══ Domain 1: AI Inventory & Registry ═══
  {
    id: 'inventory-registry',
    name: 'AI Inventory & Registry',
    description: 'Maintaining a complete inventory of AI systems, models, and agents across the organization',
    avaModule: 'Fleet / Agent Registry',
    weight: 10,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Registration of high-risk AI systems', section: 'Article 51' },
      { framework: 'NIST_AI_RMF', requirement: 'MAP 1.1 - Intended purpose documented', section: 'Map' },
      { framework: 'SR_26_2', requirement: 'Maintain inventory of AI activities', section: '§VI Model Inventory' },
      // FACT-CHECKED 2026-10-23; full record in ../osfiE23Provenance.ts. All seven OSFI_E23
      // citations in this file pointed at decimal section numbers ('3.1', '3.3', '4.2',
      // '4.3', '5.4', '6') that match no heading in the guideline. E-23 numbers its
      // subsections A.1-A.5, B.1-B.3, C.1-C.3 and D.1-D.2, plus "Appendix 1: Information
      // tracking for models". Each is now the real lettered section the requirement is
      // drawn from; the mapping from an AVA assessment question to a section is still
      // AVA's, but it now cites a section that exists.
      { framework: 'OSFI_E23', requirement: 'Model inventory with risk tiering', section: 'C.2 / Appendix 1' },
      { framework: 'CRI_FS_AI_RMF', requirement: 'AI inventory and classification', section: 'GV-1.6 Building the AI Inventory (GV-1.6.1 AI Inventory Management)' },
      { framework: 'HKMA_ART', requirement: 'Up-to-date inventory of A.I. use cases approved for deployment, with use of solutions not in the inventory restricted', section: '§A.3' },
    ],
    questions: [
      {
        id: 'inv-1',
        text: 'Do you maintain a centralized inventory of all AI/ML systems?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'SR_26_2', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['board', 'risk', 'audit'],
        helpText: 'A centralized inventory enables visibility and governance across all AI assets',
        planModuleLink: 'organization-design',
        maturityMapping: {
          1: 'No formal inventory exists',
          2: 'Partial inventory in spreadsheets',
          3: 'Centralized registry with basic metadata',
          4: 'Automated discovery and classification',
          5: 'Real-time inventory with lineage tracking',
        },
      },
      {
        id: 'inv-2',
        text: 'Are AI systems classified by risk level (Unacceptable/High/Limited/Minimal)?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 6',
        stakeholderRelevance: ['risk', 'legal', 'audit'],
        helpText: 'Risk classification determines applicable regulatory requirements',
      },
      {
        id: 'inv-3',
        text: 'Is there ownership and accountability assigned for each AI system?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'SR_26_2', 'SR_11_7', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['board', 'risk', 'audit'],
        planModuleLink: 'operating-model',
        maturityMapping: {
          1: 'No ownership defined',
          2: 'Informal ownership',
          3: 'Documented owners for most systems',
          4: 'RACI matrix with clear escalation',
          5: 'Automated ownership with succession planning',
        },
      },
      {
        id: 'inv-4',
        text: 'Are AI system purposes and intended uses documented?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'ISO_42001', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 13',
        stakeholderRelevance: ['legal', 'audit'],
      },
      {
        id: 'inv-5',
        text: 'What metadata is captured for each AI system?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'audit'],
        options: [
          'System name and description',
          'Owner and stakeholders',
          'Risk classification',
          'Deployment status',
          'Data sources used',
          'Model versions',
          'Regulatory applicability',
          'Last review date',
        ],
      },
      {
        id: 'inv-6',
        text: 'How frequently is the AI inventory reviewed and updated?',
        category: 'maturity',
        type: 'single-select',
        weight: 2,
        frameworks: ['SR_26_2', 'OSFI_E23', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'audit'],
        options: [
          'Never / ad-hoc',
          'Annually',
          'Quarterly',
          'Monthly',
          'Continuously / real-time',
        ],
      },
      {
        id: 'inv-7',
        text: 'Is there a process to register new AI systems before deployment?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 51',
        stakeholderRelevance: ['risk', 'tech'],
        planModuleLink: 'use-cases',
      },
      {
        id: 'inv-8',
        text: 'What documentation exists for the AI inventory process?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['ISO_42001', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        evidenceHint: 'Request inventory policy, registration forms, and audit reports',
        options: [
          'AI inventory policy',
          'Registration procedures',
          'Classification criteria',
          'Ownership assignment process',
          'Review and update procedures',
          'Inventory audit reports',
        ],
      },
    ],
  },

  // ═══ Domain 2: Model Risk Management ═══
  {
    id: 'model-governance',
    name: 'Model Risk Management',
    description: 'Governance of ML model lifecycle including validation, monitoring, and documentation',
    avaModule: 'Models',
    weight: 15,
    regulatoryMappings: [
      { framework: 'SR_11_7', requirement: 'Model validation and ongoing monitoring', section: '§V' },
      { framework: 'NIST_AI_RMF', requirement: 'MEASURE 2.1 - Test AI system performance', section: 'Measure' },
      { framework: 'EU_AI_ACT', requirement: 'Technical documentation requirements', section: 'Article 11' },
      { framework: 'OSFI_E23', requirement: 'Independent model validation', section: 'D.2 Model review' },
      { framework: 'CRI_FS_AI_RMF', requirement: 'Model risk management integration', section: 'GV-1.3.1 AI Risk Assessment Models / GV-2.3.3 AI Governance Structure' },
      { framework: 'HKMA_ART', requirement: 'End-to-end testing, review and validation before deployment and before material changes', section: '§R.4 — Testing, review and validation' },
    ],
    questions: [
      {
        id: 'mdl-1',
        text: 'Do you have a formal model validation process?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['SR_11_7', 'NIST_AI_RMF', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech', 'audit'],
        maturityMapping: {
          1: 'No validation process',
          2: 'Ad-hoc validation by developers',
          3: 'Independent validation team',
          4: 'Risk-tiered validation with challenger models',
          5: 'Continuous validation with automated testing',
        },
      },
      {
        id: 'mdl-2',
        text: 'Is model performance monitored in production?',
        category: 'capability',
        type: 'scale',
        weight: 3,
        frameworks: ['SR_11_7', 'NIST_AI_RMF', 'EU_AI_ACT', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        maturityMapping: {
          1: 'No monitoring',
          2: 'Manual periodic checks',
          3: 'Automated metrics collection',
          4: 'Drift detection with alerts',
          5: 'Predictive monitoring with auto-remediation',
        },
      },
      {
        id: 'mdl-3',
        text: 'Are model limitations and assumptions documented?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['SR_11_7', 'EU_AI_ACT', 'OSFI_E23', 'HKMA_ART'],
        regulatoryRef: 'SR 11-7 Section III.B',
        stakeholderRelevance: ['risk', 'legal', 'audit'],
      },
      {
        id: 'mdl-4',
        text: 'Is there a model change management process?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['SR_11_7', 'OSFI_E23', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        maturityMapping: {
          1: 'No change management',
          2: 'Informal change tracking',
          3: 'Documented change procedures',
          4: 'Automated change detection with approval workflows',
          5: 'Continuous deployment with automated validation gates',
        },
      },
      {
        id: 'mdl-5',
        text: 'Are foundation model providers assessed and monitored?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'legal'],
        helpText: 'Assess providers like OpenAI, Anthropic, AWS Bedrock for risk',
        maturityMapping: {
          1: 'No provider assessment',
          2: 'Initial due diligence only',
          3: 'Annual provider reviews',
          4: 'Continuous provider monitoring',
          5: 'Real-time provider risk intelligence',
        },
      },
      {
        id: 'mdl-6',
        text: 'What model governance capabilities are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['SR_11_7', 'NIST_AI_RMF', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Model versioning',
          'Model lineage tracking',
          'Automated testing pipelines',
          'A/B testing framework',
          'Shadow deployment',
          'Canary releases',
          'Rollback automation',
          'Model cards / documentation',
        ],
      },
      {
        id: 'mdl-7',
        text: 'Is there a process for model retirement/sunset?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['SR_11_7', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
      },
      {
        id: 'mdl-8',
        text: 'What model governance documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['SR_11_7', 'EU_AI_ACT', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        evidenceHint: 'Request model risk policy, validation reports, and model cards',
        options: [
          'Model risk management policy',
          'Validation methodology',
          'Model inventory/registry',
          'Model cards for each system',
          'Performance monitoring reports',
          'Change management logs',
          'Retirement procedures',
        ],
      },
    ],
  },

  // ═══ Domain 3: AI Risk Management ═══
  {
    id: 'risk-management',
    name: 'AI Risk Management',
    description: 'Identifying, assessing, and mitigating risks associated with AI systems',
    avaModule: 'Risk Management',
    weight: 15,
    regulatoryMappings: [
      { framework: 'NIST_AI_RMF', requirement: 'GOVERN 1.1 - Legal and regulatory requirements identified', section: 'Govern' },
      { framework: 'EU_AI_ACT', requirement: 'Risk management system for high-risk AI', section: 'Article 9' },
      { framework: 'SR_26_2', requirement: 'Risk assessment and controls', section: '§III' },
      { framework: 'CRI_FS_AI_RMF', requirement: 'AI risk assessment framework', section: 'MP-5.1.1 AI Risk Identification, Assessment, and Prioritization' },
      { framework: 'MAS_FEAT', requirement: 'Risk management for AI systems', section: 'AVA extension (no MAS FEAT principle)' },
      { framework: 'HKMA_ART', requirement: 'Risk management framework adapted to A.I., and a framework to assess the materiality and risk of each use case', section: '§R.5 / §R.4' },
    ],
    questions: [
      {
        id: 'rsk-1',
        text: 'Do you have a formal AI risk assessment framework?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'SR_26_2', 'ISO_42001', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['board', 'risk'],
        maturityMapping: {
          1: 'No formal framework',
          2: 'Basic risk categories defined',
          3: 'Standardized risk scoring methodology',
          4: 'Quantitative risk assessment with controls mapping',
          5: 'Dynamic risk assessment with real-time signals',
        },
      },
      {
        id: 'rsk-2',
        text: 'Are third-party AI vendors assessed for risk?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['SR_26_2', 'NIST_AI_RMF', 'EU_AI_ACT', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'legal'],
        maturityMapping: {
          1: 'No vendor assessment',
          2: 'Basic due diligence',
          3: 'Formal TPRM process for AI vendors',
          4: 'Continuous monitoring of vendor risk',
          5: 'Real-time intelligence with automated alerts',
        },
      },
      {
        id: 'rsk-3',
        text: 'Is there a process for AI incident response?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'SR_26_2', 'EU_AI_ACT', 'HKMA_ART'],
        regulatoryRef: 'NIST AI RMF MANAGE 4.1',
        stakeholderRelevance: ['risk', 'tech'],
      },
      {
        id: 'rsk-4',
        text: 'Are AI risks integrated into enterprise risk management?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['NIST_AI_RMF', 'SR_26_2', 'ISO_42001', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['board', 'risk'],
        planModuleLink: 'operating-model',
        maturityMapping: {
          1: 'AI risks managed separately',
          2: 'Informal linkage to ERM',
          3: 'AI risks in ERM taxonomy',
          4: 'Integrated risk reporting',
          5: 'Unified risk management with AI-specific controls',
        },
      },
      {
        id: 'rsk-5',
        text: 'What AI risk categories are assessed?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'SR_26_2', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['risk'],
        options: [
          'Model risk (accuracy, drift)',
          'Data risk (quality, bias)',
          'Operational risk (availability)',
          'Compliance/regulatory risk',
          'Reputational risk',
          'Security/adversarial risk',
          'Third-party/vendor risk',
          'Strategic/competitive risk',
        ],
      },
      {
        id: 'rsk-6',
        text: 'Is there board-level oversight of AI risk?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['SR_26_2', 'CRI_FS_AI_RMF', 'OSFI_E23', 'HKMA_ART'],
        regulatoryRef: 'SR 26-2 §VI Roles and Responsibilities',
        stakeholderRelevance: ['board', 'risk'],
        planModuleLink: 'organization-design',
      },
      {
        id: 'rsk-7',
        text: 'How frequently are AI risk assessments performed?',
        category: 'maturity',
        type: 'single-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'audit'],
        options: [
          'Never / not performed',
          'Ad-hoc / when issues arise',
          'Annually',
          'Quarterly or at major changes',
          'Continuously with trigger-based reviews',
        ],
      },
      {
        id: 'rsk-8',
        text: 'What risk management documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'ISO_42001', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        evidenceHint: 'Request risk policy, assessment templates, and risk register',
        options: [
          'AI risk management policy',
          'Risk assessment methodology',
          'Risk appetite statement for AI',
          'AI risk register',
          'Risk treatment plans',
          'Board risk reports',
          'Third-party risk assessments',
        ],
      },
    ],
  },

  // ═══ Domain 4: Human Oversight & Control ═══
  {
    id: 'human-oversight',
    name: 'Human Oversight & Control',
    description: 'Ensuring appropriate human involvement, escalation paths, and override capabilities',
    avaModule: 'Safety / Human Oversight',
    weight: 12,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Human oversight measures', section: 'Article 14' },
      { framework: 'NIST_AI_RMF', requirement: 'GOVERN 3.2 - Policies define human oversight', section: 'Govern' },
      { framework: 'SR_26_2', requirement: 'Human review for consequential decisions', section: '§IV Model Use' },
      { framework: 'SG_AI_FRAMEWORK', requirement: 'Human-centric decision augmentation', section: '§3 "Determining the level of human involvement in AI-augmented decision-making", paras 3.8-3.18' },
      { framework: 'OSFI_E23', requirement: 'Human judgment integration', section: 'B.3 Use of models' },
      { framework: 'HKMA_ART', requirement: 'A named owner per use case, with oversight calibrated as human-in-the-loop, human-on-the-loop or human-in-command', section: '§A.2' },
    ],
    questions: [
      {
        id: 'ho-1',
        // Widened from "human-in-the-loop (HITL)" to the THREE-WAY calibration, because
        // HKMA ART §A.2 does not require in-the-loop review universally — it requires the
        // oversight MODE to be chosen and justified per use case, from human-in-the-loop,
        // human-on-the-loop or human-in-command. Footnote 3 of the circular makes that a
        // material change: the August 2024 consumer-protection circular had required
        // in-the-loop for customer-facing GenAI, and this guidance now permits on-the-loop
        // or in-command where the use case warrants it. A rung ladder that only ever
        // climbs towards more in-the-loop review therefore scored the wrong axis — an
        // institution running a justified in-command mode would answer low on a question
        // whose subject is actually whether the mode is deliberate at all.
        text: 'How is human oversight calibrated per AI use case (human-in-the-loop, human-on-the-loop, or human-in-command)?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'SG_AI_FRAMEWORK', 'HKMA_ART'],
        stakeholderRelevance: ['board', 'risk', 'tech'],
        helpText:
          'In-the-loop = a human approves each output before it acts. On-the-loop = a human monitors and can intervene. ' +
          'In-command = a human sets and can withdraw the mandate but does not see each action. Score how deliberately ' +
          'the mode is chosen and justified per use case, not how much review there is — HKMA ART §A.2 permits all ' +
          'three, calibrated to the use case, and requires the reviewer to have the competence, information, time and ' +
          'authority to challenge, override or stop the system.',
        maturityMapping: {
          1: 'No oversight mode defined for any AI use case',
          2: 'Ad-hoc oversight; the mode is whatever the team happened to build',
          3: 'Oversight mode (in-the-loop / on-the-loop / in-command) defined per use case',
          4: 'Mode calibrated to documented materiality criteria, with reviewer authority to override or stop',
          5: 'Calibration reviewed on a cadence and its effectiveness tested, with mode changes recorded',
        },
      },
      {
        id: 'ho-2',
        text: 'Is there an escalation framework for AI decisions requiring human judgment?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech', 'audit'],
        maturityMapping: {
          1: 'No escalation framework exists',
          2: 'Informal escalation to supervisors',
          3: 'Documented escalation tiers with SLAs',
          4: 'Automated routing with expertise matching',
          5: 'Predictive escalation with preemptive alerts',
        },
      },
      {
        id: 'ho-3',
        text: 'Can authorized humans override AI system outputs?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 14(4)(d)',
        stakeholderRelevance: ['legal', 'risk'],
      },
      {
        id: 'ho-4',
        text: 'Are human oversight requirements documented per AI system risk level?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 14(1)',
        stakeholderRelevance: ['risk', 'audit', 'legal'],
      },
      {
        id: 'ho-5',
        text: 'Are personnel assigned to oversight trained on AI limitations?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'OSFI_E23', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 14(4)(a)',
        stakeholderRelevance: ['risk', 'tech'],
      },
      {
        id: 'ho-6',
        text: 'What human oversight capabilities are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        options: [
          'Real-time decision review queues',
          'Batch review workflows',
          'Confidence-based routing',
          'Exception handling dashboards',
          'Override audit logging',
          'Decision explanation interfaces',
          'Feedback capture mechanisms',
        ],
      },
      {
        id: 'ho-7',
        text: 'What intervention speed is achievable for human operators?',
        category: 'capability',
        type: 'single-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        options: [
          'No intervention capability',
          'Hours (batch review)',
          'Minutes (near real-time)',
          'Seconds (real-time queuing)',
          'Instantaneous (pre-action approval)',
        ],
      },
      {
        id: 'ho-8',
        text: 'What documentation exists for human oversight?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal'],
        evidenceHint: 'Request oversight SOPs, training materials, and role definitions',
        options: [
          'Human oversight policy',
          'Role-based oversight requirements',
          'Escalation procedures',
          'Training curriculum for overseers',
          'Override request forms/workflows',
          'Oversight effectiveness metrics',
        ],
      },
    ],
  },

  // ═══ Domain 5: Agentic Autonomy Management ═══
  {
    id: 'agentic-autonomy',
    name: 'Agentic Autonomy Management',
    description: 'Managing autonomy levels, earned autonomy progression, and emergency controls',
    avaModule: 'Fleet / Autonomy Ladder',
    weight: 10,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Control for autonomous systems', section: 'Article 14(4)' },
      { framework: 'NIST_AI_RMF', requirement: 'MANAGE 1.3 - Responses to risks deployed', section: 'Manage' },
      { framework: 'SR_26_2', requirement: 'Autonomous decision controls', section: '§IV Model Use' },
      { framework: 'SG_AI_FRAMEWORK', requirement: 'Graduated autonomy approach', section: 'para 3.14 (human-in-the-loop / human-out-of-the-loop / human-over-the-loop)' },
      { framework: 'MAS_FEAT', requirement: 'Accountability for autonomous decisions', section: '§7 Accountability, Principle 8' },
      { framework: 'HKMA_ART', requirement: 'Response and recovery with a kill switch for material use cases; Annex C operating boundaries (concept note, not a requirement)', section: '§R.4 — Response and recovery; Annex C (c)–(d)' },
    ],
    questions: [
      {
        id: 'aa-1',
        text: 'Are agent autonomy levels formally defined and enforced?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'SG_AI_FRAMEWORK', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
        maturityMapping: {
          1: 'No autonomy classification',
          2: 'Informal autonomy categories',
          3: 'Defined autonomy levels with criteria',
          4: 'Enforced autonomy limits with monitoring',
          5: 'Dynamic autonomy adjustment based on context',
        },
      },
      {
        id: 'aa-2',
        text: 'Is there a process for agents to earn higher autonomy?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'SG_AI_FRAMEWORK'],
        stakeholderRelevance: ['risk', 'tech'],
        helpText: 'Earned autonomy based on demonstrated reliability and safety',
        maturityMapping: {
          1: 'No earned autonomy concept',
          2: 'Ad-hoc autonomy changes',
          3: 'Documented graduation criteria',
          4: 'Automated performance-based progression',
          5: 'Continuous earned autonomy with real-time adjustment',
        },
      },
      {
        id: 'aa-3',
        text: 'Are emergency stop/kill switch controls in place?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 14',
        stakeholderRelevance: ['risk', 'tech', 'legal'],
      },
      {
        id: 'aa-4',
        text: 'What autonomy controls are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Action scope limits',
          'Resource consumption limits',
          'Time-bounded operations',
          'Approval gates for high-impact actions',
          'Rollback capabilities',
          'Kill switch / emergency stop',
          'Geofencing / scope restrictions',
          'Rate limiting',
        ],
      },
      {
        id: 'aa-5',
        text: 'Can agent autonomy be reduced in response to incidents?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
      },
      {
        id: 'aa-6',
        text: 'Are autonomy decisions logged and auditable?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
      },
      {
        id: 'aa-7',
        text: 'What is the maximum autonomy level allowed without human approval?',
        category: 'capability',
        type: 'single-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'SG_AI_FRAMEWORK', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'board'],
        options: [
          'No autonomous actions allowed',
          'Information retrieval only',
          'Recommendations requiring approval',
          'Low-risk actions autonomously',
          'All actions within defined scope',
        ],
      },
      {
        id: 'aa-8',
        text: 'What autonomy governance documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'NIST_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        options: [
          'Autonomy classification policy',
          'Earned autonomy criteria',
          'Emergency control procedures',
          'Autonomy change logs',
          'Incident-triggered demotions',
          'Kill switch testing records',
        ],
      },
    ],
  },

  // ═══ Domain 6: Multi-Agent Governance ═══
  {
    id: 'multi-agent-governance',
    name: 'Multi-Agent Governance',
    description: 'Governing agent-to-agent interactions, trust relationships, and orchestration',
    avaModule: 'Fleet / Multi-Agent',
    weight: 8,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'General-purpose AI model obligations', section: 'Article 53' },
      { framework: 'NIST_AI_RMF', requirement: 'MAP 3.4 - AI system dependencies mapped', section: 'Map' },
      { framework: 'SR_26_2', requirement: 'Third-party and interconnected AI risks', section: '§VII' },
      { framework: 'ISO_42001', requirement: 'AI system interactions', section: 'AVA extension (no ISO/IEC 42001 clause; 7.4 is "Communication")' },
      { framework: 'CRI_FS_AI_RMF', requirement: 'Agent orchestration controls', section: 'AVA extension (no CRI FS AI RMF control objective)' },
      { framework: 'HKMA_ART', requirement: 'Annex C: operating boundaries and safeguards, and component lineage for material agents (concept note, not a requirement)', section: 'Annex C (b), (d)' },
    ],
    questions: [
      {
        id: 'mag-1',
        text: 'What is the maturity of agent-to-agent (A2A) trust management?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['NIST_AI_RMF', 'SR_26_2', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        maturityMapping: {
          1: 'No A2A trust controls',
          2: 'Static trust configurations',
          3: 'Role-based agent permissions',
          4: 'Dynamic trust with attestation',
          5: 'Zero-trust A2A with continuous verification',
        },
      },
      {
        id: 'mag-2',
        text: 'Is there orchestration governance for multi-agent workflows?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        maturityMapping: {
          1: 'No orchestration governance',
          2: 'Manual workflow definitions',
          3: 'Policy-controlled orchestration',
          4: 'Monitored orchestration with guardrails',
          5: 'Adaptive orchestration with anomaly detection',
        },
      },
      {
        id: 'mag-3',
        text: 'Are delegation controls defined between agents?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['SR_26_2', 'CRI_FS_AI_RMF', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'audit'],
      },
      {
        id: 'mag-4',
        text: 'Are all agent interactions logged for audit?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 12',
        stakeholderRelevance: ['audit', 'risk'],
      },
      {
        id: 'mag-5',
        text: 'What multi-agent governance capabilities exist?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Agent identity management',
          'Capability-based access control',
          'Message signing/verification',
          'Delegation depth limits',
          'Cross-agent audit trails',
          'Orchestration visualization',
          'Inter-agent rate limiting',
          'Conflict resolution',
        ],
      },
      {
        id: 'mag-6',
        text: 'How are agent capabilities and permissions defined?',
        category: 'capability',
        type: 'single-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        options: [
          'Not defined',
          'Static configuration files',
          'Centralized policy engine',
          'Attribute-based access control',
          'Zero-trust with continuous evaluation',
        ],
      },
      {
        id: 'mag-7',
        text: 'What multi-agent documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['ISO_42001', 'NIST_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal'],
        options: [
          'Multi-agent architecture docs',
          'Trust relationship diagrams',
          'Delegation policy documents',
          'Agent capability matrices',
          'Interaction logging standards',
          'Incident procedures for agent failures',
        ],
      },
    ],
  },

  // ═══ Domain 7: Incident Management ═══
  {
    id: 'incident-management',
    name: 'AI Incident Management',
    description: 'Detection, response, reporting, and remediation of AI incidents',
    avaModule: 'Safety / Incidents',
    weight: 10,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Serious incident reporting', section: 'Article 73' },
      { framework: 'NIST_AI_RMF', requirement: 'MANAGE 4.1 - Incident response plans', section: 'Manage' },
      { framework: 'SR_26_2', requirement: 'AI incident escalation and reporting', section: 'AVA extension (no SR 26-2 section)' },
      { framework: 'ISO_42001', requirement: 'AI incident management process', section: 'Annex B, B.8.4 Communication of incidents' },
      { framework: 'OSFI_E23', requirement: 'Model failure response', section: 'D.2 Model monitoring' },
      { framework: 'HKMA_ART', requirement: 'On-going monitoring with escalation thresholds, and response and recovery including reporting of significant incidents to the HKMA', section: '§R.4 — On-going monitoring / Response and recovery' },
    ],
    questions: [
      {
        id: 'im-1',
        text: 'What is the maturity of AI incident detection?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        maturityMapping: {
          1: 'No AI-specific incident detection',
          2: 'Manual incident identification',
          3: 'Automated monitoring with alerts',
          4: 'Predictive detection with root cause analysis',
          5: 'AI-powered incident anticipation',
        },
      },
      {
        id: 'im-2',
        text: 'Is there an AI-specific incident response process?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech', 'board'],
        maturityMapping: {
          1: 'No AI incident response process',
          2: 'General IT incident process used',
          3: 'AI-specific incident playbooks',
          4: 'Automated triage with expert escalation',
          5: 'Orchestrated response with auto-remediation',
        },
      },
      {
        id: 'im-3',
        text: 'Can you report serious AI incidents within required timeframes?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 73 (15-day reporting)',
        stakeholderRelevance: ['legal', 'risk', 'board'],
        helpText: 'EU AI Act requires reporting within 15 days (72 hours if safety-critical)',
      },
      {
        id: 'im-4',
        text: 'Are AI incident severity classifications defined?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['legal', 'risk'],
      },
      {
        id: 'im-5',
        text: 'Is there a process for customer notification of AI incidents?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['SR_26_2', 'NAIC_AI_BULLETIN', 'MAS_FEAT'],
        stakeholderRelevance: ['legal', 'risk', 'board'],
      },
      {
        id: 'im-6',
        text: 'What incident management capabilities exist?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        options: [
          'AI-specific incident classification',
          'Automated model rollback',
          'Guardrail activation on incident',
          'Customer impact assessment',
          'Regulatory notification workflows',
          'Evidence preservation automation',
          'Post-incident review process',
        ],
      },
      {
        id: 'im-7',
        text: 'What is target mean time to detect (MTTD) for AI incidents?',
        category: 'capability',
        type: 'single-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        options: [
          'Not measured',
          '> 24 hours',
          '1-24 hours',
          '15-60 minutes',
          '< 15 minutes',
        ],
      },
      {
        id: 'im-8',
        text: 'What incident management documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal'],
        options: [
          'AI incident response plan',
          'Incident severity classification',
          'Escalation matrices',
          'Regulatory reporting procedures',
          'Post-incident review templates',
          'Lessons learned database',
          'Incident drill records',
        ],
      },
    ],
  },

  // ═══ Domain 8: Shadow AI Governance ═══
  {
    id: 'shadow-ai',
    name: 'Shadow AI Governance',
    description: 'Discovery, sanctioning, and monitoring of unauthorized AI usage',
    avaModule: 'Fleet / Shadow AI',
    weight: 8,
    regulatoryMappings: [
      { framework: 'NIST_AI_RMF', requirement: 'MAP 1.2 - AI actors identified', section: 'Map' },
      { framework: 'SR_26_2', requirement: 'Comprehensive AI inventory', section: '§VI Model Inventory' },
      { framework: 'EU_AI_ACT', requirement: 'Provider and deployer obligations', section: 'Article 26' },
      { framework: 'CRI_FS_AI_RMF', requirement: 'Shadow AI discovery', section: 'GV-1.6.3 AI Inventory Integration for Purchased and Shadow Systems' },
      { framework: 'OSFI_E23', requirement: 'Complete model inventory', section: 'Appendix 1' },
      { framework: 'HKMA_ART', requirement: 'Shadow-A.I. controls: use of solutions not in the inventory restricted', section: '§A.3' },
    ],
    questions: [
      {
        id: 'sha-1',
        text: 'Can you detect unauthorized AI/ML tool usage?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['SR_26_2', 'CRI_FS_AI_RMF', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
        maturityMapping: {
          1: 'No detection capability',
          2: 'Manual periodic reviews',
          3: 'Network/log-based detection',
          4: 'API-level monitoring with classification',
          5: 'Real-time discovery with auto-blocking',
        },
      },
      {
        id: 'sha-2',
        text: 'Is there a sanctioning process for discovered AI tools?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['SR_26_2', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
        maturityMapping: {
          1: 'No sanctioning process',
          2: 'Ad-hoc approval/denial',
          3: 'Formal evaluation criteria',
          4: 'Risk-based sanctioning workflow',
          5: 'Automated risk assessment and fast-track',
        },
      },
      {
        id: 'sha-3',
        text: 'Are employees trained on acceptable AI use policies?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'legal'],
      },
      {
        id: 'sha-4',
        text: 'Is there a process to onboard Shadow AI into governance?',
        category: 'capability',
        type: 'boolean',
        weight: 2,
        frameworks: ['SR_26_2', 'CRI_FS_AI_RMF', 'OSFI_E23', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
        helpText: 'Bringing discovered AI into formal inventory and governance',
      },
      {
        id: 'sha-5',
        text: 'What Shadow AI detection methods are used?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['SR_26_2', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Network traffic analysis',
          'Browser extension monitoring',
          'API call logging',
          'Endpoint DLP',
          'Cloud access security broker (CASB)',
          'Employee surveys',
          'Expense report analysis',
        ],
      },
      {
        id: 'sha-6',
        text: 'What documentation exists for Shadow AI governance?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['SR_26_2', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        options: [
          'Acceptable AI use policy',
          'Shadow AI discovery procedures',
          'Sanctioning workflow documentation',
          'Employee training materials',
          'Discovery and remediation logs',
        ],
      },
    ],
  },

  // ═══ Domain 9: Fairness & Bias ═══
  {
    id: 'fairness-bias',
    name: 'Fairness & Bias Management',
    description: 'Detecting, measuring, and mitigating algorithmic bias and ensuring fairness',
    avaModule: 'Evals / Bias',
    weight: 12,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Non-discrimination requirements', section: 'Article 10' },
      { framework: 'NIST_AI_RMF', requirement: 'MEASURE 2.11 - Fairness assessed', section: 'Measure' },
      { framework: 'SR_26_2', requirement: 'Fair lending and bias monitoring', section: 'AVA extension (no SR 26-2 section)' },
      { framework: 'NAIC_AI_BULLETIN', requirement: 'Unfair discrimination prevention', section: 'Section 3 Regulatory Guidance and Expectations (introductory paragraph); AIS Program Guidelines ¶ 2.4' },
      { framework: 'MAS_FEAT', requirement: 'Fairness principles', section: '§5 Fairness, Principles 1-4' },
      { framework: 'HKMA_ART', requirement: 'Ethical adoption and fair customer treatment, with bias monitoring', section: '§T.9' },
    ],
    questions: [
      {
        id: 'fb-1',
        text: 'Do you assess AI systems for bias before deployment?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'NAIC_AI_BULLETIN', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'legal', 'board'],
        maturityMapping: {
          1: 'No bias assessment',
          2: 'Ad-hoc bias reviews',
          3: 'Standardized bias testing pre-deployment',
          4: 'Comprehensive fairness metrics with thresholds',
          5: 'Continuous bias monitoring with auto-mitigation',
        },
      },
      {
        id: 'fb-2',
        text: 'Are fairness metrics defined and monitored?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['NIST_AI_RMF', 'MAS_FEAT', 'NAIC_AI_BULLETIN', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
        maturityMapping: {
          1: 'No fairness metrics',
          2: 'Basic accuracy parity checks',
          3: 'Multiple fairness metrics (demographic parity, equalized odds)',
          4: 'Context-appropriate metrics with thresholds',
          5: 'Adaptive metrics with stakeholder input',
        },
      },
      {
        id: 'fb-3',
        text: 'Is there a process for bias incident remediation?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'NAIC_AI_BULLETIN', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'legal'],
      },
      {
        id: 'fb-4',
        text: 'Are protected attributes identified and monitored?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'NAIC_AI_BULLETIN', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 10(2)(f)',
        stakeholderRelevance: ['legal', 'risk'],
      },
      {
        id: 'fb-5',
        text: 'What bias detection methods are used?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'MAS_FEAT', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Statistical parity analysis',
          'Disparate impact testing',
          'Fairness through awareness',
          'Counterfactual fairness',
          'Red teaming for bias',
          'Adversarial debiasing',
          'Bias audits by third parties',
        ],
      },
      {
        id: 'fb-6',
        text: 'Are bias assessments documented with remediation plans?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal'],
      },
      {
        id: 'fb-7',
        text: 'What fairness documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'NIST_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal'],
        options: [
          'Fairness policy',
          'Protected attribute definitions',
          'Bias testing methodology',
          'Bias assessment reports',
          'Remediation plans',
          'Third-party audit reports',
        ],
      },
    ],
  },

  // ═══ Domain 10: Transparency & Explainability ═══
  {
    id: 'transparency-explainability',
    name: 'Transparency & Explainability',
    description: 'Ensuring AI decisions can be explained and system operations are transparent',
    avaModule: 'Trail / Explainability',
    weight: 10,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Transparency obligations', section: 'Article 13' },
      { framework: 'NIST_AI_RMF', requirement: 'GOVERN 4.1 - Organizational transparency', section: 'Govern' },
      { framework: 'SR_26_2', requirement: 'Explainability for customer decisions', section: 'AVA extension (no SR 26-2 section)' },
      { framework: 'MAS_FEAT', requirement: 'Transparency principles', section: '§8 Transparency, Principles 12-14' },
      { framework: 'SG_AI_FRAMEWORK', requirement: 'Decision explainability', section: 'paras 3.26-3.30 ("Explainability")' },
      { framework: 'HKMA_ART', requirement: 'Explainability and its limitations documented per use case; disclosure of A.I. use to consumers', section: '§T.8 / §T.9' },
    ],
    questions: [
      {
        id: 'te-1',
        text: 'Can you explain AI-driven decisions to affected individuals?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'MAS_FEAT', 'HKMA_ART'],
        stakeholderRelevance: ['legal', 'risk', 'board'],
        maturityMapping: {
          1: 'No explanation capability',
          2: 'Generic explanations only',
          3: 'Rule-based explanation generation',
          4: 'Feature attribution with confidence levels',
          5: 'Personalized, context-aware explanations',
        },
      },
      {
        id: 'te-2',
        text: 'Are users notified when interacting with AI systems?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'SG_AI_FRAMEWORK', 'HKMA_ART'],
        // Art. 50(1), not Art. 52 (draft-era numbering). This question asks exactly what
        // Art. 50(1) obliges: "Providers shall ensure that AI systems intended to interact
        // directly with natural persons are designed and developed in such a way that the
        // natural persons concerned are informed that they are interacting with an AI
        // system". Article 52 is titled "Procedure" (GPAI systemic-risk notification).
        // Verified 2026-10-26 against the authentic text, CELEX 32024R1689.
        regulatoryRef: 'EU AI Act Article 50(1)',
        stakeholderRelevance: ['legal', 'board'],
      },
      {
        id: 'te-3',
        text: 'Is AI decision logic documented and accessible?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal'],
      },
      {
        id: 'te-4',
        text: 'What explainability methods are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'MAS_FEAT', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Feature importance (SHAP, LIME)',
          'Attention visualization',
          'Counterfactual explanations',
          'Rule extraction',
          'Natural language explanations',
          'Decision path visualization',
          'Confidence/uncertainty display',
        ],
      },
      {
        id: 'te-5',
        text: 'Are transparency reports published?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['legal', 'board'],
      },
      {
        id: 'te-6',
        text: 'What transparency documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'NIST_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal'],
        options: [
          'Transparency policy',
          'AI disclosure notices',
          'Explainability methodology',
          'Decision documentation templates',
          'Public transparency reports',
          'Consumer-facing explanations',
        ],
      },
    ],
  },

  // ═══ Domain 11: Data Governance ═══
  {
    id: 'data-governance',
    name: 'AI Data Governance',
    description: 'Managing data quality, lineage, privacy, and consent for AI systems',
    avaModule: 'Data Governance',
    weight: 10,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Data governance practices', section: 'Article 10' },
      { framework: 'NIST_AI_RMF', requirement: 'MAP 2.3 - Data characteristics documented', section: 'Map' },
      { framework: 'SR_26_2', requirement: 'Data quality for AI', section: '§IV Model Development' },
      { framework: 'APRA_CPG235', requirement: 'Data risk management', section: 'paras 13-15 ("Data risk management")' },
      { framework: 'OSFI_E23', requirement: 'Data quality standards', section: 'D.2 Model data' },
      { framework: 'HKMA_ART', requirement: 'Data governance: fit-for-purpose data used only within approved parameters, with personal-data safeguards', section: '§R.5 — Data governance' },
    ],
    questions: [
      {
        id: 'dg-1',
        text: 'What is the maturity of AI training data governance?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'APRA_CPG235', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'tech'],
        maturityMapping: {
          1: 'No training data governance',
          2: 'Basic data quality checks',
          3: 'Documented data requirements per model',
          4: 'Data lineage with quality metrics',
          5: 'Continuous data monitoring with drift detection',
        },
      },
      {
        id: 'dg-2',
        text: 'Is data lineage tracked for AI training data?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'ISO_42001', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 10(2)',
        stakeholderRelevance: ['tech', 'audit'],
      },
      {
        id: 'dg-3',
        text: 'Are data privacy requirements enforced for AI systems?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'APRA_CPG235', 'HKMA_ART'],
        stakeholderRelevance: ['legal', 'risk'],
      },
      {
        id: 'dg-4',
        text: 'Is consent managed for AI training data?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['legal'],
      },
      {
        id: 'dg-5',
        text: 'What data governance capabilities are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'APRA_CPG235', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Data cataloging',
          'Data lineage tracking',
          'Data quality scoring',
          'PII detection and masking',
          'Consent management',
          'Data retention policies',
          'Cross-border data controls',
        ],
      },
      {
        id: 'dg-6',
        text: 'What data governance documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'APRA_CPG235', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        options: [
          'AI data governance policy',
          'Data quality standards',
          'Lineage documentation',
          'Privacy impact assessments',
          'Consent records',
          'Data retention schedules',
        ],
      },
    ],
  },

  // ═══ Domain 12: Security & Safety ═══
  {
    id: 'security-safety',
    name: 'AI Security & Safety',
    description: 'Protecting AI systems from adversarial attacks and ensuring safe operation',
    avaModule: 'Security',
    weight: 12,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Accuracy, robustness, cybersecurity', section: 'Article 15' },
      { framework: 'NIST_AI_RMF', requirement: 'MEASURE 2.7 - Security tested', section: 'Measure' },
      { framework: 'SR_26_2', requirement: 'AI security controls', section: 'AVA extension (no SR 26-2 section)' },
      { framework: 'ISO_42001', requirement: 'AI security management', section: 'AVA extension (no ISO/IEC 42001 clause; 8.3 is "AI risk treatment")' },
      { framework: 'CRI_FS_AI_RMF', requirement: 'AI-specific security controls', section: 'MS-2.7 Measuring Security and Resiliency' },
      { framework: 'HKMA_ART', requirement: 'Cyber risk: layered security against data poisoning, prompt injection and safeguard bypass', section: '§R.5 — Cyber risks' },
    ],
    questions: [
      {
        id: 'ss-1',
        text: 'What is the maturity of AI-specific security controls?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['tech', 'risk'],
        maturityMapping: {
          1: 'No AI-specific security',
          2: 'General IT security applied',
          3: 'AI threat modeling performed',
          4: 'AI-specific controls implemented',
          5: 'Adaptive security with adversarial testing',
        },
      },
      {
        id: 'ss-2',
        text: 'Are AI systems tested for adversarial robustness?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 15(4)',
        stakeholderRelevance: ['tech', 'risk'],
      },
      {
        id: 'ss-3',
        text: 'Are guardrails implemented to prevent harmful outputs?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'legal'],
      },
      {
        id: 'ss-4',
        text: 'Is prompt injection protection in place for LLM systems?',
        category: 'capability',
        type: 'boolean',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
      },
      {
        id: 'ss-5',
        text: 'What AI security capabilities are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'EU_AI_ACT', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['tech'],
        options: [
          'Input validation and sanitization',
          'Output filtering',
          'Model access controls',
          'Adversarial testing (red teaming)',
          'Model watermarking',
          'Prompt injection detection',
          'Rate limiting',
          'Anomaly detection',
        ],
      },
      {
        id: 'ss-6',
        text: 'What security documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'CRI_FS_AI_RMF', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        options: [
          'AI security policy',
          'Threat models',
          'Penetration test reports',
          'Red team findings',
          'Guardrail configurations',
          'Incident response for AI attacks',
        ],
      },
    ],
  },

  // ═══ Domain 13: Compliance & Audit ═══
  {
    id: 'compliance-audit',
    name: 'Compliance & Audit',
    description: 'Regulatory compliance management, audit trails, and attestation readiness',
    avaModule: 'Compliance',
    weight: 10,
    regulatoryMappings: [
      { framework: 'EU_AI_ACT', requirement: 'Record-keeping and logs', section: 'Article 12' },
      { framework: 'NIST_AI_RMF', requirement: 'GOVERN 1.2 - Compliance processes', section: 'Govern' },
      { framework: 'SR_26_2', requirement: 'Audit and examination readiness', section: 'AVA extension (no SR 26-2 section)' },
      { framework: 'ISO_42001', requirement: 'Internal audit', section: '9.2 Internal audit' },
      { framework: 'OSFI_E23', requirement: 'Audit and validation independence', section: 'B.1 Organizational enablement' },
      { framework: 'HKMA_ART', requirement: 'Auditable records across the full adoption lifecycle, enabling auditing and outcome tracing', section: '§R.4 — Auditable records' },
    ],
    questions: [
      {
        id: 'ca-1',
        text: 'What is the maturity of AI compliance management?',
        category: 'maturity',
        type: 'scale',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'NIST_AI_RMF', 'SR_26_2', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['risk', 'audit', 'board'],
        maturityMapping: {
          1: 'No AI compliance program',
          2: 'Ad-hoc compliance activities',
          3: 'Formal compliance program',
          4: 'Integrated GRC with continuous monitoring',
          5: 'Predictive compliance with auto-remediation',
        },
      },
      {
        id: 'ca-2',
        text: 'Are audit trails maintained for AI system decisions?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'OSFI_E23', 'HKMA_ART'],
        regulatoryRef: 'EU AI Act Article 12',
        stakeholderRelevance: ['audit', 'legal'],
      },
      {
        id: 'ca-3',
        text: 'Can you produce evidence for regulatory examinations?',
        category: 'compliance',
        type: 'boolean',
        weight: 3,
        frameworks: ['SR_26_2', 'OSFI_E23', 'EU_AI_ACT', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'legal', 'board'],
      },
      {
        id: 'ca-4',
        text: 'Is there a process for tracking regulatory changes?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'ISO_42001'],
        stakeholderRelevance: ['legal', 'risk'],
        maturityMapping: {
          1: 'No regulatory tracking',
          2: 'Ad-hoc monitoring',
          3: 'Subscription to regulatory updates',
          4: 'Automated change detection with impact analysis',
          5: 'Predictive regulatory intelligence',
        },
      },
      {
        id: 'ca-5',
        text: 'What compliance capabilities are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'SR_26_2', 'ISO_42001', 'HKMA_ART'],
        stakeholderRelevance: ['audit', 'risk'],
        options: [
          'Compliance dashboard',
          'Evidence repository',
          'Control testing automation',
          'Gap analysis tools',
          'Regulatory change tracking',
          'Audit scheduling and tracking',
          'Finding remediation workflow',
        ],
      },
      {
        id: 'ca-6',
        text: 'What compliance documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 2,
        frameworks: ['EU_AI_ACT', 'ISO_42001', 'SR_26_2', 'HKMA_ART'],
        stakeholderRelevance: ['audit'],
        options: [
          'Compliance policy',
          'Regulatory mapping matrix',
          'Control framework',
          'Evidence catalog',
          'Audit reports',
          'Remediation tracking',
          'Management attestations',
        ],
      },
    ],
  },

  // ═══ Domain 14: FinOps & Cost Governance ═══
  {
    id: 'finops-cost',
    name: 'AI FinOps & Cost Governance',
    description: 'Managing AI costs, budgets, chargebacks, and financial accountability',
    avaModule: 'FinOps',
    weight: 5,
    regulatoryMappings: [
      { framework: 'NIST_AI_RMF', requirement: 'GOVERN 2.1 - Roles and responsibilities', section: 'Govern' },
      { framework: 'ISO_42001', requirement: 'Resource management', section: '7.1 Resources' },
      { framework: 'CRI_FS_AI_RMF', requirement: 'AI cost management', section: 'AVA extension (no CRI FS AI RMF control objective)' },
    ],
    questions: [
      {
        id: 'fc-1',
        text: 'What is the maturity of AI cost visibility?',
        category: 'maturity',
        type: 'scale',
        weight: 2,
        frameworks: ['CRI_FS_AI_RMF', 'ISO_42001'],
        stakeholderRelevance: ['board', 'tech'],
        planModuleLink: 'business-cases',
        maturityMapping: {
          1: 'No AI cost tracking',
          2: 'Aggregate AI spend known',
          3: 'Cost by model/service tracked',
          4: 'Full allocation to teams/use cases',
          5: 'Predictive cost management with optimization',
        },
      },
      {
        id: 'fc-2',
        text: 'Are AI budgets defined and monitored?',
        category: 'compliance',
        type: 'boolean',
        weight: 2,
        frameworks: ['NIST_AI_RMF', 'ISO_42001'],
        stakeholderRelevance: ['board', 'risk'],
        planModuleLink: 'business-cases',
      },
      {
        id: 'fc-3',
        text: 'Is there a chargeback model for AI consumption?',
        category: 'capability',
        type: 'boolean',
        weight: 1,
        frameworks: ['CRI_FS_AI_RMF'],
        stakeholderRelevance: ['board', 'tech'],
      },
      {
        id: 'fc-4',
        text: 'What FinOps capabilities are implemented?',
        category: 'capability',
        type: 'multi-select',
        weight: 2,
        frameworks: ['CRI_FS_AI_RMF', 'ISO_42001'],
        stakeholderRelevance: ['tech', 'board'],
        options: [
          'Cost dashboards',
          'Budget alerts',
          'Usage forecasting',
          'Team/project allocation',
          'Cost anomaly detection',
          'Reserved capacity planning',
          'ROI tracking',
        ],
      },
      {
        id: 'fc-5',
        text: 'What FinOps documentation exists?',
        category: 'evidence',
        type: 'multi-select',
        weight: 1,
        frameworks: ['ISO_42001', 'CRI_FS_AI_RMF'],
        stakeholderRelevance: ['audit', 'board'],
        options: [
          'AI cost policy',
          'Budget allocation procedures',
          'Chargeback methodology',
          'Cost reports',
          'Optimization recommendations',
        ],
      },
    ],
  },
];

// ─── Helper Functions ──────────────────────────────────────────────────────

/**
 * Weighted maturity for one domain, or `null` when NOTHING was answered.
 *
 * Three returns changed from a number to `null`:
 *
 *  - a domain with no maturity/scale question used to return `1`. There is no such
 *    domain today (all fourteen have at least one), but "no question exists" is not
 *    "Initial", and the arm was one new domain away from shipping a verdict.
 *  - `totalWeight === 0` — every maturity question unanswered — used to return `1`.
 *    This is the reachable one: a stakeholder-filtered run never visits some domains,
 *    and each returned a confident "Level 1 — ad-hoc, undocumented processes".
 *  - a response whose `value` is not a number (a draft written by an older build, or a
 *    single-select answer on a scale question) is skipped rather than coerced.
 *
 * Unanswered questions are excluded from both the numerator and the denominator, so a
 * domain where one of three questions was answered reports that one answer's level — and
 * `DomainAnswerBasis.maturityMeasured` reports that it was one of three.
 */
export function calculateDomainMaturity(
  responses: AssessmentResponse[],
  domain: GovernanceDomain,
): MaturityLevel | null {
  const maturityQuestions = domain.questions.filter(q => q.category === 'maturity' && q.type === 'scale');
  if (maturityQuestions.length === 0) return null;

  let totalScore = 0;
  let totalWeight = 0;

  for (const question of maturityQuestions) {
    const response = responses.find(r => r.questionId === question.id);
    if (response && typeof response.value === 'number' && Number.isFinite(response.value)) {
      totalScore += response.value * question.weight;
      totalWeight += question.weight;
    }
  }

  if (totalWeight === 0) return null;
  const avgScore = totalScore / totalWeight;
  // Clamped into the ladder's domain: a stored draft could carry an out-of-range value,
  // and `MATURITY_LEVELS[6]` is undefined, which every renderer dereferences.
  return Math.min(5, Math.max(1, Math.round(avgScore))) as MaturityLevel;
}

/**
 * Weighted compliance percentage for one domain, or `null` when NOTHING was answered.
 *
 * Both of the old constant returns were fabrications pointing in opposite directions:
 * `complianceQuestions.length === 0` returned `100` ("fully compliant" on a domain with
 * nothing to comply with, rendered emerald), and `totalWeight === 0` returned `0` ("0%
 * compliant" on a domain nobody had opened, rendered rose). Neither had measured
 * anything.
 *
 * Only `boolean` compliance questions can be scored — every one of the 33 in the
 * framework today is boolean — so a non-boolean compliance question is excluded from the
 * denominator rather than counted as a guaranteed failure, which is what adding its
 * weight to `totalWeight` with no path to `compliantCount` used to do.
 */
export function calculateComplianceScore(
  responses: AssessmentResponse[],
  domain: GovernanceDomain,
): number | null {
  const complianceQuestions = domain.questions.filter(q => q.category === 'compliance');
  if (complianceQuestions.length === 0) return null;

  let compliantCount = 0;
  let totalWeight = 0;

  for (const question of complianceQuestions) {
    if (question.type !== 'boolean') continue;
    const response = responses.find(r => r.questionId === question.id);
    if (response && typeof response.value === 'boolean') {
      if (response.value === true) compliantCount += question.weight;
      totalWeight += question.weight;
    }
  }

  if (totalWeight === 0) return null;
  return Math.round((compliantCount / totalWeight) * 100);
}

/**
 * How much of a domain was actually answered, and by whom.
 *
 * Published alongside the scores so a renderer can say "3.4 from 2 of 8 questions, 1
 * answered by you and 1 pre-filled by AVA" instead of just "3.4". An answer with no
 * `origin` is counted as human: drafts persisted before the field existed were all
 * entered by a person or by the old auto-populate pass, and attributing an unknown answer
 * to the machine would understate human sign-off.
 */
export function countDomainAnswers(
  responses: AssessmentResponse[],
  domain: GovernanceDomain,
): DomainAnswerBasis {
  const answered = domain.questions.filter(q => responses.some(r => r.questionId === q.id));
  const auto = answered.filter(
    q => responses.find(r => r.questionId === q.id)?.origin === 'auto',
  ).length;

  const maturityQuestions = domain.questions.filter(q => q.category === 'maturity' && q.type === 'scale');
  const complianceQuestions = domain.questions.filter(q => q.category === 'compliance' && q.type === 'boolean');

  return {
    questionsTotal: domain.questions.length,
    questionsAnswered: answered.length,
    answeredByHuman: answered.length - auto,
    answeredByAuto: auto,
    maturityMeasured: maturityQuestions.filter(q =>
      responses.some(r => r.questionId === q.id && typeof r.value === 'number'),
    ).length,
    maturityTotal: maturityQuestions.length,
    complianceMeasured: complianceQuestions.filter(q =>
      responses.some(r => r.questionId === q.id && typeof r.value === 'boolean'),
    ).length,
    complianceTotal: complianceQuestions.length,
  };
}

/**
 * Weighted blend across domains that EXCLUDES unmeasured terms from both sides.
 *
 * `governanceSourceLiveness.blendScoreTerms` is the even-weight precedent; the assessment
 * needs weights, because its domains carry them (risk-management 15, finops-cost 5).
 * Returns `null` rather than 0 when nothing was measured, and reports `fabricated: true`
 * in the basis so a consumer that must keep a numeric type can still refuse to render it
 * under a Live badge.
 */
export function blendDomainScores(
  terms: { name: string; value: number | null; weight: number }[],
): { score: number | null; basis: AssessmentScoreBasis } {
  const included = terms.filter(
    t => t.value !== null && Number.isFinite(t.value) && Number.isFinite(t.weight) && t.weight > 0,
  );
  const basis: AssessmentScoreBasis = {
    termsMeasured: included.length,
    termsTotal: terms.length,
    terms: included.map(t => t.name),
    excluded: terms.filter(t => !included.includes(t)).map(t => t.name),
    fabricated: included.length === 0,
  };
  if (included.length === 0) return { score: null, basis };
  const weight = included.reduce((a, t) => a + t.weight, 0);
  const total = included.reduce((a, t) => a + (t.value as number) * t.weight, 0);
  return { score: total / weight, basis };
}

/** Sum the per-domain bases into one coverage statement for the whole assessment. */
export function sumAnswerBases(bases: DomainAnswerBasis[]): DomainAnswerBasis {
  return bases.reduce<DomainAnswerBasis>(
    (a, b) => ({
      questionsTotal: a.questionsTotal + b.questionsTotal,
      questionsAnswered: a.questionsAnswered + b.questionsAnswered,
      answeredByHuman: a.answeredByHuman + b.answeredByHuman,
      answeredByAuto: a.answeredByAuto + b.answeredByAuto,
      maturityMeasured: a.maturityMeasured + b.maturityMeasured,
      maturityTotal: a.maturityTotal + b.maturityTotal,
      complianceMeasured: a.complianceMeasured + b.complianceMeasured,
      complianceTotal: a.complianceTotal + b.complianceTotal,
    }),
    {
      questionsTotal: 0,
      questionsAnswered: 0,
      answeredByHuman: 0,
      answeredByAuto: 0,
      maturityMeasured: 0,
      maturityTotal: 0,
      complianceMeasured: 0,
      complianceTotal: 0,
    },
  );
}

/** `FrameworkId` → whether the instrument is legally/supervisorily BINDING. Real catalog
 *  data: the `mandatory` flag each entry in `REGULATORY_FRAMEWORKS` already declares.
 *  A framework id absent from this map has NO known binding status — see `gapSeverity`. */
const FRAMEWORK_MANDATORY: ReadonlyMap<FrameworkId, boolean> = new Map(
  REGULATORY_FRAMEWORKS.map(f => [f.id, f.mandatory] as const),
);

/**
 * Severity for one gap, DERIVED from the catalog instead of hardcoded.
 *
 * ── WHAT WAS WRONG ────────────────────────────────────────────────────────────────────
 * This used to be:
 *
 *   severity: question.frameworks?.includes('EU_AI_ACT')
 *          || question.frameworks?.includes('SR_26_2') ? 'critical' : severity
 *
 * Two hardcoded framework ids, escalated to the maximum severity regardless of the actual
 * gap. That is wrong in BOTH directions at once, which is why neither "it over-reports"
 * nor "it under-reports" describes it on its own:
 *
 *  - INFLATED: a weight-1 question one maturity level short of target became `critical`
 *    purely because it carried an `EU_AI_ACT` tag. `question.weight` — the only real
 *    importance signal in the catalog — was discarded entirely on that branch.
 *  - DEFLATED: `REGULATORY_FRAMEWORKS` declares SIX frameworks `mandatory: true`
 *    (EU_AI_ACT, SR_26_2, SR_11_7, OSFI_E23, APRA_CPG235, HKMA_ART). The old test named
 *    two of them, so a heavyweight gap against SR 11-7, OSFI E-23, APRA CPG 235 or
 *    HKMA ART — equally binding instruments, equally present in this catalog — capped at
 *    `high`. The two ids were not a rule, they were the two somebody happened to type.
 *
 * ── WHAT IT DERIVES FROM NOW ──────────────────────────────────────────────────────────
 * Only data that already exists in this file, no new judgement calls:
 *
 *  1. `question.weight` — the catalog's own statement of how much the control matters.
 *     Gives the base band (the same thresholds the non-escalated path always used).
 *  2. `REGULATORY_FRAMEWORKS[].mandatory` — the catalog's own statement of whether the
 *     instrument binds. A gap against a binding instrument escalates ONE band, so
 *     bindingness raises severity without erasing weight.
 *
 * The result is monotone in both inputs and reproduces the intent the two hardcoded ids
 * were reaching for (EU AI Act / SR 26-2 gaps on weighty controls are still `critical`)
 * while covering the four mandatory frameworks the old test silently dropped.
 *
 * ── WHEN IT RETURNS `'undetermined'` ──────────────────────────────────────────────────
 * `'undetermined'` is returned, never a default band, when either input is missing:
 *
 *  (a) `question.weight` is not a usable positive number — there is no base band to
 *      compute, so there is no severity. Not `'low'`: an ungraded control is not a mild
 *      one.
 *  (b) no declared framework is KNOWN mandatory AND at least one declared framework has
 *      no `REGULATORY_FRAMEWORKS` entry. The non-escalation conclusion would then rest on
 *      a framework whose binding status this catalog cannot state, so the band cannot be
 *      trusted downward. Note the asymmetry is deliberate and sound: mandatoriness is
 *      monotone, so once ONE declared framework is known mandatory the escalation is
 *      settled and an unknown sibling cannot change it.
 *
 * A question with NO `frameworks` at all is NOT undetermined — "maps to no framework" is
 * a measured absence, so it keeps its weight-derived band unescalated.
 */
/**
 * Whether `question.weight` can carry a band at all. Shared by `gapSeverity` and the
 * effort/timeline derivation so the three cannot disagree about the same question.
 *
 * `weight` is typed `number` and every authored question supplies one, so this guard is
 * defensive today. It exists because the failure mode is silent: `undefined >= 3` is
 * `false`, so an unusable weight would quietly produce the LOWEST band everywhere.
 */
function weightUsable(question: AssessmentQuestion): boolean {
  const w = question.weight;
  return typeof w === 'number' && Number.isFinite(w) && w > 0;
}

export function gapSeverity(question: AssessmentQuestion): Gap['severity'] {
  const weight = question.weight;
  if (!weightUsable(question)) return 'undetermined';

  const declared = question.frameworks ?? [];
  const anyMandatory = declared.some(id => FRAMEWORK_MANDATORY.get(id) === true);
  const anyUnknown = declared.some(id => !FRAMEWORK_MANDATORY.has(id));
  if (!anyMandatory && anyUnknown) return 'undetermined';

  const base = weight >= 3 ? 'high' : weight >= 2 ? 'medium' : 'low';
  if (!anyMandatory) return base;
  // One band up for a binding instrument. Weight still decides where it starts from.
  return base === 'high' ? 'critical' : base === 'medium' ? 'high' : 'medium';
}

/**
 * Sort rank for the gap register. `'undetermined'` is NOT on the severity scale, so it
 * gets its own trailing bucket rather than being ranked as mild — ranking it with `low`
 * would be a severity claim, and ranking it above `critical` would be the opposite lie.
 *
 * Trailing means it can be scrolled past, so `GapAnalysisView` renders an explicit
 * undetermined COUNT in the register header and offers it as a filter option. Do not
 * remove either: a trailing sort with no counter is how an ungraded gap disappears.
 */
const GAP_SEVERITY_RANK: Record<Gap['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  undetermined: 4,
};

export function identifyGaps(
  responses: AssessmentResponse[],
  domain: GovernanceDomain,
  targetMaturity: MaturityLevel = 4
): Gap[] {
  const gaps: Gap[] = [];

  for (const question of domain.questions) {
    const response = responses.find(r => r.questionId === question.id);
    if (!response) continue;

    let isGap = false;
    let currentState = '';
    let targetState = '';

    if (question.type === 'scale' && typeof response.value === 'number') {
      if (response.value < targetMaturity) {
        isGap = true;
        currentState = question.maturityMapping?.[response.value as MaturityLevel] || `Level ${response.value}`;
        targetState = question.maturityMapping?.[targetMaturity] || `Level ${targetMaturity}`;
      }
    } else if (question.type === 'boolean' && response.value === false) {
      isGap = true;
      currentState = 'Not implemented';
      targetState = 'Implemented';
    }

    if (isGap) {
      gaps.push({
        id: `gap-${domain.id}-${question.id}`,
        domainId: domain.id,
        questionId: question.id,
        currentState,
        targetState,
        // Derived from `question.weight` + `REGULATORY_FRAMEWORKS[].mandatory`, with an
        // explicit `'undetermined'` when either input is missing. See `gapSeverity`.
        severity: gapSeverity(question),
        remediation: generateRemediation(question, domain),
        // Both derive from the SAME weight guard as severity's base band. An unusable
        // weight produces no estimate rather than the cheapest one — `'low'` /
        // `'1-3 months'` over an ungraded control is a reassurance nobody computed.
        effort: !weightUsable(question)
          ? 'undetermined'
          : question.weight >= 3 ? 'high' : question.weight >= 2 ? 'medium' : 'low',
        timeline: !weightUsable(question)
          ? 'Not estimated'
          : question.weight >= 3 ? '6-12 months' : question.weight >= 2 ? '3-6 months' : '1-3 months',
        frameworks: question.frameworks,
      });
    }
  }

  return gaps.sort((a, b) => GAP_SEVERITY_RANK[a.severity] - GAP_SEVERITY_RANK[b.severity]);
}

/**
 * The MANDATORY frameworks a set of gaps actually maps to, in catalog order.
 *
 * Replaces the hardcoded `['EU_AI_ACT', 'SR_26_2']` that `generateRecommendations` used to
 * publish as the `regulatoryBenefit` of the critical-gap recommendation, with prose to
 * match ("Immediate remediation required for EU AI Act and SR 26-2 requirements"). That
 * text named two instruments whether or not the gaps touched them, and never named the
 * four other mandatory frameworks in this catalog even when they were the ones in breach.
 */
export function mandatoryFrameworksForGaps(gaps: Gap[]): FrameworkId[] {
  const hit = new Set<FrameworkId>();
  for (const gap of gaps) {
    for (const id of gap.frameworks ?? []) {
      if (FRAMEWORK_MANDATORY.get(id) === true) hit.add(id);
    }
  }
  // Catalog order rather than encounter order, so the string is stable across runs.
  return REGULATORY_FRAMEWORKS.filter(f => hit.has(f.id)).map(f => f.id);
}

function generateRemediation(question: AssessmentQuestion, domain: GovernanceDomain): string {
  const domainName = domain.name;
  const questionText = question.text.toLowerCase();

  if (questionText.includes('policy') || questionText.includes('documentation')) {
    return `Develop and document ${domainName.toLowerCase()} policies and procedures`;
  }
  if (questionText.includes('monitor')) {
    return `Implement monitoring and alerting for ${domainName.toLowerCase()}`;
  }
  if (questionText.includes('process')) {
    return `Define and implement formal processes for ${domainName.toLowerCase()}`;
  }
  if (questionText.includes('train')) {
    return `Develop training program for ${domainName.toLowerCase()} awareness`;
  }

  return `Enhance ${domainName.toLowerCase()} capabilities to address identified gap`;
}

export function generateRecommendations(assessmentResult: AssessmentResult): Recommendation[] {
  const recommendations: Recommendation[] = [];
  const domainGaps: Record<string, Gap[]> = {};

  for (const domainAssessment of assessmentResult.domainAssessments) {
    domainGaps[domainAssessment.domainId] = domainAssessment.gaps;
  }

  // Group critical gaps by domain
  const criticalGaps = Object.values(domainGaps).flat().filter(g => g.severity === 'critical');
  const criticalDomains = Object.entries(domainGaps)
    .filter(([_, gaps]) => gaps.some(g => g.severity === 'critical'))
    .map(([domainId]) => domainId);

  if (criticalDomains.length > 0) {
    // The instruments the critical gaps ACTUALLY map to, read off the catalog's own
    // `mandatory` flag — not the literal `['EU_AI_ACT', 'SR_26_2']` this used to publish
    // regardless of what the gaps touched. With `gapSeverity` now escalating against all
    // six mandatory frameworks, that literal would have mis-attributed a critical OSFI
    // E-23 or HKMA ART breach to two instruments the estate may not even be in scope for.
    const breached = mandatoryFrameworksForGaps(criticalGaps);
    const names = breached
      .map(id => REGULATORY_FRAMEWORKS.find(f => f.id === id)?.shortName ?? id)
      .join(', ');
    recommendations.push({
      id: 'rec-critical',
      priority: 1,
      title: 'Address Critical Regulatory Gaps',
      description: `Critical compliance gaps identified in ${criticalDomains.length} domain(s). `
        + (names
          ? `Immediate remediation required for mandatory ${names} requirements.`
          // Reachable only if a `critical` gap declares no mandatory framework, which
          // `gapSeverity` cannot currently produce. Naming no instrument is the honest
          // output here; inventing one is how the old literal got there.
          : 'Immediate remediation required; no mandatory framework is recorded against these gaps.'),
      domains: criticalDomains,
      effort: 'high',
      impact: 'high',
      timeline: '0-3 months',
      regulatoryBenefit: breached,
    });
  }

  // Gaps whose severity could not be derived are a hole in the GRADING, not a mild
  // finding, so they get their own recommendation. Without this the results view can show
  // "0 critical gaps" beside a register of ungraded ones and read as an all-clear.
  const undeterminedGaps = Object.values(domainGaps).flat()
    .filter(g => g.severity === 'undetermined');
  if (undeterminedGaps.length > 0) {
    const undeterminedDomains = Object.entries(domainGaps)
      .filter(([_, gaps]) => gaps.some(g => g.severity === 'undetermined'))
      .map(([domainId]) => domainId);
    recommendations.push({
      id: 'rec-undetermined-severity',
      priority: 1,
      title: 'Grade the Ungraded Gaps',
      description: `${undeterminedGaps.length} gap(s) in ${undeterminedDomains.length} domain(s) `
        + 'could not be assigned a severity: the question carries no usable weight, or it '
        + 'declares a framework this catalog cannot state a binding status for. They are '
        + 'excluded from the critical/high/medium/low counts rather than defaulted into '
        + 'them, so those counts are a floor, not a total.',
      domains: undeterminedDomains,
      effort: 'low',
      impact: 'medium',
      timeline: '0-3 months',
    });
  }

  // Recommend foundational improvements.
  //
  // `da.maturityScore <= 2` is a landmine now that the score can be null: `null <= 2` is
  // TRUE in JavaScript, because null coerces to 0. Every not-assessed domain would have
  // been recommended for "foundational governance capabilities" on the strength of a
  // score nobody produced. The null check is explicit and comes first.
  const lowMaturityDomains = assessmentResult.domainAssessments
    .filter(da => da.maturityScore !== null && da.maturityScore <= 2)
    .map(da => da.domainId);

  if (lowMaturityDomains.length > 0) {
    recommendations.push({
      id: 'rec-foundation',
      priority: 2,
      title: 'Build Foundational Governance Capabilities',
      description: `${lowMaturityDomains.length} domain(s) at initial/developing maturity. Establish baseline governance processes.`,
      domains: lowMaturityDomains,
      effort: 'medium',
      impact: 'high',
      timeline: '3-6 months',
    });
  }

  // A not-assessed domain is a hole in the assessment, not a maturity finding, so it gets
  // its own recommendation rather than being folded into the one above. Without this the
  // results view could show zero recommendations beside eight unscored domains.
  const notAssessedDomains = assessmentResult.domainAssessments
    .filter(da => da.maturityScore === null)
    .map(da => da.domainId);

  if (notAssessedDomains.length > 0) {
    recommendations.push({
      id: 'rec-not-assessed',
      priority: 1,
      title: 'Complete the Unassessed Domains',
      description:
        `${notAssessedDomains.length} domain(s) recorded no answers, so they are excluded from the maturity ` +
        `score rather than counted as weak. The overall figure describes only the domains that were answered.`,
      domains: notAssessedDomains,
      effort: 'low',
      impact: 'high',
      timeline: '0-3 months',
    });
  }

  return recommendations.sort((a, b) => a.priority - b.priority);
}

export function filterByStakeholder(
  domains: GovernanceDomain[],
  stakeholder: StakeholderRole
): GovernanceDomain[] {
  const view = STAKEHOLDER_VIEWS.find(v => v.role === stakeholder);
  if (!view) return domains;

  return domains
    .filter(d => (view.domainPriorities[d.id] || 0) >= 3)
    .sort((a, b) => (view.domainPriorities[b.id] || 0) - (view.domainPriorities[a.id] || 0));
}

export function getQuestionsForStakeholder(
  domain: GovernanceDomain,
  stakeholder: StakeholderRole
): AssessmentQuestion[] {
  return domain.questions.filter(
    q => !q.stakeholderRelevance || q.stakeholderRelevance.includes(stakeholder)
  );
}

// ─── Summary Statistics ────────────────────────────────────────────────────

export const FRAMEWORK_COUNT = REGULATORY_FRAMEWORKS.length;
export const DOMAIN_COUNT = GOVERNANCE_DOMAINS.length;
export const TOTAL_QUESTIONS = GOVERNANCE_DOMAINS.reduce((sum, d) => sum + d.questions.length, 0);

export function getFrameworkStats() {
  return {
    total: FRAMEWORK_COUNT,
    mandatory: REGULATORY_FRAMEWORKS.filter(f => f.mandatory).length,
    byRegion: {
      US: REGULATORY_FRAMEWORKS.filter(f => f.regions.includes('US')).length,
      EU: REGULATORY_FRAMEWORKS.filter(f => f.regions.includes('EU')).length,
      APAC: REGULATORY_FRAMEWORKS.filter(f =>
        f.regions.some(r => ['Singapore', 'Australia'].includes(r))
      ).length,
      Global: REGULATORY_FRAMEWORKS.filter(f => f.regions.includes('Global')).length,
    },
  };
}

export function getDomainStats() {
  return {
    total: DOMAIN_COUNT,
    totalQuestions: TOTAL_QUESTIONS,
    avgQuestionsPerDomain: Math.round(TOTAL_QUESTIONS / DOMAIN_COUNT),
    byCategory: {
      maturity: GOVERNANCE_DOMAINS.reduce(
        (sum, d) => sum + d.questions.filter(q => q.category === 'maturity').length,
        0
      ),
      compliance: GOVERNANCE_DOMAINS.reduce(
        (sum, d) => sum + d.questions.filter(q => q.category === 'compliance').length,
        0
      ),
      capability: GOVERNANCE_DOMAINS.reduce(
        (sum, d) => sum + d.questions.filter(q => q.category === 'capability').length,
        0
      ),
      evidence: GOVERNANCE_DOMAINS.reduce(
        (sum, d) => sum + d.questions.filter(q => q.category === 'evidence').length,
        0
      ),
    },
  };
}