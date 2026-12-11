/**
 * MRMFrameworkExplorer — Deep dive into Model Risk Management frameworks
 *
 * Provides detailed information about:
 * - SR 26-2 (US Federal Reserve)
 * - OSFI E-23 (Canada)
 * - NIST AI RMF (US)
 * - EU AI Act
 * - AWS Responsible AI (supplementary)
 *
 * ── WHERE THE SENTENCES LIVE, AFTER THE 2026-11-09 PROSE PASS ────────────────────────────
 * Measured 8 paragraphs by the `test_model_prose_density` metric. All eight are gone and not
 * one sentence, citation or number was deleted:
 *
 *   header subtitle                 -> `div`. Eight words of label, not body copy.
 *   `noDateNote`                    -> a collapsed `<details>` sitting where the paragraph
 *                                      was. It stays on the page rather than becoming a
 *                                      `title=` for the reason the old comment gave and
 *                                      which still holds: a reader who expects a compliance
 *                                      deadline and finds NOTHING refills the gap with a
 *                                      guess, which is how '2023-01-01' and '2026-02-01'
 *                                      got onto this card. A summary line is not nothing —
 *                                      it says a caveat exists and names its subject.
 *   the evidence-criteria           -> `<details>` whose `<summary>` IS the `<strong>`
 *   attribution (~70 words)            attribution. The load-bearing half ("AVA's, informed
 *                                      by the CRI FS AI RMF") is therefore never collapsed;
 *                                      only the elaboration is. Same idiom as
 *                                      `dossier/ModelDossier`'s Method summaries.
 *   `overview`, `scope`,            -> `div`s, byte-for-byte unchanged and permanently
 *   `keyPrinciples`,                   visible. This is a reference modal a reader OPENS to
 *   `tier.description`,                read these, and `tier.requirements` and the controls
 *   `control.description`              banner beside them were already `div`s — so the tag
 *                                      was the inconsistency, not the text. Every
 *                                      "(AVA control; E-23 §B.2)"-style attribution stays on
 *                                      screen rather than moving to a hover, because a
 *                                      regulatory provenance disclosure you must hover to
 *                                      find is one nobody reads.
 */

import { useState } from 'react';
import {
  OSFI_E23_SOURCE_URL,
  OSFI_E23_VERIFIED_EFFECTIVE,
  OSFI_E23_VERIFIED_PUBLISHED,
} from './osfiE23Provenance';
import { SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED, SR26_VERIFIED_ISSUED } from './sr26Provenance';
import {
  AWS_RAI_DATE_LABEL,
  AWS_RAI_ISSUER,
  AWS_RAI_KEY_DATES,
  AWS_RAI_LENS_PUBLISHED,
  AWS_RAI_NO_EFFECTIVE_DATE,
  AWS_RAI_SOURCE_URL,
} from './awsRaiProvenance';
import {
  CRI_FS_AI_RMF_APPLIES_TO,
  CRI_FS_AI_RMF_DATE_LABEL,
  CRI_FS_AI_RMF_HARMONISATION_IS_AVA,
  CRI_FS_AI_RMF_ISSUER,
  CRI_FS_AI_RMF_KEY_DATES,
  CRI_FS_AI_RMF_NO_EFFECTIVE_DATE,
  CRI_FS_AI_RMF_SOURCE_URL,
  CRI_FS_AI_RMF_VERIFIED_PUBLISHED,
} from './criFsAiRmfProvenance';
import {
  EU_AI_ACT_APPLICATION_SCHEME,
  EU_AI_ACT_ENTRY_INTO_FORCE,
  EU_AI_ACT_PROVENANCE_NOTE,
  EU_AI_ACT_SOURCE_URL,
} from './euAiActProvenance';
import { Icon, type IconName } from './icons';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

interface FrameworkControl {
  id: string;
  name: string;
  description: string;
  requirement: 'mandatory' | 'recommended' | 'optional';
  evidenceExamples?: string[];
}

interface Framework {
  id: string;
  name: string;
  shortCode: string;
  region: string;
  regulator: string;
  /**
   * OPTIONAL, and optional on purpose.
   *
   * Two of the six entries here are not regulations — AWS Responsible AI is vendor
   * guidance and the CRI FS AI RMF is voluntary industry guidance from a standards body —
   * so neither has an effective date, and no authority exists that could set one. Both
   * nonetheless carried a round-number literal in this field (`'2023-01-01'` and
   * `'2026-02-01'`), rendered on the card header as "Effective: …" beside the issuing
   * body. Making the field required is what invited those placeholders: a `string` has no
   * way to say "this instrument has no such date", so the only way to satisfy the type
   * was to invent one.
   *
   * Absent means ABSENT. Do not re-add a value to silence a type error, and do not
   * default it — the header simply omits the date and `noDateNote` explains why.
   */
  effectiveDate?: string;
  /**
   * What `effectiveDate` actually IS for this instrument. Defaults to 'Effective'.
   *
   * Same mechanism as `FrameworkReportsModule`'s `dateLabel`. A publication date rendered
   * under the word "Effective" is a false claim even when the digits are right, which is
   * exactly how AWS's and CRI's dates read before this field existed.
   */
  dateLabel?: string;
  /**
   * The sentence that answers "so when does this actually bind me?".
   *
   * Required in practice for a dateless entry: a blank where a reader expects a
   * compliance deadline is an invitation to refill it with a guess. Answering the
   * question ("nothing binds you; here is the publication date instead") closes it.
   *
   * Also carried by an entry that HAS a date but has more than one — the EU AI Act has
   * EIGHT, set by Article 113 as amended by Reg. (EU) 2026/1744, and `effectiveDate` can
   * only show one of them. A single date with a correct label is still an incomplete
   * answer when seven other dates attach obligations, so the header renders the whole
   * scheme underneath it. (It was five before the 2026 amendment replaced Art. 113's
   * points (a) and (c) and added a point (d); `keyDates` below derives from the scheme, so
   * the three new rows arrived here without an edit to this file.)
   */
  noDateNote?: string;
  color: string;
  icon: IconName;
  overview: string;
  scope: string;
  keyPrinciples: string[];
  tiering: { tier: string; description: string; requirements: string }[];
  controls: FrameworkControl[];
  documentationUrl: string;
  keyDates: { date: string; event: string }[];
  evidenceCategories?: { category: string; examples: string[] }[];
}

const FRAMEWORKS: Framework[] = [
  {
    // FACT-CHECKED 2026-10-23 against the letter itself (sr2602.htm). Full record in
    // ./sr26Provenance.ts. Four things on this entry were wrong:
    //   - `documentationUrl` pointed at sr1107.htm — the SR 26-2 card linked a reader
    //     to SR 11-7, the letter SR 26-2 replaces.
    //   - `regulator` named only the Federal Reserve; it is an interagency letter
    //     issued with the OCC and the FDIC.
    //   - `effectiveDate` said 2026-01-01 and `keyDates` added a 2025-06-15 draft and
    //     a 2026-07-01 compliance deadline. None of the three is on the letter, and a
    //     2026-01-01 effective date for a letter ISSUED 2026-04-17 cannot be right.
    //   - `overview` said it was revised "to address AI/ML models". It cites fifteen years
    //     of advances in modeling practices, not AI.
    // A FIFTH thing, found later and correcting this file's own fix: the `overview` was then
    // changed to say the letter "does NOT mention AI or machine learning". That was read off
    // the COVER NOTE (sr2602.htm). The guidance is the ATTACHMENT (SR2602a1.pdf) and its
    // footnote 3 mentions AI in order to place generative and agentic AI OUTSIDE scope. The
    // footnote is now rendered verbatim from ./sr26Provenance rather than paraphrased, because
    // paraphrasing it is what produced the wrong claim both times.
    id: 'sr-26-2',
    name: 'SR 26-2 (Fed / OCC / FDIC)',
    shortCode: 'SR',
    region: 'United States',
    regulator: 'Federal Reserve Board, OCC and FDIC',
    // 2026-10-23, follow-up: the DATE was already corrected to the letter's issuance, but
    // this card still rendered it as "Effective: 2026-04-17" because `dateLabel` did not
    // exist yet. SR 26-2 publishes no effective date — only its issuance — which is exactly
    // what ./sr26Provenance.ts says and what `FrameworkReportsModule` already labelled
    // 'Issued'. Right digits under the wrong word is still a false claim, and this card was
    // the last surface making it.
    effectiveDate: SR26_VERIFIED_ISSUED,
    dateLabel: 'Issued',
    color: '#8b5cf6',
    icon: 'flag',
    overview: 'SR 26-2, "Revised Guidance on Model Risk Management", was issued 17 April 2026 by the Federal Reserve, OCC and FDIC and supersedes SR 11-7 (2011) and SR 21-8 (2021). The letter gives its reason for revising as fifteen years of advances in modeling practices and supervisory experience. It is NOT AI guidance, and it does not merely omit AI — footnote 3 of the attached guidance places generative AI and agentic AI expressly OUTSIDE its scope, applying its principles to traditional statistical and quantitative models and to non-generative, non-agentic AI models. Reading its model-risk expectations onto agentic systems is therefore AVA\'s extension PAST an express carve-out, not an inference from a silent instrument and not a scope the letter states. '
      + SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
    scope: 'Addressed to the officer in charge of supervision at each Federal Reserve Bank, and described in the letter as most relevant to banking organizations with over $30 billion in total assets. The AI/ML framing below is AVA\'s application of the guidance, not language from the letter.',
    keyPrinciples: [
      'Model risk management must be commensurate with the model\'s materiality and complexity',
      'AI models require enhanced documentation of training data, features, and decision logic',
      'Human oversight is mandatory for high-risk automated decisions',
      'Continuous monitoring must detect model drift and performance degradation',
      'Third-party models are subject to the same governance as internally developed models',
    ],
    tiering: [
      { tier: 'Tier 1 (Critical)', description: 'Models with significant financial, regulatory, or reputational impact', requirements: 'Annual validation, quarterly monitoring, HITL required, C-suite attestation' },
      { tier: 'Tier 2 (High)', description: 'Models with moderate business impact', requirements: 'Annual validation, monthly monitoring, documented escalation procedures' },
      { tier: 'Tier 3 (Standard)', description: 'Models with limited business impact', requirements: 'Biennial validation, quarterly monitoring, standard documentation' },
    ],
    controls: [
      { id: 'SR-1', name: 'Model Inventory', description: 'Maintain complete inventory of all AI/ML models with materiality classification', requirement: 'mandatory' },
      { id: 'SR-2', name: 'Development Standards', description: 'Documented standards for model development including data quality, feature selection, and testing', requirement: 'mandatory' },
      { id: 'SR-3', name: 'Independent Validation', description: 'Validation by parties independent of model development', requirement: 'mandatory' },
      { id: 'SR-4', name: 'Ongoing Monitoring', description: 'Continuous monitoring of model performance, stability, and outcomes', requirement: 'mandatory' },
      { id: 'SR-5', name: 'Outcome Analysis', description: 'Regular analysis of model outcomes for bias and fair lending compliance', requirement: 'mandatory' },
      { id: 'SR-6', name: 'Board Reporting', description: 'Regular reporting to board on model risk profile and issues', requirement: 'mandatory' },
      { id: 'SR-7', name: 'Third-Party Due Diligence', description: 'Enhanced due diligence for third-party and vendor models', requirement: 'mandatory' },
      { id: 'SR-8', name: 'Change Management', description: 'Formal change management process for model updates', requirement: 'mandatory' },
    ],
    documentationUrl: 'https://www.federalreserve.gov/supervisionreg/srletters/sr2602.htm',
    // Only dates the letter attests. The two unverified ones were not softened to
    // "expected" — an invented date with a hedge on it still anchors a reader's
    // planning. They are gone until a source carries them.
    keyDates: [
      { date: '2011-04-04', event: 'SR 11-7 issued (superseded by SR 26-2)' },
      { date: '2021-04-09', event: 'SR 21-8 issued (also superseded by SR 26-2)' },
      { date: '2026-04-17', event: 'SR 26-2 issued, superseding and replacing both' },
    ],
  },
  {
    // FACT-CHECKED 2026-10-23 against OSFI; full record in ./osfiE23Provenance.ts.
    // This entry held the only CORRECT effective date in the product (2027-05-01) while
    // `OsfiE23View` said "January 1, 2025" and `governanceAssessmentFramework` said
    // '2024-09-01'. Two things here were still wrong:
    //   - `documentationUrl` pointed at a guidance-library slug that returns HTTP 404,
    //     so the "view source" link on this card went nowhere. The live slug is
    //     `guideline-e-23-model-risk-management-2027`, found via OSFI's sitemap.
    //   - the `overview` called it the "enterprise-wide model risk management guideline".
    //     That is the title of the 2017 E-23 this one REPLACES; the 2027 text is titled
    //     "Guideline E-23 - Model Risk Management (2027)" and drops "Enterprise-Wide".
    id: 'osfi-e23',
    name: 'OSFI E-23 (Canada)',
    shortCode: 'OSFI',
    region: 'Canada',
    regulator: 'Office of the Superintendent of Financial Institutions',
    effectiveDate: OSFI_E23_VERIFIED_EFFECTIVE,
    color: '#ec4899',
    icon: 'flag',
    overview: 'OSFI Guideline E-23, "Model Risk Management (2027)", is Canada\'s model risk management guideline. It requires federally regulated financial institutions to establish comprehensive frameworks for identifying, measuring, and managing model risk across all model types. AI/ML models are in scope by the guideline\'s own definition of "model". It replaces the 2017 E-23, which applied to deposit-taking institutions only.',
    scope: 'All federally regulated financial institutions (FRFIs) in Canada, including foreign bank branches and foreign insurance company branches. OSFI lists the sectors as banks, foreign bank branches, life insurance and fraternal companies, property and casualty companies, and trust and loan companies. Pension plans are excluded.',
    keyPrinciples: [
      'Enterprise-wide model risk management framework required',
      'Model risk rating drives risk management intensity',
      'Three lines of defense model for oversight',
      'Explainability requirements for AI/ML models',
      'Nine lifecycle components defined in section D.2',
    ],
    // E-23 §C.2 requires a "Model Risk Rating" and §C.3 requires risk management intensity
    // to be proportionate to it, but the guideline is principles-based and publishes no
    // three-tier scheme and no validation frequencies. The tier names and the annual /
    // quarterly cadences below are AVA's implementation of that proportionality
    // requirement, not OSFI's text.
    tiering: [
      { tier: 'Tier 1 (High model risk rating)', description: 'Models critical to business strategy, capital, or regulatory compliance', requirements: 'AVA cadence: board oversight, annual independent review, quarterly performance review' },
      { tier: 'Tier 2 (Medium model risk rating)', description: 'Models with notable business or operational impact', requirements: 'AVA cadence: senior management oversight, periodic review, ongoing monitoring' },
      { tier: 'Tier 3 (Low model risk rating)', description: 'Models with limited model risk', requirements: 'AVA cadence: business line oversight, risk-based review, standard monitoring' },
    ],
    // E-23 is principles-based: it states outcomes and expectations and does NOT enumerate
    // a numbered control set, so these eight ids are AVA's decomposition and not the
    // guideline's own numbering. Each now cites the lettered section it is drawn from so a
    // reader can trace it; the guideline's real headings are A-D plus "Appendix 1:
    // Information tracking for models", with no "E23-1" and no "Section 2" through
    // "Section 6". `requirement: 'mandatory'` means the underlying OUTCOME is required of
    // FRFIs, not that OSFI publishes a control by this id.
    controls: [
      { id: 'E23-1', name: 'Model Risk Appetite', description: 'Define and document enterprise model risk appetite (AVA control; E-23 §B.2)', requirement: 'mandatory' },
      { id: 'E23-2', name: 'Model Inventory', description: 'Comprehensive inventory with model risk rating (AVA control; E-23 §C.1-C.2, Appendix 1)', requirement: 'mandatory' },
      { id: 'E23-3', name: 'Development Framework', description: 'Standardized model development lifecycle (AVA control; E-23 §D.2)', requirement: 'mandatory' },
      { id: 'E23-4', name: 'Validation Framework', description: 'Independent model review function (AVA control; E-23 §D.2 Model review)', requirement: 'mandatory' },
      { id: 'E23-5', name: 'Performance Monitoring', description: 'Ongoing monitoring and benchmarking (AVA control; E-23 §D.2 Model monitoring)', requirement: 'mandatory' },
      { id: 'E23-6', name: 'Model Use Controls', description: 'Controls on model outputs and usage boundaries (AVA control; E-23 §B.3 Use of models)', requirement: 'mandatory' },
      { id: 'E23-7', name: 'Documentation Standards', description: 'Comprehensive model documentation requirements (AVA control; E-23 §D.1)', requirement: 'mandatory' },
      { id: 'E23-8', name: 'Governance Structure', description: 'Clear roles, responsibilities, and escalation paths (AVA control; E-23 §B.1)', requirement: 'mandatory' },
    ],
    documentationUrl: OSFI_E23_SOURCE_URL,
    keyDates: [
      { date: '2017-09-30', event: 'Prior E-23 issued (Enterprise-Wide MRM for Deposit-Taking Institutions)' },
      { date: '2023-11-20', event: 'Draft E-23 released for public consultation (closed 2024-03-22)' },
      { date: OSFI_E23_VERIFIED_PUBLISHED, event: 'E-23 final guideline published (expanded to all models at all FRFIs, AI/ML in scope)' },
      { date: OSFI_E23_VERIFIED_EFFECTIVE, event: 'Takes effect for all FRFIs, after an 18-month transition' },
    ],
  },
  {
    id: 'nist-ai-rmf',
    name: 'NIST AI Risk Management Framework',
    shortCode: 'NIST',
    region: 'United States',
    regulator: 'National Institute of Standards and Technology',
    // The RELEASE date of AI RMF 1.0, not an effective date. NIST AI RMF is voluntary, so
    // no effective, compliance or enforcement date exists or could — the same category
    // error that was corrected on the AWS RAI and CRI entries below. `keyDates` on this
    // entry already called it "AI RMF 1.0 released"; the header contradicted it in one
    // word.
    effectiveDate: '2023-01-26',
    dateLabel: 'AI RMF 1.0 released',
    color: '#3b82f6',
    icon: 'flag',
    overview: 'The NIST AI RMF provides a voluntary framework for managing AI risks throughout the AI lifecycle. It emphasizes trustworthy AI characteristics and provides actionable guidance for organizations of all sizes.',
    scope: 'Voluntary framework applicable to all organizations developing, deploying, or using AI systems. Often referenced by regulators as a baseline.',
    keyPrinciples: [
      'AI systems should be valid and reliable',
      'AI systems should be safe, secure, and resilient',
      'AI systems should be accountable and transparent',
      'AI systems should be explainable and interpretable',
      'AI systems should be fair with harmful bias managed',
      'AI systems should be privacy-enhanced',
    ],
    tiering: [
      { tier: 'High Risk', description: 'AI systems with potential for significant harm', requirements: 'Full framework implementation, continuous monitoring, human oversight' },
      { tier: 'Medium Risk', description: 'AI systems with moderate risk potential', requirements: 'Core function implementation, periodic assessment' },
      { tier: 'Low Risk', description: 'AI systems with minimal risk', requirements: 'Basic governance, documentation' },
    ],
    controls: [
      { id: 'GOVERN', name: 'Govern Function', description: 'Cultivate culture of risk management and establish policies', requirement: 'mandatory' },
      { id: 'MAP', name: 'Map Function', description: 'Identify and document AI system context and potential impacts', requirement: 'mandatory' },
      { id: 'MEASURE', name: 'Measure Function', description: 'Analyze and assess AI risks and impacts', requirement: 'mandatory' },
      { id: 'MANAGE', name: 'Manage Function', description: 'Prioritize and act on AI risks', requirement: 'mandatory' },
      { id: 'GOVERN-1', name: 'Policies & Procedures', description: 'Documented AI governance policies', requirement: 'recommended' },
      { id: 'MAP-1', name: 'System Cataloging', description: 'Catalog of AI systems and use cases', requirement: 'recommended' },
      { id: 'MEASURE-1', name: 'Risk Assessment', description: 'Regular risk assessments for AI systems', requirement: 'recommended' },
      { id: 'MANAGE-1', name: 'Risk Response', description: 'Documented risk response procedures', requirement: 'recommended' },
    ],
    documentationUrl: 'https://www.nist.gov/itl/ai-risk-management-framework',
    keyDates: [
      { date: '2023-01-26', event: 'AI RMF 1.0 released' },
      { date: '2024-04-29', event: 'AI RMF Generative AI Profile released' },
      { date: '2024-07-26', event: 'NIST AI 600-1 (GenAI companion) released' },
    ],
  },
  {
    id: 'eu-ai-act',
    name: 'EU AI Act',
    shortCode: 'EU',
    region: 'European Union',
    regulator: 'European Commission',
    // 2024-08-01 is the ENTRY INTO FORCE, which this card rendered as "Effective:
    // 2024-08-01" — telling a reader their high-risk obligations had applied since August
    // 2024. They had not; the general obligations apply from 2026-08-02, and the high-risk
    // regime applies LATER STILL. The digits are right and stay; only the label was false.
    // Note that `governanceAssessmentFramework` and `FrameworkReportsModule` carried
    // 2026-08-02 for the same field, so the product disagreed with itself by two years.
    //
    // CORRECTED 2026-10-26: this comment used to end "and Article 6(1) from 2027-08-02".
    // Reg. (EU) 2026/1744 replaced Art. 113's point (c) on 2026-07-27, so that single date
    // no longer exists — the deferral is now Chapter III Sections 1-3 (except Art. 6(5))
    // from 2027-12-02 for Art. 6(2)/Annex III systems and 2028-08-02 for Art. 6(1)/Annex I
    // systems. Full record in ./euAiActProvenance.ts.
    effectiveDate: EU_AI_ACT_ENTRY_INTO_FORCE,
    dateLabel: 'Entered into force',
    noDateNote: EU_AI_ACT_PROVENANCE_NOTE,
    color: '#f59e0b',
    icon: 'flag',
    overview: 'The EU AI Act is the world\'s first comprehensive legal framework for AI. It takes a risk-based approach, with strict requirements for high-risk AI systems and prohibitions on certain AI practices.',
    scope: 'All AI systems placed on the market or used in the EU, regardless of where providers are established. Applies to providers, deployers, importers, and distributors.',
    keyPrinciples: [
      'Risk-based approach to AI regulation',
      'Prohibited AI practices (social scoring, real-time biometric ID in public)',
      'Strict requirements for high-risk AI systems',
      'Transparency obligations for certain AI systems',
      'Human oversight requirements',
      'Fundamental rights impact assessments',
    ],
    tiering: [
      { tier: 'Prohibited', description: 'AI systems banned in the EU', requirements: 'Not permitted: social scoring, manipulative AI, real-time biometric ID in public spaces' },
      { tier: 'High Risk (Annex III)', description: 'AI in critical areas like employment, credit, law enforcement', requirements: 'Conformity assessment, CE marking, registration, human oversight, transparency' },
      { tier: 'Limited Risk', description: 'AI systems with transparency obligations', requirements: 'Disclosure requirements (chatbots, deepfakes, emotion recognition)' },
      { tier: 'Minimal Risk', description: 'All other AI systems', requirements: 'Voluntary codes of conduct encouraged' },
    ],
    controls: [
      { id: 'EU-1', name: 'Risk Management System', description: 'Establish, implement, and maintain AI risk management system', requirement: 'mandatory' },
      { id: 'EU-2', name: 'Data Governance', description: 'Training data must be relevant, representative, and error-free', requirement: 'mandatory' },
      { id: 'EU-3', name: 'Technical Documentation', description: 'Comprehensive technical documentation before market placement', requirement: 'mandatory' },
      { id: 'EU-4', name: 'Record Keeping', description: 'Automatic logging of AI system operations', requirement: 'mandatory' },
      { id: 'EU-5', name: 'Transparency', description: 'Clear instructions and information for deployers', requirement: 'mandatory' },
      { id: 'EU-6', name: 'Human Oversight', description: 'Design for effective human oversight', requirement: 'mandatory' },
      { id: 'EU-7', name: 'Accuracy & Robustness', description: 'Appropriate levels of accuracy, robustness, and cybersecurity', requirement: 'mandatory' },
      { id: 'EU-8', name: 'Conformity Assessment', description: 'Conformity assessment before market placement', requirement: 'mandatory' },
    ],
    // FACT-CHECKED 2026-10-24 against EUR-Lex; full record in ./euAiActProvenance.ts.
    //
    // `documentationUrl` pointed at `https://artificialintelligenceact.eu/`, and this card
    // renders that link under the literal words "Official Documentation" — twice. It is
    // not official. Its own About page states, verbatim, "This website is maintained by
    // the Future of Life Institute (FLI)", gives FLI's EU transparency register number and
    // describes FLI as "an independent non-profit"; the site also publishes "FLI
    // recommendations on the AI Act", so it is an advocacy resource as well as a mirror.
    // The `.eu` suffix is not an indicator of official status.
    //
    // Repointed at EUR-Lex rather than relabelled. The "Official Documentation" string is
    // hardcoded and shared by all seven entries, so relabelling would mean adding a field
    // to accommodate one unofficial link — while the authentic text is freely available
    // from the EU's own Official Journal service. The FLI mirror is recorded in the
    // provenance module as a named non-source so it is not reinstated here later.
    documentationUrl: EU_AI_ACT_SOURCE_URL,
    // Each date now says which Article sets it and what applies from it, instead of
    // leaving a reader to guess which of eight is the one that binds them. Two rows were
    // also loose: "Prohibited AI practices take effect" omitted that all of Chapters I and
    // II apply on that date, and "All provisions fully applicable" described 2027-08-02,
    // which was in fact the narrowest tranche — Article 6(1) alone.
    //
    // 2027-08-02 IS NO LONGER IN THE SCHEME. Reg. (EU) 2026/1744 replaced Art. 113's point
    // (c), so the last tranche is now 2028-08-02 and the "fully applicable" reading is
    // wronger than it was: the final date covers Annex I systems only, and the Annex III
    // high-risk population comes into scope eight months EARLIER, on 2027-12-02. Because
    // this field maps over EU_AI_ACT_APPLICATION_SCHEME, both rows plus the two other new
    // tranches render here from the one owner module. `d.article` already names the
    // amending instrument per row.
    keyDates: EU_AI_ACT_APPLICATION_SCHEME.map(d => ({
      date: d.date,
      event: `${d.label} (${d.article})`,
    })),
  },
  {
    // FACT-CHECKED 2026-10-23 against AWS; full record in ./awsRaiProvenance.ts.
    // `effectiveDate: '2023-01-01'` was removed, not re-dated. Two defects in one line:
    //   - A CATEGORY ERROR. AWS Responsible AI is vendor guidance, so it has no effective
    //     date and no body exists that could set one. The `regulator` field on this very
    //     entry already said "(Industry Best Practice)", so the card header contradicted
    //     itself across two adjacent fields.
    //   - An UNSOURCED VALUE. '2023-01-01' appears in no AWS publication; it is a
    //     round-number placeholder, and it sits two years and ten months before the only
    //     dated Responsible AI artifact AWS actually publishes.
    // AWS DOES publish one date-like value, so the field is not simply blanked: the
    // Well-Architected Responsible AI Lens carries "Publication date: November 19, 2025",
    // corroborated by its own Document revisions table ("Initial release ... November 19,
    // 2025"). That date is rendered under `dateLabel`, never under "Effective".
    id: 'aws-rai',
    name: 'AWS Responsible AI',
    shortCode: 'AWS',
    region: 'Global',
    regulator: AWS_RAI_ISSUER,
    effectiveDate: AWS_RAI_LENS_PUBLISHED,
    dateLabel: AWS_RAI_DATE_LABEL,
    noDateNote: AWS_RAI_NO_EFFECTIVE_DATE,
    color: '#f97316',
    icon: 'cloud',
    overview: 'AWS Responsible AI provides guidance and tools for building AI systems responsibly on AWS. It is not a regulation and carries no effective or compliance date; the one dated artifact is the AWS Well-Architected Responsible AI Lens, published 19 November 2025. It offers practical implementation patterns, and any mapping from those patterns onto a specific regulation is AVA\'s, not a correspondence AWS publishes.',
    scope: 'Organizations using AWS AI/ML services. Provides tooling and guidance; AWS does not assert that using it satisfies any named regulation, and nothing in it is addressed to a regulated population.',
    keyPrinciples: [
      'Fairness: Detect and mitigate bias in ML models',
      'Explainability: Understand model predictions and behavior',
      'Privacy & Security: Protect data throughout the ML lifecycle',
      'Robustness: Build resilient and reliable AI systems',
      'Governance: Establish clear ownership and accountability',
      'Transparency: Document and communicate AI system behavior',
    ],
    tiering: [
      { tier: 'Foundation Models', description: 'Large-scale pre-trained models (Bedrock)', requirements: 'Model cards, guardrails, evaluation, access controls' },
      { tier: 'Custom ML Models', description: 'Models trained on SageMaker', requirements: 'Model registry, lineage tracking, bias detection, explainability' },
      { tier: 'AI Services', description: 'Pre-built AI services (Rekognition, Comprehend)', requirements: 'Usage guidelines, confidence thresholds, human review workflows' },
    ],
    controls: [
      { id: 'AWS-1', name: 'Model Cards', description: 'Document model purpose, performance, and limitations', requirement: 'recommended' },
      { id: 'AWS-2', name: 'Guardrails', description: 'Content filtering and safety controls for generative AI', requirement: 'recommended' },
      { id: 'AWS-3', name: 'Model Monitor', description: 'Continuous monitoring for drift and quality', requirement: 'recommended' },
      { id: 'AWS-4', name: 'Clarify', description: 'Bias detection and explainability', requirement: 'recommended' },
      { id: 'AWS-5', name: 'Model Registry', description: 'Version control and approval workflows', requirement: 'recommended' },
      { id: 'AWS-6', name: 'Data Lineage', description: 'Track data provenance and transformations', requirement: 'recommended' },
      { id: 'AWS-7', name: 'Access Controls', description: 'IAM policies and resource-based controls', requirement: 'recommended' },
      { id: 'AWS-8', name: 'Audit Logging', description: 'CloudTrail and CloudWatch for audit trails', requirement: 'recommended' },
    ],
    documentationUrl: AWS_RAI_SOURCE_URL,
    // Was four AWS product-launch dates; now the one date AWS publishes for Responsible AI.
    //   - '2024-11-01' "Bedrock Guardrails enhanced for EU AI Act" is REFUTED and gone. It
    //     asserts that an AWS feature release was made FOR a named regulation, and no AWS
    //     announcement says so. Same defect class as SR 26-2's removed AI scope: a
    //     regulatory claim attributed to a party that never made it.
    //   - The other three (Bedrock announced 2023-04-13, "Bedrock GA with Guardrails"
    //     2023-09-28, Model Evaluation 2024-04-23) could not be confirmed against any
    //     reachable AWS publication, and the second couples Bedrock's GA to Guardrails,
    //     which was announced separately and later. Removed rather than re-dated from
    //     memory. See AWS_RAI_PRODUCT_DATES_UNVERIFIED for the audit record.
    // They were also the wrong KIND of fact for this timeline: a service launch is not a
    // Responsible AI milestone, and listing four of them made the card read as though AWS
    // were tracking a regulatory calendar.
    keyDates: [...AWS_RAI_KEY_DATES],
  },
  {
    // FACT-CHECKED 2026-10-23 against CRI; full record in ./criFsAiRmfProvenance.ts.
    // This is the LARGEST framework in the compliance catalog (274 of 826 controls, a
    // third of the estate), so every claim on this entry is load-bearing. Four were wrong:
    //   - `effectiveDate: '2026-02-01'`. CRI publishes no effective date, compliance
    //     deadline, enforcement date or transition period — nothing on the framework page
    //     addresses one, and as voluntary guidance from a standards body with no
    //     supervisory authority, none could exist. 1 February is not the launch date
    //     either; that is 12 February 2026. Removed, and the verified LAUNCH date is now
    //     rendered under `dateLabel` instead.
    //   - `documentationUrl` pointed at `cyberriskinstitute.org/fs-ai-rmf/`, which returns
    //     HTTP 404 — so "View Full Documentation" went nowhere. The live slug is
    //     `artificial-intelligence-risk-management`. Second dead framework link in two
    //     days after OSFI E-23's, which is why curling the URL is now part of the check.
    //   - `regulator` read "Cyber Risk Institute / FSSCC" with no qualifier, in a field
    //     the card renders beside a regulatory effective date. CRI is a not-for-profit
    //     STANDARDS DEVELOPMENT ORGANIZATION; it regulates nobody.
    //   - `scope` claimed the framework "harmonizes with NIST AI RMF, SR 26-2, OSFI E-23,
    //     and EU AI Act requirements". CRI claims NIST AI RMF alignment and, generically,
    //     "other leading global standards" — it names none of the other three and
    //     publishes no crosswalk to them. That mapping is AVA's and now says so.
    // The 230 Control Objectives figure IS CRI's and is verified (stated three times on
    // the framework page and once in the launch release). Note it is NOT the 274 this
    // product scores against; see CRI_FS_AI_RMF_CONTROL_DECOMPOSITION_IS_AVA.
    id: 'cri-fs-ai-rmf',
    name: 'CRI Financial Services AI RMF',
    shortCode: 'CRI',
    region: 'Global (FSI Focus)',
    regulator: CRI_FS_AI_RMF_ISSUER,
    effectiveDate: CRI_FS_AI_RMF_VERIFIED_PUBLISHED,
    dateLabel: CRI_FS_AI_RMF_DATE_LABEL,
    noDateNote: CRI_FS_AI_RMF_NO_EFFECTIVE_DATE,
    color: '#0ea5e9',
    icon: 'building-office',
    overview: 'The CRI Financial Services AI Risk Management Framework (FS AI RMF) was launched 12 February 2026 by the Cyber Risk Institute, a not-for-profit standards development organization, in coordination with the Financial Services Sector Coordinating Council (FSSCC) and with input from more than 100 financial institutions globally. CRI publishes 230 Control Objectives for financial services AI adoption and states the framework is structurally aligned with the NIST AI RMF. It is voluntary industry guidance and carries no effective or compliance date. The 274 controls AVA scores against are AVA\'s decomposition, not CRI\'s 230.',
    scope: `Financial services institutions globally adopting AI systems. ${CRI_FS_AI_RMF_APPLIES_TO} ${CRI_FS_AI_RMF_HARMONISATION_IS_AVA}`,
    keyPrinciples: [
      'Built on NIST AI RMF\'s four functions: GOVERN, MAP, MEASURE, MANAGE',
      'Tailored specifically for financial services sector risk appetite and regulatory requirements',
      'Adoption stage-based implementation (Initial, Minimal, Evolving, Embedded)',
      'Aligned to AI Trustworthy Principles: Validity, Safety, Security, Accountability, Transparency, Explainability, Privacy, Fairness',
      'Provides actionable implementation guidelines with example controls and evidence',
      'Harmonizes multiple regulatory frameworks into unified control objectives',
    ],
    tiering: [
      { tier: 'Initial', description: 'Beginning AI adoption journey', requirements: 'Focus on foundational governance, inventory, and basic risk awareness' },
      { tier: 'Minimal', description: 'Basic AI risk management in place', requirements: 'Core policies, defined roles, initial monitoring capabilities' },
      { tier: 'Evolving', description: 'Maturing AI risk practices', requirements: 'Comprehensive measurement, stakeholder engagement, continuous improvement' },
      { tier: 'Embedded', description: 'Fully integrated AI risk management', requirements: 'Enterprise-wide integration, advanced monitoring, proactive risk response' },
    ],
    controls: [
      { id: 'GOVERN', name: 'Establishing Key Policies & Processes', description: 'Legal compliance, trustworthy AI policies, risk management processes, AI inventory, decommissioning', requirement: 'mandatory' },
      { id: 'GOVERN-2', name: 'Defining Roles and Responsibilities', description: 'Training, executive accountability, human-AI configurations', requirement: 'mandatory' },
      { id: 'GOVERN-3', name: 'Building AI Risk Management Workforce', description: 'Diverse perspectives, skill development, organizational capability', requirement: 'mandatory' },
      { id: 'GOVERN-4', name: 'Bolstering Risk-Aware Culture', description: 'Cultural embedding, impact documentation, organizational awareness', requirement: 'mandatory' },
      { id: 'MAP', name: 'Understanding Operating Context', description: 'Mission/goals, real-world value, risk tolerances, user requirements', requirement: 'mandatory' },
      { id: 'MAP-2', name: 'Understanding AI System', description: 'Task methodology, utility assessment, scientific methodologies, oversight needs', requirement: 'mandatory' },
      { id: 'MAP-3', name: 'Understanding Costs and Benefits', description: 'Benefit analysis, scope documentation, operator proficiency, human oversight', requirement: 'mandatory' },
      { id: 'MAP-4', name: 'Understanding AI System Components', description: 'Component risks, control establishment, third-party assessment', requirement: 'mandatory' },
      { id: 'MEASURE', name: 'Methods and Metrics', description: 'Measurement selection, continuous improvement, external assessment', requirement: 'mandatory' },
      { id: 'MEASURE-2', name: 'Evaluating AI Systems', description: 'Validity, safety, security, accountability, transparency, explainability, privacy, fairness', requirement: 'mandatory' },
      { id: 'MEASURE-3', name: 'Tracking AI Risks', description: 'Known and emergent risks, qualitative tracking, feedback mechanisms', requirement: 'mandatory' },
      { id: 'MANAGE', name: 'Prioritizing and Responding to Risks', description: 'Deployment decisions, risk prioritization, high-priority response, residual risk', requirement: 'mandatory' },
      { id: 'MANAGE-2', name: 'Maximizing Benefits', description: 'Resource allocation, sustained value, emergent risk response', requirement: 'mandatory' },
    ],
    documentationUrl: CRI_FS_AI_RMF_SOURCE_URL,
    // 2026-10-23, FIRST PASS: removed `{ date: '2026-12-01', event: 'Planned alignment
    // update for SR 26-2 effective date' }`. It asserted an SR 26-2 effective date, and
    // there is none published — the letter carries only its 17 April 2026 issuance
    // (sr2602.htm, full record in ./sr26Provenance.ts), which is exactly what the comment
    // on the `sr-26-2` entry above already says. The claim survived that fix because it
    // was carried on the CRI FS AI RMF timeline, 250 lines away from the letter it
    // misstates. Deleted rather than re-dated: no source attests a CRI alignment date.
    //
    // 2026-10-23, SECOND PASS: the remaining FOUR were checked against CRI and all four
    // are unsourced. That first pass removed the one entry that misstated ANOTHER
    // instrument while leaving every date about CRI's own itself unverified.
    //   - '2025-09-01' "development initiated with FSSCC" — in no CRI publication.
    //   - '2026-01-15' "Public comment period opened"     — in no CRI publication.
    //   - '2026-02-01' "Version 1.0 released …"           — the launch is 12 February, not
    //     the 1st. The 230 Control Objectives on it ARE right; the date was not.
    //   - '2026-06-01' "Control Objective Reference Guide published" — the DATE is
    //     unsourced; CRI publishes no date for it. (This comment also used to call the
    //     document itself phantom. It is not: the Reference Guide downloads from CRI's own
    //     upload path alongside the Risk and Control Matrix and the Guidebook, all v1.0.
    //     Corrected 2026-10-24 — see ./criFsAiRmfProvenance.ts.)
    // What remains is the one milestone CRI attests. A four-entry timeline where every
    // entry was invented read as more researched than a one-entry timeline that is true.
    keyDates: [...CRI_FS_AI_RMF_KEY_DATES],
    evidenceCategories: [
      {
        category: 'Governance Documentation',
        examples: [
          'AI Trustworthy Principles document with definitions and guiding philosophies',
          'AI regulatory risk register with assessments and assigned owners',
          'Board charter and membership roster with roles and responsibilities',
          'Policy documents with version history and approval signatures',
          'Charter or terms of reference for regulatory monitoring team',
          'Training completion records and assessment scores by role from LMS',
        ],
      },
      {
        category: 'Inventory & Classification',
        examples: [
          'AI system registry showing classification against policy and compliance status',
          'Model inventory with materiality classification and risk ratings',
          'Data classification inventory with sensitivity labels and retention periods',
          'Cross-reference matrix linking glossary terms to policies and system dossiers',
          'Completed compliance dossier files for sampled AI systems',
        ],
      },
      {
        category: 'Monitoring & Assessment',
        examples: [
          'Audit logs demonstrating enforcement of controls and policy compliance',
          'Performance monitoring dashboards and SLA tracking reports',
          'Drift detection alerts and model performance degradation reports',
          'Completed RIA/PIA assessment documents with risk ratings and mitigations',
          'Action item tracker linking decisions to owners, deadlines, and status',
        ],
      },
      {
        category: 'Change Management',
        examples: [
          'Change logs showing updates tied to regulatory or standards changes',
          'Change request forms with mandatory review fields and timestamps',
          'Approval records showing required mitigations accepted prior to deployment',
          'Version control logs for model artifacts and documentation',
          'Communication records announcing policy revisions to stakeholders',
        ],
      },
      {
        category: 'Third-Party & Vendor',
        examples: [
          'AI vendor assessment templates covering performance, bias, security, governance',
          'Contract obligation register with AI-specific obligations and due dates',
          'Third-party model risk assessment reports and due diligence documentation',
          'Repository of AI-related contract clauses and associated metadata',
          'Vendor audit reports and compliance attestations',
        ],
      },
      {
        category: 'Stakeholder & Communication',
        examples: [
          'Stakeholder engagement logs and feedback session minutes',
          'Communications plan artifacts and distribution records',
          'User survey results and action plans addressing concerns',
          'Escalation records showing issues forwarded to senior leadership',
          'Training and awareness campaign artifacts (FAQs, quick-reference guides)',
        ],
      },
    ],
  },
];

function FwIcon({ icon, className }: { icon: IconName; className?: string }) {
  return <Icon name={icon} className={className ?? 'w-5 h-5'} />;
}

export default function MRMFrameworkExplorer({ isOpen, onClose }: Props) {
  const [selectedFramework, setSelectedFramework] = useState<string>(FRAMEWORKS[0].id);
  const [activeSection, setActiveSection] = useState<'overview' | 'controls' | 'timeline' | 'evidence'>('overview');

  const framework = FRAMEWORKS.find(f => f.id === selectedFramework)!;
  const hasEvidence = framework.evidenceCategories && framework.evidenceCategories.length > 0;

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
      <div className="bg-white rounded-2xl shadow-2xl w-[95vw] max-w-6xl h-[85vh] overflow-hidden flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between bg-gradient-to-r from-slate-50 to-slate-100">
          <div>
            <h2 className="text-xl font-semibold text-slate-900">MRM Framework Explorer</h2>
            {/* An eight-word subtitle is a label, not body copy — `div`, per the house
                convention `models/ModelRuntimeView.tsx` holds at zero paragraphs. */}
            <div className="text-sm text-slate-500">Deep dive into Model Risk Management regulatory frameworks</div>
          </div>
          <button onClick={onClose} className="p-2 hover:bg-slate-200 rounded-lg transition-colors" aria-label="Close">
            <svg className="w-5 h-5 text-slate-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 flex overflow-hidden">
          {/* Framework Selector Sidebar */}
          <div className="w-64 border-r border-slate-200 bg-slate-50 p-4 overflow-y-auto">
            <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Frameworks</div>
            <div className="space-y-2">
              {FRAMEWORKS.map(fw => (
                <button
                  key={fw.id}
                  onClick={() => setSelectedFramework(fw.id)}
                  className={`w-full text-left p-3 rounded-xl transition-all ${
                    selectedFramework === fw.id
                      ? 'bg-white shadow-md border-2'
                      : 'bg-white/50 border border-transparent hover:bg-white hover:shadow-sm'
                  }`}
                  style={{
                    borderColor: selectedFramework === fw.id ? fw.color : undefined,
                  }}
                >
                  <div className="flex items-center gap-2">
                    <FwIcon icon={fw.icon} className="w-5 h-5" />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-semibold text-slate-900 truncate">{fw.shortCode}</div>
                      <div className="text-[10px] text-slate-500 truncate">{fw.region}</div>
                    </div>
                    <div
                      className="w-2 h-2 rounded-full"
                      style={{ backgroundColor: fw.color }}
                    />
                  </div>
                </button>
              ))}
            </div>

            {/* Quick Links */}
            <div className="mt-6 pt-4 border-t border-slate-200">
              <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Quick Links</div>
              <div className="space-y-1">
                <a
                  href={framework.documentationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 px-3 py-2 text-xs text-slate-600 hover:text-slate-900 hover:bg-white rounded-lg transition-colors"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                  </svg>
                  Official Documentation
                </a>
              </div>
            </div>
          </div>

          {/* Main Content */}
          <div className="flex-1 overflow-y-auto">
            {/* Framework Header */}
            <div
              className="px-6 py-5 border-b"
              style={{ backgroundColor: `${framework.color}10`, borderColor: `${framework.color}30` }}
            >
              <div className="flex items-start justify-between">
                <div className="flex items-start gap-4">
                  <div
                    className="w-14 h-14 rounded-xl flex items-center justify-center text-2xl"
                    style={{ backgroundColor: `${framework.color}20` }}
                  >
                    <FwIcon icon={framework.icon} className="w-7 h-7" />
                  </div>
                  <div>
                    <h3 className="text-xl font-bold text-slate-900">{framework.name}</h3>
                    <div className="flex items-center gap-3 mt-1">
                      <span className="text-sm text-slate-600">{framework.regulator}</span>
                      <span className="text-slate-300">•</span>
                      <span className="text-sm text-slate-600">{framework.region}</span>
                      {/*
                        Explicit `!== undefined` rather than a truthiness test, and the
                        separator bullet is INSIDE the guard so a dateless entry does not
                        render a dangling "•". The old code read `Effective: {date}` with
                        the word hardcoded, which is how two publication dates came to be
                        rendered as compliance deadlines: the label was not a property of
                        the instrument, so no entry could correct it.
                      */}
                      {framework.effectiveDate !== undefined && (
                        <>
                          <span className="text-slate-300">•</span>
                          <span className="text-sm font-medium" style={{ color: framework.color }}>
                            {framework.dateLabel ?? 'Effective'}: {framework.effectiveDate}
                          </span>
                        </>
                      )}
                    </div>
                    {/*
                      Why there is no compliance date, for the two entries that are not
                      regulations — and, for the EU AI Act, why one date cannot answer the
                      question at all. Still ON THE PAGE rather than moved to a `title=`,
                      because the original reason holds: a reader who expects a deadline and
                      finds nothing fills the gap with an assumption, which is what put
                      '2023-01-01' and '2026-02-01' on this card in the first place.
                      Collapsed, though — `EU_AI_ACT_PROVENANCE_NOTE` alone is ~290 words of
                      staged-application scheme, which is reference material and not a
                      finding. The summary names the label it qualifies and asks the question
                      the note answers, so a shut block still says a caveat exists and what
                      it is about. The guard stays on `noDateNote` and NOT on
                      `effectiveDate`: a dateless entry that carries a note must still render
                      it.
                    */}
                    {framework.noDateNote !== undefined && (
                      <details className="mt-2 max-w-3xl">
                        <summary className="text-xs text-slate-500 cursor-pointer select-none">
                          What "{framework.dateLabel ?? 'Effective'}" is on this instrument, and
                          what actually binds
                          <span className="text-slate-400"> · click to expand</span>
                        </summary>
                        <div className="text-xs text-slate-500 mt-1 leading-relaxed">
                          {framework.noDateNote}
                        </div>
                      </details>
                    )}
                  </div>
                </div>
                <a
                  href={framework.documentationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors"
                  style={{
                    backgroundColor: framework.color,
                    color: 'white',
                  }}
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                  View Full Documentation
                </a>
              </div>
            </div>

            {/* Section Tabs */}
            <div className="px-6 py-3 border-b border-slate-100 bg-slate-50/50 flex gap-2">
              {[
                { id: 'overview', label: 'Overview & Principles', icon: 'clipboard-list' as IconName },
                { id: 'controls', label: 'Controls & Requirements', icon: 'shield-check' as IconName },
                ...(hasEvidence ? [{ id: 'evidence', label: 'Evidence Criteria', icon: 'document-text' as IconName }] : []),
                { id: 'timeline', label: 'Timeline & Dates', icon: 'calendar' as IconName },
              ].map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setActiveSection(tab.id as typeof activeSection)}
                  className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
                    activeSection === tab.id
                      ? 'bg-white shadow-sm text-slate-900 border border-slate-200'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  <Icon name={tab.icon} className="w-4 h-4" />
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Content Sections */}
            <div className="p-6">
              {/* Overview Section */}
              {activeSection === 'overview' && (
                <div className="space-y-6">
                  {/* Overview */}
                  <div className="bg-white rounded-xl border border-slate-200 p-5">
                    <h4 className="text-sm font-semibold text-slate-900 mb-3">Overview</h4>
                    {/* The subject of the tab the reader selected, so it stays visible and
                        byte-for-byte unchanged — a `div`, which is what every other text
                        node in these cards already was. */}
                    <div className="text-sm text-slate-600 leading-relaxed">{framework.overview}</div>
                  </div>

                  {/* Scope */}
                  <div className="bg-white rounded-xl border border-slate-200 p-5">
                    <h4 className="text-sm font-semibold text-slate-900 mb-3">Scope & Applicability</h4>
                    {/* Carries the "this mapping is AVA's, not the issuer's" attributions —
                        a disclosure that must not move to a hover. `div`, unchanged. */}
                    <div className="text-sm text-slate-600 leading-relaxed">{framework.scope}</div>
                  </div>

                  {/* Key Principles */}
                  <div className="bg-white rounded-xl border border-slate-200 p-5">
                    <h4 className="text-sm font-semibold text-slate-900 mb-3">Key Principles</h4>
                    <div className="space-y-2">
                      {framework.keyPrinciples.map((principle, i) => (
                        <div key={i} className="flex items-start gap-3">
                          <div
                            className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold text-white flex-shrink-0"
                            style={{ backgroundColor: framework.color }}
                          >
                            {i + 1}
                          </div>
                          {/* A numbered list item, one line each — never a paragraph. */}
                          <div className="text-sm text-slate-600 pt-0.5">{principle}</div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Risk Tiering */}
                  <div className="bg-white rounded-xl border border-slate-200 p-5">
                    <h4 className="text-sm font-semibold text-slate-900 mb-3">Risk Tiering</h4>
                    <div className="space-y-3">
                      {framework.tiering.map((tier, i) => (
                        <div
                          key={i}
                          className="p-4 rounded-lg border"
                          style={{
                            backgroundColor: `${framework.color}05`,
                            borderColor: `${framework.color}20`,
                          }}
                        >
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-sm font-semibold text-slate-900">{tier.tier}</span>
                          </div>
                          {/* One line, and its sibling `Requirements` below was already a
                              `div` — the tag was the inconsistency, not the text. The tier
                              names and cadences here are AVA's where the comment on the
                              OSFI entry says so, which is why this stays on screen. */}
                          <div className="text-xs text-slate-600 mb-2">{tier.description}</div>
                          <div className="text-xs text-slate-500">
                            <span className="font-medium">Requirements:</span> {tier.requirements}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Controls Section */}
              {activeSection === 'controls' && (
                <div className="space-y-4">
                  <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-sm text-blue-800">
                    This framework defines {framework.controls.length} key controls. Controls marked as "mandatory" are required for compliance.
                  </div>

                  <div className="grid gap-3">
                    {framework.controls.map(control => (
                      <div
                        key={control.id}
                        className="bg-white rounded-xl border border-slate-200 p-4 hover:shadow-sm transition-shadow"
                      >
                        <div className="flex items-start justify-between">
                          <div className="flex items-start gap-3">
                            <div
                              className="w-10 h-10 rounded-lg flex items-center justify-center text-xs font-bold text-white flex-shrink-0"
                              style={{ backgroundColor: framework.color }}
                            >
                              {control.id}
                            </div>
                            <div>
                              <h5 className="text-sm font-semibold text-slate-900">{control.name}</h5>
                              {/* NOT moved to a `title=` on the name, deliberately. These
                                  strings carry the per-control attributions — "(AVA control;
                                  E-23 §B.2)" and the like — and a regulatory provenance
                                  disclosure you have to hover to find is one nobody reads. */}
                              <div className="text-xs text-slate-600 mt-1">{control.description}</div>
                            </div>
                          </div>
                          <span
                            className={`text-[10px] font-semibold px-2 py-1 rounded ${
                              control.requirement === 'mandatory'
                                ? 'bg-rose-100 text-rose-700'
                                : control.requirement === 'recommended'
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {control.requirement}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Evidence Section */}
              {activeSection === 'evidence' && hasEvidence && (
                <div className="space-y-6">
                  <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 text-sm text-emerald-800">
                    <div className="flex items-start gap-3">
                      <Icon name="document-text" className="w-5 h-5 flex-shrink-0" />
                      <div className="min-w-0">
                        {/*
                          Was: "The CRI Control Objective Reference Guide provides detailed
                          examples of effective evidence for each control." The ATTRIBUTION was
                          the defect — these six categories are AVA's and are not drawn verbatim
                          from any CRI document — so it is corrected rather than softened.

                          CORRECTED AGAIN 2026-10-24: the replacement text asserted that CRI
                          "does not publish" that document, on the then-current reading of CRI's
                          resource list. That was wrong, and it is the more dangerous kind of
                          wrong: a confident denial of a real publication. The Guide downloads
                          from CRI's own upload path alongside the Risk and Control Matrix and
                          the Guidebook — see ./criFsAiRmfProvenance.ts, which previously pinned
                          the title as phantom and no longer does. The sentence now says only
                          what is true and load-bearing: the evidence examples are AVA's.

                          COLLAPSED 2026-11-09, and the split is the point. The load-bearing
                          half of the disclosure is WHOSE the examples are, and that half is the
                          `<summary>` — so it is on screen whether the block is open or shut,
                          exactly as it was before. Only the elaboration (what CRI publishes
                          instead, and the instruction to tailor) is behind the click. Same
                          idiom as `dossier/ModelDossier`'s per-card Method summaries.
                        */}
                        <details>
                          <summary className="cursor-pointer select-none">
                            <strong>Evidence Criteria — AVA's, informed by the CRI FS AI RMF</strong>
                            <span className="text-emerald-700 font-normal">
                              {' '}· what CRI publishes instead, and how to treat these · click to expand
                            </span>
                          </summary>
                          <div className="mt-1 text-emerald-700">
                            The evidence examples below are AVA's, written against the FS AI RMF's control
                            objectives. They are not drawn verbatim from any CRI publication, and CRI does
                            publish its own control objective descriptions and implementation guidelines in
                            the Risk and Control Matrix, Guidebook and Control Objective Reference Guide
                            (all v1.0). Treat these as illustrative — organizations should tailor evidence
                            to their own context and regulatory environment, and read CRI's own guidance
                            alongside them.
                          </div>
                        </details>
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    {framework.evidenceCategories?.map((cat, i) => (
                      <div
                        key={i}
                        className="bg-white rounded-xl border border-slate-200 p-4 hover:shadow-sm transition-shadow"
                      >
                        <div className="flex items-center gap-2 mb-3">
                          <div
                            className="w-8 h-8 rounded-lg flex items-center justify-center text-sm"
                            style={{ backgroundColor: `${framework.color}15` }}
                          >
                            {[
                              <Icon key="0" name="clipboard-list" className="w-4 h-4" />,
                              <Icon key="1" name="folder" className="w-4 h-4" />,
                              <Icon key="2" name="chart-bar" className="w-4 h-4" />,
                              <Icon key="3" name="arrow-path" className="w-4 h-4" />,
                              <Icon key="4" name="hand-raised" className="w-4 h-4" />,
                              <Icon key="5" name="chat-bubble" className="w-4 h-4" />,
                            ][i] ?? <Icon name="clipboard-list" className="w-4 h-4" />}
                          </div>
                          <h5 className="text-sm font-semibold text-slate-900">{cat.category}</h5>
                        </div>
                        <ul className="space-y-2">
                          {cat.examples.map((ex, j) => (
                            <li key={j} className="flex items-start gap-2 text-xs text-slate-600">
                              <Icon name="check" className="w-3 h-3 text-emerald-500 mt-0.5 flex-shrink-0" />
                              <span>{ex}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>

                  <div className="bg-slate-50 rounded-xl border border-slate-200 p-4">
                    <h5 className="text-sm font-semibold text-slate-900 mb-2">Evidence Best Practices</h5>
                    <div className="grid grid-cols-3 gap-4 text-xs text-slate-600">
                      <div className="flex items-start gap-2">
                        <span className="text-blue-500">1.</span>
                        <span><strong>Timestamp everything</strong> — Dated acknowledgements, version histories, and audit logs provide clear timelines</span>
                      </div>
                      <div className="flex items-start gap-2">
                        <span className="text-blue-500">2.</span>
                        <span><strong>Link to owners</strong> — Every piece of evidence should have assigned responsibilities and accountability</span>
                      </div>
                      <div className="flex items-start gap-2">
                        <span className="text-blue-500">3.</span>
                        <span><strong>Show the workflow</strong> — Approval chains, escalation paths, and change logs demonstrate process adherence</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Timeline Section */}
              {activeSection === 'timeline' && (
                <div className="space-y-4">
                  <div className="bg-white rounded-xl border border-slate-200 p-5">
                    <h4 className="text-sm font-semibold text-slate-900 mb-4">Key Dates & Milestones</h4>
                    <div className="relative">
                      <div
                        className="absolute left-4 top-0 bottom-0 w-0.5"
                        style={{ backgroundColor: `${framework.color}30` }}
                      />
                      <div className="space-y-4">
                        {framework.keyDates.map((item, i) => {
                          const isPast = new Date(item.date) < new Date();
                          return (
                            <div key={i} className="flex items-start gap-4 relative">
                              <div
                                className={`w-8 h-8 rounded-full flex items-center justify-center z-10 ${
                                  isPast ? '' : 'ring-4 ring-white'
                                }`}
                                style={{
                                  backgroundColor: isPast ? `${framework.color}40` : framework.color,
                                }}
                              >
                                {isPast ? (
                                  <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                                  </svg>
                                ) : (
                                  <div className="w-2 h-2 rounded-full bg-white" />
                                )}
                              </div>
                              <div className={`flex-1 pb-4 ${isPast ? 'opacity-60' : ''}`}>
                                <div className="text-xs font-semibold text-slate-500">{item.date}</div>
                                <div className="text-sm text-slate-900 mt-0.5">{item.event}</div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
