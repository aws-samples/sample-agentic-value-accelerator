/**
 * euAiActArticle73 — the serious-incident REPORTING OBLIGATION, and the only conditions
 * under which a countdown against it may be drawn.
 *
 * WHY A SIBLING MODULE AND NOT A BRANCH IN `euAiActProvenance`
 * -----------------------------------------------------------
 * `./euAiActProvenance.ts` answers one question: what does each of the Regulation's several
 * DATES mean. The facts here are a different kind — durations, trigger conditions, and who
 * is bound — and they are consumed by an operational surface rather than by a framework
 * explorer. Same reason `operations/alertRuleProvenance.ts` is a sibling of
 * `operations/incidentProvenance.ts` rather than a branch inside it.
 *
 * This module RESTATES NO DATE. Every date it needs is imported from `./euAiActProvenance`,
 * which is the single verified record for them. Five surfaces independently restated this
 * instrument's dates before that module existed, and the deadlines below were on their way
 * to the same fate: at the time of writing, SIX surfaces restate the 2/10/15-day clocks
 * independently and TWO of them disagree with the Regulation (see
 * `ART_73_KNOWN_MISSTATEMENTS`).
 *
 * WHAT WAS CHECKED
 * ----------------
 * Verified 2026-10-26 against the authentic text, read directly rather than from memory or
 * from a mirror. `eur-lex.europa.eu` sits behind an AWS WAF JavaScript challenge and returns
 * HTTP 202 with an interstitial and no document to any server-side fetch, so the text was
 * read from the Publications Office CELLAR repository that EUR-Lex itself renders from:
 *
 *   http://publications.europa.eu/resource/celex/32024R1689
 *     Accept: application/xhtml+xml, Accept-Language: eng
 *     -> HTTP 200, 1,262,391 bytes, document `L_202401689EN.000101.fmx.xml`
 *     (the English OJ L-series Formex rendering — primary, not secondary)
 *
 * Article 73(1)-(10), Article 3(49) and Article 113 were each extracted from that document
 * and are quoted verbatim below. The human-checkable citation is the ELI URL on
 * `EU_AI_ACT_ELI_URL`.
 *
 * A CONSOLIDATED VERSION DOES EXIST, and this comment said it did not until 2026-10-26.
 * Bare `02024R1689` 404s (a consolidated CELEX needs the consolidation-date suffix), but
 * `02024R1689-20260727` answers HTTP 200 with 851,286 bytes from CELLAR. It is a
 * documentation tool with no legal effect by its own disclaimer, so the quotes below are
 * still taken from the authentic OJ texts — but it corroborates them, and the amending act
 * is no longer applied purely by hand. See
 * `EU_AI_ACT_AMENDMENT.consolidatedSourceFetched` for the fetch and
 * `ART_73_AMENDMENT_RECORD` for what the amendment does and does not touch.
 *
 * WHAT THIS OBLIGATION IS NOT
 * ---------------------------
 * Article 73 is narrow, and three nearby obligations get mistaken for it. A surface that
 * draws a 15-day countdown over "incidents" in general is wrong about all three. See
 * `ART_73_ADJACENT_OBLIGATIONS`.
 */

import {
  EU_AI_ACT_AMENDMENT,
  EU_AI_ACT_CELEX,
  EU_AI_ACT_ELI_URL,
  EU_AI_ACT_GENERAL_APPLICATION,
  EU_AI_ACT_SOURCE_URL,
} from './euAiActProvenance';

/** Re-exported so a consumer needs one import for "the Article 73 facts". */
export { EU_AI_ACT_CELEX, EU_AI_ACT_ELI_URL, EU_AI_ACT_SOURCE_URL };

/**
 * The document the quotes below were read out of, named so a reader can repeat the fetch.
 *
 * Deliberately NOT the eur-lex.europa.eu URL: that one cannot be fetched (HTTP 202 WAF
 * challenge), and citing a URL that does not answer as the source of a verbatim quote is
 * how an unverifiable claim acquires a footnote.
 */
export const ART_73_SOURCE_FETCHED =
  'http://publications.europa.eu/resource/celex/32024R1689 (Accept: application/xhtml+xml, Accept-Language: eng) -> L_202401689EN.000101.fmx.xml';

/**
 * When Article 73 begins to apply.
 *
 * Article 73 sits in Chapter IX ("Post-market monitoring, information sharing and market
 * surveillance", Section 2 "Sharing of information on serious incidents"). Chapter IX
 * appears in NONE of the exceptions in Article 113's third paragraph, so it takes the
 * general date of application and nothing else — which is why this is an import rather
 * than a date typed here.
 */
export const ART_73_APPLIES_FROM = EU_AI_ACT_GENERAL_APPLICATION;

/**
 * Which incidents Article 73 binds. All three conditions, not any of them.
 *
 * This is the part a dashboard gets wrong by omission. An operations incident store holds
 * incidents; Article 73 binds a far smaller set, and nothing in a generic incident record
 * answers any of these three questions.
 */
export const ART_73_SCOPE_CONDITIONS = [
  {
    id: 'high-risk',
    label: 'The AI system is HIGH-RISK',
    detail:
      'Art. 73(1) binds "[p]roviders of high-risk AI systems". Classification is Art. 6 — '
      + 'Annex III (Art. 6(2)) or an Annex I product safety component (Art. 6(1)). An agent '
      + 'that is not a high-risk system is outside Article 73 entirely.',
  },
  {
    id: 'union-market',
    label: 'It is PLACED ON THE UNION MARKET',
    detail:
      'Art. 73(1): "placed on the Union market". The reporting addressee follows from this '
      + 'too — the market surveillance authorities of the Member States WHERE THE INCIDENT '
      + 'OCCURRED, not where the provider is established.',
  },
  {
    id: 'serious-incident',
    label: 'The event is a SERIOUS INCIDENT under Art. 3(49)',
    detail:
      'Art. 3(49) is a closed list of four consequences. An incident that leads to none of '
      + 'them is not a serious incident and carries no Article 73 clock — however severe it '
      + 'was operationally.',
  },
  {
    id: 'provider-role',
    label: 'We are acting as the PROVIDER',
    detail:
      'Art. 73(1) binds providers. A deployer\'s duty is Art. 26(5) and has no day count; '
      + 'Art. 73\'s periods reach a deployer only mutatis mutandis, and only where the '
      + 'provider could not be reached.',
  },
] as const;

/**
 * Article 3(49), verbatim. The closed list of what makes an incident "serious".
 *
 * Quoted in full because the sub-point IDENTITY is load-bearing: Art. 73(3) cross-references
 * point (b) and nothing else, and Art. 73(9)/(10) narrow to point (c) and nothing else.
 */
export const ART_3_49_SERIOUS_INCIDENT_LIMBS = [
  {
    point: 'a',
    text: 'the death of a person, or serious harm to a person\'s health',
    /**
     * Point (a) covers TWO consequences with DIFFERENT clocks, and this is the single
     * easiest mapping error in the Article. Art. 73(4) is drafted around "the death of a
     * person" — not around point (a) as such — so "serious harm to a person's health"
     * stays on the 15-day default of Art. 73(2).
     */
    note: 'Death -> Art. 73(4), 10 days. Serious harm to health -> Art. 73(2), 15 days.',
  },
  {
    point: 'b',
    text:
      'a serious and irreversible disruption of the management or operation of critical '
      + 'infrastructure',
    note:
      'The 2-day limb, cross-referenced by Art. 73(3). BOTH qualifiers bind: serious AND '
      + 'irreversible. "Critical infrastructure" is Art. 3(62), which adopts Art. 2(4) of '
      + 'Directive (EU) 2022/2557.',
  },
  {
    point: 'c',
    text: 'the infringement of obligations under Union law intended to protect fundamental rights',
    note:
      'Default 15-day clock. This is also the ONLY limb that survives the Art. 73(9) and '
      + 'Art. 73(10) narrowings.',
  },
  {
    point: 'd',
    text: 'serious harm to property or the environment',
    note: 'Default 15-day clock.',
  },
] as const;

/** The limb of Article 73 a recorded determination names. */
export type Article73Limb =
  | 'death'
  | 'critical-infrastructure'
  | 'widespread-infringement'
  | 'general'
  | 'not-serious';

/**
 * The deadlines, as the Regulation sets them.
 *
 * `days: null` on `not-serious` is the point of the type: there is no clock, and a renderer
 * must not reach for a default. Note `null <= 2` and `null < 1` are both TRUE in JS, so
 * every consumer compares against `days === null` explicitly and never by relational
 * operator.
 */
export interface Article73Deadline {
  limb: Article73Limb;
  /** Statutory outer limit in days, or null where the Regulation sets no day count. */
  days: number | null;
  /** The paragraph that sets it. */
  paragraph: string;
  /** Short label for a table cell. */
  label: string;
  /** The condition that selects this limb, in the Regulation's own words. */
  trigger: string;
  /** What the period runs FROM. Not the same across the three limbs. */
  startEvent: string;
  /** The verbatim operative clause. */
  quote: string;
  /**
   * The limb's name as it appears in the compliance catalog's Art.73 control label, or
   * null where the limb carries no clock and so is absent from that label.
   *
   * WHY THIS LIVES ON THE RECORD rather than in a second map beside it. The label is
   * built by `art73CatalogLabel()`, which groups the clock-bearing limbs by their
   * (days, paragraph) pair. A separate lookup table would be a hand-kept list keyed by
   * limb — the shape this repo has repeatedly found to be unsafe, because deleting an
   * entry drops that limb from the published label with no test going red. Here the
   * phrase cannot be separated from the facts it names, and
   * `(days === null) === (catalogPhrase === null)` is asserted as an accounting identity,
   * so a NEW clock-bearing limb added without a phrase fails rather than being silently
   * omitted from a published list of statutory deadlines.
   */
  catalogPhrase: string | null;
}

export const ART_73_DEADLINES: readonly Article73Deadline[] = [
  {
    limb: 'critical-infrastructure',
    catalogPhrase: 'critical infrastructure',
    days: 2,
    paragraph: 'Art. 73(3)',
    label: '2 days',
    trigger: 'A serious incident as defined in Art. 3(49)(b) — serious and irreversible disruption of critical infrastructure.',
    startEvent:
      'Awareness only. Art. 73(3) has NO causal-link element at all, unlike Art. 73(2) and '
      + 'Art. 73(4) — the two days run from awareness and nothing else.',
    quote:
      'Notwithstanding paragraph 2 of this Article, in the event of a widespread '
      + 'infringement or a serious incident as defined in Article 3, point (49)(b), the '
      + 'report referred to in paragraph 1 of this Article shall be provided immediately, '
      + 'and not later than two days after the provider or, where applicable, the deployer '
      + 'becomes aware of that incident.',
  },
  {
    limb: 'widespread-infringement',
    catalogPhrase: 'widespread infringement',
    days: 2,
    paragraph: 'Art. 73(3)',
    label: '2 days',
    trigger:
      'A "widespread infringement" as defined in Art. 3(61) — a cross-border harm to the '
      + 'collective interests of individuals, meeting the two/three Member State tests.',
    startEvent:
      'Awareness only, as for the other Art. 73(3) trigger.',
    quote:
      'Notwithstanding paragraph 2 of this Article, in the event of a widespread '
      + 'infringement or a serious incident as defined in Article 3, point (49)(b), the '
      + 'report referred to in paragraph 1 of this Article shall be provided immediately, '
      + 'and not later than two days after the provider or, where applicable, the deployer '
      + 'becomes aware of that incident.',
  },
  {
    limb: 'death',
    // NOT "death or serious harm". Art. 73(4)'s ten days are for the death of a person
    // ONLY; serious harm to health is an Art. 3(49)(a) consequence on the general
    // Art. 73(2) 15-day limb. Bundling them is one of the three errors in the catalog
    // text this record replaced, and it put serious-harm cases on a deadline 13 days
    // shorter than the one that governs them.
    catalogPhrase: 'death',
    days: 10,
    paragraph: 'Art. 73(4)',
    label: '10 days',
    trigger: 'The death of a person.',
    startEvent:
      'Ten days after THE DATE ON WHICH awareness arises. The separate "immediately" duty '
      + 'here has a LOWER threshold than Art. 73(2): it starts once a causal relationship '
      + 'is established "or as soon as it suspects" one.',
    quote:
      'Notwithstanding paragraph 2, in the event of the death of a person, the report shall '
      + 'be provided immediately after the provider or the deployer has established, or as '
      + 'soon as it suspects, a causal relationship between the high-risk AI system and the '
      + 'serious incident, but not later than 10 days after the date on which the provider '
      + 'or, where applicable, the deployer becomes aware of the serious incident.',
  },
  {
    limb: 'general',
    catalogPhrase: 'general',
    days: 15,
    paragraph: 'Art. 73(2)',
    label: '15 days',
    trigger:
      'Any other serious incident under Art. 3(49) — including serious harm to a person\'s '
      + 'health, a fundamental-rights infringement (point (c)) and serious harm to property '
      + 'or the environment (point (d)).',
    startEvent:
      'Fifteen days after awareness. A SECOND, earlier duty runs in parallel: the report is '
      + 'due "immediately" once a causal link, or the reasonable likelihood of one, is '
      + 'established. The 15 days are an outer limit, not a budget — and Art. 73(2) second '
      + 'subparagraph requires the period to "take account of the severity".',
    quote:
      'The report referred to in paragraph 1 shall be made immediately after the provider '
      + 'has established a causal link between the AI system and the serious incident or the '
      + 'reasonable likelihood of such a link, and, in any event, not later than 15 days '
      + 'after the provider or, where applicable, the deployer, becomes aware of the serious '
      + 'incident.',
  },
  {
    limb: 'not-serious',
    // null, not '' and not 'none'. This limb carries no clock, so it has no place in a
    // list of reporting deadlines; an empty string would render as a nameless limb with
    // a blank period rather than being excluded.
    catalogPhrase: null,
    days: null,
    paragraph: 'Art. 3(49)',
    label: 'no Art. 73 clock',
    trigger:
      'Assessed and found NOT to be a serious incident — the event leads to none of the '
      + 'four consequences in Art. 3(49).',
    startEvent: 'No period runs.',
    quote:
      '\'serious incident\' means an incident or malfunctioning of an AI system that '
      + 'directly or indirectly leads to any of the following: (a) the death of a person, or '
      + 'serious harm to a person\'s health; (b) a serious and irreversible disruption of '
      + 'the management or operation of critical infrastructure; (c) the infringement of '
      + 'obligations under Union law intended to protect fundamental rights; (d) serious '
      + 'harm to property or the environment;',
  },
] as const;

const DEADLINE_BY_LIMB = new Map<Article73Limb, Article73Deadline>(
  ART_73_DEADLINES.map(d => [d.limb, d]),
);

/**
 * The Art.73 control label the compliance catalog publishes, DERIVED from the deadlines
 * above rather than typed out somewhere else.
 *
 * ## Why this is a function and not a string in `mockData.ts`
 *
 * Until 2026-11-30 it WAS a string in `mockData.ts`, and it was wrong in three ways at
 * once — see `ART_73_KNOWN_MISSTATEMENTS`. Repairing the literal in place would have left
 * three copies of the same statutory facts that merely happened to agree: this module,
 * the catalog source, and the generated backend artifact derived from it. Agreement
 * reached by hand is not a property; it is a coincidence with a maintenance cost.
 *
 * The standing rule is already enforced elsewhere for exactly this reason — `D3` of
 * `test_audit_trail_persisted_and_art73_restatement.test.ts` caught
 * `IncidentPlaybooks.tsx` restating Article 73 facts locally, including a 14-day
 * follow-up deadline that does not exist in the Regulation. A control label that states
 * day counts and paragraph numbers is an Article 73 fact, so it is derived here and
 * imported there.
 *
 * ## Why it GROUPS limbs instead of listing them
 *
 * Critical infrastructure and widespread infringement are two different triggers of the
 * SAME period — Art. 73(3), two days. Listing them separately would publish "2 days
 * critical infrastructure / 2 days widespread infringement" and imply two distinct rules
 * where the paragraph sets one. Grouping on the `(days, paragraph)` pair yields "2 days
 * critical infrastructure or widespread infringement Art. 73(3)", and it does so FROM THE
 * DATA: nothing here is told that those two limbs share a period, so an amendment that
 * split them would regroup the label automatically rather than leaving a stale conflation.
 *
 * Longest period first, so the general 15-day limb leads and the two-day limb lands last.
 *
 * ## Why duration, limb and paragraph stay adjacent
 *
 * That triple is the unit a reader checks, and the defect being fixed was precisely a
 * MIS-PAIRING of the three — every digit in the old text appears in the Article, just
 * against the wrong limb. Keeping them adjacent is also what lets a gate assert the
 * pairing rather than the presence of a number.
 */
export function art73CatalogLabel(
  deadlines: readonly Article73Deadline[] = ART_73_DEADLINES,
): string {
  const groups = new Map<string, { days: number; paragraph: string; phrases: string[] }>();
  for (const d of deadlines) {
    // A limb with no clock has no place in a list of reporting periods. Tested with
    // `=== null` rather than a relational or truthiness check: `null >= 0` is TRUE in JS,
    // so `d.days >= 0` would admit the no-clock limb and publish it with a blank period.
    if (d.days === null || d.catalogPhrase === null) continue;
    const key = `${d.days}|${d.paragraph}`;
    const existing = groups.get(key);
    if (existing) existing.phrases.push(d.catalogPhrase);
    else {
      groups.set(key, { days: d.days, paragraph: d.paragraph, phrases: [d.catalogPhrase] });
    }
  }
  const limbs = [...groups.values()]
    .sort((a, b) => b.days - a.days)
    .map(g => `${g.days} days ${g.phrases.join(' or ')} ${g.paragraph}`);
  return (
    'Serious-incident reporting process (provider reports immediately, and no later '
    + `than: ${limbs.join(' / ')})`
  );
}

/**
 * The computed label, for `mockData.ts` to import so the catalog restates nothing.
 *
 * "immediately, and no later than" distributes the immediacy duty over EVERY limb, which
 * is what the Regulation does — "immediately" appears in all three operative paragraphs.
 * The text this replaced spent it on one limb ("immediate for critical infrastructure"),
 * which both overstated that limb's urgency against its real two-day outer limit and
 * implied the other limbs carry no immediacy duty at all. Both halves were wrong.
 */
export const ART_73_CATALOG_LABEL = art73CatalogLabel();

export function article73Deadline(limb: Article73Limb): Article73Deadline | null {
  return DEADLINE_BY_LIMB.get(limb) ?? null;
}

/**
 * The one thing about these periods that the authentic text DOES NOT SETTLE.
 *
 * Article 73 says "15 days", "two days" and "10 days" with no qualifier, and Article 3
 * defines no unit of "day". The general EU instrument on time limits is Regulation (EEC,
 * Euratom) No 1182/71, which was NOT read as part of this verification — so whether these
 * are calendar or working days is recorded here as unverified rather than assumed.
 *
 * AVA counts CALENDAR days. That is the stricter of the two readings (a calendar-day
 * deadline never falls later than the working-day equivalent), so the disclosed assumption
 * cannot make a report look more timely than it is. The assumption is shown next to any
 * computed deadline rather than buried here.
 */
export const ART_73_DAY_UNIT_UNVERIFIED =
  'The Regulation sets these periods as "15 days", "two days" and "10 days" without saying whether they are calendar or working days, and Art. 3 defines no unit. AVA counts CALENDAR days — the stricter reading, so a deadline shown here is never later than a working-day count would make it. The general EU rule on time limits (Reg. (EEC, Euratom) No 1182/71) was not read as part of this verification.';

/**
 * Obligations that look like Article 73 and are not it. None of them has a 2/10/15-day clock.
 *
 * Each was checked in the same read of the authentic text.
 */
export const ART_73_ADJACENT_OBLIGATIONS = [
  {
    id: 'deployer',
    article: 'Art. 26(5)',
    who: 'Deployers of high-risk AI systems',
    deadline: 'immediately — no day count',
    detail:
      'A deployer that identifies a serious incident must "immediately inform first the '
      + 'provider, and then the importer or distributor and the relevant market '
      + 'surveillance authorities". Article 73 applies to a deployer only MUTATIS MUTANDIS '
      + 'and only "[i]f the deployer is not able to reach the provider". A 15/2/10-day '
      + 'countdown drawn for a deployer asserts a condition nobody recorded.',
  },
  {
    id: 'gpai',
    article: 'Art. 55(1)(c)',
    who: 'Providers of general-purpose AI models WITH SYSTEMIC RISK',
    deadline: 'without undue delay — no day count',
    detail:
      'Different addressee (the AI Office, and as appropriate national competent '
      + 'authorities) and a different subject (GPAI models, not high-risk systems). There '
      + 'is no number to count down to. Applicable since 2 August 2025 via Chapter V, i.e. '
      + 'EARLIER than Article 73.',
  },
  {
    id: 'ai-office-competence',
    article: 'Art. 75(1a), inserted by Reg. (EU) 2026/1744',
    who: 'Providers of high-risk systems under AI Office exclusive competence',
    deadline: 'the Art. 73 periods, but reported to the AI Office',
    detail:
      'A derogation from Art. 73 on the ADDRESSEE, not on the clock: Art. 73(2) to (9) '
      + 'apply mutatis mutandis, but the report goes to the AI Office, which then transmits '
      + 'to the market surveillance authority. Relevant where a system is built on a GPAI '
      + 'model by the same provider, or is integrated into a designated VLOP/VLOSE.',
  },
  {
    id: 'msa-seven-days',
    article: 'Art. 73(8)',
    who: 'The market surveillance authority — NOT the provider',
    deadline: 'seven days from receipt',
    detail:
      'The authority must act within seven days of receiving the notification. This period '
      + 'is the easiest in the Article to mis-scrape into an operator dashboard as a fourth '
      + 'reporting clock. It binds the regulator.',
  },
] as const;

/**
 * Two narrowings that REDUCE what has to be reported. Recorded so that a future "report
 * everything" default is a known departure from the text rather than an oversight.
 */
export const ART_73_NARROWINGS = [
  {
    paragraph: 'Art. 73(9)',
    detail:
      'For Annex III high-risk systems whose PROVIDER is subject to Union legislative '
      + 'instruments laying down equivalent reporting obligations, notification is limited '
      + 'to serious incidents under Art. 3(49)(c) — the fundamental-rights limb. Points '
      + '(a), (b) and (d) drop out. The condition attaches to the provider, not the system.',
  },
  {
    paragraph: 'Art. 73(10)',
    detail:
      'For high-risk systems that are, or are safety components of, devices covered by '
      + 'Regulation (EU) 2017/745 or (EU) 2017/746, notification is likewise limited to '
      + 'Art. 3(49)(c) AND is made to a national competent authority chosen by the Member '
      + 'States, not to the market surveillance authority.',
  },
  {
    paragraph: 'Art. 73(5)',
    detail:
      'An initial INCOMPLETE report may be submitted where necessary to ensure timely '
      + 'reporting, followed by a complete one. The Regulation sets NO deadline on the '
      + 'complete report — the 2/10/15-day limits are satisfied by the initial report. A '
      + 'countdown to a "complete report" deadline would be an invented number.',
  },
] as const;

/**
 * The amendment, and why it does NOT move anything in this module.
 *
 * Regulation (EU) 2026/1744 (the "Digital Omnibus on AI", OJ L 2026/1744 of 24.7.2026, in
 * force on the third day after publication) amends Regulation (EU) 2024/1689. Fetched and
 * read at http://publications.europa.eu/resource/celex/32026R1744 ->
 * `L_202601744EN.000101.fmx.xml`.
 *
 * Its amending instructions touch Articles 1, 2, 3, 4, 5, 6, 10, 11, 17, 25, 27, 28, 29,
 * 30, 40, 42, 43, 50, 56, 57, 58, 60, 63, 64, 69, 70, 72, 75, 76, 77, 95, 96, 97, 99, 111
 * and 113, plus Annexes I, VIII and XIV.
 *
 * ARTICLE 73 IS NOT ON THAT LIST, and neither is Article 3, point (49) — the Art. 3
 * amendment reaches only points (14), (14a) and (14b). So every quote above is current.
 *
 * Article 113 IS amended, but only its THIRD paragraph; the second paragraph ("It shall
 * apply from 2 August 2026") is untouched, and Chapter IX appears in none of the
 * exceptions. Article 73 therefore still applies from the general date of application.
 *
 * WHAT THIS DOES CHANGE, ELSEWHERE: Art. 113's point (c) no longer defers "Article 6(1) and
 * the corresponding obligations … from 2 August 2027". It now defers Chapter III Sections 1,
 * 2 and 3 (except Art. 6(5)) to 2 December 2027 for Annex III / Art. 6(2) high-risk systems
 * and to 2 August 2028 for Annex I / Art. 6(1) systems.
 *
 * THAT CORRECTION HAS LANDED. `EU_AI_ACT_APPLICATION_SCHEME` in ./euAiActProvenance.ts was
 * rebuilt: five rows to eight, one deferral to two keyed on `highRiskRoute`, and point (d)
 * carried with `amendmentStatus: 'added'`. This module no longer "reports rather than
 * edits" - it owns the VERBATIM QUOTES, that module owns the DATES, and
 * `EU_AI_ACT_AMENDMENT.verbatimRecordedIn` points here so there is exactly one copy of the
 * text. Do not restate a date here; import it.
 *
 * AND THE INSTRUMENT'S OWN METADATA IS NOW IMPORTED TOO. This record previously duplicated
 * the amending act's celex, title, OJ reference, fetch recipe, entry-into-force date and
 * basis, and two of its findings, alongside `EU_AI_ACT_AMENDMENT` which already held all of
 * them - two copies of '2026-07-27'. It now carries `amendment: EU_AI_ACT_AMENDMENT` and
 * reads them through it.
 *
 * THE DATE THAT ACTUALLY COST THE MOST WAS 2026-08-02, WHOSE DIGITS NEVER CHANGED. Five
 * surfaces said the Annex III high-risk obligations applied from it. Point (c) now defers
 * all of Chapter III Sections 1-3, so that obligation set moved to 2027-12-02, sixteen
 * months later. A search for the superseded "2027-08-02" finds none of them. When an
 * amendment changes WHICH PROVISIONS a date governs, grep the provisions, not the digits.
 */
export const ART_73_AMENDMENT_RECORD = {
  /**
   * THE AMENDING INSTRUMENT'S OWN METADATA, IMPORTED — not restated.
   *
   * This record used to carry its own `celex`, `title`, `ojReference`, `entryIntoForce`,
   * `entryIntoForceBasis`, `sourceFetched`, `consolidatedVersionAvailable` and
   * `annexPairingIsVerbatim`. Every one of those is a fact about Regulation (EU) 2026/1744
   * as an instrument, and `EU_AI_ACT_AMENDMENT` in ./euAiActProvenance.ts holds all of
   * them. Keeping both meant TWO COPIES OF '2026-07-27' — exactly the shape of defect
   * these two modules exist to prevent, and the one that let a single false claim about
   * this instrument reach six rendered strings and six code comments.
   *
   * The dependency direction already allowed the fix: this module imports FROM
   * euAiActProvenance (for `EU_AI_ACT_GENERAL_APPLICATION`), so pointing at the record
   * adds no cycle. The reverse would: that module cannot import the verbatim quotes back,
   * which is why `EU_AI_ACT_AMENDMENT.verbatimRecordedIn` NAMES this location instead.
   *
   * The split of ownership is therefore: that module owns the instrument and its DATES,
   * this one owns the VERBATIM AMENDING TEXT. Read a date through `.amendment`.
   */
  amendment: EU_AI_ACT_AMENDMENT,
  article73Amended: false,
  article349Amended: false,
  /**
   * The amending instructions for Art. 113, VERBATIM — item (40), quoted in full.
   *
   * Recorded as text rather than summarised because a summary is what went wrong the first
   * time: an earlier relay of this finding reported only point (c) and missed that (a) was
   * also replaced and that a new point (d) was added. All three are here.
   *
   * Typographic quotes in the source are rendered as straight quotes; nothing else altered.
   */
  article113Item40Verbatim:
    '(40) in Article 113, the third paragraph is amended as follows: '
    + '(a) point (a) is replaced by the following: "(a) Chapters I and II shall apply from '
    + '2 February 2025, with the exception of Article 5(1), first subparagraph, points (ba) '
    + 'and (bb), and Article 5(1a) and (1b) which shall apply from 2 December 2026;"; '
    + '(b) point (c) is replaced by the following: "(c) Chapter III, Sections 1, 2, and 3, '
    + 'with the exception of Article 6(5), shall apply from: (i) 2 December 2027 as regards '
    + 'AI systems classified as high-risk pursuant to Article 6(2) and Annex III; and '
    + '(ii) 2 August 2028 as regards AI systems classified as high-risk pursuant to '
    + 'Article 6(1) and Annex I;"; '
    + '(c) the following point is added: "(d) Articles 102 to 110 shall apply from '
    + '27 July 2026.";',
  /**
   * Item (39), VERBATIM — Article 111, BOTH LIMBS.
   *
   * Limb (a) is the Article 111(2) grace period. Worth recording because the legacy-system
   * cliff no longer names a date at all: it now FLOATS to whatever the Chapter III date is,
   * so a surface that hard-codes 2 August 2026 for it is wrong twice over. Note the first
   * extraction attempt on this landed on a RECITAL rather than the operative item; item
   * (39) is the amending instruction, and recital (39) is a different passage that says
   * nothing operative.
   *
   * LIMB (b) WAS MISSING FROM THIS FIELD UNTIL 2026-10-26, and its absence is the point of
   * the rule. This field is named for ITEM (39), so it must carry the whole item; it
   * carried only (a). The same failure had already happened once on item (40) — an earlier
   * relay reported only point (c) and dropped (a) and (d) — and the first relay of THIS
   * finding dropped (a) and (d) of item (40) all over again. A SUMMARISED AMENDMENT LOSES
   * LIMBS. Record verbatim text with paragraph cites, never prose.
   *
   * Limb (b) adds a NEW Article 111(4): a four-month transitional period for synthetic
   * content marking. It is a real, dated obligation that nothing else in this codebase
   * records, and it is the only place the Art. 50(2) marking duty acquires a deadline
   * distinct from the general date of application.
   *
   * Extracted 2026-10-26 from the authentic text at offset ~130,400 of the flattened
   * document (see `.amendment.sourceFetched` for the fetch). Typographic quotes in the
   * source are rendered as straight quotes and the source's non-breaking spaces as
   * ordinary spaces; nothing else altered.
   */
  article111Item39Verbatim:
    '(39) Article 111 is amended as follows: (a) paragraph 2 is replaced by the following: '
    + '"2. Without prejudice to the application of Article 5 as referred to in Article 113, '
    + 'third paragraph, point (a), this Regulation shall apply to operators of high-risk AI '
    + 'systems, other than the systems referred to in paragraph 1 of this Article, that '
    + 'have been placed on the market or put into service before the date of application of '
    + 'Chapter III referred to in Article 113, only if, as from that date, those systems are '
    + 'subject to significant changes in their designs. In any case, the providers and '
    + 'deployers of high-risk AI systems intended to be used by public authorities shall '
    + 'take the necessary steps to comply with the requirements and obligations laid down in '
    + 'this Regulation by 2 August 2030."; '
    + '(b) the following paragraph is added: '
    + '"4. Providers of AI systems, including general-purpose AI systems, generating '
    + 'synthetic audio, image, video or text content, that have been placed on the market '
    + 'before 2 August 2026 shall take the necessary steps in order to comply with Article '
    + '50(2) by 2 December 2026.";',
  /**
   * What limb (b) of item (39) actually obliges, stated once so no surface has to infer it.
   *
   * Kept as a separate field from the quote because a consumer needs the OBLIGATION without
   * parsing 1,200 characters of amending text. The wording stays close to the source and
   * cites the paragraph, per the rule above.
   *
   * NOTE WHAT THIS IS NOT: it is not an Article 73 duty, and it carries no incident clock.
   * It sits in this module only because this module owns the amending act's verbatim text.
   */
  article111_4NewObligation:
    'New Art. 111(4), inserted by item (39)(b) of Reg. (EU) 2026/1744: providers of AI '
    + 'systems (including general-purpose AI systems) that generate synthetic audio, image, '
    + 'video or text content AND were placed on the market before 2 August 2026 must take '
    + 'the necessary steps to comply with Article 50(2) — the machine-readable marking duty '
    + 'for artificially generated or manipulated output — by 2 December 2026. A four-month '
    + 'transitional period measured from the general date of application, not a deferral of '
    + 'Art. 50(2) itself: systems placed on the market on or after 2 August 2026 get no '
    + 'transitional period at all.',
  note:
    'Article 73 and the Art. 3(49) definition are untouched by this amendment, and Art. '
    + '113\'s second paragraph (general application, 2 August 2026) is untouched, so '
    + 'Article 73 still applies from that date — independently corroborated by extracting '
    + 'every Article named by an amending item, among which 73 does not appear. The '
    + 'amendment DOES supersede Art. 113\'s point (c), replaces point (a), and adds a new '
    + 'point (d). See the verbatim fields above. `EU_AI_ACT_APPLICATION_SCHEME` in '
    + './euAiActProvenance.ts HAS SINCE BEEN CORRECTED: it went from five rows to eight, '
    + 'the single deferral became two keyed on the Annex, and point (d) is carried as an '
    + 'addition. That module owns the dates; this one owns the verbatim quotes.',
} as const;

/**
 * An interpretive gap the text does not close, recorded so no surface asserts an answer.
 *
 * Article 73 is applicable from the general date of application, but Article 6 — the rule
 * that DEFINES a high-risk AI system — sits in Chapter III Section 1, now deferred. Whether
 * a 73(1) duty can bite on "providers of high-risk AI systems" before the classification
 * rules apply is not resolved by either regulation, and no recital was found addressing it.
 */
export const ART_73_OPEN_INTERPRETIVE_QUESTION =
  'Article 73 applies from the general date of application, but Article 6 — which defines what IS a high-risk AI system — is in Chapter III Section 1, deferred by Regulation (EU) 2026/1744 to 2 December 2027 (Annex III) and 2 August 2028 (Annex I). Whether the Art. 73(1) duty binds before the classification rules apply is not resolved by the text of either regulation. AVA states the Article 73 application date and shows the Chapter III dates beside it rather than asserting an answer.';

/**
 * Restatements of these deadlines found elsewhere in the product, and which WERE wrong.
 *
 * Pinned so the wrong text cannot come back, and so the two defective sites were never
 * "fixed" by being copied from each other.
 *
 * ## `status` IS VERIFIED AGAINST THE FILE, NEVER DECLARED
 *
 * Both entries read `fixed` as of 2026-11-30. That is an assertion about two files on
 * disk, so each entry carries a `file` — a repo-relative PATH, not the prose in `where` —
 * precisely so `test_eu_ai_act_article_73.test.ts` can open it and check that a `fixed`
 * entry's `claim` is genuinely ABSENT and an `open` entry's is genuinely PRESENT.
 *
 * WHY THAT MATTERS MORE THAN THE FIX ITSELF. An exception list that nothing re-checks
 * rots in BOTH directions: it goes on accusing a file that was repaired, and it goes
 * quiet when the defect is reintroduced somewhere it already names. Flipping these to
 * `fixed` on my own say-so would have swapped a true accusation for an unverified
 * reassurance — the worse of the two failures, because an accusation invites a check and
 * a reassurance ends one.
 *
 * AND ABSENCE ALONE IS NOT THE PROPERTY. Deleting the control entirely would satisfy
 * "the wrong text is gone", so the gate also asserts the three CORRECT limb/paragraph
 * pairings are present in each file. A pattern that matches nothing is free to delete.
 */
export const ART_73_KNOWN_MISSTATEMENTS = [
  {
    where: 'backend src/data/compliance_catalog.json, control Art.73',
    file: 'backend/src/data/compliance_catalog.json',
    status: 'fixed',
    fixedOn: '2026-11-30',
    // A GENERATED artifact, and JSON cannot import a constant — so this file necessarily
    // holds the literal text. It is not a second source of truth: it is derived from
    // `mockData.ts` and `test_compliance_catalog_drift.test.ts` compares the two
    // byte-for-byte (verified 2026-11-30 to go red on a one-sided edit to EITHER file).
    repairedBy: 'literal-text',
    claim: 'within 15 days general / 2 days death or serious harm / immediate for critical infrastructure',
    wrongBecause:
      'THREE errors, where this entry originally recorded two. (1) Death is Art. 73(4) at '
      + 'TEN days, not two. (2) Critical infrastructure is Art. 73(3) at TWO days, not '
      + '"immediate" — and "immediately" is a parallel duty appearing in ALL THREE '
      + 'operative paragraphs, never the outer limit of any of them, so attaching it to '
      + 'one limb misdescribes the structure as well as the number. The limbs are '
      + 'swapped. (3) "death or serious harm" bundles two limbs the Article separates: '
      + 'Art. 73(4) covers the death of a person ONLY, while serious harm to a person\'s '
      + 'health is an Art. 3(49)(a) consequence reported on the general Art. 73(2) '
      + '15-day limb. So the original text also moved serious-harm cases onto a deadline '
      + '13 days shorter than the one that governs them.',
  },
  {
    where: 'frontend components/govern/mockData.ts',
    file: 'frontend/src/components/govern/mockData.ts',
    status: 'fixed',
    fixedOn: '2026-11-30',
    // Repaired STRUCTURALLY, not textually: this file now imports `ART_73_CATALOG_LABEL`
    // and states no deadline of its own. Fixing the literal here would have left three
    // copies of the same statutory facts that happened to agree — and as the catalog
    // SOURCE, a literal here is what propagated the defect into the backend artifact in
    // the first place.
    repairedBy: 'imported-constant',
    claim: 'provider reports within 15 days general / 2 days death or serious harm / immediate for critical infrastructure',
    wrongBecause: 'The same swapped text as the backend catalog control.',
  },
] as const;

// ════════════════════════════════════════════════════════════════════════════
// Computing a clock — and refusing to
// ════════════════════════════════════════════════════════════════════════════

/**
 * The tag an operator writes on an incident to record an Article 73 determination.
 *
 * WHY A TAG. The operations incident store has no Article 73 column, and inventing one in
 * the browser would make the determination disappear on the next poll. `tags` is a real
 * stored column, it is accepted on POST /operations/incidents (it is declared on
 * `IncidentBase`, which `IncidentCreate` extends), and it is already forwarded to the UI
 * verbatim — `operations/incidentProvenance.ts` reads it the same structural way to tell a
 * seeded row from a measured one. So a determination recorded this way PERSISTS.
 *
 * WHY NOT DERIVE IT FROM `severity`. Because severity is an operational judgement and
 * Art. 3(49) is a legal test, and they do not correspond. A `sev1` outage of an internal
 * batch agent is not a serious incident; a `sev4` fairness finding in a credit-scoring
 * system may be one under point (c). Deriving a statutory reporting obligation from an
 * operational severity band states a regulatory conclusion nobody reached — exactly the
 * defect the retired safety surface had flagged on its own audit-derived rows, where
 * severity came from substring-matching an event summary.
 */
export const ART_73_TAG_PREFIX = 'eu-ai-act-73:';

/**
 * The tag recording that the Article 73 report HAS BEEN FILED.
 *
 * WHY THIS HAD TO EXIST. The retired safety surface tracked a lifecycle status of
 * `reported`, and its overdue test excluded any incident in that state — an incident that
 * met its clock is not overdue. The operations incident store has no such status: its
 * vocabulary is New / Triaging / Investigating / Identified / Monitoring / Resolved, and
 * none of those means "the serious-incident report was submitted to the market surveillance
 * authority". Resolving an incident is not filing a report.
 *
 * Without this marker the clock could never stop, so an incident reported on day 3 of a
 * 15-day period would start rendering "overdue" on day 16 — an ALARMING verdict reached by
 * fall-through, about a filing the surface has no way to see. That is the same class of
 * defect as a reassuring fall-through and is explicitly not allowed here.
 *
 * Satisfying the deadline needs only the Art. 73(5) initial report, which may be incomplete;
 * the Regulation sets NO deadline for the complete report that follows. So this marker means
 * "the period was met", not "the reporting file is closed".
 */
export const ART_73_REPORTED_TAG = 'eu-ai-act-73-reported';

/** Has the Article 73 report been recorded as filed for this incident? */
export function article73Reported(incident: { tags?: string[] | null }): boolean {
  return (incident.tags ?? []).some(t => t.trim().toLowerCase() === ART_73_REPORTED_TAG);
}

/** The limb values accepted after the prefix, in the order a picker should offer them. */
export const ART_73_TAG_LIMBS: readonly Article73Limb[] = [
  'general',
  'death',
  'critical-infrastructure',
  'widespread-infringement',
  'not-serious',
] as const;

const LIMB_SET = new Set<string>(ART_73_TAG_LIMBS);

/** The tag text for a limb, e.g. `eu-ai-act-73:death`. */
export function article73Tag(limb: Article73Limb): string {
  return `${ART_73_TAG_PREFIX}${limb}`;
}

/**
 * The recorded determination for an incident, or null when nobody made one.
 *
 * Returns null — never a default limb — when no tag is present. "No determination has been
 * recorded" and "assessed as not serious" are different states and the second is itself a
 * recorded determination (`not-serious`), so they must not collapse.
 *
 * An unrecognised value after the prefix also returns null: a tag this module cannot read
 * is not a determination it may act on.
 */
export function recordedArticle73Limb(
  incident: { tags?: string[] | null },
): Article73Limb | null {
  for (const tag of incident.tags ?? []) {
    if (!tag.startsWith(ART_73_TAG_PREFIX)) continue;
    const value = tag.slice(ART_73_TAG_PREFIX.length).trim().toLowerCase();
    if (LIMB_SET.has(value)) return value as Article73Limb;
  }
  return null;
}

/**
 * Why an incident has no countdown. Each value is a DIFFERENT sentence on screen.
 *
 * `not-assessed` is the state every row in the live store is in, and it is not a defect in
 * the data — nothing in an operations incident record answers the Art. 3(49) test.
 */
export type Article73Unclocked =
  | 'not-assessed'
  | 'assessed-not-serious'
  | 'no-awareness-time'
  | 'reported';

export interface Article73Clock {
  /** The recorded determination, or null when none was made. */
  limb: Article73Limb | null;
  /** The matching statutory deadline record, or null. */
  deadline: Article73Deadline | null;
  /**
   * The awareness instant the period runs from, ISO 8601, or null when none is recorded.
   *
   * Never substituted from `createdAt`. Filing time is an upper bound on awareness, so a
   * deadline computed from it would sit LATER than the statutory one — the flattering
   * direction, and the one that would let a late report read as on time.
   */
  awarenessAt: string | null;
  /** Provenance of `awarenessAt`, straight from the store's own three-tier model. */
  awarenessSource: 'observed' | 'asserted' | null;
  /** The computed statutory deadline, ISO 8601, or null when it cannot be computed. */
  dueAt: string | null;
  /** Whole days remaining; negative when past. Null whenever `dueAt` is null. */
  daysRemaining: number | null;
  /** True only when a countdown may be drawn at all. */
  renderCountdown: boolean;
  /**
   * True only when BOTH inputs are measured rather than asserted — i.e. the awareness
   * instant came from a named external observer. An asserted clock still renders, and says
   * it was operator-supplied.
   */
  measured: boolean;
  /** Set when `renderCountdown` is false. Why not, in one word for the renderer to branch on. */
  unclocked: Article73Unclocked | null;
  /** A complete sentence for a tooltip. Never implies more than was recorded. */
  detail: string;
}

/** The fields this module needs off an incident. Structural, so tests need no wire mock. */
export interface Article73Input {
  tags?: string[] | null;
  /** The store's onset, when it holds one. */
  detectedAt?: string | null;
  /** Which clock produced `detectedAt`. */
  timestampSource?: 'observed' | 'asserted' | 'stamped' | null;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Whole days from `fromIso` to `toIso`, or null when either is unparseable.
 *
 * Null rather than Infinity or 0. `Number.POSITIVE_INFINITY` would sort an unparseable
 * date as the furthest-away deadline (reassuring) and 0 would sort it as due today
 * (alarming); both are verdicts about data that could not be read.
 */
export function daysBetweenIso(fromIso: string, toIso: string): number | null {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.round((to - from) / 86_400_000);
}

/**
 * Compute the Article 73 clock for one incident, or establish that there is none.
 *
 * THE TWO INPUTS, AND WHY BOTH ARE REQUIRED
 * -----------------------------------------
 * 1. A RECORDED DETERMINATION of which limb applies. Art. 3(49) is a legal test about
 *    consequences; no field in an incident record answers it and no severity band implies
 *    it. Absent a determination there is no clock, because there is no limb to take a day
 *    count from.
 *
 * 2. AN AWARENESS INSTANT, with provenance. Every period in Art. 73 runs from the moment
 *    the provider "or, where applicable, the deployer, becomes aware". The store's
 *    `detected_at` is the nearest recorded thing, and it is only usable when the store says
 *    somebody actually supplied it: `timestamp_source` of `observed` (an external system
 *    named it) or `asserted` (an operator typed it). A `stamped` value is `utcnow()` from
 *    the moment the row was filed — the service's own words — so a deadline derived from it
 *    measures when the form was submitted, and must not be drawn.
 *
 * Both absent is the live state of this store: all six rows are `stamped` and none carries
 * a determination tag. The function returns `renderCountdown: false` and the surface says
 * so, which is the honest reading and not a degraded one.
 */
export function article73Clock(
  incident: Article73Input,
  nowIso: string = new Date().toISOString(),
): Article73Clock {
  const limb = recordedArticle73Limb(incident);
  const deadline = limb ? article73Deadline(limb) : null;

  // The awareness instant. `stamped` and absent are both "nothing was supplied"; the
  // explicit check on the two usable values means a NEW provenance value added to the
  // store later cannot silently qualify.
  const source = incident.timestampSource;
  const usableSource = source === 'observed' || source === 'asserted' ? source : null;
  const awarenessAt = usableSource && incident.detectedAt ? incident.detectedAt : null;

  const base = {
    limb,
    deadline,
    awarenessAt,
    awarenessSource: usableSource,
    dueAt: null,
    daysRemaining: null,
    renderCountdown: false,
    measured: false,
  };

  if (limb === null) {
    return {
      ...base,
      unclocked: 'not-assessed',
      detail:
        'No Article 73 determination has been recorded for this incident. Article 3(49) is '
        + 'a test about an incident\'s consequences, and nothing in an operations incident '
        + 'record answers it — a severity band is an operational judgement, not a legal '
        + 'one. No clock is shown, and that is not a claim that none applies.',
    };
  }

  // An explicit `not-serious` determination. Someone DID assess it; the answer was no.
  if (deadline === null || deadline.days === null) {
    return {
      ...base,
      unclocked: 'assessed-not-serious',
      detail:
        'Assessed as not a serious incident under Article 3(49), so no Article 73 reporting '
        + 'period runs. This is a recorded determination, not an absence of one.',
    };
  }

  if (awarenessAt === null) {
    return {
      ...base,
      unclocked: 'no-awareness-time',
      detail:
        `Recorded as ${deadline.paragraph} (${deadline.label}), but no awareness time is `
        + 'recorded, so the period has no start and no deadline can be computed. The '
        + 'store\'s detected_at is self-stamped (timestamp_source "stamped" means the '
        + 'service used utcnow() when the row was filed), and filing time is not awareness '
        + 'time — a deadline derived from it would fall later than the statutory one.',
    };
  }

  const awarenessMs = Date.parse(awarenessAt);
  if (Number.isNaN(awarenessMs)) {
    return {
      ...base,
      awarenessAt: null,
      unclocked: 'no-awareness-time',
      detail:
        `Recorded as ${deadline.paragraph} (${deadline.label}), but the recorded awareness `
        + 'time could not be parsed, so no deadline can be computed.',
    };
  }

  const dueAt = isoDay(awarenessMs + deadline.days * 86_400_000);

  // The report was filed. The period was met (or not) at that point and no countdown runs
  // from here on — see ART_73_REPORTED_TAG for why this check has to come before the
  // overdue arithmetic rather than after it.
  if (article73Reported(incident)) {
    return {
      ...base,
      dueAt,
      unclocked: 'reported',
      detail:
        `Recorded as reported under ${deadline.paragraph}. The ${deadline.label} period ran `
        + `to ${dueAt} and no countdown is shown, because the report has been filed. Note `
        + 'that Art. 73(5) allows an initial incomplete report to satisfy the period, and '
        + 'the Regulation sets no deadline for the complete report that follows.',
    };
  }

  const daysRemaining = daysBetweenIso(isoDay(Date.parse(nowIso)), dueAt);

  // `daysRemaining` null means `nowIso` was unparseable. The deadline itself still stands,
  // so it is shown — but no countdown, because a countdown needs a present to count from.
  if (daysRemaining === null) {
    return {
      ...base,
      dueAt,
      unclocked: 'no-awareness-time',
      detail:
        `${deadline.paragraph}: due ${dueAt}. The current time could not be read, so no `
        + 'days-remaining figure is shown.',
    };
  }

  return {
    limb,
    deadline,
    awarenessAt,
    awarenessSource: usableSource,
    dueAt,
    daysRemaining,
    renderCountdown: true,
    // `observed` only. An asserted awareness time is a person's recollection; it is good
    // enough to compute and disclose, not good enough to call a measurement.
    measured: usableSource === 'observed',
    unclocked: null,
    detail:
      `${deadline.paragraph}: ${deadline.label} from awareness. Awareness recorded as `
      + `${awarenessAt} (${usableSource}); report due by ${dueAt}. ${deadline.startEvent} `
      + (usableSource === 'observed'
        ? 'The awareness time came from a named external source.'
        : 'The awareness time was supplied by an operator and is not independently verified.'),
  };
}

/**
 * Three buckets over a list, never two: `clocked + unclocked === total`.
 *
 * `total` is the number of rows EXAMINED, so a partial page reads as a floor at the call
 * site rather than as the whole store.
 */
export interface Article73Coverage {
  total: number;
  /** Rows carrying a recorded determination of any limb, including `not-serious`. */
  assessed: number;
  /** Rows carrying none. */
  unassessed: number;
  /** Rows for which a deadline could actually be computed. */
  clocked: number;
  /** Of those, how many rest on an `observed` awareness time. */
  measuredClocks: number;
  /** Clocked rows already past their statutory deadline. */
  overdue: number;
  /** Clocked rows due within `window` days and not yet past. */
  dueSoon: number;
  /**
   * Assessed rows recorded as already reported.
   *
   * Counted separately from `clocked` rather than inside it: a filed report has no running
   * countdown, and folding it into `clocked` would make "clocks running" include periods
   * that have already been satisfied.
   */
  reported: number;
}

export function article73Coverage(
  incidents: readonly Article73Input[],
  nowIso: string = new Date().toISOString(),
  window = 7,
): Article73Coverage {
  let assessed = 0;
  let clocked = 0;
  let measuredClocks = 0;
  let overdue = 0;
  let dueSoon = 0;
  let reported = 0;

  for (const incident of incidents) {
    const clock = article73Clock(incident, nowIso);
    if (clock.limb !== null) assessed += 1;
    if (clock.unclocked === 'reported') reported += 1;
    if (!clock.renderCountdown) continue;
    clocked += 1;
    if (clock.measured) measuredClocks += 1;
    // Explicit null guard before any comparison: `null < 0` is false but `null <= 7` is
    // TRUE, which would count an uncomputed clock as due soon.
    const remaining = clock.daysRemaining;
    if (remaining === null) continue;
    if (remaining < 0) overdue += 1;
    else if (remaining <= window) dueSoon += 1;
  }

  return {
    total: incidents.length,
    assessed,
    unassessed: incidents.length - assessed,
    clocked,
    measuredClocks,
    overdue,
    dueSoon,
    reported,
  };
}

/**
 * Human labels for the limbs. Separate from the data so a label change is not a data change.
 */
export const ART_73_LIMB_LABELS: Record<Article73Limb, string> = {
  death: 'Death of a person',
  'critical-infrastructure': 'Critical infrastructure',
  'widespread-infringement': 'Widespread infringement',
  general: 'Serious incident (general)',
  'not-serious': 'Not a serious incident',
};
