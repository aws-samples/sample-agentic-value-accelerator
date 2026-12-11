/**
 * sr26Provenance — what is actually known about SR 26-2, and what is not.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * `CLAUDE.md` carried "Fact-check follow-ups (SR 26-2 dispute)" as an open item with no
 * detail anywhere, and in the meantime the product asserted SEVEN mutually exclusive
 * identities for the same supervisory-letter number across seven files — an interagency
 * MRM revision, an "Interagency Guidance on AI", an OCC third-party-AI letter, a
 * "Federal Reserve AI Guidance" with 47 controls, and (in one README) the NY DFS AI
 * regulation. Four different effective dates. Three different control counts. Nothing on
 * any surface told a reader that the instrument's identity was in question.
 *
 * The dispute is now RESOLVED against the primary source, and most of it resolved in
 * favour of the instrument being real. That is the honest outcome and it is recorded
 * here rather than asserted in prose at each of the ~40 call sites, so there is exactly
 * one place to correct if the reading is wrong.
 *
 * WHAT WAS CHECKED
 * ----------------
 * Fetched 2026-10-23:
 *   https://www.federalreserve.gov/supervisionreg/srletters/srletters.htm
 *   https://www.federalreserve.gov/supervisionreg/srletters/sr2602.htm          (cover letter, HTTP 200)
 *   https://www.federalreserve.gov/supervisionreg/srletters/SR2602a1.pdf        (THE GUIDANCE, 12pp, HTTP 200)
 *
 * The second fetch is the one that matters and the one originally missed. The `.htm`
 * page is a cover note; the guidance is the attachment, and the section structure and
 * the AI-scope carve-out exist only there.
 *
 * SR 11-7 has been DELISTED from federalreserve.gov — `sr1107.htm`, `sr1107a1.pdf` and
 * the `bankinforeg` variants all return 404, consistent with supersession. Its structure
 * was therefore read from the FDIC's adopted copy of the same guidance
 * (`fdic.gov/news/news/financial/2017/fil17022a.pdf`, HTTP 200, 18pp), which FIL-22-2017
 * states it adopted "with technical conforming changes" limited to the definition of
 * "banks" and an asset threshold — not structural.
 *
 * CONFIRMED by the letter itself:
 *   - SR 26-2 exists. Title: "Revised Guidance on Model Risk Management".
 *   - Issued 17 April 2026.
 *   - It supersedes and replaces SR 11-7 (4 April 2011) AND SR 21-8 (9 April 2021,
 *     the interagency statement on MRM for BSA/AML systems). The product knew about
 *     SR 11-7; the SR 21-8 limb was only in one place.
 *   - Interagency: Federal Reserve Board, OCC and FDIC, "collectively the agencies".
 *   - Addressed to the officer in charge of supervision at each Reserve Bank, and
 *     stated to be most relevant to banking organizations with over $30 billion in
 *     total assets. The product states this applicability NOWHERE.
 *
 * REFUTED by the letter:
 *   - It is NOT AI guidance. Its stated reason for revising is "significant
 *     advancements in modeling practices" over fifteen years. Any surface describing
 *     SR 26-2 as AI guidance is describing something the letter does not say.
 *   - SR 11-7 is NOT concurrently in force. It is superseded and replaced, so a
 *     surface offering both as live obligations is asserting a contradiction.
 *   - It does NOT run to a section VIII, and it has no lettered or decimal
 *     subsections. See `SR26_REAL_STRUCTURE`.
 *
 * REFUTED, ON RE-CHECK, BY THIS MODULE'S OWN EARLIER CLAIM
 *   This module used to say "the letter does not mention artificial intelligence, AI,
 *   machine learning or ML anywhere". That was read off the COVER LETTER only — the
 *   attachment was never fetched. It is true of `sr2602.htm` and FALSE of the guidance
 *   itself, which mentions AI three times in footnote 3, and mentions it in order to
 *   EXCLUDE generative and agentic AI from scope. The correction matters in AVA's
 *   disfavour: the agent framing was being presented as a reasonable inference from a
 *   silent instrument, when the instrument is not silent and says the opposite. See
 *   `SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED`.
 *
 *   The generalisable lesson is about the shape of the source, not this letter: an SR
 *   letter's web page is a COVER NOTE and the guidance is an attached PDF. Checking the
 *   `.htm` and stopping produces confident, well-sourced, wrong answers.
 *
 * STILL UNVERIFIED (the genuinely unresolved remainder):
 *   - "OCC Bulletin 2026-13". The letter names no OCC Bulletin or FDIC FIL number. The
 *     OCC did co-issue, so a companion bulletin is plausible — but the number is not
 *     attested by anything reachable from the Fed letter, and a specific number is
 *     exactly the kind of claim that must not be asserted on inference.
 *   - Every effective/compliance date other than the 17 April 2026 issuance: the
 *     "2026-01-01 effective", "2026-07-01 full compliance" and "2025-06-15 draft
 *     released for comment" dates carried on three surfaces are not on the letter page
 *     and were not confirmed. A 2026-01-01 "effective" date for a letter issued
 *     2026-04-17 is on its face unlikely.
 *
 * HOW TO USE IT
 * -------------
 * Render `SR26_PROVENANCE_NOTE` wherever the product makes a factual claim about the
 * instrument. It is deliberately ONE string and not a severity: the instrument is real,
 * so an alarming "disputed" banner would now be as dishonest as the silence it replaced.
 */

/** The verified identity, safe to state as fact. */
export const SR26_VERIFIED_TITLE = 'Revised Guidance on Model Risk Management';

/** Issuance date confirmed on the letter page. */
export const SR26_VERIFIED_ISSUED = '2026-04-17';

/** The real letter. Three surfaces previously linked SR 26-2 to `sr1107.htm`. */
export const SR26_SOURCE_URL =
  'https://www.federalreserve.gov/supervisionreg/srletters/sr2602.htm';

/** Both superseded instruments, in the letter's own terms. */
export const SR26_SUPERSEDES = [
  'SR 11-7, Guidance on Model Risk Management (4 April 2011)',
  'SR 21-8, Interagency Statement on Model Risk Management for Bank Systems Supporting BSA/AML Compliance (9 April 2021)',
] as const;

/**
 * The one-line statement of fact, for a surface that has room for a sentence.
 *
 * No hedge on the parts that are confirmed and no assertion on the parts that are not —
 * the hedging in this codebase previously ran the wrong way round, caveating the clause
 * text while asserting the existence, the date and an AI scope the letter never claims.
 */
export const SR26_PROVENANCE_NOTE =
  'SR 26-2, "Revised Guidance on Model Risk Management", was issued 17 April 2026 by the Federal Reserve, OCC and FDIC and supersedes SR 11-7 (2011) and SR 21-8 (2021) — all verified against the Federal Reserve letter and its attachment. The guidance expressly places generative and agentic AI OUTSIDE its scope: applying it to autonomous agents is this product’s extension beyond that carve-out, not the letter’s stated scope. Clause-level control text here is AVA’s reframing of the guidance’s structure, not transcribed from the letter.';

/**
 * The claim a surface must NOT make without saying whose claim it is.
 *
 * Kept separate from the note above so a cramped surface can render this alone. It is
 * the single sub-claim on which the whole agent-governance framing rests — and after the
 * attachment was read it is a stronger disclosure than it used to be, because the
 * instrument does not merely fail to mention agents, it carves them out.
 */
export const SR26_AI_SCOPE_IS_INFERENCE =
  'Applying SR 26-2 to AI and autonomous agents is AVA’s extension of the guidance, not the letter’s scope. Footnote 3 of the attached guidance states that generative AI and agentic AI models "are not within the scope of this guidance", and that its principles apply to traditional statistical and quantitative models and to non-generative, non-agentic AI models.';

/**
 * The attachment that carries the guidance. The `.htm` page is only a cover letter, and
 * reading it alone is what produced this module's one refuted claim.
 */
export const SR26_ATTACHMENT_URL =
  'https://www.federalreserve.gov/supervisionreg/srletters/SR2602a1.pdf';

/**
 * Footnote 3 of the attachment, which is the single most consequential sentence in the
 * instrument for a product that governs agents. Quoted because paraphrasing it has
 * already gone wrong once.
 */
export const SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED =
  'SR 26-2 footnote 3: "Generative AI and agentic AI models are novel and rapidly evolving. As such, they are not within the scope of this guidance. Nonetheless, a banking organization’s risk management and governance practices should guide the determination of appropriate governance and controls for any tools, processes, or systems not covered in this document. However, the principles described in this guidance apply to traditional statistical and quantitative models and non-generative, non-agentic AI models."';

/**
 * The letter's REAL top-level structure, verbatim from the attachment.
 *
 * Recorded because the product carried THREE incompatible schemes for it — Roman
 * `§IV.A`..`§VIII.E` in the catalog, decimals `3.1`..`11` in the assessment framework,
 * and decimals `1.1`..`4.2` in the reports module — and none matched the instrument.
 * This is the same defect as OSFI E-23's "Section 2".."Section 6" in a guideline lettered
 * A–D: a previous instrument's shape, or an invented one, carried onto the new text.
 *
 * Note for anyone tempted to restore a section VIII: SR 11-7 did not have one either. It
 * ran I–VII ending at "VII. Conclusion", with governance at VI. The widely repeated claim
 * that SR 11-7 runs I–VIII with governance at VII is wrong at both ends.
 */
export const SR26_REAL_STRUCTURE = [
  'I. INTRODUCTION',
  'II. PURPOSE AND SCOPE',
  'III. OVERVIEW OF MODEL RISK AND MODEL RISK MANAGEMENT',
  'IV. MODEL DEVELOPMENT AND MODEL USE',
  'V. MODEL VALIDATION AND MONITORING',
  'VI. GOVERNANCE AND CONTROLS',
  'VII. VENDOR AND OTHER THIRD-PARTY PRODUCTS',
] as const;

/** The only sub-headings the guidance has. They are NAMED; none is lettered or numbered. */
export const SR26_REAL_SUBHEADINGS: Readonly<Record<string, readonly string[]>> = {
  'IV': ['Model Development', 'Model Use'],
  'V': ['Components of Model Validation', 'Conceptual Soundness', 'Outcomes Analysis', 'Ongoing Model Monitoring'],
  'VI': ['Roles and Responsibilities', 'Model Inventory', 'Documentation'],
};

/**
 * What a surface must not do with a section number. Stated as a rule because the repo
 * invented three separate sub-clause schemes and every one of them looked researched.
 */
export const SR26_NO_LETTERED_SUBSECTIONS =
  'SR 26-2 has seven top-level sections numbered I–VII in uppercase Roman, and its ' +
  'sub-headings are named only. It contains no lettered subsection (no §IV.A), no ' +
  'decimal subsection (no 4.1), no section VIII, and no appendices. Cite a Roman ' +
  'section, optionally with one of the named sub-headings in SR26_REAL_SUBHEADINGS.';

/** There are no appendices. A surface citing "Appendix B" is citing nothing. */
export const SR26_NO_APPENDICES =
  'SR 26-2 has no appendices. The only "Appendix" strings in the document are inside ' +
  'footnote 1’s CFR citations (12 CFR Part 4 Subpart F Appendix A (OCC), 12 CFR Part ' +
  '262 Appendix A (Board), 12 CFR Part 302 Appendix A (FDIC)).';

/**
 * The guidance's own statement that it is not enforceable. AVA states this nowhere, and
 * it bears directly on how a compliance surface should word a failing control.
 */
export const SR26_NOT_ENFORCEABLE =
  'SR 26-2 §I: "This guidance does not set forth enforceable standards or prescriptive ' +
  'requirements; accordingly, non-compliance with this guidance will not result in ' +
  'supervisory criticism against a banking organization."';

/** Sub-claims that remain unverified, for a surface that renders them. */
export const SR26_UNVERIFIED_CLAIMS = [
  'The companion "OCC Bulletin 2026-13" number — the letter names no OCC Bulletin or FDIC FIL.',
  'Any effective or compliance date other than the 17 April 2026 issuance date.',
] as const;
