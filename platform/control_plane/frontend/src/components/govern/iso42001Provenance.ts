/**
 * iso42001Provenance — what ISO actually publishes about ISO/IEC 42001, and what it does
 * not.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * The product carried TWO incompatible dates for this standard under a field named
 * `effectiveDate`: `FrameworkReportsModule` said `'2023-12-18'` and
 * `governanceAssessmentFramework` said `'2023-12-01'`.
 *
 * ONE OF THEM IS RIGHT. `2023-12-18` is ISO's own publication date and survives; the
 * surface carrying it was correct. `2023-12-01` is a first-of-month placeholder that
 * appears in no ISO record. Two defects, not three:
 *
 *   1. CATEGORY ERROR, on BOTH surfaces. ISO/IEC 42001 is a voluntary international
 *      standard. It has no effective date, no compliance date and no enforcement date —
 *      there is no body that could set one for it. Conformity is sought, not imposed. This
 *      is the same correction already applied to the AWS RAI entry (relabelled "RAI Lens
 *      published") and to CRI FS AI RMF. The digits on one surface were right; the word
 *      over them was wrong on both.
 *   2. A WRONG VALUE on one surface, and a DISAGREEMENT between the two — one product
 *      told a reader two different things about the same standard.
 *
 * A NOTE ON HOW NEARLY THIS WENT THE OTHER WAY, because it is the point of this file.
 * The ISO catalogue HTML page displays "Publication date : 2023-12" — month precision, no
 * day. Read alone, that page makes BOTH product values look invented, and the apparently
 * careful conclusion is to strip the day from both. That would have deleted a correct,
 * sourced date. The catalogue page's month display is a rendering choice, not the limit of
 * ISO's data: ISO's own Online Browsing Platform API returns `"publicationDate":
 * "2023-12-18"`. The day-precision value is verified; do not round it off again.
 *
 * This is the sixth instrument to get a provenance module, after `./sr26Provenance.ts`,
 * `./osfiE23Provenance.ts`, `./awsRaiProvenance.ts`, `./criFsAiRmfProvenance.ts` and
 * `./euAiActProvenance.ts`.
 *
 * WHAT WAS CHECKED
 * ----------------
 * Verified 2026-10-24 against ISO's own systems, and independently against the
 * co-publisher. `www.iso.org` returns HTTP 403 to `curl`, so the catalogue record was read
 * in a real browser engine; `obp.iso.org` is a different host and answers an anonymous
 * API session directly.
 *
 * CONFIRMED by ISO's Online Browsing Platform (HTTP 200), `standardDoc.metadata`:
 *     reference           : "ISO/IEC 42001:2023"
 *     publicationDate     : "2023-12-18"
 *     releaseDate         : "2023-12-18"
 *     publicationStatus   : "PUBLISHED"
 *     edition             : "1"
 *     technicalCommittee  : "ISO/IEC JTC 1/SC 42"
 *     ics                 : ["03.100.70", "35.020"]
 *     copyright           : [{ holders: ["ISO/IEC"], year: 2023 }]
 *
 * CONFIRMED by the catalogue record in a browser, "General information" block:
 *     Status : Published / Publication date : 2023-12 / Edition : 1 / Number of pages : 51
 *     Stage : International Standard published [60.60]
 *     Technical Committee : ISO/IEC JTC 1/SC 42
 *   Title, verbatim: "ISO/IEC 42001:2023 — Information technology — Artificial
 *   intelligence — Management system".
 *
 * The month-precision catalogue display and the day-precision API value are the SAME
 * claim at two precisions, and they do not conflict. `2023-12-01` conflicts with both.
 *
 * A URL TRAP, PINNED HERE SO IT IS NOT WALKED INTO AGAIN
 * ------------------------------------------------------
 * `https://www.iso.org/standard/42001.html` is NOT this standard. The number in an
 * `iso.org/standard/...` path is ISO's internal catalogue RECORD id, not the standard's
 * designation, and record 42001 happens to be a different document entirely. Browser-
 * verified:
 *
 *   https://www.iso.org/standard/42001.html  -> HTTP 200, title
 *       "ISO 12164-4:2008 - Hollow taper interface with flange contact surface — Part 4:
 *        Dimensions of receivers for stationary tools", Stage: "Withdrawal of
 *        International Standard [95.99]"
 *   https://www.iso.org/standard/42001        -> HTTP 200, title
 *       "ISO/IEC 42001:2023 - AI management systems"
 *   https://www.iso.org/standard/81230.html   -> HTTP 301, redirects to /standard/42001
 *
 * So the correct link differs from the wrong one by the four characters `.html`, and the
 * wrong one resolves to a WITHDRAWN machine-tool standard about taper interfaces while
 * returning a healthy 200. A link checker cannot catch this; only reading the title can.
 * Use `ISO_42001_SOURCE_URL` and nothing else.
 */

/** ISO's own designation for the standard. */
export const ISO_42001_DESIGNATION = 'ISO/IEC 42001:2023';

/** The full title as ISO prints it. */
export const ISO_42001_VERIFIED_TITLE =
  'ISO/IEC 42001:2023 — Information technology — Artificial intelligence — Management system';

/**
 * ISO's publication date, day-precision, as ISO's own OBP metadata returns it.
 *
 * `2023-12-18`, corroborated independently by the co-publisher IEC. NOT `2023-12-01`,
 * which is the placeholder this module exists to refute, and NOT rounded to `2023-12`
 * merely because the catalogue HTML page displays only the month.
 */
export const ISO_42001_PUBLISHED = '2023-12-18';

/**
 * The label a surface MUST pair with `ISO_42001_PUBLISHED`.
 *
 * Exported as a constant rather than left to each caller because the original defect was
 * a date-shaped value under the wrong word.
 */
export const ISO_42001_DATE_LABEL = 'Published';

/** ISO's catalogue stage code, which is the closest thing to a status this standard has. */
export const ISO_42001_STAGE = 'International Standard published [60.60]';

/** First edition; there is no later edition as of this check. */
export const ISO_42001_EDITION = 1;

/** The committee that owns it. */
export const ISO_42001_COMMITTEE = 'ISO/IEC JTC 1/SC 42';

/**
 * The catalogue record. Browser-verified HTTP 200 with the correct title.
 *
 * MUST NOT acquire a `.html` suffix — see the URL trap in the module header.
 */
export const ISO_42001_SOURCE_URL = 'https://www.iso.org/standard/42001';

/** The issuing bodies. ISO/IEC is a standards developer, not a regulator. */
export const ISO_42001_ISSUER =
  'ISO and IEC (voluntary international standard, not a regulation)';

/**
 * The statement that replaces the removed effective date.
 *
 * Answers the reader's real question ("when does this bind me?") rather than leaving a
 * blank for someone to refill with a placeholder.
 */
export const ISO_42001_NO_EFFECTIVE_DATE =
  'ISO/IEC 42001 is a voluntary international standard and has no effective, compliance or enforcement date — there is no body that could set one. An organisation chooses when to seek certification. The only date ISO publishes for it is its publication date, 18 December 2023.';

/**
 * The claim a surface must NOT make without saying whose claim it is.
 *
 * The standard's normative requirements are clauses 4-10, with controls in Annex A. A
 * count of "controls" that does not match Annex A's own numbering is AVA's decomposition.
 */
export const ISO_42001_CONTROL_DECOMPOSITION_IS_AVA =
  'ISO/IEC 42001 states its requirements as clauses 4 to 10 with controls listed in Annex A. Any control count shown here that does not match Annex A’s own numbering is AVA’s decomposition, not an ISO-published figure.';

/** The one-line statement of fact, for a surface with room for a sentence. */
export const ISO_42001_PROVENANCE_NOTE =
  'ISO/IEC 42001:2023 is a voluntary international standard for AI management systems, published 18 December 2023 by ISO and IEC (committee ISO/IEC JTC 1/SC 42, Edition 1, 51 pages). It carries no effective or compliance date — conformity is sought, not imposed. The publication date is verified against ISO’s own Online Browsing Platform metadata and independently against the co-publisher IEC.';

/**
 * The value the product asserted that ISO does not publish.
 *
 * Kept as a named record so the removal is auditable and a later reader does not reinstate
 * it from memory. `2023-12-18` is deliberately NOT in this list: it is ISO's real
 * publication date and the surface carrying it was right.
 */
export const ISO_42001_REFUTED_DATES = ['2023-12-01'] as const;

/**
 * The URL that looks right, returns 200, and is a different standard.
 *
 * Pinned so a test can assert it is absent from the product.
 */
export const ISO_42001_WRONG_URL = 'https://www.iso.org/standard/42001.html';

export const ISO_42001_WRONG_URL_NOTE =
  'https://www.iso.org/standard/42001.html returns HTTP 200 but resolves to ISO 12164-4:2008, a WITHDRAWN standard on hollow taper interfaces. The number in an iso.org/standard path is a catalogue record id, not a standard designation. The correct record for ISO/IEC 42001:2023 is https://www.iso.org/standard/42001 with no .html suffix.';

/**
 * The clause titles the product cited, with ISO's VERBATIM title for each.
 *
 * Read 2026-10-24 from the ISO OBP table of contents (titles are free; the requirement
 * text behind them is `contentStatus: "RESTRICTED"` and was not read). Four of the five
 * citations named a subject ISO does not put at that number:
 *
 *   7.1  AVA "Resource management"          -> ISO "Resources"        right clause, wrong title
 *   7.4  AVA "AI system interactions"       -> ISO "Communication"     WRONG
 *   8.3  AVA "AI security management"       -> ISO "AI risk treatment" WRONG
 *   9.2  AVA "Internal audit"               -> ISO "Internal audit"    CORRECT
 *   10.2 AVA "AI incident management"       -> ISO "Nonconformity and corrective action" WRONG
 *
 * The ROOT CAUSE is worth recording, because it predicts where else this goes wrong:
 * clauses 4-10 are ISO's HARMONIZED STRUCTURE, shared verbatim with ISO 9001, ISO/IEC
 * 27001 and the rest of the management-system standards. The Introduction says so
 * verbatim: "This document applies the harmonized structure (identical clause numbers,
 * clause titles, text and common terms and core definitions) developed to enhance
 * alignment among management system standards (MSS)." Only a few slots are AI-specific —
 * 5.2 AI policy, 6.1.2-6.1.4, and 8.2-8.4. So ANY AI-flavoured subject invented for a
 * 7.x, 9.x or 10.x number is wrong by construction, not by accident.
 */
export const ISO_42001_VERIFIED_CLAUSE_TITLES: Readonly<Record<string, string>> = {
  '7.1': 'Resources',
  '7.2': 'Competence',
  '7.3': 'Awareness',
  '7.4': 'Communication',
  '7.5': 'Documented information',
  '8.1': 'Operational planning and control',
  '8.2': 'AI risk assessment',
  '8.3': 'AI risk treatment',
  '8.4': 'AI system impact assessment',
  '9.1': 'Monitoring, measurement, analysis and evaluation',
  '9.2': 'Internal audit',
  '9.3': 'Management review',
  '10.1': 'Continual improvement',
  '10.2': 'Nonconformity and corrective action',
};

/**
 * Where the subjects AVA wanted actually live, when they exist at all.
 *
 * AI incident handling is NOT in clauses 4-10. The nearest real heading is in the
 * informative Annex B, verified verbatim as "B.8.4 Communication of incidents" under
 * "B.8 Information for interested parties". Annex A is the normative control list and its
 * individual control ids sit inside "Table A.1 Control objectives and controls", which is
 * paywalled — so an `A.x.y` identifier is NOT citable on the evidence available here and
 * must not be guessed. Annex B mirrors Annex A's structure, which is why B.8.4 is the
 * honest pointer.
 *
 * "AI system interactions" and "AI security" have no heading at all in the free table of
 * contents: an in-document search of the readable chunks returned zero hits for
 * "interconnection" and for "AI security". Those two subjects are AVA's, not ISO's.
 */
export const ISO_42001_INCIDENTS_ARE_ANNEX_B =
  'ISO/IEC 42001 has no incident-management clause in its main body. The nearest published heading is Annex B’s "B.8.4 Communication of incidents", under "B.8 Information for interested parties". Annex A’s own control identifiers are inside Table A.1, which ISO paywalls, so a specific A.x.y id cannot be cited from a free source.';

/** The four annexes, with ISO's verbatim titles. */
export const ISO_42001_ANNEXES = [
  'Annex A — Reference control objectives and controls',
  'Annex B — Implementation guidance for AI controls',
  'Annex C — Potential AI-related organizational objectives and risk sources',
  'Annex D — Use of the AI management system across domains or sectors',
] as const;

/** Dates ISO does publish, each with the thing it is the date OF. */
export const ISO_42001_KEY_DATES = [
  {
    date: ISO_42001_PUBLISHED,
    event: 'ISO/IEC 42001:2023 published (Edition 1)',
  },
] as const;
