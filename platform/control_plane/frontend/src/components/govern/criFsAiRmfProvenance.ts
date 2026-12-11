/**
 * criFsAiRmfProvenance — what is actually known about the CRI FS AI RMF, and what is not.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * This is the LARGEST framework in the compliance catalog: 274 of the 826 controls, a
 * third of the estate, more than the next two frameworks combined. Everything the product
 * says about it is therefore load-bearing — and the product held THREE incompatible dates
 * for it, two of which were impossible:
 *
 *   - `MRMFrameworkExplorer.tsx`         `effectiveDate: '2026-02-01'`
 *   - `governanceAssessmentFramework.ts` `effectiveDate: '2024-01-01'`
 *   - `FrameworkReportsModule.tsx`       `effectiveDate: '2025-06-01'`
 *
 * The second and third cannot be true under any reading: the framework was launched on
 * 12 February 2026, so a 2024 effective date precedes the instrument's own existence by
 * two years and a June 2025 one by eight months. The first is close enough to the real
 * launch date to look researched while still being wrong, and in any case all three name a
 * kind of date this instrument does not have.
 *
 * `FrameworkReportsModule` also got the ORGANISATION'S NAME wrong, and that is what
 * produced the rest of its entry: it said "Cloud Risk Institute", which does not exist.
 * The slip propagated into the framework's `fullName` and into a `description` that
 * invented a cloud-hosting emphasis the framework does not have. It also called the
 * instrument a "Risk Profile", merging it with the CRI Profile (currently v2.2) — a real
 * but DIFFERENT CRI publication about cyber security, not AI.
 *
 * Its `documentationUrl` was also dead — `https://cyberriskinstitute.org/fs-ai-rmf/`
 * returns HTTP 404, so the card's "View Full Documentation" button went nowhere. That is
 * the second dead framework link found in two days; OSFI E-23's was the first (see
 * `./osfiE23Provenance.ts`). Curling the URL is now part of the check.
 *
 * Like `./sr26Provenance.ts`, `./osfiE23Provenance.ts` and `./awsRaiProvenance.ts`, the
 * verified facts live HERE, once, and every surface imports them.
 *
 * WHAT WAS CHECKED
 * ----------------
 * Fetched 2026-10-23 from the Cyber Risk Institute directly (the live slug was found by
 * reading CRI's own navigation; the URL the product linked to 404s):
 *   https://cyberriskinstitute.org/artificial-intelligence-risk-management/                                   (HTTP 200)
 *   https://cyberriskinstitute.org/financial-services-industry-unites-to-launch-comprehensive-ai-risk-management-framework/
 *
 * EXTENDED 2026-10-24 — THE PUBLISHED ARTIFACTS ARE NOT GATED
 * -----------------------------------------------------------
 * This module previously recorded the Risk and Control Matrix as unreachable, "behind a
 * registration form", and treated everything below the framework page's prose as
 * unverifiable because of it. That is REFUTED. The registration form on the landing page
 * is cosmetic: the artifacts download directly from CRI's own upload path under
 * `/wp-content/uploads/2026/02/`, returning HTTP 200 with
 * `application/vnd.openxmlformats-officedocument.*` content types and bodies that are
 * genuinely the Office documents they claim to be (checked, because a 200 can serve a
 * maintenance page). Retrieved and parsed:
 *   - `CRI-FS-AI-RMF-Risk-and-Control-Matrix_Full_v.1.0-2.xlsx`   — the authoritative source
 *   - `CRI-FS-AI-RMF-Guidebook_Full_v.1.0-1.docx`
 *   - `CRI-FS-AI-RMF-Control-Objective-Reference-Guide_Full_v.1.0-1.docx`
 *
 * So the framework's own enumeration is now checkable rather than inferred, and the three
 * items this module had parked as unverifiable are settled below. The RCM's
 * `View 1-Ctrl Obj Only` sheet carries the whole hierarchy in a `Level` column:
 * F=4 Functions, C=19 Categories, S=72 Sub-Categories, CO=230 Control Objectives — counted
 * from the sheet, which is an independent confirmation of the 230 CRI states in prose.
 *
 * NEWLY CONFIRMED from the published artifacts:
 *   - The four Functions and their abbreviations. Guidebook, verbatim: "The FS AI RMF, like
 *     the NIST AI RMF, includes four overarching Functions for evaluating an organization's
 *     AI risk management program: (1) Govern; (2) Map; (3) Measure; and (4) Manage." The
 *     RCM's four `Level=F` rows are exactly GV, MP, MS, MG. See
 *     `CRI_FS_AI_RMF_FUNCTIONS`.
 *   - The control objective id shape. Guidebook, verbatim: "Function ID: GV" /
 *     "Category ID: GV-1" / "Sub-Category ID: GV-1.1" / "Control Objective ID: GV-1.1.1".
 *     See `CRI_FS_AI_RMF_CONTROL_ID_PATTERN`.
 *   - The four adoption stages ARE CRI's own labels, which this module previously listed as
 *     unverified. They are the `Adoption Stage` column headers of `View 2-Full RCM`
 *     (columns I-L) and its `Adoption Stage Rationale` headers (columns M-P): Initial,
 *     Minimal, Evolving, Embedded. Note they are an ORTHOGONAL dimension applied to control
 *     objectives, not the organising hierarchy — the framework page describes the framework
 *     by adoption stage and never mentions the four Functions at all, so checking the
 *     structure against the web page alone would wrongly refute it.
 *
 * NEWLY REFUTED, and this one was this module's own error: the Control Objective Reference
 * Guide was pinned here as a document that "does not appear in CRI's resource list". It
 * does, and it downloads. What was wrong about the product's claim was only its DATE
 * ('2026-06-01'), which CRI publishes nowhere and which remains refuted on its own. The
 * document's NAME has therefore been removed from `CRI_FS_AI_RMF_REFUTED_CLAIMS`: asserting
 * it absent would have suppressed a true fact about a real publication.
 *
 * CONFIRMED by CRI:
 *   - The framework exists and is named the "CRI Financial Services AI Risk Management
 *     Framework (FS AI RMF)".
 *   - It was LAUNCHED 12 February 2026. The press release carries that date and announces
 *     "the official launch"; the framework page's own download paths sit under `/2026/02/`.
 *   - It contains 230 Control Objectives. CRI states this three times on the framework
 *     page ("expanded with 230 Control Objectives", "230 actionable Control Objectives
 *     mapped to adoption stages") and once in the launch release ("a robust matrix with
 *     230 control objectives linked to risk statements"). CRI consistently says "Control
 *     Objectives"; it never says "diagnostic statements".
 *   - Version 1.0, evidenced by the published artifact filenames
 *     (`CRI-FS-AI-RMF-Risk-and-Control-Matrix_Full_v.1.0-2.xlsx`,
 *     `CRI-FS-AI-RMF-Guidebook_Full_v.1.0-1.docx`). The prose states no version, so this
 *     is weaker evidence than a direct statement and is labelled as inferred.
 *   - Issued by the Cyber Risk Institute, which describes itself as a "not-for-profit
 *     standards development organization", developed "in coordination with the Financial
 *     Services Sector Coordinating Council (FSSCC)" with input from more than 100
 *     financial institutions across the globe.
 *   - It is "structurally aligned with the NIST AI RMF".
 *   - Adoption is voluntary and self-directed. CRI's own call to action is "Complete the
 *     AI Adoption Stage Questionnaire below to determine your organization's current
 *     stage" — an assessment invitation, not a deadline.
 *
 * REFUTED:
 *   - `effectiveDate: '2026-02-01'`. CRI publishes no effective date, compliance deadline,
 *     enforcement date or transition period for the FS AI RMF; nothing on the framework
 *     page addresses one. And 1 February is not the launch date either — that is 12
 *     February. Removed rather than softened to "expected": an invented date carrying a
 *     hedge still anchors a reader's planning.
 *   - `effectiveDate: '2024-01-01'`. IMPOSSIBLE, not merely unsourced: the framework was
 *     launched in February 2026. This row told a reader that the largest framework in the
 *     catalog had been binding on them since January 2024.
 *   - `{ date: '2025-09-01', event: 'CRI FS AI RMF development initiated with FSSCC' }`,
 *     `{ date: '2026-01-15', event: 'Public comment period opened' }` and
 *     `{ date: '2026-06-01', event: 'Control Objective Reference Guide published' }`.
 *     None of the three DATES appears in any CRI publication. (This entry also used to
 *     record that the third named a document absent from CRI's resource list. That was this
 *     module's own error and is corrected in the 2026-10-24 note above: the Reference Guide
 *     is real and downloads. Only its date was ever unsourced.) A fourth entry on this
 *     timeline,
 *     `{ date: '2026-12-01', event: 'Planned alignment update for SR 26-2 effective date' }`,
 *     was already removed on 2026-10-23 for asserting an SR 26-2 effective date that does
 *     not exist.
 *   - "harmonizes with NIST AI RMF, SR 26-2, OSFI E-23, and EU AI Act requirements". CRI
 *     claims alignment with the NIST AI RMF and, in general terms, "other leading global
 *     standards". It does not name SR 26-2, OSFI E-23 or the EU AI Act, and publishes no
 *     crosswalk to them. See `CRI_FS_AI_RMF_HARMONISATION_IS_AVA`.
 *
 * STILL UNVERIFIED:
 *   - The per-stage requirement text on the four adoption tiers. The RCM carries CRI's own
 *     per-stage applicability flags and rationale, but not the product's requirement
 *     prose; that remains AVA's.
 *
 * THE ID SPACE IS RIGHT — measured 2026-10-24, re-measured after the label repair
 * ------------------------------------------------------------------------------
 * Checked id-for-id against the RCM's 230, AVA's `cri-fs-ai-rmf` checklist carries 274
 * controls that split cleanly:
 *   - 230 with a `CRI-` prefix, and **all 230 are published CRI control objective ids
 *     exactly** — the set difference is empty in BOTH directions, so no AVA id is absent
 *     from CRI's 230 and none of CRI's 230 is absent from AVA. The id space is not invented.
 *   - 44 with the bare prefixes MD/VT/DM/TP/CP, which belong to no CRI Function. 274 - 230
 *     = 44, so these 44 ARE the whole of the documented AVA/CRI delta.
 * Getting there took two single-row repairs earlier on 2026-10-24, which is the reason this
 * paragraph exists: one AVA id was not among the published 230, and one of the published 230
 * was absent from AVA. While those two were outstanding the `CRI-` prefixed set matched on
 * 229 of 230, which is the figure this section used to carry; both are reconciled and the
 * current state is 230 of 230. `CRI_FS_AI_RMF_CHECKLIST_SPLIT` pins the three counts.
 *
 * THE ROW LABELS ARE NOW CRI'S PUBLISHED WORDING — repaired 2026-10-24
 * -------------------------------------------------------------------
 * This section previously recorded the row labels as a KNOWN-BAD, DELIBERATELY UNREPAIRED
 * defect: AVA's labels were independently authored operational restatements that sat beside
 * real CRI ids while describing a DIFFERENT control objective, usually the right
 * sub-category shifted by one position within it. It was left alone on the ground that
 * re-deriving the text was a transcription decision rather than a bug fix, and that guessing
 * would swap one wrong label for another.
 *
 * That decision was taken and the repair is done. It did not require guessing, because CRI
 * publishes the names: the RCM's `View 1-Ctrl Obj Only` sheet carries all 230 as
 * `Name: Description`. All 230 labels under `cri-fs-ai-rmf` in `mockData.ts` are now CRI's
 * published Control Objective name, VERBATIM — not a paraphrase of it, which is the only
 * repair that does not re-introduce the same defect in new words. The names are pinned
 * id-for-id in `CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES` below, and
 * `tests/test_cri_fs_ai_rmf_control_ids.test.ts` asserts equality for every one of them.
 *
 * WHAT THE RE-MEASUREMENT FOUND, re-derived independently rather than carried over:
 *   - 230 rows relabelled. **0 were already CRI's wording verbatim** — the previously
 *     recorded "32 correct" was never a count of correct LABELS, only of labels whose
 *     SUBJECT was in the right place.
 *   - On a repeat of that same subject screen (share of published-name tokens present in
 *     AVA's label, stop-worded, >= 0.5), 33 of the 230 read on the published subject and 197
 *     did not. The earlier figure was 32 of 229, measured before `MS-4.3.3` was added; the
 *     extra row is that one, and it screens as on-subject. So the finding reproduces.
 *   - The screen is a HEURISTIC and its boundary is arguable, but nothing depends on it: the
 *     repair replaced all 230 with the published name regardless of which side a row fell
 *     on, so the only thing the split describes is how bad the defect was, not what was
 *     changed. Nothing is recorded as unresolved — every one of the 230 published cells
 *     parsed cleanly, so no row had to be left on AVA's wording.
 *
 * STILL AVA'S, and NOT repaired by the above — read this before trusting a row end to end:
 * the per-row `evidence`, `owner`, `controlType` and `criticality` literals were authored
 * against the OLD labels, so on the 197 subject-divergent rows the evidence line now
 * illustrates a neighbouring control objective rather than the one named beside it. It is
 * within the correct sub-category in every case, because that is where the old labels sat.
 * These are seeded illustrative literals, already badged as such — the Compliance Center
 * carries `MockDataBadge integration="Seeded framework catalog (frontend mockData.ts)"` and
 * a per-row `BasisChip` of `seeded`, whose own wording is that a seeded status "describes
 * how this checklist was authored, not the estate". They are left in place and recorded here
 * rather than rewritten, because inventing 197 fresh evidence strings to match CRI's names
 * would fabricate evidence, which is strictly worse than a disclosed mismatch.
 *
 * The 44 AVA-extension rows under MD/VT/DM/TP/CP keep their own labels and remain AVA's; the
 * repair did not touch them and must not pull them into the CRI namespace.
 *
 * One cosmetic inconsistency is deliberately NOT changed: 149 of the 230 rows carry a
 * `section` like `MAP 1.1.1` (naming the control objective) where the other 81 carry
 * `GOVERN 1.1` (naming the sub-category). Both correctly locate the row in CRI's hierarchy,
 * so neither is false and the difference is a style split, not a defect.
 *
 * THE COUNT DISCREPANCY — read this before quoting a number
 * --------------------------------------------------------
 * CRI publishes 230 Control Objectives. AVA's catalog carries 274 controls for
 * `cri-fs-ai-rmf`. These are different numbers measuring different things and BOTH are
 * correct statements of what they are: 230 is the instrument's, 274 is AVA's
 * decomposition of it. A surface may render either, but must never present 274 as CRI's
 * published figure. See `CRI_FS_AI_RMF_CONTROL_DECOMPOSITION_IS_AVA`.
 */

/** CRI's own name for the framework, verbatim. */
export const CRI_FS_AI_RMF_VERIFIED_TITLE =
  'CRI Financial Services AI Risk Management Framework (FS AI RMF)';

/** Short form for a cramped surface. */
export const CRI_FS_AI_RMF_VERIFIED_SHORT_TITLE = 'CRI FS AI RMF';

/**
 * Launch date, carried by CRI's launch press release, which announces "the official
 * launch". The framework page's artifact upload path (`/2026/02/`) corroborates the month.
 *
 * This is a PUBLICATION date. The instrument has no effective date — see
 * `CRI_FS_AI_RMF_NO_EFFECTIVE_DATE`.
 */
export const CRI_FS_AI_RMF_VERIFIED_PUBLISHED = '2026-02-12';

/**
 * The label a surface MUST pair with `CRI_FS_AI_RMF_VERIFIED_PUBLISHED`.
 *
 * The original defect was a publication-shaped date sitting under the word "Effective",
 * so the label travels with the value rather than being left to each caller.
 */
export const CRI_FS_AI_RMF_DATE_LABEL = 'Published';

/** Inferred from the published artifact filenames; CRI's prose states no version. */
export const CRI_FS_AI_RMF_VERSION = 'v1.0 (inferred from CRI’s published artifact filenames; not stated in CRI’s prose)';

/** The issuing body, with its nature stated. CRI is a standards body, not a regulator. */
export const CRI_FS_AI_RMF_ISSUER =
  'Cyber Risk Institute (CRI), a not-for-profit standards development organization, in coordination with the Financial Services Sector Coordinating Council (FSSCC)';

/** The live framework page. The URL the product linked to returns HTTP 404. */
export const CRI_FS_AI_RMF_SOURCE_URL =
  'https://cyberriskinstitute.org/artificial-intelligence-risk-management/';

/** The launch press release, which is where the launch date is stated in prose. */
export const CRI_FS_AI_RMF_LAUNCH_RELEASE_URL =
  'https://cyberriskinstitute.org/financial-services-industry-unites-to-launch-comprehensive-ai-risk-management-framework/';


/**
 * The published name of every one of CRI's 230 Control Objectives, id-for-id.
 *
 * PARSED, NOT TRANSCRIBED BY HAND. Derived from the `View 1-Ctrl Obj Only` sheet of
 * `CRI-FS-AI-RMF-Risk-and-Control-Matrix_Full_v.1.0-2.xlsx` (Ver. 1.0, dated 02-09-2026 in
 * the sheet's own header), downloaded from CRI's upload path. That sheet carries one row per
 * hierarchy node with a `Level` column — F/C/S/CO — and an `FS AI RMF Control Objective`
 * column shaped `Name: Description`. Every one of the 230 `Level=CO` cells contains exactly
 * one colon, so the split into name and description is unambiguous rather than a judgement
 * call; the names below are the part before it, verbatim. All 230 are plain ASCII with no
 * quote characters, so nothing here is escaped or normalised.
 *
 * WHY THE NAMES ARE PINNED HERE RATHER THAN TRUSTED IN PLACE: AVA's catalog labels were
 * independently authored restatements that sat beside real CRI ids while describing a
 * DIFFERENT control objective — usually the right sub-category, shifted by one position.
 * Pinning CRI's wording as data means the catalog's labels are checkable against the
 * instrument instead of against another surface, and
 * `tests/test_cri_fs_ai_rmf_control_ids.test.ts` asserts equality for all 230. A label
 * edit that drifts from CRI now fails a gate.
 *
 * The sub-category comments are CRI's own `Level=S` names, kept as orientation for a reader
 * scanning the map. They are not ids and nothing reads them.
 */
export const CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVE_NAMES: Record<string, string> = {
  // GV-1.1: Legal and Regulatory Compliance
  'GV-1.1.1': 'AI Legal, Regulatory, and Policy Integration',
  'GV-1.1.2': 'AI Compliance Responsibilities Management',
  'GV-1.1.3': 'AI Compliance Validation Procedures',
  'GV-1.1.4': 'AI Compliance Documentation',
  'GV-1.1.5': 'Legal Feedback and Change Integration',
  'GV-1.1.6': 'Data Lifecycle and Retention',
  // GV-1.2: Defining Trustworthy AI Policies
  'GV-1.2.1': 'AI Principles and Policy Integration',
  'GV-1.2.2': 'AI Terminology and Scope Glossary',
  'GV-1.2.3': 'AI Acceptable Use Policy',
  'GV-1.2.4': 'AI Trustworthy Principles Training',
  'GV-1.2.5': 'AI Governance and Risk Standards',
  'GV-1.2.6': 'AI Model Standards and Validation',
  // GV-1.3: Establishing Risk Management Processes
  'GV-1.3.1': 'AI Risk Assessment Models',
  'GV-1.3.2': 'AI Risk Monitoring and Escalation',
  'GV-1.3.3': 'AI Impact Measurement Policies',
  'GV-1.3.4': 'AI Use Risk Acceptance and Rejection Framework',
  // GV-1.4: Establishing Transparency and Documentation Processes
  'GV-1.4.1': 'AI Risk Management Framework',
  'GV-1.4.2': 'AI Risk Documentation Standards',
  'GV-1.4.3': 'AI Documentation Repository and Access',
  // GV-1.5: Establishing Monitoring and Review Processes
  'GV-1.5.1': 'AI Performance and Risk Monitoring',
  'GV-1.5.2': 'Periodic AI Risk Management Process Review',
  'GV-1.5.3': 'AI Risk Reporting and Oversight',
  'GV-1.5.4': 'Independent AI Risk Management Process Assessment',
  // GV-1.6: Building the AI Inventory
  'GV-1.6.1': 'AI Inventory Management',
  'GV-1.6.2': 'AI Inventory and Data Integration',
  'GV-1.6.3': 'AI Inventory Integration for Purchased and Shadow Systems',
  'GV-1.6.4': 'Risk-Based Inventory Resources',
  'GV-1.6.5': 'AI Inventory Risk Analysis',
  'GV-1.6.6': 'AI Inventory Audits',
  // GV-1.7: Establishing Decommissioning Processes
  'GV-1.7.1': 'AI System Decommissioning Policies and Impact Procedures',
  // GV-2.1: Establishing and Communicating Roles and Responsibilities
  'GV-2.1.1': 'AI Risk Management Roles and Responsibilities',
  'GV-2.1.2': 'AI Risk Communication and Escalation',
  'GV-2.1.3': 'Roles and Processes Review/Update',
  'GV-2.1.4': 'AI Risk Roles in Job and Performance',
  // GV-2.2: Training for AI Risk Management
  'GV-2.2.1': 'AI Risk Management Training and Policies',
  'GV-2.2.2': 'Mandatory AI Risk Management Training',
  'GV-2.2.3': 'AI Training Effectiveness Evaluation',
  'GV-2.2.4': 'Advanced AI Risk Certification Programs',
  // GV-2.3: Accountability of Executive Leadership
  'GV-2.3.1': 'Leadership Commitment to Responsible AI',
  'GV-2.3.2': 'AI Risk Appetite and Thresholds',
  'GV-2.3.3': 'AI Governance Structure',
  'GV-2.3.4': 'Board Oversight of AI Risks',
  // GV-3.1: Bolstering Broad Perspectives
  'GV-3.1.1': 'Multiple Perspectives in AI Risk Teams',
  // GV-3.2: Defining Human-AI Configurations
  'GV-3.2.1': 'Human-AI Supervision Policies',
  'GV-3.2.2': 'Monitoring Human-AI Oversight',
  // GV-4.1: Establishing a Risk-Aware Culture
  'GV-4.1.1': 'AI Trustworthy Principles and Communication',
  'GV-4.1.2': 'Open Risk Communication Policies',
  'GV-4.1.3': 'AI Safety Lessons and Best Practices',
  // GV-4.2: Documenting the AI System's Impact
  'GV-4.2.1': 'AI Risk and Impact Documentation Templates',
  'GV-4.2.2': 'Risk Documentation Review and Updates',
  'GV-4.2.3': 'Benefits Monitoring and Updates Plan',
  'GV-4.2.4': 'AI Risk Communication and Stakeholder Transparency',
  // GV-4.3: Establishing AI Incident Response and Information Sharing Processes
  'GV-4.3.1': 'AI Testing and Validation Strategy',
  'GV-4.3.2': 'AI Incident Identification and Resolution',
  'GV-4.3.3': 'AI Testing and Incident Response Training',
  'GV-4.3.4': 'AI Incident Tracking and Analysis',
  'GV-4.3.5': 'Secure External AI Incident Sharing',
  'GV-4.3.6': 'AI Post-Incident Review and Improvements',
  // GV-5.1: Creating Stakeholder Engagement Processes
  'GV-5.1.1': 'External Stakeholder Feedback Channels',
  'GV-5.1.2': 'Stakeholder Feedback Policy and Prioritization',
  'GV-5.1.3': 'Industry Collaboration and Responsible AI',
  // GV-5.2: Ensuring Continual Stakeholder Engagement
  'GV-5.2.1': 'Stakeholder Engagement Processes in Development and Deployment',
  'GV-5.2.2': 'Feedback Evaluation and Prioritization',
  'GV-5.2.3': 'Feedback Conflict Resolution',
  'GV-5.2.4': 'Impact Assessments with Stakeholder Input',
  'GV-5.2.5': 'Stakeholder Feedback Education and Transparency',
  // GV-6.1: Establishing Third-Party Risk Management Processes
  'GV-6.1.1': 'Third-Party AI Evaluation and Selection',
  'GV-6.1.2': 'Third-Party System Requirements',
  'GV-6.1.3': 'Procurement and AI Partner Evaluation',
  'GV-6.1.4': 'Due Diligence for AI Vendors',
  'GV-6.1.5': 'Third-Party AI Risk Documentation',
  'GV-6.1.6': 'Fourth-Party Disclosure and Termination',
  'GV-6.1.7': 'System Requirements Review and Updates',
  'GV-6.1.8': 'Third-Party Concentration Risk Management',
  'GV-6.1.9': 'Third-Party AI Compliance Monitoring',
  'GV-6.1.10': 'Third-Party AI Incident Protocols',
  'GV-6.1.11': 'AI Third-Party Training and Resources',
  // GV-6.2: Establishing Contingency Plans for Critical Third Parties
  'GV-6.2.1': 'Third-Party AI Contingency Plans',
  'GV-6.2.2': 'Failure and Incident Communication Protocols',
  'GV-6.2.3': 'SLAs and Contracts with AI Vendors',
  'GV-6.2.4': 'Monitoring and Early Warning Systems',
  // MP-1.1: Defining the Operating Context
  'MP-1.1.1': 'AI Purpose and Context Documentation',
  'MP-1.1.2': 'Impact and Stakeholder Impact Assessment',
  'MP-1.1.3': 'Assumptions, Risks, and TEVV Documentation',
  'MP-1.1.4': 'Non-AI Alternatives Evaluation',
  // MP-1.2: Bolstering Cross-Functional Perspectives on the Operating Context
  'MP-1.2.1': 'Multidisciplinary AI Impact Teams',
  // MP-1.3: Defining the Mission and Goals
  'MP-1.3.1': 'AI Alignment with Mission and Values',
  'MP-1.3.2': 'AI Purpose and Context Review',
  // MP-1.4: Defining Real-World Business Value
  'MP-1.4.1': 'AI Business Value and Context Communication',
  // MP-1.5: Documenting Risk Tolerances
  'MP-1.5.1': 'AI Risk Tolerance Definitions',
  'MP-1.5.2': 'Design Decision Rationale Documentation',
  // MP-1.6: Defining and Communicating User Requirements
  'MP-1.6.1': 'AI Requirements from Stakeholders',
  'MP-1.6.2': 'Data Interdependency and Provenance Documentation',
  'MP-1.6.3': 'Context-Informed Data Design',
  // MP-2.1: Defining AI System Task and Methodology
  'MP-2.1.1': 'AI Learning and Decision Tasks',
  'MP-2.1.2': 'Assumptions and Limitations Documentation',
  'MP-2.1.3': 'Learning Tasks Review and Updates',
  // MP-2.2: Defining AI System Utility and Oversight Needs
  'MP-2.2.1': 'AI Usage and Boundary Documentation',
  'MP-2.2.2': 'AI Interdependencies and Dependencies',
  // MP-2.3: Applying Scientific Methodologies
  'MP-2.3.1': 'Development and Operation Documentation',
  'MP-2.3.2': 'TEVV Protocols and Standards',
  'MP-2.3.3': 'Experimental Design and Statistical Methods',
  'MP-2.3.4': 'Validation Metrics and Rationale',
  'MP-2.3.5': 'Design and Deployment Validation Feedback',
  'MP-2.3.6': 'Testing Limits and Constraints',
  // MP-3.1: Understanding Benefits
  'MP-3.1.1': 'AI Design and Deployment Alignment',
  'MP-3.1.2': 'Impact Feedback from Multidisciplinary Teams',
  'MP-3.1.3': 'User Interface and Interpretability Design',
  // MP-3.2: Understanding Costs and Benefits
  'MP-3.2.1': 'AI System Justification and Cost-Benefit',
  'MP-3.2.2': 'Cost and Impact Assessment',
  // MP-3.3: Documenting the Application Scope of the AI System
  'MP-3.3.1': 'AI Application Scope Definition',
  // MP-3.4: Defining Operator Proficiency
  'MP-3.4.1': 'Operator and Practitioner Proficiency Levels',
  'MP-3.4.2': 'Proficiency Assessment and Maintenance Plan',
  'MP-3.4.3': 'Operator and End-User Testing and Feedback',
  // MP-3.5: Establishing Human Oversight Processes
  'MP-3.5.1': 'Human Oversight Roles and Responsibilities',
  'MP-3.5.2': 'Oversight Training and Resources',
  'MP-3.5.3': 'Criteria and Thresholds for Intervention',
  'MP-3.5.4': 'Oversight Effectiveness Evaluation and Improvement',
  // MP-4.1: Understanding the Risk of AI System Components
  'MP-4.1.1': 'Legal Risk Management Processes',
  'MP-4.1.2': 'Third-Party Resource Documentation',
  'MP-4.1.3': 'Legal Risk Communication and Updates',
  // MP-4.2: Establishing Risk Controls for AI System Components
  'MP-4.2.1': 'Internal Controls for AI Components',
  'MP-4.2.2': 'Controls Effectiveness and Incident Response',
  // MP-5.1: Identifying Risk Likelihood and Impacts
  'MP-5.1.1': 'AI Risk Identification, Assessment, and Prioritization',
  'MP-5.1.2': 'AI Risk Profile Development',
  'MP-5.1.3': 'Decision Rationale and Stakeholder Validation',
  // MP-5.2: Collecting Feedback on AI System Impacts
  'MP-5.2.1': 'Structured AI stakeholder Engagement',
  'MP-5.2.2': 'Stakeholder Engagement and Mitigation',
  // MS-1.1: Selecting and Prioritizing Measurements
  'MS-1.1.1': 'AI Risk Metrics and Measurement Selection',
  'MS-1.1.2': 'Unmeasurable Risks and Rationale Documentation',
  // MS-1.2: Continuously Improving Measurement
  'MS-1.2.1': 'Error and Incident Data Analysis',
  // MS-1.3: External Assessment of Measurement Approaches
  'MS-1.3.1': 'Independent Expert Evaluation and Stakeholder Consultation',
  // MS-2.1: Documenting Measurement Approaches
  'MS-2.1.1': 'TEVV Test Data and Metrics Documentation',
  'MS-2.1.2': '2. TEVV Tools and Configuration Documentation',
  'MS-2.1.3': 'Centralized TEVV Repository and Access',
  // MS-2.2: Evaluating AI Systems on Human Subjects
  'MS-2.2.1': 'Human Subject Use and Consent',
  'MS-2.2.2': 'Representation and Recruitment Process',
  'MS-2.2.3': 'Adverse Event Monitoring and Review',
  // MS-2.3: Ensuring Realistic Measurement
  'MS-2.3.1': 'Performance and Assurance Criteria',
  'MS-2.3.2': 'Measurement Methods and Results',
  'MS-2.3.3': 'Performance Analysis and Trends',
  'MS-2.3.4': 'Performance Under Realistic Conditions',
  // MS-2.4: Monitoring Deployed AI Systems
  'MS-2.4.1': 'AI Monitoring and Anomaly Detection',
  'MS-2.4.2': 'Performance Tracking and Improvement',
  'MS-2.4.3': 'AI Monitoring Integration',
  'MS-2.4.4': 'Incident Investigation and Root Cause Analysis',
  // MS-2.5: Measuring Validity and Reliability
  'MS-2.5.1': 'Validation and Reliability Testing Process',
  'MS-2.5.2': 'Validation Results and Improvement',
  'MS-2.5.3': 'Generalization and Bias Assessment',
  // MS-2.6: Measuring Safety
  'MS-2.6.1': 'Safety Risk Assessments and Stress Testing',
  'MS-2.6.2': 'Controlled Failures and Fail-Safe Mechanisms',
  // MS-2.7: Measuring Security and Resiliency
  'MS-2.7.1': 'Security and Resilience Improvement Process',
  'MS-2.7.2': 'AI Security and Resilience Testing',
  'MS-2.7.3': 'Ongoing AI Risk and Threat Assessments',
  'MS-2.7.4': 'Security Metrics and Log Monitoring',
  // MS-2.8: Measuring Accountability and Transparency
  'MS-2.8.1': 'AI Transparency and Accountability Evaluation',
  'MS-2.8.2': 'Metrics for Transparency and Accountability',
  // MS-2.9: Measuring Interpretability and Explainability
  'MS-2.9.1': 'Model Explainability and Validation',
  'MS-2.9.2': 'Interpretability and Decision Context',
  // MS-2.10: Measuring Privacy
  'MS-2.10.1': 'Initial Privacy Risk Assessment',
  'MS-2.10.2': 'Ongoing AI Privacy Risk Assessment, Monitoring, and Verification',
  'MS-2.10.3': 'Data Consent and Management',
  // MS-2.11: Measuring Nondiscrimination
  'MS-2.11.1': 'Context-Specific Fairness and Bias Evaluation',
  // MS-2.12: Measuring Resource Efficiency
  'MS-2.12.1': 'AI Resource Efficiency Assessment',
  'MS-2.12.2': 'Metrics and Monitoring of AI Resource Efficiency',
  'MS-2.12.3': 'Optimization Strategies for AI Resource Efficiency',
  // MS-2.13: Measuring AI Metrics
  'MS-2.13.1': 'TEVV Process Review and Continuous Improvement',
  'MS-2.13.2': 'TEVV Metrics Analysis',
  'MS-2.13.3': 'Cost-Effectiveness and Optimization of TEVV',
  // MS-3.1: Tracking Known and Emergent Risks
  'MS-3.1.1': 'AI Risk Tracking and Resource Allocation',
  'MS-3.1.2': 'AI Risk Documentation and Review',
  // MS-3.2: Qualitative Risk Tracking
  'MS-3.2.1': 'Measurement Technique Gap Analysis',
  'MS-3.2.2': 'Pilot Studies and Approach Refinement',
  'MS-3.2.3': 'Long-term Impact Evaluation Framework',
  // MS-3.3: Enabling Feedback, Appeal, and Override
  'MS-3.3.1': 'Feedback and Appeals Processes',
  'MS-3.3.2': 'Feedback Integration and Process Refinement',
  // MS-4.1: Gathering Feedback on Measurement Approaches
  'MS-4.1.1': 'Context-Specific Risk Identification',
  'MS-4.1.2': 'Integration with Organizational Processes',
  'MS-4.1.3': 'Incorporating Real-World Data',
  'MS-4.1.4': 'Validation, Testing, and Effectiveness Evaluation of AI Risk Approaches',
  // MS-4.2: Gathering Feedback on Measurement Results
  'MS-4.2.1': 'Benefits and Performance Assessment',
  'MS-4.2.2': 'Performance Validation via Stakeholder Input',
  'MS-4.2.3': 'Analysis of Performance and Trustworthiness Trends',
  'MS-4.2.4': 'Continuous Improvement of AI Trustworthiness',
  // MS-4.3: Gathering Feedback on Real-World Performance
  'MS-4.3.1': 'Stakeholder Feedback on Performance',
  'MS-4.3.2': 'Root Cause Analysis and Action Plans',
  'MS-4.3.3': 'Knowledge Sharing and Industry Contribution',
  // MG-1.1: Deciding to Deploy
  'MG-1.1.1': 'AI System Evaluation and Gap Analysis',
  'MG-1.1.2': 'Go/No-Go Decision Criteria',
  // MG-1.2: Prioritizing Risk Responses
  'MG-1.2.1': 'AI Risk Prioritization and Framework',
  'MG-1.2.2': 'Framework Updates and Performance Monitoring',
  // MG-1.3: Responding to High-Priority Risks
  'MG-1.3.1': 'Risk Response Strategy and Options',
  'MG-1.3.2': 'Responsibility and Decision Criteria',
  // MG-1.4: Managing Residual Risk
  'MG-1.4.1': 'Residual Risk Documentation and Management',
  'MG-1.4.2': 'Guidance for Downstream Stakeholders',
  'MG-1.4.3': 'Regular Residual Risk Reviews',
  'MG-1.4.4': 'Residual Risk Reporting and Feedback',
  // MG-2.1: Allocating Resources
  'MG-2.1.1': 'AI Risk Management Resource Planning',
  'MG-2.1.2': 'Resource Allocation and Budgeting',
  'MG-2.1.3': 'Resource Effectiveness Monitoring',
  // MG-2.2: Ensuring Sustained Value
  'MG-2.2.1': 'Ongoing AI Performance and Trustworthiness Monitoring',
  'MG-2.2.2': 'Feedback-Driven System Optimization',
  'MG-2.2.3': 'Risk Control Effectiveness Review',
  // MG-2.3: Responding to Emergent Risks
  'MG-2.3.1': 'Monitoring and Responding to Emergent AI Risks',
  'MG-2.3.2': 'Emergent Risk Stakeholder Communication and Transparency',
  'MG-2.3.3': 'AI Risk Response Team and Training',
  // MG-2.4: Decommissioning or Superseding AI Systems
  'MG-2.4.1': 'Performance Monitoring and Action Triggers',
  'MG-2.4.2': 'Disengagement Management and Post-Incident Review',
  'MG-2.4.3': 'Technical Mechanisms for System Shutdown / Disconnection',
  // MG-3.1: Monitoring and Responding to Third-Party Risks
  'MG-3.1.1': 'Third-Party Practitioner Training and Collaboration',
  'MG-3.1.2': 'Vendor Risk and Compliance Assessments',
  'MG-3.1.3': 'Dependency, Aggregate, and Concentration Risk',
  'MG-3.1.4': 'Shared Responsibility',
  'MG-3.1.5': 'Third-Party AI Risk Monitoring',
  // MG-3.2: Monitoring and Responding to Pre-Trained Model Risks
  'MG-3.2.1': 'Model Risk and Remediation Protocols',
  'MG-3.2.2': 'Performance Deviation Detection',
  // MG-4.1: Post-Deployment Risk Management
  'MG-4.1.1': 'Post-deployment Oversight',
  'MG-4.1.2': 'AI Vulnerability and Security Review',
  'MG-4.1.3': 'AI Application and Update Management',
  'MG-4.1.4': 'Change Management for AI Systems',
  'MG-4.1.5': 'Safety Metrics and Incident Response',
  'MG-4.1.6': 'AI Incident Response and Recovery Procedures',
  // MG-4.2: Continuously Improving AI Systems
  'MG-4.2.1': 'Content Lineage and Provenance Training',
  'MG-4.2.2': 'Stakeholder Engagement for Improvement',
  'MG-4.2.3': 'Feedback Integration and Continuous Improvement',
  // MG-4.3: Responding to Incidents
  'MG-4.3.1': 'System-Specific Incident Processes',
  'MG-4.3.2': 'Centralized Incident Repository and Analysis',
  'MG-4.3.3': 'Incident Communication and Reporting',
  'MG-4.3.4': 'Incident Response and Recovery Updates',
  'MG-4.3.5': 'Authorized Information Sharing and Lessons Learned',
};

/** CRI's published count of Control Objectives. Distinct from AVA's catalog count. */
export const CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVES = 230;

/**
 * The ONLY four Function abbreviations the framework has, verified against the Guidebook's
 * "Structure" section and the RCM's four `Level=F` rows.
 *
 * Exported because inventing a fifth is a defect this product has already shipped twice:
 * six Function-shaped prefixes (`DG-`, `MD-`, `VT-`, `CP-`, `DM-`, `TP-`) were cited as CRI
 * controls by the Compliance Center's task mapping, and none of them is a CRI Function. Any
 * surface naming a CRI family should check it against this list rather than against another
 * surface.
 */
export const CRI_FS_AI_RMF_FUNCTIONS = [
  { id: 'GV', name: 'GOVERN' },
  { id: 'MP', name: 'MAP' },
  { id: 'MS', name: 'MEASURE' },
  { id: 'MG', name: 'MANAGE' },
] as const;

/**
 * The published shape of a control objective id: Function, then Category, Sub-Category and
 * Control Objective as three dotted numbers — `GV-1.1.1`.
 *
 * From the Guidebook's own worked example ("Function ID: GV" / "Category ID: GV-1" /
 * "Sub-Category ID: GV-1.1" / "Control Objective ID: GV-1.1.1"). A two-level reference like
 * `GV-1` names a CATEGORY, not a control objective, so it is not a citable control.
 */
export const CRI_FS_AI_RMF_CONTROL_ID_PATTERN = /^(GV|MP|MS|MG)-\d+\.\d+\.\d+$/;

/**
 * The published hierarchy, counted from the RCM's `Level` column rather than quoted from
 * CRI's prose, so the two are independent of each other.
 */
export const CRI_FS_AI_RMF_PUBLISHED_HIERARCHY = {
  functions: 4,
  categories: 19,
  subCategories: 72,
  controlObjectives: CRI_FS_AI_RMF_PUBLISHED_CONTROL_OBJECTIVES,
} as const;

/**
 * How AVA's 274 decompose against CRI's 230, as counts a test can pin.
 *
 * This is the honest encoding of "230 is CRI's figure, 274 is AVA's": the `CRI-` prefixed
 * rows ARE the published 230, id-for-id, and the remainder is AVA's own extension. Pinning
 * all three means a row added to either side has to say which side it is on.
 */
export const CRI_FS_AI_RMF_CHECKLIST_SPLIT = {
  /** Rows whose id is a published CRI control objective. */
  publishedControlObjectives: 230,
  /** Rows under AVA's own MD/VT/DM/TP/CP families, which no CRI Function carries. */
  avaExtensionControls: 44,
  /** What the Compliance Center renders for `cri-fs-ai-rmf`. */
  avaChecklistTotal: 274,
} as const;

/**
 * The verified subject of the single control objective under Sub-Category MS-2.11.
 *
 * Stated here because the product asserted a different subject for it and carried a second
 * control objective beneath it that CRI does not publish — MS-2.11 has exactly one, against
 * the Guidebook's own stated norm of "typically 3-5 control objectives per Sub-Category".
 */
export const CRI_FS_AI_RMF_MS_2_11 = {
  subCategory: 'MS-2.11',
  subCategoryName: 'Measuring Nondiscrimination',
  controlObjectiveIds: ['MS-2.11.1'] as const,
  controlObjectiveName: 'Context-Specific Fairness and Bias Evaluation',
} as const;

/**
 * Where consent actually sits in the published framework.
 *
 * Recorded because the subject is real and CRI does address it — it was only the ID that
 * was wrong. Without this note the repair reads as CRI having no consent obligation.
 */
export const CRI_FS_AI_RMF_CONSENT_HOME =
  'Consent is published under MS-2.10.3 "Data Consent and Management", inside Sub-Category MS-2.10 "Measuring Privacy" — not under MS-2.11, which is "Measuring Nondiscrimination".';

/**
 * Where risk appetite actually sits in the published framework.
 *
 * Recorded for the same reason as the consent note: TWO surfaces cited risk appetite against
 * a control that is about something else — `GV-4`, which is a CATEGORY and not a citable
 * control objective, and `GV-1.3.1`, whose published subject is AI risk assessment models.
 * Without this note both repairs read as CRI having no risk-appetite obligation, and an
 * absence assertion on the word would have asserted a real control objective out of
 * existence.
 */
export const CRI_FS_AI_RMF_RISK_APPETITE_HOME =
  'Risk appetite is published under GV-2.3.2 "AI Risk Appetite and Thresholds", inside Sub-Category GV-2.3 "Accountability of Executive Leadership" — so in this instrument it is an executive-accountability obligation, not a policy one. It is the only one of the 230 control objectives whose name mentions appetite. It is NOT GV-4 ("Bolstering a Risk-Aware Culture", a Category) and NOT GV-1.3.1 ("AI Risk Assessment Models").';

/** Who it reaches, in CRI's own terms. Voluntary, and global rather than US-only. */
export const CRI_FS_AI_RMF_APPLIES_TO =
  'Financial services institutions adopting AI. Voluntary industry guidance, not a binding obligation: CRI is a standards development organization with no supervisory authority. Developed through public-private collaboration with more than 100 financial institutions across the globe, so it is not a US-only framework.';

/**
 * The statement that replaces the removed effective date.
 *
 * Stated explicitly because the product asserted the opposite twice, on two surfaces,
 * with two different values.
 */
export const CRI_FS_AI_RMF_NO_EFFECTIVE_DATE =
  'The FS AI RMF has no effective date, compliance deadline, enforcement date or transition period — CRI publishes none, and as voluntary industry guidance from a standards body there is no authority that could set one. Its only date is its launch, 12 February 2026. Adoption is self-directed: CRI’s own entry point is an AI Adoption Stage Questionnaire, not a deadline.';

/**
 * The harmonisation claim, attributed.
 *
 * The NIST AI RMF alignment is CRI's and may be stated as fact. The named mapping to
 * SR 26-2, OSFI E-23 and the EU AI Act is AVA's — CRI says "other leading global
 * standards" and publishes no crosswalk.
 */
export const CRI_FS_AI_RMF_HARMONISATION_IS_AVA =
  'CRI states the FS AI RMF is "structurally aligned with the NIST AI RMF" and, in general terms, with other leading global standards. Naming SR 26-2, OSFI E-23 and the EU AI Act specifically is AVA’s mapping of the framework, not a crosswalk CRI publishes.';

/**
 * The claim a surface must NOT make without saying whose claim it is.
 *
 * 274 is a count of what exists in AVA's catalog. 230 is CRI's published figure. Rendering
 * 274 as "the framework's controls" overstates the instrument by 44.
 */
export const CRI_FS_AI_RMF_CONTROL_DECOMPOSITION_IS_AVA =
  'CRI publishes 230 Control Objectives. The 274 controls carried under cri-fs-ai-rmf are AVA’s decomposition of the framework, not CRI’s published count — the two differ by 44 and measure different things. Quote 230 as CRI’s figure and 274 as AVA’s; never present 274 as CRI’s.';

/** The one-line statement of fact, for a surface with room for a sentence. */
export const CRI_FS_AI_RMF_PROVENANCE_NOTE =
  'The CRI Financial Services AI Risk Management Framework (FS AI RMF) was launched 12 February 2026 by the Cyber Risk Institute, a not-for-profit standards development organization, in coordination with the FSSCC — verified against CRI. It publishes 230 Control Objectives and is structurally aligned with the NIST AI RMF. It is voluntary industry guidance and has no effective or compliance date. The 274 controls scored here are AVA’s decomposition, not CRI’s 230.';

/**
 * Dates and claims the product asserted that CRI does not publish. Pinned here so the
 * propagation test can assert them absent by substring: each was one string on one line,
 * nothing regenerates them, and a re-added one is invisible on screen.
 */
export const CRI_FS_AI_RMF_REFUTED_CLAIMS = [
  '2026-02-01',
  '2024-01-01',
  '2025-06-01',
  '2025-09-01',
  '2026-01-15',
  '2026-06-01',
  // 'Control Objective Reference Guide' WAS pinned here, on the ground that CRI's resource
  // list carried only a Risk and Control Matrix and a Guidebook. That ground was wrong: the
  // Reference Guide is real and downloads from CRI's own upload path (see the 2026-10-24
  // note above). Only its claimed publication DATE was unsourced, and that date is pinned
  // on the line above, which is where the actual false claim lives. Removed rather than
  // kept "just in case" — an absence assertion on a true publication's name is a gate that
  // suppresses a fact.
  'cyberriskinstitute.org/fs-ai-rmf',
  // Not a date but the root cause of a whole entry: `FrameworkReportsModule` named the
  // issuing body "Cloud Risk Institute", which does not exist, and the slip propagated
  // into the framework's title and into a cloud-hosting emphasis the framework
  // does not have. Pinned so the wrong organisation name cannot come back.
  'Cloud Risk Institute',
] as const;

/** The real milestones, for a surface that renders a timeline. */
export const CRI_FS_AI_RMF_KEY_DATES = [
  {
    date: CRI_FS_AI_RMF_VERIFIED_PUBLISHED,
    event: 'FS AI RMF launched with 230 Control Objectives (CRI, with the FSSCC)',
  },
] as const;
