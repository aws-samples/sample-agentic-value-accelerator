/**
 * awsRaiProvenance — what is actually known about AWS Responsible AI, and what is not.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * `MRMFrameworkExplorer.tsx` carried `effectiveDate: '2023-01-01'` for the `aws-rai`
 * entry, and the card renders that field as the literal string "Effective: 2023-01-01"
 * beside the issuing body. Two separate defects sat in that one line:
 *
 *   1. CATEGORY ERROR. AWS Responsible AI is vendor guidance. It is not a regulation,
 *      a standard or a supervisory instrument, so it has no effective date, no
 *      compliance date and no enforcement date — there is no body that could set one.
 *      The entry's own `regulator` field already said "(Industry Best Practice)", so
 *      the card contradicted itself within a single header row.
 *   2. UNSOURCED VALUE. Separately from the category error, `2023-01-01` appears in no
 *      AWS publication. It is a round-number placeholder, and it is two years and ten
 *      months before the only dated Responsible AI artifact AWS actually publishes.
 *
 * This is the third instrument to get a provenance module, after `./sr26Provenance.ts`
 * (SR 26-2) and `./osfiE23Provenance.ts` (OSFI E-23), and it exists for the same reason:
 * the verified facts live HERE, once, and every surface imports them rather than
 * restating them.
 *
 * WHAT WAS CHECKED
 * ----------------
 * Checked 2026-10-23 via the AWS documentation search and by fetching the pages:
 *   https://docs.aws.amazon.com/wellarchitected/latest/responsible-ai-lens/responsible-ai-lens.html  (HTTP 200)
 *   https://docs.aws.amazon.com/wellarchitected/latest/responsible-ai-lens/document-revisions.html
 *   https://aws.amazon.com/machine-learning/responsible-ai/                                          (HTTP 200)
 *
 * CONFIRMED by AWS:
 *   - The AWS Well-Architected Responsible AI Lens exists and carries a stated
 *     PUBLICATION date: "Publication date: November 19, 2025". The lens's own Document
 *     revisions table corroborates it with a single row — "Initial release | Initial
 *     release of the Responsible AI Lens. | November 19, 2025". Two independent places
 *     on the same instrument agree, so this is the one date-like value about AWS
 *     Responsible AI that may be rendered as fact.
 *   - The lens is organised as questions and best practices with ids of the shape
 *     `RAISP02-BP10`, not as a numbered control set.
 *   - AWS states the lens "complements existing Well-Architected publications" and is
 *     guidance for builder teams. Nothing on it is addressed to a regulated population.
 *
 * REFUTED:
 *   - `effectiveDate: '2023-01-01'`. No AWS publication carries this date, and AWS
 *     publishes no effective date for Responsible AI at all. Removed rather than
 *     caveated: a reader planning against a regulatory calendar reads an "effective"
 *     date as a deadline whether or not a hedge travels with it.
 *   - `{ date: '2024-11-01', event: 'Bedrock Guardrails enhanced for EU AI Act' }`. This
 *     asserts that an AWS feature release was made FOR a named regulation. No AWS
 *     announcement states it. It is the same defect class as SR 26-2's removed AI scope:
 *     a regulatory claim attributed to a party that never made it.
 *
 * STILL UNVERIFIED — stated as unverified rather than removed silently:
 *   - The three remaining Amazon Bedrock product-launch dates the entry used to list
 *     ('2023-04-13' Bedrock announced, '2023-09-28' "Bedrock GA with Guardrails",
 *     '2024-04-23' Bedrock Model Evaluation). The AWS documentation search does not
 *     reach announcements of that vintage, so none could be confirmed. The 2023-09-28
 *     one is additionally suspect on its face: it couples Bedrock's general availability
 *     to Guardrails, and Guardrails was a later, separately announced capability — so
 *     that row asserts a bundling that probably never happened. They are not re-dated
 *     from memory. See `AWS_RAI_PRODUCT_DATES_UNVERIFIED`.
 *
 * HOW TO USE IT
 * -------------
 * A surface that wants to show a date for AWS Responsible AI renders
 * `AWS_RAI_LENS_PUBLISHED` under the label `AWS_RAI_DATE_LABEL` — never under the word
 * "Effective". A surface making a factual claim about the material renders
 * `AWS_RAI_PROVENANCE_NOTE`.
 */

/** AWS's own name for the dated artifact. */
export const AWS_RAI_LENS_TITLE = 'AWS Well-Architected Responsible AI Lens';

/**
 * Publication date of the Responsible AI Lens, verified twice on the instrument itself
 * (the lens landing page header and its Document revisions table, which records this as
 * the initial release).
 *
 * This is a PUBLICATION date. It is not an effective date and must never be rendered
 * under that word — see `AWS_RAI_DATE_LABEL`.
 */
export const AWS_RAI_LENS_PUBLISHED = '2025-11-19';

/**
 * The label a surface MUST pair with `AWS_RAI_LENS_PUBLISHED`.
 *
 * Exported as a constant rather than left to each caller because the original defect was
 * precisely a correct-shaped date under the wrong word.
 */
export const AWS_RAI_DATE_LABEL = 'RAI Lens published';

/** The issuing party, with its nature stated. Amazon Web Services is not a regulator. */
export const AWS_RAI_ISSUER = 'Amazon Web Services (vendor guidance, not a regulation)';

/** The Responsible AI product page the entry links to. Verified HTTP 200. */
export const AWS_RAI_SOURCE_URL = 'https://aws.amazon.com/machine-learning/responsible-ai/';

/** The dated instrument itself. Verified HTTP 200. */
export const AWS_RAI_LENS_URL =
  'https://docs.aws.amazon.com/wellarchitected/latest/responsible-ai-lens/responsible-ai-lens.html';

/**
 * The statement that replaces the removed effective date.
 *
 * Rendered wherever a surface would otherwise want to put a date in a regulatory
 * calendar slot. It answers the reader's question ("when does this bind me?") instead of
 * leaving a blank for someone to refill with a placeholder.
 */
export const AWS_RAI_NO_EFFECTIVE_DATE =
  'AWS Responsible AI is vendor guidance and has no effective, compliance or enforcement date — there is no body that could set one. The only date AWS publishes for it is the publication date of the Well-Architected Responsible AI Lens, 19 November 2025.';

/**
 * The claim a surface must NOT make without saying whose claim it is.
 *
 * The compliance catalog carries 35 controls under `aws-rai-lens`. The lens does not
 * enumerate a numbered control set — it publishes questions and best practices with
 * `RAISP…-BP…` ids — so the 35 are AVA's selection and grouping.
 */
export const AWS_RAI_CONTROL_DECOMPOSITION_IS_AVA =
  'The Responsible AI Lens publishes questions and best practices (ids of the shape RAISP02-BP10), not a numbered control set. The 35 controls carried under aws-rai-lens are AVA’s selection from the lens, not an AWS-published control count.';

/** Pinned so the propagation test can assert them absent by substring. */
export const AWS_RAI_REFUTED_CLAIMS = [
  '2023-01-01',
  'Bedrock Guardrails enhanced for EU AI Act',
] as const;

/**
 * Product-launch dates the entry asserted that could not be confirmed.
 *
 * Kept as a named record of what was removed and why, so a later reader does not
 * reinstate them from memory and so the removal is auditable. If a source is found,
 * add the dates back WITH it.
 */
export const AWS_RAI_PRODUCT_DATES_UNVERIFIED =
  'The AWS product-launch dates this card previously listed (Bedrock announced 2023-04-13, "Bedrock GA with Guardrails" 2023-09-28, Bedrock Model Evaluation 2024-04-23) could not be confirmed against any AWS publication reachable from here, and the second couples Bedrock’s general availability to Guardrails, which was announced separately and later. They were removed rather than re-dated from memory.';

/** The one-line statement of fact, for a surface with room for a sentence. */
export const AWS_RAI_PROVENANCE_NOTE =
  'AWS Responsible AI is Amazon Web Services’ own guidance for building AI systems on AWS. It is not a regulation and carries no effective or compliance date. The one dated artifact is the AWS Well-Architected Responsible AI Lens, published 19 November 2025 — verified against the lens landing page and its Document revisions table. The controls shown here are AVA’s selection from that lens, not an AWS-published control set.';

/**
 * The ten dimensions of responsible AI, exactly as the Lens itself enumerates them.
 *
 * Verified 2026-10-24 by reading the Lens landing page, which introduces them verbatim:
 * "At AWS, we define Responsible AI using a core set of dimensions that we update over
 * time as AI evolves." Order is AWS's own.
 *
 * NOTE THE COUNT. The Lens lists TEN, splitting Privacy from Security and Veracity from
 * Robustness. The `aws.amazon.com/ai/responsible-ai/` marketing page groups the same
 * material into EIGHT, as "Privacy and security" and "Veracity and robustness". Both are
 * AWS, so neither number is wrong — but a surface quoting "the eight dimensions" is
 * quoting the marketing page, and a surface quoting the Lens must say ten.
 */
export const AWS_RAI_LENS_DIMENSIONS = [
  'Controllability',
  'Privacy',
  'Security',
  'Safety',
  'Veracity',
  'Robustness',
  'Fairness',
  'Explainability',
  'Transparency',
  'Governance',
] as const;

/**
 * How the Lens is ACTUALLY organised, in its own words.
 *
 * Verified verbatim: "The Responsible AI Lens is structured as a set of eight focus areas,
 * each of which aligns with a phase in the machine learning lifecycle. Each focus area
 * contains a set of key questions for builders to consider, and each question is answered
 * with a set of best practices."
 *
 * So the Lens's top-level unit is a LIFECYCLE PHASE, not a dimension — and certainly not a
 * "pillar". The dimensions are a cross-cutting vocabulary used to identify risk within the
 * focus areas.
 */
export const AWS_RAI_LENS_REAL_STRUCTURE =
  'Eight focus areas, each aligned to a phase of the machine learning lifecycle. Each focus area contains key questions, and each question is answered with a set of best practices (ids of the shape RAISP02-BP10). The ten responsible-AI dimensions are a cross-cutting vocabulary used within the focus areas, not the top-level structure.';

/**
 * Why the word "pillar" must not be used for these groupings.
 *
 * "Pillar" is already taken inside AWS Well-Architected, where it names the six pillars of
 * the Framework — Operational Excellence, Security, Reliability, Performance Efficiency,
 * Cost Optimization and Sustainability. The Lens does not call responsible-AI dimensions
 * pillars, and reusing the word inside a Well-Architected-branded framework merges two
 * different AWS taxonomies into one that AWS does not publish.
 */
export const AWS_RAI_PILLAR_IS_THE_WRONG_WORD =
  'AWS Well-Architected reserves "pillar" for the six pillars of the Framework (Operational Excellence, Security, Reliability, Performance Efficiency, Cost Optimization, Sustainability). The Responsible AI Lens calls its ten responsible-AI concepts DIMENSIONS, never pillars.';

/**
 * The claim a surface must NOT make without saying whose claim it is — the grouping names.
 *
 * AVA groups its 35 selected controls under seven headings: Governance, Fairness,
 * Explainability, Privacy & Security, Robustness, Transparency and Controllability. That
 * set is AVA's, not the Lens's, in four separate ways:
 *   - It has SEVEN members where the Lens lists ten dimensions and eight focus areas.
 *   - It OMITS Safety entirely, which is the defect the `aws-rai-lens` comment in
 *     mockData.ts had already noticed ("THIS FRAMEWORK HAS NO SAFETY PILLAR") but had
 *     only recorded in a code comment, where no reader of the product can see it.
 *   - It OMITS Veracity, folding it into "Robustness"; the Lens separates them.
 *   - It merges Privacy and Security, which the Lens lists as two dimensions.
 * It also called each heading a "Pillar" — see `AWS_RAI_PILLAR_IS_THE_WRONG_WORD`.
 */
export const AWS_RAI_DIMENSION_NAMES_ARE_AVA =
  'The seven headings these controls are grouped under are AVA’s, not the Lens’s. The Responsible AI Lens is structured as eight machine-learning-lifecycle focus areas and names ten responsible-AI dimensions (Controllability, Privacy, Security, Safety, Veracity, Robustness, Fairness, Explainability, Transparency, Governance). AVA’s grouping has seven headings, merges Privacy with Security, folds Veracity into Robustness, and omits Safety — so no AWS Safety guidance is represented here at all.';

/**
 * The Lens's own instruction about being used the way AVA uses it.
 *
 * Verbatim: "Do not use this guidance as a compliance or assurance checklist." And:
 * "Treat each question, best practice, and implementation guidance as considerations, not
 * recommendations or requirements."
 *
 * AVA renders these 35 items as controls with pass / fail / in-progress statuses inside a
 * Compliance Center, which is a compliance checklist. That is a defensible product choice,
 * but it is AVA's choice against the instrument's explicit advice, so the surface has to
 * say so rather than let the framing imply AWS endorses it.
 */
export const AWS_RAI_NOT_A_COMPLIANCE_CHECKLIST =
  'The Lens states, verbatim: "Do not use this guidance as a compliance or assurance checklist", and asks that its best practices be treated "as considerations, not recommendations or requirements". Scoring them as pass/fail controls is AVA’s framing, not an AWS-sanctioned conformance scheme.';

/** Dates AWS does publish, each with the thing it is the date OF. */
export const AWS_RAI_KEY_DATES = [
  {
    date: AWS_RAI_LENS_PUBLISHED,
    event: 'AWS Well-Architected Responsible AI Lens published (initial release)',
  },
] as const;
