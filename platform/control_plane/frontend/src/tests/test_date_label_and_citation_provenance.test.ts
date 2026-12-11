/**
 * The last batch of regulatory-accuracy defects: dates that were MISLABELLED rather than
 * wrong, and citations to sections that do not exist.
 *
 * WHAT WAS WRONG
 * --------------
 * 1. TWO FRAMEWORKS CONTRADICTED THEMSELVES ON DATES, both under the word "Effective".
 *      EU AI Act   `2026-08-02` in governanceAssessmentFramework + FrameworkReportsModule
 *                  vs `2024-08-01` in MRMFrameworkExplorer
 *      ISO 42001   `2023-12-18` in FrameworkReportsModule
 *                  vs `2023-12-01` in governanceAssessmentFramework
 *
 *    These resolved in OPPOSITE directions, which is why they are pinned together.
 *      - The EU AI Act's two values are BOTH REAL. Article 113 sets a staged scheme and the
 *        two surfaces were each naming a different real date with the same wrong word.
 *        Nothing was removed; the dates had to be told apart.
 *
 *    ADDED 2026-10-26 — A REGULATORY SUPERSESSION, which is a different defect again.
 *    Regulation (EU) 2026/1744 (Digital Omnibus on AI, in force 2026-07-27) amended Article
 *    113's third paragraph in three limbs, and the product was still rendering the original.
 *    This is NOT a date swap, and the assertions below are written so that treating it as
 *    one fails:
 *      - the deferred UNIT widened (now "Chapter III, Sections 1, 2, and 3, with the
 *        exception of Article 6(5)", not "Article 6(1) and the corresponding obligations");
 *      - the single 2 August 2027 date became TWO, keyed on which Annex the system is
 *        classified under — so a type that can hold only one date per row was changed
 *        rather than one of the two dates being picked;
 *      - a point (d) was ADDED (Articles 102 to 110, from 27 July 2026), the limb an
 *        earlier relay of this same finding dropped;
 *      - and 2 August 2026, whose DIGITS did not change, stopped carrying the Annex III
 *        high-risk obligations. That last one is the costly claim: it is the sentence that
 *        tells a customer a conformity assessment is already due.
 *    The scheme is applied from the authentic text of both regulations and corroborated
 *    against the CONSOLIDATED text, which does exist (CELEX 02024R1689-20260727 via CELLAR,
 *    HTTP 200, 851,286 bytes). This file asserted the opposite until 2026-10-26 — see the
 *    note on `consolidatedVersionAvailable` for how two reasonable probes produced a false
 *    negative, and why a WAF response is not evidence that a document does not exist.
 *      - ISO's two values are NOT both real. `2023-12-18` is ISO's own publication date and
 *        survives. `2023-12-01` is a first-of-month placeholder.
 *
 *    And the trap in the ISO case, recorded because it nearly produced a wrong fix: the ISO
 *    catalogue HTML page displays only "Publication date : 2023-12". Read alone, that page
 *    makes BOTH product values look invented and the apparently-careful conclusion is to
 *    strip the day from both — deleting a sourced date. ISO's own Online Browsing Platform
 *    API returns `"publicationDate":"2023-12-18"`, corroborated by the co-publisher IEC.
 *
 * 2. VOLUNTARY STANDARDS CARRIED AN "EFFECTIVE" DATE. ISO 42001, NIST AI RMF, MAS FEAT, the
 *    Singapore framework, the NAIC model bulletin and APRA CPG 235 have no effective date
 *    and no body that could set one. This is the correction already applied to the AWS RAI
 *    entry (relabelled "RAI Lens published") and to CRI FS AI RMF, extended to the rest.
 *
 * 3. AN UNOFFICIAL MIRROR WAS LINKED AS "Official Documentation" — artificialintelligenceact.eu,
 *    maintained by the Future of Life Institute. Repointed at EUR-Lex.
 *
 * 4. SIXTEEN CITATIONS NAMED SECTIONS THAT DO NOT EXIST, across CRI, MAS FEAT, ISO, APRA,
 *    NAIC and the Singapore framework — the defect class that started with MAS FEAT's
 *    literal `'Section 3'`. Every one that happened to resolve pointed at a real heading
 *    naming a DIFFERENT thing, the same failure mode as the MITRE ATLAS tactic ids.
 *
 * 5. THE AWS RAI GROUPING NAMES WERE AVA'S, admitted only in a code comment.
 *
 * WHAT THESE TESTS PIN
 * --------------------
 * Each defect was a single string on a single line, nothing in CI regenerates them, and a
 * re-added one is invisible on screen — a reader cannot tell an invented section number or a
 * mislabelled date from a real one without fetching the source. So:
 *   - refuted values are asserted ABSENT by substring over the real catalogs;
 *   - every date is asserted to travel WITH a label, because a correct date under the wrong
 *     word is still a false claim;
 *   - every `section` is asserted to be either a real heading or an explicit AVA attribution,
 *     by banning the bare-decimal and bare-number SHAPES rather than enumerating values.
 *
 * Absence assertions are paired with presence assertions throughout. An absence check over a
 * catalog that failed to import, or over a field that was renamed, passes trivially.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  EU_AI_ACT_AMENDMENT,
  EU_AI_ACT_APPLICATION_SCHEME,
  EU_AI_ACT_DATE_LABEL,
  EU_AI_ACT_ENTRY_INTO_FORCE,
  EU_AI_ACT_GENERAL_APPLICATION,
  EU_AI_ACT_HIGH_RISK_APPLICATION,
  EU_AI_ACT_OJ_PUBLISHED,
  EU_AI_ACT_PROVENANCE_NOTE,
  EU_AI_ACT_SOURCE_URL,
  EU_AI_ACT_SUPERSEDED_DATES,
  EU_AI_ACT_UNOFFICIAL_MIRROR_URL,
} from '../components/govern/euAiActProvenance';
// One of the two sites that carried the draft-era "Art. 52" numbering for the transparency
// tier. The other, GOVERNANCE_DOMAINS, is already imported below.
import { RISK_TIER_CONFIG } from '../components/govern/riskScoring';
import {
  ISO_42001_DATE_LABEL,
  ISO_42001_PUBLISHED,
  ISO_42001_REFUTED_DATES,
  ISO_42001_SOURCE_URL,
  ISO_42001_VERIFIED_CLAUSE_TITLES,
  ISO_42001_WRONG_URL,
} from '../components/govern/iso42001Provenance';
import {
  AWS_RAI_DIMENSION_NAMES_ARE_AVA,
  AWS_RAI_LENS_DIMENSIONS,
  AWS_RAI_NOT_A_COMPLIANCE_CHECKLIST,
} from '../components/govern/awsRaiProvenance';
import {
  GOVERNANCE_DOMAINS,
  REGULATORY_FRAMEWORKS,
  getFrameworkStats,
} from '../components/govern/assessment/governanceAssessmentFramework';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';

// ───────────────────────────── Shared fixtures ─────────────────────────────

const ALL_MAPPINGS = GOVERNANCE_DOMAINS.flatMap(d => d.regulatoryMappings);
const ALL_SECTIONS = ALL_MAPPINGS.map(m => m.section);

/** Every `section` string in the seeded compliance catalog. */
const CATALOG_SECTIONS = COMPLIANCE_CENTER_FRAMEWORKS.flatMap(fw =>
  (fw.categories ?? []).flatMap(cat => (cat.controls ?? []).map(c => c.section ?? '')),
);

const CATALOG_CATEGORY_NAMES = COMPLIANCE_CENTER_FRAMEWORKS.flatMap(fw =>
  (fw.categories ?? []).map(cat => cat.name),
);

// Guard the fixtures themselves. Every absence assertion below is meaningless if these
// are empty, and an empty array satisfies `.every()` vacuously.
describe('fixtures are non-empty (so the absence assertions below can fail)', () => {
  it('the assessment catalog has frameworks, domains and mappings', () => {
    expect(REGULATORY_FRAMEWORKS.length).toBeGreaterThan(10);
    expect(GOVERNANCE_DOMAINS.length).toBe(14);
    expect(ALL_MAPPINGS.length).toBeGreaterThan(60);
    expect(ALL_SECTIONS.every(s => typeof s === 'string' && s.length > 0)).toBe(true);
  });

  it('the compliance catalog has controls with sections', () => {
    expect(COMPLIANCE_CENTER_FRAMEWORKS.length).toBe(15);
    expect(CATALOG_SECTIONS.length).toBeGreaterThan(700);
    expect(CATALOG_CATEGORY_NAMES.length).toBeGreaterThan(50);
  });
});

// ───────────────────────── 1. The EU AI Act date scheme ─────────────────────

describe('EU AI Act: eight real dates, told apart', () => {
  it('both values the product disagreed about are REAL, and are different things', () => {
    // The point of the fix. Neither was deleted.
    expect(EU_AI_ACT_ENTRY_INTO_FORCE).toBe('2024-08-01');
    expect(EU_AI_ACT_GENERAL_APPLICATION).toBe('2026-08-02');
    expect(EU_AI_ACT_ENTRY_INTO_FORCE).not.toBe(EU_AI_ACT_GENERAL_APPLICATION);
  });

  it('entry into force is twenty days after OJ publication, as Art. 113 requires', () => {
    // Pins the ARITHMETIC, not just the digits, so a future edit to either value has to
    // keep them consistent with the rule the Regulation actually states.
    const pub = new Date(`${EU_AI_ACT_OJ_PUBLISHED}T00:00:00Z`);
    const force = new Date(`${EU_AI_ACT_ENTRY_INTO_FORCE}T00:00:00Z`);
    const days = (force.getTime() - pub.getTime()) / 86_400_000;
    expect(days).toBe(20);
  });

  it('the staged scheme covers all eight dates, each naming the Article that sets it', () => {
    // EIGHT since Reg. (EU) 2026/1744. The three that the 2026 amendment introduced are
    // 2026-07-27 (new point (d)), 2026-12-02 (from the replaced point (a)) and 2028-08-02
    // (the second half of the split point (c)).
    expect(EU_AI_ACT_APPLICATION_SCHEME.map(d => d.date)).toEqual([
      '2024-08-01', '2025-02-02', '2025-08-02', '2026-07-27',
      '2026-08-02', '2026-12-02', '2027-12-02', '2028-08-02',
    ]);
    // Chronological, so "the next tranche" is findable by scanning forward. Two surfaces
    // compute a current/next phase off this order.
    const dates = EU_AI_ACT_APPLICATION_SCHEME.map(d => d.date);
    expect([...dates].sort()).toEqual(dates);
    // Every row must cite a provision. A date with no authority is the thing being fixed.
    expect(EU_AI_ACT_APPLICATION_SCHEME.every(d => /Art\. 113/.test(d.article))).toBe(true);
    expect(EU_AI_ACT_APPLICATION_SCHEME.every(d => d.scope.length > 20)).toBe(true);
    // The short form exists on every row, because a consumer with a caption-sized slot
    // reaching for its own wording is how this file's stale copy got written.
    expect(EU_AI_ACT_APPLICATION_SCHEME.every(d => d.brief.length > 20)).toBe(true);
  });

  it('the superseded 2 August 2027 date is GONE from the scheme, and pinned as superseded', () => {
    // The whole point of this batch. 2027-08-02 was correct until 27 July 2026, so it is
    // recorded as SUPERSEDED (with the instrument that superseded it) rather than refuted
    // or silently deleted — a reader must be able to tell the original Art. 113 from the
    // amended one.
    expect(EU_AI_ACT_APPLICATION_SCHEME.map(d => d.date)).not.toContain('2027-08-02');
    const gone = EU_AI_ACT_SUPERSEDED_DATES.find(d => d.date === '2027-08-02');
    expect(gone, '2027-08-02 must be pinned as superseded').toBeDefined();
    expect(gone?.supersededBy).toContain('32026R1744');
    expect(gone?.supersededBy).toContain('2026-07-27');
    // ...and the pin states what replaced it, not just that something did.
    expect(gone?.replacedBy).toContain('2 December 2027');
    expect(gone?.replacedBy).toContain('2 August 2028');
  });

  it('the one deferral became TWO, each keyed on the Annex the text pairs it with', () => {
    // NOT a date swap. The deferred UNIT widened from "Article 6(1) and the corresponding
    // obligations" to "Chapter III, Sections 1, 2, and 3, with the exception of Article
    // 6(5)", and the single date became two keyed on the classification route. An earlier
    // relay of this finding reduced it to one replacement date; this asserts both.
    const keyed = EU_AI_ACT_APPLICATION_SCHEME.filter(d => d.highRiskRoute !== null);
    expect(keyed).toHaveLength(2);
    expect(keyed.map(d => d.date)).toEqual(['2027-12-02', '2028-08-02']);
    // The pairing is the Regulation's own words, so it must be structured — not left in
    // prose where a renderer can show the date and drop which systems it applies to.
    expect(keyed[0].highRiskRoute).toEqual({ classifiedUnder: 'Art. 6(2)', annex: 'Annex III' });
    expect(keyed[1].highRiskRoute).toEqual({ classifiedUnder: 'Art. 6(1)', annex: 'Annex I' });
    expect(EU_AI_ACT_HIGH_RISK_APPLICATION.annexIII).toBe('2027-12-02');
    expect(EU_AI_ACT_HIGH_RISK_APPLICATION.annexI).toBe('2028-08-02');
    // Both rows must say what they superseded, and both superseded the SAME old point (c).
    expect(keyed.every(d => d.supersedes?.includes('2 August 2027'))).toBe(true);
    // The widened unit is stated, not just the dates.
    expect(keyed.every(d => /Chapter III/.test(d.scope))).toBe(true);
    expect(keyed.every(d => /6\(5\)/.test(d.scope))).toBe(true);
  });

  it('the ADDED point (d) is in the scheme — the limb earlier relays dropped', () => {
    // Item (40) has three limbs: (a) replaced, (c) replaced, (d) ADDED. Point (d) is the
    // one most easily lost, because it is the only limb that does not change an existing
    // date. Its date is the amending regulation's own entry into force.
    const pointD = EU_AI_ACT_APPLICATION_SCHEME.find(d => /point \(d\)/.test(d.article));
    expect(pointD, 'the added point (d) must appear in the scheme').toBeDefined();
    expect(pointD?.date).toBe('2026-07-27');
    expect(pointD?.date).toBe(EU_AI_ACT_AMENDMENT.entryIntoForce);
    expect(pointD?.amendmentStatus).toBe('added');
    expect(pointD?.scope).toMatch(/102 to 110/);
  });

  it('every row declares whether the 2026 amendment touched it', () => {
    const byStatus = (s: string) =>
      EU_AI_ACT_APPLICATION_SCHEME.filter(d => d.amendmentStatus === s).map(d => d.date);
    // Point (b), the general second paragraph and the first paragraph are untouched.
    expect(byStatus('unamended')).toEqual(['2024-08-01', '2025-08-02', '2026-08-02']);
    // Point (a) and both halves of point (c) were replaced.
    expect(byStatus('replaced')).toEqual(['2025-02-02', '2027-12-02', '2028-08-02']);
    // Point (d), and the new carve-out date that the replacement of point (a) introduced.
    expect(byStatus('added')).toEqual(['2026-07-27', '2026-12-02']);
    // A row that superseded wording must say so; a row that did not must hold null rather
    // than an empty string. Unknown is excluded, never defaulted.
    for (const d of EU_AI_ACT_APPLICATION_SCHEME) {
      if (d.amendmentStatus === 'unamended') expect(d.supersedes, d.date).toBeNull();
      else if (d.amendmentStatus === 'replaced') expect(d.supersedes, d.date).toBeTruthy();
    }
  });

  it('2026-08-02 no longer claims to carry the Annex III high-risk obligations', () => {
    // The most costly single claim on the EU AI Act surfaces, and the reason this is not a
    // date swap: the general application date is UNCHANGED, but what applies from it is
    // not. A customer told their high-risk conformity assessment was already due would
    // spend real money on it.
    const general = EU_AI_ACT_APPLICATION_SCHEME.find(d => d.date === '2026-08-02');
    expect(general).toBeDefined();
    expect(general?.article).toBe('Art. 113, second paragraph');
    // PAIRED: the row must actively say the high-risk regime is NOT here...
    expect(general?.scope).toMatch(/no longer carries the Annex III high-risk obligations/i);
    expect(general?.brief).toMatch(/NOT the high-risk regime/);
    // ...and must not be the row a reader would read as the high-risk start date.
    expect(general?.highRiskRoute).toBeNull();
  });

  it('the amending instrument is cited, with reproducible fetches for the OJ and consolidated texts', () => {
    const a = EU_AI_ACT_AMENDMENT;
    expect(a.celex).toBe('32026R1744');
    expect(a.ojReference).toBe('OJ L, 2026/1744, 24.7.2026');
    // Entry into force is DATPUB+3 per the amending act's own Article 4. Pin the
    // arithmetic, not just the digits, as this file already does for the 2024 act.
    const pub = new Date(`${a.ojPublished}T00:00:00Z`);
    const force = new Date(`${a.entryIntoForce}T00:00:00Z`);
    expect((force.getTime() - pub.getTime()) / 86_400_000).toBe(3);
    expect(a.entryIntoForceBasis).toMatch(/third day/);
    // The fetch a reader can repeat, including the byte count that identifies the document.
    // EUR-Lex answers HTTP 202 with no body to a non-browser client, so the cited source is
    // the Publications Office CELLAR repository EUR-Lex renders from.
    expect(a.sourceFetched).toContain('publications.europa.eu/resource/celex/32026R1744');
    expect(a.sourceFetched).toContain('351,287 bytes');
    expect(a.sourceFetched).toContain('L_202601744EN.000101.fmx.xml');
    // A CONSOLIDATED VERSION DOES EXIST. This pair asserted the opposite until 2026-10-26.
    // The earlier conclusion came from probing the bare CELEX `02024R1689` (which really
    // does 404 — a consolidated CELEX needs the consolidation-date suffix) and the dated
    // one against EUR-Lex (which answers an AWS WAF challenge to every server-side client,
    // so its response says nothing about whether a document exists). Against CELLAR the
    // dated identifier answers HTTP 200 with 851,286 bytes. Measured 2026-10-26.
    expect(a.consolidatedVersionAvailable).toBe(true);
    expect(a.consolidatedSourceFetched).toContain('02024R1689-20260727');
    expect(a.consolidatedSourceFetched).toContain('851,286 bytes');
    // It is a CORROBORATION source, not a citation source: the Publications Office prints
    // it as a documentation tool with no legal effect, so quotes stay on the OJ texts.
    expect(a.consolidatedSourceFetched).toMatch(/no legal effect/i);
    expect(EU_AI_ACT_PROVENANCE_NOTE).toMatch(/corroborated against the consolidated text/i);
    expect(EU_AI_ACT_PROVENANCE_NOTE).not.toMatch(/No consolidated text/i);
    // The Annex pairing is the text's own words, not AVA's reading of it.
    expect(a.annexPairingIsVerbatim).toBe(true);
    // The verbatim quote has exactly ONE home; this module names it instead of copying it.
    expect(a.verbatimRecordedIn).toContain('euAiActArticle73');
    expect(a.verbatimRecordedIn).toContain('article113Item40Verbatim');
  });

  it('cites Article 50 — not the draft-era Article 52 — for the transparency tier', () => {
    // WHY THIS GATE EXISTS. "Limited Risk (Art. 52)" is PRE-FINAL numbering that survived
    // into three places. In the published Regulation (verified 2026-10-26 against the
    // authentic text, http://publications.europa.eu/resource/celex/32024R1689 -> HTTP 200,
    // 1,262,391 bytes):
    //   Article 50 — "Transparency obligations for providers and deployers of certain AI
    //                 systems"  <- the limited-risk / transparency tier
    //   Article 51 — "Classification of general-purpose AI models as general-purpose AI
    //                 models with systemic risk"
    //   Article 52 — "Procedure"  <- GPAI systemic-risk notification, nothing to do with
    //                 transparency
    //
    // A BLIND FIND-REPLACE OF "52" WOULD BE WRONG: the GPAI chapter legitimately spans
    // Art. 51-56, so bare "52" occurs in correct contexts too. This asserts the two
    // SPECIFIC fields that carried the draft numbering, per site, not a global absence.
    const medium = RISK_TIER_CONFIG.find(t => t.tier === 'Medium');
    expect(medium).toBeDefined();
    // PRESENCE first, so the absence check below cannot pass on a renamed field.
    expect(medium?.euAiActClassification).toContain('Art. 50');
    expect(medium?.euAiActClassification).not.toMatch(/Art\.?\s*52/);

    const transparency = GOVERNANCE_DOMAINS
      .find(d => d.id === 'transparency-explainability');
    expect(transparency).toBeDefined();
    const notified = transparency?.questions.find(q => q.id === 'te-2');
    // te-2 asks "Are users notified when interacting with AI systems?" — that is the duty
    // in Art. 50(1) verbatim: natural persons "are informed that they are interacting with
    // an AI system".
    expect(notified?.regulatoryRef).toBe('EU AI Act Article 50(1)');
    expect(notified?.regulatoryRef).not.toMatch(/Art(icle|\.)?\s*52/);
  });

  it('the verbatim amending text is NOT duplicated into the provenance module', () => {
    // The repo rule that earned this assertion: a regulatory quote with two copies drifts,
    // and a false claim about this very instrument once reached six rendered strings and
    // six code comments. `euAiActArticle73.ts` owns the quote and a test there pins it;
    // this module owns the dates and points at that location.
    const src = readFileSync(
      join(__dirname, '..', 'components', 'govern', 'euAiActProvenance.ts'),
      'utf-8',
    );
    expect(src).not.toContain('the third paragraph is amended as follows');
    // PAIRED presence: the pointer to the one copy really is there, so the absence check
    // above is not passing because the amendment went unrecorded.
    expect(src).toContain('article113Item40Verbatim');
  });

  it('the label is not the bare word "Effective"', () => {
    expect(EU_AI_ACT_DATE_LABEL).toBe('General application');
    expect(EU_AI_ACT_DATE_LABEL.toLowerCase()).not.toContain('effective');
  });

  it("the catalog entry carries the general application date WITH its label", () => {
    const eu = REGULATORY_FRAMEWORKS.find(f => f.id === 'EU_AI_ACT');
    expect(eu).toBeDefined();
    // PRESENT: the right value and the right label.
    expect(eu?.effectiveDate).toBe(EU_AI_ACT_GENERAL_APPLICATION);
    expect(eu?.dateLabel).toBe(EU_AI_ACT_DATE_LABEL);
    // ...and the staged scheme is disclosed, not hidden behind one date.
    expect(eu?.description).toMatch(/staged/i);
    // This assertion used to read `.toContain('2027-08-02'.slice(0, 4))` — i.e. the string
    // "2027". It could not fail for the right reason: "2027" matched the superseded single
    // date and would equally match the new 2 December 2027 one, so the guard said nothing
    // about which of them the description claimed. It now asserts the amendment is
    // disclosed and BOTH halves of the split deferral are named.
    expect(eu?.description).toMatch(/2026\/1744/);
    expect(eu?.description).toContain('2 December 2027');
    expect(eu?.description).toContain('2 August 2028');
    // The superseded date may still be MENTIONED, but only as superseded.
    if (eu?.description.includes('2 August 2027')) {
      expect(eu?.description).toMatch(/supersed/i);
    }
  });

  it('the provenance note states the scheme rather than one date', () => {
    for (const d of EU_AI_ACT_APPLICATION_SCHEME) {
      // Each date appears in the note in prose form or ISO form.
      const year = d.date.slice(0, 4);
      expect(EU_AI_ACT_PROVENANCE_NOTE).toContain(year);
    }
    expect(EU_AI_ACT_PROVENANCE_NOTE).toMatch(/Article 113/);
  });
});

// ─────────────── 2. artificialintelligenceact.eu is not official ────────────

describe('EU AI Act: the official source is EUR-Lex', () => {
  it('the source URL is EUR-Lex and the unofficial mirror is recorded as such', () => {
    expect(EU_AI_ACT_SOURCE_URL).toContain('eur-lex.europa.eu');
    expect(EU_AI_ACT_SOURCE_URL).toContain('32024R1689');
    // PAIRED: the mirror is still NAMED (so nobody re-adds it by accident) but is not the
    // source. These must not be the same string.
    expect(EU_AI_ACT_UNOFFICIAL_MIRROR_URL).toContain('artificialintelligenceact.eu');
    expect(EU_AI_ACT_SOURCE_URL).not.toContain('artificialintelligenceact.eu');
  });
});

// ──────────────────────── 3. ISO 42001: the right date ──────────────────────

describe('ISO/IEC 42001: 2023-12-18 survives, 2023-12-01 does not', () => {
  it("keeps ISO's day-precision publication date", () => {
    expect(ISO_42001_PUBLISHED).toBe('2023-12-18');
  });

  it('refutes ONLY the placeholder, and does not refute the correct value', () => {
    expect(ISO_42001_REFUTED_DATES).toContain('2023-12-01');
    // The guard against over-correction: the surface that had 2023-12-18 was RIGHT.
    expect(ISO_42001_REFUTED_DATES).not.toContain('2023-12-18');
  });

  it('is not rounded back to month precision', () => {
    // A 7-character value here would re-lose the verified day.
    expect(ISO_42001_PUBLISHED).toHaveLength(10);
  });

  it('the assessment catalog carries the verified date WITH a non-"Effective" label', () => {
    const iso = REGULATORY_FRAMEWORKS.find(f => f.id === 'ISO_42001');
    expect(iso).toBeDefined();
    expect(iso?.effectiveDate).toBe(ISO_42001_PUBLISHED);
    expect(iso?.dateLabel).toBe(ISO_42001_DATE_LABEL);
    expect(ISO_42001_DATE_LABEL).toBe('Published');
  });

  it('the source URL has no .html suffix — with it, it is a different, withdrawn standard', () => {
    expect(ISO_42001_SOURCE_URL).toBe('https://www.iso.org/standard/42001');
    expect(ISO_42001_SOURCE_URL.endsWith('.html')).toBe(false);
    // PAIRED presence: the trap URL is still recorded, and is NOT the one in use.
    expect(ISO_42001_WRONG_URL).toContain('.html');
    expect(ISO_42001_WRONG_URL).not.toBe(ISO_42001_SOURCE_URL);
  });
});

// ─────────── 4. No voluntary instrument carries an "Effective" label ────────

describe('date labels: only a real effective date may be called one', () => {
  /** Instruments with no effective date, and no body that could set one. */
  const VOLUNTARY = [
    'NIST_AI_RMF', 'ISO_42001', 'CRI_FS_AI_RMF',
    'NAIC_AI_BULLETIN', 'MAS_FEAT', 'SG_AI_FRAMEWORK',
  ] as const;

  it('every framework carrying a date also carries a label for it', () => {
    const dated = REGULATORY_FRAMEWORKS.filter(f => f.effectiveDate !== undefined);
    expect(dated.length).toBeGreaterThan(8);
    const unlabelled = dated.filter(f => f.dateLabel === undefined).map(f => f.id);
    // An absent label falls through to the hardcoded word "Effective" in two renderers.
    expect(unlabelled).toEqual([]);
  });

  it('no voluntary instrument is labelled "Effective"', () => {
    let labelled = 0;
    for (const id of VOLUNTARY) {
      const fw = REGULATORY_FRAMEWORKS.find(f => f.id === id);
      // PAIRED presence: assert the entry exists before asserting what it does not say.
      expect(fw, `${id} must exist in REGULATORY_FRAMEWORKS`).toBeDefined();
      if (fw?.effectiveDate === undefined) {
        // CRI FS AI RMF is the one entry with NO date at all — the previous fact-check
        // removed it rather than re-dating it, and an absent date needs no label. Assert
        // that explicitly so this arm cannot silently swallow a date that loses its label.
        expect(fw?.dateLabel, `${id} has no date, so must have no label`).toBeUndefined();
        continue;
      }
      expect(fw?.dateLabel, `${id} carries a date, so must carry a label`).toBeDefined();
      expect(fw?.dateLabel?.toLowerCase(), id).not.toContain('effective');
      labelled += 1;
    }
    // Guards the loop against passing because every entry took the `continue` arm.
    expect(labelled).toBe(VOLUNTARY.length - 1);
  });

  it('OSFI E-23 and the EU AI Act are the only entries that may say "Effective"', () => {
    // The counterpart of the rule above: do not over-correct and strip the word from an
    // instrument that genuinely publishes an effective date.
    const osfi = REGULATORY_FRAMEWORKS.find(f => f.id === 'OSFI_E23');
    expect(osfi?.dateLabel).toBe('Effective');
    expect(osfi?.effectiveDate).toBe('2027-05-01');
  });

  it('APRA CPG 235 carries its real title and date, and drops the AI/ML claim', () => {
    const apra = REGULATORY_FRAMEWORKS.find(f => f.id === 'APRA_CPG235');
    expect(apra).toBeDefined();
    // PRESENT: the real title and the real date.
    expect(apra?.name).toBe('APRA CPG 235: Managing Data Risk');
    expect(apra?.effectiveDate).toBe('2013-09');
    // ABSENT: the words that were not in the title, and the unsourced date.
    expect(apra?.name).not.toContain('and Information');
    expect(apra?.effectiveDate).not.toBe('2023-07-01');
    // The guide contains zero occurrences of "artificial intelligence" or "machine
    // learning", so the description must attribute the AI reading to AVA.
    expect(apra?.description).toMatch(/does not mention AI or machine learning/i);
    expect(apra?.description).toMatch(/AVA/);
  });

  it('mandatory flags are unchanged — getFrameworkStats().mandatory stays 5', () => {
    // Pinned. APRA CPG 235 is a practice guide that creates no enforceable requirements,
    // but its flag was NOT flipped, following the OSFI E-23 and CRI `regions` precedents:
    // `gapSeverity()` reads it, so flipping would move scored output as a side effect of a
    // fact-check. The contradiction is disclosed in `applicability` instead.
    expect(getFrameworkStats().mandatory).toBe(5);
    const apra = REGULATORY_FRAMEWORKS.find(f => f.id === 'APRA_CPG235');
    expect(apra?.mandatory).toBe(true);
    expect(apra?.applicability).toMatch(/not themselves\s+create enforceable requirements/i);
  });
});

// ───────────────── 5. Citations: real headings or AVA, never invented ───────

describe('regulatory citations name a heading that exists, or say they are AVA’s', () => {
  /**
   * A `section` that is nothing but digits and dots — `'2.1'`, `'3'`, `'4'`, `'10.2'`.
   *
   * Banned by SHAPE rather than by value, so a NEW invented decimal is caught too. Every
   * instrument in this catalog prefixes its headings (Article, §, clause number + title,
   * GV-/MP-/MS-/MG-, Annex, Exhibit, para) or is attributed to AVA.
   */
  const BARE_NUMBER = /^[0-9]+(\.[0-9]+)*$/;

  it('no mapping cites a bare decimal or bare number', () => {
    const offenders = ALL_MAPPINGS
      .filter(m => BARE_NUMBER.test(m.section.trim()))
      .map(m => `${m.framework} -> '${m.section}'`);
    expect(offenders).toEqual([]);
  });

  it('the specific fabricated citations are gone, and real ones took their place', () => {
    // ABSENT: the exact strings that were wrong. Paired with a PRESENT check per framework
    // so a renamed field or an empty catalog cannot make this pass trivially.
    const byFramework = (f: string) =>
      ALL_MAPPINGS.filter(m => m.framework === f).map(m => m.section);

    const cri = byFramework('CRI_FS_AI_RMF');
    expect(cri.length).toBe(7);
    expect(cri).not.toContain('2.1');
    expect(cri).not.toContain('2.3');
    expect(cri).not.toContain('6.1');
    // CRI's real notation is Function-Category.SubCategory.ControlObjective.
    expect(cri.filter(s => /^(GV|MP|MS|MG)-\d/.test(s)).length).toBe(5);
    // ...and the two subjects CRI does not address at all are attributed, not invented.
    expect(cri.filter(s => s.startsWith('AVA extension')).length).toBe(2);

    const feat = byFramework('MAS_FEAT');
    expect(feat.length).toBe(4);
    // 'Section 3' exists in FEAT but is "Scope and Definitions" — a valid-looking pointer
    // to the wrong content. 'A.2' does not exist at all: FEAT has no annex.
    expect(feat).not.toContain('Section 3');
    expect(feat).not.toContain('A.2');
    expect(feat).not.toContain('F');
    expect(feat).not.toContain('T');
    // FEAT's principles are plain integers 1-14 inside sections 5-8.
    expect(feat.filter(s => /§[5-8] \w+, Principles? /.test(s)).length).toBe(3);
    expect(feat.filter(s => s.startsWith('AVA extension')).length).toBe(1);

    const sg = byFramework('SG_AI_FRAMEWORK');
    expect(sg.length).toBe(3);
    expect(sg).not.toContain('2.1');
    expect(sg).not.toContain('2.2');
    expect(sg).not.toContain('3.2');
    // The real handles are section-3 paragraphs and unnumbered key-area headings.
    expect(sg.every(s => /para|§3/.test(s))).toBe(true);

    const apra = byFramework('APRA_CPG235');
    expect(apra.length).toBe(1);
    expect(apra).not.toContain('3');
    // CPG 235 has no sections at all — only paragraphs 1-68.
    expect(apra[0]).toMatch(/^paras /);

    const naic = byFramework('NAIC_AI_BULLETIN');
    expect(naic.length).toBe(1);
    expect(naic).not.toContain('4');
    expect(naic[0]).toMatch(/Section 3/);

    const iso = byFramework('ISO_42001');
    expect(iso.length).toBe(5);
    expect(iso).not.toContain('7.4');
    expect(iso).not.toContain('8.3');
    expect(iso).not.toContain('10.2');
    // 9.2 and 7.1 were the right clauses and are KEPT — with ISO's verbatim titles.
    expect(iso).toContain('9.2 Internal audit');
    expect(iso).toContain('7.1 Resources');
  });

  it('every ISO clause cited carries ISO’s own verbatim title for that number', () => {
    const cited = ALL_MAPPINGS.filter(m => m.framework === 'ISO_42001');
    for (const m of cited) {
      const num = /^(\d+\.\d+)\s/.exec(m.section)?.[1];
      if (num === undefined) continue; // an AVA attribution or an Annex reference
      const real = ISO_42001_VERIFIED_CLAUSE_TITLES[num];
      expect(real, `clause ${num} must be a known ISO clause`).toBeDefined();
      expect(m.section).toBe(`${num} ${real}`);
    }
  });

  it('ISO clauses 7.x / 9.x / 10.x are never given an AI-specific subject', () => {
    // Root cause, pinned: clauses 4-10 are ISO's harmonized structure, shared verbatim
    // with ISO 9001 and ISO/IEC 27001. Only 5.2, 6.1.2-6.1.4 and 8.2-8.4 are AI-specific,
    // so an AI-flavoured title at any other number is wrong by construction.
    for (const [num, title] of Object.entries(ISO_42001_VERIFIED_CLAUSE_TITLES)) {
      if (/^(7|9|10)\./.test(num)) {
        expect(title, `${num} ${title}`).not.toMatch(/\bAI\b/);
      }
    }
    // PAIRED presence: the AI-specific slots really are AI-specific, so the check above is
    // discriminating and not just asserting that no title anywhere says "AI".
    expect(ISO_42001_VERIFIED_CLAUSE_TITLES['8.2']).toBe('AI risk assessment');
    expect(ISO_42001_VERIFIED_CLAUSE_TITLES['8.3']).toBe('AI risk treatment');
  });
});

// ──────────── 6. PCI DSS is cited in the only version still active ──────────

describe('data-sensitivity: PCI DSS v4.0.1, and no bare instrument names', () => {
  const dataSensitivity = COMPLIANCE_CENTER_FRAMEWORKS.find(f => f.id === 'data-sensitivity');

  it('the framework exists and has PCI controls', () => {
    expect(dataSensitivity).toBeDefined();
    const pci = (dataSensitivity?.categories ?? []).flatMap(c => c.controls ?? [])
      .filter(c => (c.section ?? '').includes('PCI DSS'));
    // PRESENT first: four PCI controls, each naming the version.
    expect(pci.length).toBe(4);
    expect(pci.every(c => (c.section ?? '').includes('v4.0.1'))).toBe(true);
  });

  it('no control cites withdrawn PCI DSS v3.x numbering', () => {
    // v3.2.1 was retired 31 March 2024 and v4.0 on 31 December 2024; PCI SSC's own
    // document index flags both archived and v4.0.1 as the only active version.
    const sections = (dataSensitivity?.categories ?? [])
      .flatMap(c => c.controls ?? []).map(c => c.section ?? '');
    for (const bad of ['PCI DSS 3.4', 'PCI DSS 3.2', 'PCI DSS 4.1']) {
      expect(sections.some(s => s.startsWith(bad))).toBe(false);
    }
    // A bare instrument name with no provision is also gone.
    expect(sections).not.toContain('PCI DSS');
    expect(sections).not.toContain('HIPAA');
    expect(sections).not.toContain('GLBA');
    expect(sections).not.toContain('SOX');
  });

  it('a statute named without a provision says the mapping is AVA’s', () => {
    const sections = (dataSensitivity?.categories ?? [])
      .flatMap(c => c.controls ?? []).map(c => c.section ?? '');
    const avaMapped = sections.filter(s => s.includes('AVA mapping'));
    expect(avaMapped.length).toBeGreaterThan(4);
    // PAIRED: the one verifiable provision is cited properly rather than attributed away.
    expect(sections.some(s => s.includes('§164.514(b)(2)'))).toBe(true);
  });
});

// ──────────────── 7. NAIC evaluation tool: real refs, not a "§" ─────────────

describe('naic-ai: NAIC’s own "Ref" convention, and no rows that do not exist', () => {
  const naic = COMPLIANCE_CENTER_FRAMEWORKS.find(f => f.id === 'naic-ai');
  const naicSections = (naic?.categories ?? [])
    .flatMap(c => c.controls ?? []).map(c => c.section ?? '');

  it('the framework exists, with four exhibits plus three AVA-added categories', () => {
    expect(naic).toBeDefined();
    // SEVEN, not four: the real instrument has Exhibits A-D, and AVA adds three more
    // categories of its own ('Model Bulletin Principles', 'Actuarial Controls',
    // 'State-Specific Compliance'). Pinned at 7 because an earlier version of this test
    // asserted 4 and failed — which is how the three extra ones were noticed at all.
    expect(naic?.categories?.length).toBe(7);
    expect(naicSections.length).toBeGreaterThan(50);
  });

  it('exhibit titles are NAIC’s verbatim headings', () => {
    const names = (naic?.categories ?? []).map(c => c.name);
    expect(names[0]).toBe("Exhibit A: Quantify Regulated Entity's Use of AI Systems");
    expect(names[1]).toBe('Exhibit B: (Checklist) AI Systems Governance and Risk Assessment Framework');
    expect(names[2]).toBe('Exhibit C: High-Risk AI Systems Details');
    expect(names[3]).toBe('Exhibit D: AI Systems Data Details');
    // Two of the four previously dropped the word "Systems".
    expect(names.filter(n => /AI Systems/.test(n)).length).toBe(4);
  });

  it('no Exhibit citation uses the "§" sigil — it appears nowhere in the NAIC document', () => {
    // Scoped to the strings that cite an Exhibit. NAIC prints a column headed "Ref" and
    // no section sign anywhere in the document, so "§" was always AVA's own notation.
    const exhibitCites = naicSections.filter(s => s.startsWith('Exhibit '));
    expect(exhibitCites.length).toBeGreaterThan(40);
    expect(exhibitCites.some(s => s.includes('§'))).toBe(false);
    // PAIRED presence: they use NAIC's real column heading instead.
    expect(naicSections.filter(s => s.includes('Ref ')).length).toBeGreaterThan(25);
  });

  it('Exhibit C cites no Ref beyond 13, because none exists', () => {
    for (const n of [14, 15, 16]) {
      expect(naicSections.some(s => s === `Exhibit C Ref ${n}`)).toBe(false);
    }
    // PAIRED presence: Ref 1-13 really are cited, so the absence check is discriminating.
    expect(naicSections.some(s => s === 'Exhibit C Ref 13')).toBe(true);
    expect(naicSections.some(s => s === 'Exhibit C Ref 1-2')).toBe(true);
    // The three subjects with no Exhibit C home are attributed to AVA.
    expect(naicSections.filter(s => s === 'AVA extension (Exhibit C Ref ends at 13)').length).toBe(3);
  });

  it('Exhibit A is cited by column name, since its rows carry no identifiers', () => {
    const colCites = naicSections.filter(s => s.startsWith('Exhibit A, col. '));
    expect(colCites.length).toBe(5);
    // The bare exhibit name with no pinpoint is gone.
    expect(naicSections).not.toContain('Exhibit A');
    expect(naicSections).not.toContain('Exhibit B');
    // A6 has no corresponding column and says so.
    expect(naicSections).toContain('AVA extension (no Exhibit A column)');
  });

  it('describes itself as a draft under pilot, not a settled instrument', () => {
    expect(naic?.description).toMatch(/DRAFT/);
    expect(naic?.description).toMatch(/pilot/i);
  });
});

// ──────────── 8. AWS RAI grouping names are attributed on the surface ───────

describe('AWS RAI Lens: the grouping is AVA’s and says so where a reader can see it', () => {
  const rai = COMPLIANCE_CENTER_FRAMEWORKS.find(f => f.id === 'aws-rai-lens');

  it('the framework exists with seven categories and 35 controls', () => {
    expect(rai).toBeDefined();
    expect(rai?.categories?.length).toBe(7);
    expect((rai?.categories ?? []).flatMap(c => c.controls ?? []).length).toBe(35);
  });

  it('no category calls itself a "Pillar"', () => {
    // "Pillar" is the word AWS Well-Architected reserves for its own six pillars. The Lens
    // calls these DIMENSIONS, and there are ten of them, not seven.
    const names = (rai?.categories ?? []).map(c => c.name);
    expect(names.some(n => /Pillar/.test(n))).toBe(false);
    // PAIRED presence: every category instead attributes the grouping to AVA.
    expect(names.every(n => n.includes('(AVA grouping)'))).toBe(true);
  });

  it('no OTHER framework picked up the "(AVA grouping)" suffix by accident', () => {
    // Guards against a careless global replace.
    const others = COMPLIANCE_CENTER_FRAMEWORKS
      .filter(f => f.id !== 'aws-rai-lens')
      .flatMap(f => (f.categories ?? []).map(c => c.name))
      .filter(n => n.includes('(AVA grouping)'));
    expect(others).toEqual([]);
  });

  it('the description discloses the Lens’s real structure and the omitted dimensions', () => {
    expect(rai?.description).toMatch(/eight machine-learning-lifecycle focus areas/i);
    expect(rai?.description).toMatch(/ten responsible-AI dimensions/i);
    expect(rai?.description).toMatch(/Safety/);
    expect(rai?.description).toMatch(/AVA/);
    // The Lens's own instruction against this use must be surfaced, not buried.
    expect(rai?.description).toMatch(/compliance or assurance checklist/i);
  });

  it('the Lens dimension list is the Lens’s ten, including Safety and Veracity', () => {
    expect(AWS_RAI_LENS_DIMENSIONS).toHaveLength(10);
    expect(AWS_RAI_LENS_DIMENSIONS).toContain('Safety');
    expect(AWS_RAI_LENS_DIMENSIONS).toContain('Veracity');
    // Privacy and Security are TWO dimensions in the Lens, not one.
    expect(AWS_RAI_LENS_DIMENSIONS).toContain('Privacy');
    expect(AWS_RAI_LENS_DIMENSIONS).toContain('Security');
  });

  it('AVA’s seven groupings omit Safety and Veracity, and the note says so', () => {
    const names = (rai?.categories ?? []).map(c => c.name);
    expect(names.some(n => /Safety/.test(n))).toBe(false);
    expect(names.some(n => /Veracity/.test(n))).toBe(false);
    expect(AWS_RAI_DIMENSION_NAMES_ARE_AVA).toMatch(/omits Safety/i);
    expect(AWS_RAI_NOT_A_COMPLIANCE_CHECKLIST).toMatch(/considerations/i);
  });
});
