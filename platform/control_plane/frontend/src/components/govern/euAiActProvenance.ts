/**
 * euAiActProvenance — what is actually known about the EU AI Act, and what each of its
 * several dates MEANS.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * The product carried two different dates for this instrument under the same field name:
 * `governanceAssessmentFramework` and `FrameworkReportsModule` said `effectiveDate:
 * '2026-08-02'`, while `MRMFrameworkExplorer` said `effectiveDate: '2024-08-01'`. Both
 * digits are RIGHT and both were MISLABELLED — which makes this a different defect from
 * the SR 26-2, OSFI E-23, CRI and AWS RAI date defects that preceded it. Nothing had to be
 * removed here; the dates had to be told apart.
 *
 * The Regulation genuinely has a STAGED application scheme, so more than one date is
 * legitimate. Under an undifferentiated label called "Effective", a reader planning a
 * compliance calendar cannot tell whether they are looking at the day the law existed, the
 * day the prohibitions bit, the day the general obligations bit, or the day the last
 * tranche bites — and those are two years apart.
 *
 * This is the fifth instrument to get a provenance module, after `./sr26Provenance.ts`,
 * `./osfiE23Provenance.ts`, `./awsRaiProvenance.ts` and `./criFsAiRmfProvenance.ts`, and it
 * exists for the same reason: the verified facts live HERE, once, and every surface imports
 * them rather than restating them. Five surfaces restated this instrument's dates
 * independently before this module existed.
 *
 * WHAT WAS CHECKED
 * ----------------
 * Verified 2026-10-24 against EUR-Lex, the EU's own Official Journal service, by reading
 * the authentic text of Article 113. EUR-Lex sits behind an AWS WAF JavaScript challenge,
 * so `curl` receives HTTP 202 with a challenge body and NO document; the text was read in a
 * real browser engine, where the document request returns HTTP 200:
 *   https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32024R1689   (HTTP 200)
 *   https://eur-lex.europa.eu/legal-content/EN/ALL/?uri=CELEX:32024R1689        (metadata)
 *   https://eur-lex.europa.eu/eli/reg/2024/1689/oj                              (HTTP 202 to curl; ELI canonical)
 *
 * Article 113 "Entry into force and application", AS ORIGINALLY ENACTED, quoted verbatim in
 * full. Points (a) and (c) of the third paragraph have since been REPLACED and a point (d)
 * ADDED — see `EU_AI_ACT_AMENDMENT` below. This is kept so a reader can tell the original
 * Article 113 from the amended one:
 *   "This Regulation shall enter into force on the twentieth day following that of its
 *    publication in the Official Journal of the European Union.
 *    It shall apply from 2 August 2026.
 *    However:
 *    (a) Chapters I and II shall apply from 2 February 2025;
 *    (b) Chapter III Section 4, Chapter V, Chapter VII and Chapter XII and Article 78
 *        shall apply from 2 August 2025, with the exception of Article 101;
 *    (c) Article 6(1) and the corresponding obligations in this Regulation shall apply
 *        from 2 August 2027."
 *
 * THE 2026 AMENDMENT — WHY THIS MODULE CHANGED SHAPE
 * --------------------------------------------------
 * Regulation (EU) 2026/1744 (the "Digital Omnibus on AI"), in force 2026-07-27, amends
 * Article 113's third paragraph in THREE limbs. It is not a date swap, and reducing it to
 * one is the mistake this comment exists to prevent:
 *   - point (a) REPLACED  — Chapters I and II still apply from 2 February 2025, but four
 *     newly inserted Art. 5 provisions are carved out to 2 December 2026.
 *   - point (c) REPLACED  — the deferred UNIT changed (from "Article 6(1) and the
 *     corresponding obligations" to "Chapter III, Sections 1, 2, and 3, with the exception
 *     of Article 6(5)") and the single 2 August 2027 date became TWO, keyed on which
 *     Annex the system is classified under.
 *   - point (d) ADDED     — Articles 102 to 110 apply from 27 July 2026.
 * Point (b) and the second paragraph ("It shall apply from 2 August 2026") are UNTOUCHED.
 *
 * So the scheme below has eight rows, not five, and `EU_AI_ACT_APPLICATION_SCHEME` carries
 * the amendment provenance per row rather than silently showing the new digits.
 *
 * Verified 2026-10-26 by fetching the amending act's authentic text; see
 * `EU_AI_ACT_AMENDMENT.sourceFetched`. The rows below were BUILT as a hand-application of
 * the amending act against the original text, and have since been CORROBORATED against the
 * consolidated text, which does exist and is retrievable — see
 * `EU_AI_ACT_AMENDMENT.consolidatedVersionAvailable`, whose previous value of `false` was
 * wrong and was the stated reason this comment once said no consolidated source existed.
 * Quotes still come from the authentic OJ texts; the consolidated text has no legal effect
 * by its own disclaimer. Chapter III's section structure was confirmed in the
 * same pass against the original act (`.../celex/32024R1689`, HTTP 200, 1,262,391 bytes):
 * Section 1 "Classification of AI systems as high-risk", Section 2 "Requirements for
 * high-risk AI systems", Section 3 "Obligations of providers and deployers of high-risk AI
 * systems and other parties". That is what point (c) now defers.
 *
 * The OJ reference is "OJ L, 2024/1689, 12.7.2024" — published 12 July 2024 — and the
 * signature line reads "Done at Brussels, 13 June 2024." EUR-Lex's own metadata block
 * independently states "Date of effect: 01/08/2024; Entry into force Date pub. +20 See
 * Art 113", which corroborates the derived entry-into-force date, plus one "Date of
 * effect" row for each of the four application dates below.
 *
 * NOTE ON 2024-08-01: it is the only date here that the Regulation does not print as
 * digits. Article 113 gives a RULE ("the twentieth day following that of its publication")
 * and the OJ supplies the publication date; 12 July 2024 + 20 days = 1 August 2024. It is
 * stated as a fact rather than as AVA's arithmetic because EUR-Lex publishes the computed
 * value itself in the metadata field quoted above.
 */

/** The instrument's formal designation. */
export const EU_AI_ACT_CELEX = '32024R1689';

/** Its citation as the Official Journal prints it. */
export const EU_AI_ACT_OJ_REFERENCE = 'OJ L, 2024/1689, 12.7.2024';

/** The authentic text on EUR-Lex. Browser-verified HTTP 200. */
export const EU_AI_ACT_SOURCE_URL =
  'https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32024R1689';

/** The ELI canonical identifier for the act, as the OJ itself prints it. */
export const EU_AI_ACT_ELI_URL = 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj';

/** Date of signature, verbatim from the signature line ("Done at Brussels, 13 June 2024"). */
export const EU_AI_ACT_SIGNED = '2024-06-13';

/** Date of publication in the Official Journal. */
export const EU_AI_ACT_OJ_PUBLISHED = '2024-07-12';

/**
 * Entry into force — the twentieth day following publication (Art. 113, first paragraph).
 *
 * This is NOT the date the obligations bite. It is the date the Regulation became law.
 * `MRMFrameworkExplorer` carried this value under the label "Effective", which told a
 * reader their high-risk obligations had applied since August 2024. They had not.
 */
export const EU_AI_ACT_ENTRY_INTO_FORCE = '2024-08-01';

/**
 * The GENERAL date of application — "It shall apply from 2 August 2026" (Art. 113, second
 * paragraph). This is the date most surfaces mean when they say "effective".
 *
 * THE VALUE IS UNCHANGED BY THE 2026 AMENDMENT, BUT ITS MEANING IS NOT. This constant used
 * to be documented as "the date from which the Annex III high-risk obligations apply,
 * because Annex III systems are high-risk under Article 6(2) and only Article 6(1) is
 * deferred to 2027". That is now FALSE: Reg. (EU) 2026/1744 replaced Art. 113's point (c)
 * so that the whole of Chapter III, Sections 1, 2 and 3 — classification, the high-risk
 * requirements, and the operator obligations — is deferred, for Annex III / Art. 6(2)
 * systems to 2 December 2027 and for Annex I / Art. 6(1) systems to 2 August 2028.
 *
 * A surface that renders this date next to the words "high-risk requirements apply" is
 * stating a superseded obligation. Use `EU_AI_ACT_HIGH_RISK_APPLICATION` for that.
 */
export const EU_AI_ACT_GENERAL_APPLICATION = '2026-08-02';

/**
 * The amending instrument, so a superseded row is visibly superseded rather than overwritten.
 *
 * WHY THE VERBATIM TEXT IS NOT RE-QUOTED HERE. It already has exactly one home in this
 * codebase: `ART_73_AMENDMENT_RECORD.article113Item40Verbatim` and `.article111Item39Verbatim`
 * in `./euAiActArticle73.ts`, where a test pins it. That module IMPORTS FROM THIS ONE, so
 * importing it back would create a module cycle — and the dependency direction is right as
 * it stands, because this module owns Article 113's dates while that one owns the amending
 * act's quoted text. `verbatimRecordedIn` below names the location instead. Do NOT "fix"
 * this by adding the import, and do NOT paste the quote in: a second copy of a regulatory
 * quote is the defect both modules exist to prevent.
 *
 * THE CONVERSE DUPLICATION HAS ALSO BEEN REMOVED. `ART_73_AMENDMENT_RECORD` used to restate
 * this object's `celex`, `title`, `ojReference`, `entryIntoForce`, `entryIntoForceBasis`,
 * `sourceFetched`, `consolidatedVersionAvailable` and `annexPairingIsVerbatim`. It now
 * carries `amendment: EU_AI_ACT_AMENDMENT` and reads them through it, so THIS OBJECT IS THE
 * SOLE OWNER of every one of those values — including '2026-07-27', which had two copies.
 */
export const EU_AI_ACT_AMENDMENT = {
  celex: '32026R1744',
  shortName: 'Digital Omnibus on AI',
  title:
    'Regulation (EU) 2026/1744 of the European Parliament and of the Council of 8 July 2026 '
    + 'amending Regulations (EU) 2024/1689, (EU) 2018/1139 and (EU) 2023/1230 as regards the '
    + 'simplification of the implementation of harmonised rules on artificial intelligence '
    + '(Digital Omnibus on AI)',
  ojReference: 'OJ L, 2026/1744, 24.7.2026',
  ojPublished: '2026-07-24',
  /** Its own Article 4: entry into force on the third day following publication. */
  entryIntoForce: '2026-07-27',
  entryIntoForceBasis:
    'Its own Article 4 ("Entry into force and application"): "This Regulation shall enter '
    + 'into force on the third day following that of its publication in the Official Journal '
    + 'of the European Union." Published 24.7.2026, so 27 July 2026.',
  /**
   * The fetch, reproducibly. EUR-Lex cannot serve this to a non-browser client — it answers
   * HTTP 202 with zero bytes (an AWS WAF JavaScript challenge) for `CELEX:32026R1744`,
   * `OJ:L_202601744` and the consolidated `02024R1689-20260727` alike. The Publications
   * Office CELLAR repository that EUR-Lex renders from does answer — for the consolidated
   * identifier too, which is how the "no consolidated version exists" claim was caught:
   * the WAF response is EUR-LEX's, not a statement about whether a document exists.
   * Byte size is included because it is the cheapest way for the next author to confirm
   * the same document: this recipe was re-run independently and returned the identical
   * 351,287 bytes.
   */
  sourceFetched:
    'curl -sL -H "Accept: application/xhtml+xml" -H "Accept-Language: eng" '
    + 'http://publications.europa.eu/resource/celex/32026R1744 '
    + '-> HTTP 200, 351,287 bytes, document L_202601744EN.000101.fmx.xml',
  /** Where the quoted amending instructions live. One copy, named rather than duplicated. */
  verbatimRecordedIn:
    './euAiActArticle73.ts — ART_73_AMENDMENT_RECORD.article113Item40Verbatim (item (40), '
    + 'all three limbs) and .article111Item39Verbatim (item (39), BOTH limbs: (a) the '
    + 'Art. 111(2) grace period and (b) the new Art. 111(4) synthetic-content transitional '
    + 'period, whose obligation is also stated as .article111_4NewObligation)',
  /**
   * A CONSOLIDATED TEXT DOES EXIST. This field said `false` until 2026-10-26 and that was
   * wrong — the correction matters because the old value was the stated reason the scheme
   * below could only ever be "the amending act applied by hand".
   *
   * WHAT THE EARLIER ATTEMPT GOT WRONG. It concluded from two probes: bare `02024R1689`
   * (which really does 404 — a consolidated CELEX needs the consolidation-date suffix) and
   * `02024R1689-20260727` against EUR-LEX (which answers the AWS WAF challenge to any
   * server-side client, as every eur-lex.europa.eu URL does). Neither probe was the dated
   * identifier against CELLAR. That one answers:
   *
   *   curl -sL -H "Accept: application/xhtml+xml" -H "Accept-Language: eng" \
   *     http://publications.europa.eu/resource/celex/02024R1689-20260727
   *   -> HTTP 200, 851,286 bytes, redirecting to
   *      /resource/cellar/b1730fb2-8f1c-11f1-9262-01aa75ed71a1.0001.03/DOC_1
   *      header: "Consolidated TEXT: 32024R1689 - EN - 27.07.2026"
   *      ("02024R1689 - EN - 27.07.2026 - 001.001")
   *
   * Measured 2026-10-26. The consolidation date is 27.07.2026, i.e. exactly this amending
   * act's entry into force, and the text carries ▼M1 / ▼B change markers where M1 is this
   * regulation.
   *
   * WHAT IT DOES NOT CHANGE. The verbatim QUOTES still come from the authentic OJ texts,
   * because the consolidated text carries the Publications Office's own disclaimer: "This
   * text is meant purely as a documentation tool and has no legal effect. The authentic
   * versions of the relevant acts ... are those published in the Official Journal". So it
   * is a corroboration source, not a citation source.
   *
   * WHAT IT DID CHANGE. `EU_AI_ACT_APPLICATION_SCHEME` is no longer only a hand-application.
   * Consolidated Article 113 was read in full on 2026-10-26 and CORROBORATES every row:
   * point (a) marked ▼M1 with the Art. 5 carve-out to 2 December 2026; point (b) marked ▼B
   * and untouched; point (c) marked ▼M1 with both (i) 2 December 2027 / Art. 6(2) / Annex III
   * and (ii) 2 August 2028 / Art. 6(1) / Annex I; point (d) marked ▼M1 at 27 July 2026; and
   * the second paragraph still reading "It shall apply from 2 August 2026". Consolidated
   * Article 111(4) likewise matches, marked ▼M1.
   */
  consolidatedVersionAvailable: true,
  /** The consolidated text, as a repeatable fetch. Corroboration source, not a citation source. */
  consolidatedSourceFetched:
    'curl -sL -H "Accept: application/xhtml+xml" -H "Accept-Language: eng" '
    + 'http://publications.europa.eu/resource/celex/02024R1689-20260727 '
    + '-> HTTP 200, 851,286 bytes, "Consolidated TEXT: 32024R1689 - EN - 27.07.2026". '
    + 'Carries the Publications Office disclaimer that it has no legal effect, so quotes '
    + 'are taken from the authentic OJ texts and this is used only to corroborate them. '
    + 'Bare CELEX 02024R1689 (no date suffix) 404s; every eur-lex.europa.eu form answers '
    + 'an AWS WAF challenge rather than the document.',
  /**
   * The Annex-to-date pairing in the two Chapter III rows is the REGULATION'S OWN WORDS,
   * not AVA's reading of it. Point (c) as replaced pairs each date with both the Article 6
   * paragraph and the Annex, inside the quoted replacement text.
   */
  annexPairingIsVerbatim: true,
  /** Article 73 and the Art. 3(49) definition are NOT amended. Recorded in euAiActArticle73. */
  article73Amended: false,
} as const;

/**
 * When the high-risk obligations actually bite, after the 2026 amendment — TWO dates.
 *
 * Exported as a pair rather than as one value because there is no single answer any more,
 * and picking one would be a fabrication. A surface with room for only one date must show
 * both or show neither; it must not choose.
 */
export const EU_AI_ACT_HIGH_RISK_APPLICATION = {
  /** Art. 113, third paragraph, point (c)(i), as replaced. */
  annexIII: '2027-12-02',
  /** Art. 113, third paragraph, point (c)(ii), as replaced. */
  annexI: '2028-08-02',
} as const;

/** Amendment provenance of one application-scheme row, relative to the original Act. */
export type EuAiActAmendmentStatus =
  /** The original Act set this and Reg. (EU) 2026/1744 left it alone. */
  | 'unamended'
  /** The point that sets this date was replaced by Reg. (EU) 2026/1744. */
  | 'replaced'
  /** This date did not exist in the original Act; Reg. (EU) 2026/1744 introduced it. */
  | 'added';

export interface EuAiActApplicationStage {
  /** ISO date the tranche applies from. */
  date: string;
  label: string;
  /** The provision that sets the date, so a reader can check the row against the text. */
  article: string;
  scope: string;
  /**
   * `scope` in one line, for a surface with a caption-sized slot rather than a paragraph.
   *
   * It lives HERE, next to the long form, because it is the same claim at a different
   * length — and because the alternative is what actually happened: `EuAiActView` carried
   * its own five one-line descriptions, drifted, and was still rendering "All Annex III
   * high-risk AI system requirements apply" against 2 August 2026 after the amendment
   * moved that obligation set two tranches later. A consumer picks the length that fits;
   * neither is a second copy of the fact.
   */
  brief: string;
  /** Whether the 2026 amendment left this row alone, replaced it, or introduced it. */
  amendmentStatus: EuAiActAmendmentStatus;
  /**
   * Which high-risk classification route selects this date — the Article 6 paragraph and
   * the Annex, as the Regulation's own words pair them.
   *
   * `null` on every row that is NOT keyed on a classification route, which is most of them.
   * Null rather than an empty object or a guessed Annex: a row that does not depend on how
   * a system is classified has no answer here, and an unknown value is excluded.
   */
  highRiskRoute: { classifiedUnder: string; annex: string } | null;
  /**
   * The original wording this row replaced, verbatim, or `null` where nothing was superseded.
   *
   * Carried so the superseded fact is visibly superseded on the row that replaced it,
   * instead of being silently overwritten.
   */
  supersedes: string | null;
}

/**
 * The label a surface MUST pair with `EU_AI_ACT_GENERAL_APPLICATION`.
 *
 * "General application" rather than "Effective", because the Regulation has been in force
 * since 2024 and three other tranches apply on three other dates. "Effective" is the one
 * word that cannot distinguish them.
 */
export const EU_AI_ACT_DATE_LABEL = 'General application';

/**
 * Every date the Regulation attaches an obligation to, with what each one actually DOES.
 *
 * Ordered chronologically. `article` names the provision that sets the date, so a reader
 * can check any row against the authentic text without trusting this file.
 *
 * EIGHT ROWS, NOT FIVE, SINCE THE 2026 AMENDMENT. Three of them are new or replaced and say
 * so on the row. The two Chapter III rows are the former single 2 August 2027 row split in
 * two, keyed on Annex — each carries one date, and `highRiskRoute` records which
 * classification route selects it, so a renderer cannot drop the pairing and leave a bare
 * date behind.
 */
export const EU_AI_ACT_APPLICATION_SCHEME: readonly EuAiActApplicationStage[] = [
  {
    date: EU_AI_ACT_ENTRY_INTO_FORCE,
    label: 'Entered into force',
    article: 'Art. 113, first paragraph',
    scope: 'The Regulation became law. No obligation applies yet.',
    brief: 'The Regulation became law; no obligation applies yet.',
    amendmentStatus: 'unamended',
    highRiskRoute: null,
    supersedes: null,
  },
  {
    date: '2025-02-02',
    label: 'Chapters I and II apply',
    article: 'Art. 113, third paragraph, point (a) (as replaced by Reg. (EU) 2026/1744)',
    scope:
      'General provisions (Chapter I) and prohibited AI practices (Chapter II, Art. 5), '
      + 'plus the AI-literacy obligation. The DATE is unchanged, but point (a) was replaced: '
      + 'four Art. 5 provisions inserted by Reg. (EU) 2026/1744 — Art. 5(1), first '
      + 'subparagraph, points (ba) and (bb), and Art. 5(1a) and (1b) — are carved out of it '
      + 'and apply only from 2 December 2026.',
    brief: 'General provisions, the Art. 5 prohibitions and AI literacy.',
    amendmentStatus: 'replaced',
    highRiskRoute: null,
    supersedes: '(a) Chapters I and II shall apply from 2 February 2025;',
  },
  {
    date: '2025-08-02',
    label: 'Governance, GPAI and penalties apply',
    article: 'Art. 113, third paragraph, point (b)',
    scope:
      'Chapter III Section 4 (notifying authorities and notified bodies), Chapter V '
      + '(general-purpose AI models), Chapter VII (governance), Chapter XII (penalties) '
      + 'and Art. 78 (confidentiality) — with the exception of Art. 101, the fines for '
      + 'providers of general-purpose AI models. Not touched by the 2026 amendment.',
    brief: 'Notified bodies, GPAI models, governance and penalties (not Art. 101).',
    amendmentStatus: 'unamended',
    highRiskRoute: null,
    supersedes: null,
  },
  {
    date: EU_AI_ACT_AMENDMENT.entryIntoForce,
    label: 'Articles 102 to 110 apply',
    article: 'Art. 113, third paragraph, point (d) (added by Reg. (EU) 2026/1744)',
    scope:
      'A POINT THAT DID NOT EXIST BEFORE. Articles 102 to 110 are the AI Act\'s own '
      + 'consequential amendments to nine other Union acts — Reg. (EC) No 300/2008, Reg. '
      + '(EU) No 167/2013, Reg. (EU) No 168/2013, Dir. 2014/90/EU, Dir. (EU) 2016/797, Reg. '
      + '(EU) 2018/858, Reg. (EU) 2018/1139, Reg. (EU) 2019/2144 and Dir. (EU) 2020/1828. '
      + 'They previously fell under the general second paragraph, so this moves them six '
      + 'days EARLIER, onto the amending regulation\'s own date of entry into force.',
    brief: 'The AI Act\'s own amendments to nine other Union acts. Added in 2026.',
    amendmentStatus: 'added',
    highRiskRoute: null,
    supersedes: null,
  },
  {
    date: EU_AI_ACT_GENERAL_APPLICATION,
    label: 'General application',
    article: 'Art. 113, second paragraph',
    scope:
      'The Regulation applies generally. This row\'s DATE is untouched by the 2026 '
      + 'amendment, but its old scope sentence is superseded: it no longer carries the '
      + 'Annex III high-risk obligations. Reg. (EU) 2026/1744 replaced point (c) so that '
      + 'the whole of Chapter III, Sections 1, 2 and 3 — classification (Art. 6-7), the '
      + 'high-risk requirements (Art. 8-15) and the operator obligations (Art. 16-27) — is '
      + 'deferred to the two dates below, with the exception of Art. 6(5).',
    brief: 'The Regulation applies generally. NOT the high-risk regime, which is deferred.',
    amendmentStatus: 'unamended',
    highRiskRoute: null,
    supersedes: null,
  },
  {
    date: '2026-12-02',
    label: 'Art. 5 intimate-imagery and CSAM prohibitions apply',
    article: 'Art. 113, third paragraph, point (a) (as replaced by Reg. (EU) 2026/1744)',
    scope:
      'A DATE THAT DID NOT EXIST BEFORE, introduced by the replacement of point (a): Art. '
      + '5(1), first subparagraph, points (ba) and (bb), and Art. 5(1a) and (1b). Points '
      + '(ba) and (bb) are prohibitions inserted into Art. 5 by Reg. (EU) 2026/1744, on AI '
      + 'systems that generate or manipulate non-consensual intimate imagery of an '
      + 'identifiable person and on those generating material within the meaning of Art. 2, '
      + 'points (c) and (e), of Directive 2011/93/EU; Art. 5(1a) and (1b) set the conditions '
      + 'under which those two prohibitions bite. Every other Art. 5 prohibition has applied '
      + 'since 2 February 2025.',
    brief: 'Two Art. 5 prohibitions inserted by the 2026 amendment. A new date.',
    amendmentStatus: 'added',
    highRiskRoute: null,
    supersedes: null,
  },
  {
    date: EU_AI_ACT_HIGH_RISK_APPLICATION.annexIII,
    label: 'Chapter III Sections 1-3 apply — Annex III high-risk systems',
    article: 'Art. 113, third paragraph, point (c)(i) (as replaced by Reg. (EU) 2026/1744)',
    scope:
      'Chapter III, Sections 1, 2 and 3 — high-risk classification, the requirements for '
      + 'high-risk systems and the obligations of providers and deployers — with the '
      + 'exception of Art. 6(5), as regards AI systems classified as high-risk pursuant to '
      + 'Art. 6(2) and Annex III. This is the obligation set the product previously showed '
      + 'as applying from 2 August 2026, sixteen months earlier than it in fact does.',
    brief: 'High-risk regime for Annex III systems (Art. 6(2)). Was 2 August 2027.',
    amendmentStatus: 'replaced',
    highRiskRoute: { classifiedUnder: 'Art. 6(2)', annex: 'Annex III' },
    supersedes:
      '(c) Article 6(1) and the corresponding obligations in this Regulation shall apply '
      + 'from 2 August 2027.',
  },
  {
    date: EU_AI_ACT_HIGH_RISK_APPLICATION.annexI,
    label: 'Chapter III Sections 1-3 apply — Annex I high-risk systems',
    article: 'Art. 113, third paragraph, point (c)(ii) (as replaced by Reg. (EU) 2026/1744)',
    scope:
      'The same Chapter III, Sections 1, 2 and 3 (except Art. 6(5)), as regards AI systems '
      + 'classified as high-risk pursuant to Art. 6(1) and Annex I — AI that is a safety '
      + 'component of, or itself is, a product covered by the Union harmonisation '
      + 'legislation listed in Annex I. The original point (c) deferred this population to '
      + '2 August 2027; it is now a year later.',
    brief: 'High-risk regime for Annex I systems (Art. 6(1)). Was 2 August 2027.',
    amendmentStatus: 'replaced',
    highRiskRoute: { classifiedUnder: 'Art. 6(1)', annex: 'Annex I' },
    supersedes:
      '(c) Article 6(1) and the corresponding obligations in this Regulation shall apply '
      + 'from 2 August 2027.',
  },
];

/**
 * Dates this instrument NO LONGER HAS, pinned so a re-added one is catchable by value.
 *
 * `2027-08-02` was the single Art. 6(1) tranche date under the original point (c). It is
 * not a wrong date about the original Act — it was correct until 27 July 2026 — so it is
 * recorded as SUPERSEDED rather than refuted, with the instrument that superseded it.
 */
export const EU_AI_ACT_SUPERSEDED_DATES = [
  {
    date: '2027-08-02',
    wasLabelled: 'Art. 6(1) high-risk systems apply',
    setBy: 'Art. 113, third paragraph, point (c), as originally enacted',
    supersededBy: `CELEX ${EU_AI_ACT_AMENDMENT.celex} (${EU_AI_ACT_AMENDMENT.ojReference}), in force ${EU_AI_ACT_AMENDMENT.entryIntoForce}`,
    replacedBy:
      'Two dates, keyed on Annex: 2 December 2027 for Art. 6(2) / Annex III systems and '
      + '2 August 2028 for Art. 6(1) / Annex I systems — and over a wider unit, Chapter III '
      + 'Sections 1, 2 and 3 except Art. 6(5), rather than Art. 6(1) alone.',
  },
] as const;

/**
 * The one-line statement of fact, for a surface with room for a sentence.
 *
 * Rendered wherever a single "effective date" would otherwise be shown, so a reader is
 * told which of the five dates they are looking at.
 */
export const EU_AI_ACT_PROVENANCE_NOTE =
  'Regulation (EU) 2024/1689 has a STAGED application scheme set by Article 113, not a single effective date, and that scheme was AMENDED by Regulation (EU) 2026/1744 (the Digital Omnibus on AI, OJ L, 2026/1744, in force 27 July 2026). It entered into force on 1 August 2024 (the twentieth day after publication in OJ L, 2024/1689, 12.7.2024); the prohibitions in Chapters I and II applied from 2 February 2025; governance, general-purpose AI and penalties from 2 August 2025; Articles 102 to 110 from 27 July 2026; the Regulation applies generally from 2 August 2026; two Article 5 prohibitions inserted in 2026 apply from 2 December 2026; and the high-risk regime — Chapter III, Sections 1, 2 and 3, except Article 6(5) — applies from 2 December 2027 for Annex III systems (Article 6(2)) and from 2 August 2028 for Annex I systems (Article 6(1)). The single 2 August 2027 date the original Article 113 set for Article 6(1) is superseded. These dates are applied from the authentic texts of both regulations and corroborated against the consolidated text (02024R1689-20260727, consolidation date 27 July 2026), which the Publications Office publishes as a documentation tool with no legal effect.';

/**
 * Why `mandatory: true` is correct here without qualification, unlike OSFI E-23.
 *
 * E-23 is binding but NOT YET IN FORCE, so its entry had to say so. The AI Act is both
 * binding and in force, and its general obligations have applied since 2 August 2026 —
 * which is in the past as of this writing.
 *
 * What is NOT still true: "only the Art. 6(1) tranche is still future". After the 2026
 * amendment THREE tranches are still future — the two Art. 5 prohibitions inserted by Reg.
 * (EU) 2026/1744 (2 December 2026) and both halves of the split Chapter III deferral
 * (2 December 2027 for Annex III, 2 August 2028 for Annex I). The whole high-risk regime is
 * among them, which is the part a reader is most likely to have assumed was already live.
 */
export const EU_AI_ACT_BINDING_NOTE =
  'Directly applicable in all Member States without national transposition — Art. 113 closes "This Regulation shall be binding in its entirety and directly applicable in all Member States."';

/**
 * The claim a surface must NOT make without saying whose claim it is.
 *
 * The Regulation is structured as Articles and Annexes. It publishes no numbered control
 * set, so any "N controls" count against the AI Act is AVA's decomposition.
 */
export const EU_AI_ACT_CONTROL_DECOMPOSITION_IS_AVA =
  'The EU AI Act is structured as Chapters, Articles and Annexes and publishes no numbered control set. Any control count shown against it is AVA’s decomposition of its Articles, not an EU-published figure.';

/**
 * Pinned so the propagation test can assert the mislabelling cannot come back.
 *
 * These are LABEL defects, not value defects — every date in this list is real. The test
 * asserts that no surface pairs one of them with the bare word "Effective".
 */
export const EU_AI_ACT_MISLABELLED_AS_EFFECTIVE = [
  EU_AI_ACT_ENTRY_INTO_FORCE,
  EU_AI_ACT_GENERAL_APPLICATION,
] as const;

/**
 * The unofficial mirror the product used to cite as "Official Documentation".
 *
 * `artificialintelligenceact.eu` is maintained by the Future of Life Institute — its own
 * About page states "This website is maintained by the Future of Life Institute (FLI)",
 * gives FLI's EU transparency register number (787064543128-10) and describes FLI as "an
 * independent non-profit". It is a third-party advocacy resource, not an EU publication;
 * the `.eu` domain is not an indicator of official status. Kept here as a named record so
 * the link is not reinstated under an official-sounding heading.
 */
export const EU_AI_ACT_UNOFFICIAL_MIRROR_URL = 'https://artificialintelligenceact.eu/';

export const EU_AI_ACT_UNOFFICIAL_MIRROR_NOTE =
  'artificialintelligenceact.eu is maintained by the Future of Life Institute, an independent non-profit registered in the EU transparency register, and is not an official EU source. The authentic text is the Official Journal via EUR-Lex.';
