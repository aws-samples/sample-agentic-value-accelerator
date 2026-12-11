/**
 * osfiE23Provenance — what is actually known about OSFI Guideline E-23, and what is not.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * The product disagreed with itself about when E-23 takes effect. `OsfiE23View.tsx` said
 * "Final September 2024, effective January 1, 2025"; `MRMFrameworkExplorer.tsx` said
 * `effectiveDate: '2027-05-01'`; `governanceAssessmentFramework.ts` said `'2024-09-01'`.
 * Three incompatible date sets, four different titles, and four different control counts
 * for one Canadian guideline — and nothing on any surface told a reader the date was in
 * question. A reader planning a compliance programme off the hero card would have been
 * told they were already two years past the deadline when in fact it had not yet arrived.
 *
 * This is the same failure the SR 26-2 fact-check found (see `./sr26Provenance.ts`), so it
 * gets the same remedy: the verified facts live HERE, once, and every surface imports them
 * rather than restating them. There is exactly one place to correct if the reading is wrong.
 *
 * WHAT WAS CHECKED
 * ----------------
 * Fetched 2026-10-23, from OSFI directly (the guidance-library slug was discovered via
 * OSFI's own sitemap; the URL the product linked to returns HTTP 404):
 *   https://www.osfi-bsif.gc.ca/en/guidance/guidance-library/guideline-e-23-model-risk-management-2027
 *   https://www.osfi-bsif.gc.ca/en/guidance/guidance-library/guideline-e-23-model-risk-management-2027-letter
 *   https://www.osfi-bsif.gc.ca/en/news/backgrounder-guideline-e-23-model-risk-management
 *   https://www.osfi-bsif.gc.ca/en/guidance/guidance-library/enterprise-wide-model-risk-management-deposit-taking-institutions-guideline-2017
 *
 * CONFIRMED by OSFI:
 *   - The guideline exists and is titled "Guideline E-23 – Model Risk Management (2027)".
 *     OSFI designates it by its EFFECTIVE year, 2027 — not its publication year.
 *   - Published 11 September 2025 (guideline page, covering letter and backgrounder all
 *     carry that date).
 *   - Takes effect 1 May 2027. The covering letter: it "will take effect for all Federally
 *     Regulated Financial Institutions (FRFIs) on May 1, 2027." The guideline page carries
 *     the same value in its own "Effective date" metadata field.
 *   - So there really ARE two dates, and that is how the product came to hold two numbers —
 *     but neither of the two it held was either of the real ones. See REFUTED below.
 *   - The gap between them is a deliberate transition period, not an accident. The
 *     backgrounder: E-23 "will come into effect in May 2027, following an 18-month
 *     transition period". The letter records that OSFI moved the date out in response to
 *     consultation feedback that twelve months was too short.
 *   - It replaces the 2017 Guideline E-23, "Enterprise-Wide Model Risk Management for
 *     Deposit-Taking Institutions" (issued 30 September 2017). That is where the product's
 *     "Enterprise-wide" title came from: it is the OLD guideline's name. The current title
 *     drops it, because the scope is no longer deposit-taking institutions only.
 *   - Scope widened to "all models at all FRFIs" (letter), and the guideline's own A.2/A.3
 *     reach "all federally regulated financial institutions, including foreign bank
 *     branches and foreign insurance company branches". OSFI's sector list is Banks,
 *     Foreign Bank Branches, Life Insurance and Fraternal Companies, Property and Casualty
 *     Companies, and Trust and Loan Companies.
 *   - AI/ML is IN SCOPE as the regulator's own stated scope, not as AVA's reading. This is
 *     the opposite of the SR 26-2 finding and must not be hedged by analogy to it. See
 *     `OSFI_E23_AI_SCOPE_IS_THE_REGULATORS` below for the verbatim model definition.
 *
 * REFUTED by OSFI:
 *   - "Final September 2024". Nothing was published in September 2024. The draft went out
 *     for consultation on 20 November 2023 with comments open until 22 March 2024; the
 *     final guideline landed 11 September 2025. September 2024 falls between the two and
 *     matches no OSFI publication.
 *   - "Effective January 1, 2025" / "Effective Jan 2025" / `'2024-09-01'`. None of these
 *     appears in any OSFI publication. Removed rather than caveated: an invented date
 *     carrying a hedge still anchors a reader's planning, and these three all pointed a
 *     reader at a deadline that had supposedly already passed when the real one is 2027.
 *   - Pension plans are NOT in scope. The backgrounder is explicit: "Notably, pension
 *     plans are excluded from the scope of this Guideline due to their distinct
 *     supervisory framework." The letter records that application to Federally Regulated
 *     Pension Plans was reconsidered. `OsfiE23View` listed "Pension Plans" as a covered
 *     institution type and described OSFI's E-23 remit as including them.
 *   - "Section 2" through "Section 6" do not exist in this guideline. Its real structure is
 *     lettered — see `OSFI_E23_REAL_STRUCTURE`. The product's section labels are the 2017
 *     guideline's shape carried forward onto the 2027 text.
 *
 * STILL UNVERIFIED:
 *   - The numeric clause citations on the assessment questions ("3.1", "4.2", "4.3", "5.4",
 *     "3.3", "6") and in `OutcomeMonitoring` ("Section 4.3", "Section 4.4"). The guideline
 *     numbers its subsections A.1-A.5, B.1-B.3, C.1-C.3 and D.1-D.2, so a bare "4.3" maps
 *     to no heading in it. These are flagged, not silently renumbered, because guessing
 *     which lettered subsection was meant would invent a citation rather than remove one.
 *   - Every quantitative threshold the product attributes to E-23 (for example the 2%/4%
 *     override rate and 3%/5% drift bands in `OutcomeMonitoring`). E-23 is principles-based
 *     and sets no numeric thresholds; those numbers are AVA's.
 *
 * HOW TO USE IT
 * -------------
 * Import the constants. Render `OSFI_E23_PROVENANCE_NOTE` wherever the product makes a
 * factual claim about the instrument, and `OSFI_E23_CONTROL_DECOMPOSITION_IS_AVA` wherever
 * it renders the 26-control breakdown as though the guideline enumerated it. Like the
 * SR 26-2 note these are plain statements, not severities: the guideline is real, in force
 * on a known date, and genuinely does cover AI/ML, so an alarming banner would now be as
 * misleading as the wrong dates were.
 */

/**
 * OSFI's own title, verbatim, including the year designation.
 *
 * Note the year is 2027 (the effective year), not 2025 (the publication year). The catalog
 * previously called this "OSFI E-23 — Model Risk Management (2025)", which reads as a 2025
 * instrument.
 */
export const OSFI_E23_VERIFIED_TITLE = 'Guideline E-23 – Model Risk Management (2027)';

/** Short form for a cramped surface. The 2017 guideline's "Enterprise-Wide" is NOT part of it. */
export const OSFI_E23_VERIFIED_SHORT_TITLE = 'OSFI E-23 — Model Risk Management';

/** Publication date, carried by the guideline page, the covering letter and the backgrounder. */
export const OSFI_E23_VERIFIED_PUBLISHED = '2025-09-11';

/**
 * Effective date. The one date a reader plans against.
 *
 * `MRMFrameworkExplorer` already held this value and was right; `OsfiE23View` and
 * `governanceAssessmentFramework` were wrong.
 */
export const OSFI_E23_VERIFIED_EFFECTIVE = '2027-05-01';

/** The issuing body, in full. It is a prudential regulator, not a "banking regulator". */
export const OSFI_E23_ISSUER =
  'Office of the Superintendent of Financial Institutions (OSFI), Canada';

/** The real guideline page. The URL the product linked to returns HTTP 404. */
export const OSFI_E23_SOURCE_URL =
  'https://www.osfi-bsif.gc.ca/en/guidance/guidance-library/guideline-e-23-model-risk-management-2027';

/** The covering letter, which is where the effective date is stated in prose. */
export const OSFI_E23_LETTER_URL =
  'https://www.osfi-bsif.gc.ca/en/guidance/guidance-library/guideline-e-23-model-risk-management-2027-letter';

/** The instrument replaced, in OSFI's own terms. */
export const OSFI_E23_SUPERSEDES =
  'The 2017 Guideline E-23, "Enterprise-Wide Model Risk Management for Deposit-Taking Institutions" (issued 30 September 2017).';

/**
 * Who it binds. Pension plans are excluded, which the product previously got wrong.
 */
export const OSFI_E23_APPLIES_TO =
  'All federally regulated financial institutions (FRFIs), including foreign bank branches and foreign insurance company branches. OSFI lists the sectors as banks, foreign bank branches, life insurance and fraternal companies, property and casualty companies, and trust and loan companies.';

/** Stated separately because the product asserted the opposite on a rendered surface. */
export const OSFI_E23_PENSION_PLANS_EXCLUDED =
  'Pension plans are excluded from E-23. OSFI: "Notably, pension plans are excluded from the scope of this Guideline due to their distinct supervisory framework."';

/**
 * The AI/ML scope, which is the REGULATOR'S and may be stated as fact.
 *
 * This is the mirror image of `SR26_AI_SCOPE_IS_INFERENCE` and the distinction is the whole
 * point of having both modules: applying SR 26-2 to AI is AVA's reading of a letter that
 * never mentions AI, whereas E-23 writes AI/ML into its definition of "model". Do not
 * copy the SR 26-2 disclaimer onto an E-23 surface.
 */
export const OSFI_E23_AI_SCOPE_IS_THE_REGULATORS =
  'E-23 covers AI/ML as a matter of its own stated scope, not as AVA’s reading. Its definition of a model is "An application of theoretical, empirical, judgmental assumptions or statistical techniques, including AI/ML methods, which processes input data to generate results", and it carries AI/ML provisions on explainability, model drift, autonomous decision making, autonomous re-parametrization and third-party models. A footnote adopts the OECD definition of an AI system.';

/**
 * What E-23 says about autonomy, and where AVA's agent framing starts.
 *
 * E-23 does not use the word "agent". It does address autonomy, so the agent framing is a
 * far shorter step here than it is for SR 26-2 — but it is still AVA's step.
 */
export const OSFI_E23_AGENT_FRAMING_IS_AVA =
  'E-23 addresses autonomy directly — it names "autonomous decision making" and "autonomous re-parametrization" as AI/ML challenges to manage, and observes that models with "dynamic self-learning and autonomous decision-making may become prevalent". It does not use the term "agent", so mapping its model lifecycle onto AVA’s autonomous-agent fleet is AVA’s framing of the guideline, not a term the guideline uses.';

/**
 * The guideline's real headings, in order, as published.
 *
 * Kept as data so a surface can show the reader what the document actually looks like
 * instead of the "Section 2-6" shape the product invented for it.
 */
export const OSFI_E23_REAL_STRUCTURE = [
  'A. Overview (A.1 Purpose, A.2 Scope, A.3 Application, A.4 Key Terms, A.5 Outcomes and expectations)',
  'B. Enterprise-wide model risk management (B.1 Organizational enablement, B.2 Model risk management framework, B.3 Use of models)',
  'C. Risk-based approach to model risk management (C.1 Model identification, C.2 Model risk rating, C.3 Risk management intensity)',
  'D. Model lifecycle management (D.1 Policies, procedures, and controls; D.2 Components of the model lifecycle)',
  'Appendix 1: Information tracking for models',
] as const;

/**
 * The lifecycle components E-23 actually names, in its own order, under D.2.
 *
 * The product renders a six-phase lifecycle (Design, Review, Approval, Deploy, Monitor,
 * Retire) which drops "Model rationale", "Model data" and "Model development".
 */
export const OSFI_E23_LIFECYCLE_COMPONENTS = [
  'Model design',
  'Model rationale',
  'Model data',
  'Model development',
  'Model review',
  'Model approval',
  'Model deployment',
  'Model monitoring',
  'Model decommission',
] as const;

/**
 * The claim a surface must NOT make without saying whose claim it is.
 *
 * E-23 is principles-based: it enumerates outcomes and expectations, not a numbered control
 * set. The 26 controls AVA scores against are AVA's decomposition of it, and the count has
 * been stated as 26, 15, 8 and "6 sections" in different places.
 */
export const OSFI_E23_CONTROL_DECOMPOSITION_IS_AVA =
  'E-23 is principles-based and does not enumerate a numbered control set. The controls scored here are AVA’s decomposition of the guideline’s outcomes, and their section labels are AVA’s grouping — the guideline’s own headings are lettered A to D plus "Appendix 1: Information tracking for models", with no "Section 2" through "Section 6".';

/**
 * The one-line statement of fact, for a surface with room for a sentence.
 *
 * Asserts only what OSFI publishes, and does not hedge the AI/ML scope, which is real.
 */
export const OSFI_E23_PROVENANCE_NOTE =
  'OSFI Guideline E-23, "Model Risk Management (2027)", was published 11 September 2025 by the Office of the Superintendent of Financial Institutions and takes effect for all federally regulated financial institutions on 1 May 2027, after an 18-month transition period — all verified against OSFI. It replaces the 2017 E-23, "Enterprise-Wide Model Risk Management for Deposit-Taking Institutions". Pension plans are excluded. AI/ML models are in scope by the guideline’s own definition of "model"; the control decomposition shown here is AVA’s, not the guideline’s.';

/**
 * Dates the product asserted that OSFI does not publish. Pinned here so the propagation
 * test can assert them absent by substring: each was one string on one line, nothing
 * regenerates them, and a re-added one is invisible on screen.
 */
export const OSFI_E23_REFUTED_DATES = [
  'September 2024',
  'January 1, 2025',
  'Jan 2025',
  '2024-09-01',
  '2025-01-01',
] as const;

/** The real consultation milestones, for a surface that renders a timeline. */
export const OSFI_E23_KEY_DATES = [
  { date: '2017-09-30', event: 'Prior E-23 issued (Enterprise-Wide MRM for Deposit-Taking Institutions)' },
  { date: '2023-11-20', event: 'Draft E-23 released for public consultation' },
  { date: '2024-03-22', event: 'Consultation closed' },
  { date: OSFI_E23_VERIFIED_PUBLISHED, event: 'Final E-23 published, scope widened to all models at all FRFIs' },
  { date: OSFI_E23_VERIFIED_EFFECTIVE, event: 'Takes effect for all FRFIs, after an 18-month transition' },
] as const;
