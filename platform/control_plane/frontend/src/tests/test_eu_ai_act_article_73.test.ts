/**
 * Tests for the EU AI Act Article 73 reporting clock, migrated out of the retired
 * `safety/IncidentManagement` surface.
 *
 * WHAT THESE PIN, AND WHY EACH IS PAIRED
 * --------------------------------------
 * Every absence assertion here has a presence twin. A test that only proves "no countdown
 * rendered" passes just as well when the logic returns nothing at all, which is how a gate
 * stops being a gate — so each refusal is paired with the input that makes the same function
 * produce a clock.
 *
 *   1. The DEADLINES are the Regulation's, not ours: 15 / 2 / 10 days on the right
 *      paragraphs, and the swapped-limb text that two other surfaces still carry is pinned
 *      as wrong so it cannot be copied back in.
 *   2. A countdown renders ONLY with both inputs recorded. Four refusal states, each with
 *      its own reason, each paired against the clock that does render.
 *   3. A measured zero survives and an unreachable store does not become one — the half of
 *      the doctrine that is easiest to regress, because both render "nothing".
 *   4. `not-serious` is a DETERMINATION, not an absence of one.
 *   5. The JS traps this logic sits on top of: `null <= 7` is true, `null < 0` is false.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ART_73_AMENDMENT_RECORD,
  ART_73_APPLIES_FROM,
  ART_73_CATALOG_LABEL,
  ART_73_DEADLINES,
  ART_73_KNOWN_MISSTATEMENTS,
  ART_73_REPORTED_TAG,
  ART_73_SCOPE_CONDITIONS,
  ART_73_TAG_LIMBS,
  ART_73_TAG_PREFIX,
  art73CatalogLabel,
  article73Clock,
  article73Coverage,
  article73Deadline,
  article73Reported,
  article73Tag,
  daysBetweenIso,
  recordedArticle73Limb,
  type Article73Input,
  type Article73Limb,
} from '../components/govern/euAiActArticle73';
import {
  EU_AI_ACT_AMENDMENT,
  EU_AI_ACT_GENERAL_APPLICATION,
} from '../components/govern/euAiActProvenance';

/** A row shaped like the store's, with nothing recorded. The live state of all six rows. */
function bareRow(over: Partial<Article73Input> = {}): Article73Input {
  return { tags: [], detectedAt: undefined, timestampSource: 'stamped', ...over };
}

/** A row with BOTH Article 73 inputs recorded, so a clock can actually be computed. */
function clockableRow(
  limb: Article73Limb,
  awarenessIso: string,
  timestampSource: 'observed' | 'asserted' = 'observed',
): Article73Input {
  return { tags: [article73Tag(limb)], detectedAt: awarenessIso, timestampSource };
}

const NOW = '2026-09-01T00:00:00.000Z';

// ════════════════════════════════════════════════════════════════════════════
// 1. The statutory facts
// ════════════════════════════════════════════════════════════════════════════

describe('Article 73 statutory periods', () => {
  it('sets 15 days on Art. 73(2), the general limb', () => {
    const d = article73Deadline('general');
    expect(d?.days).toBe(15);
    expect(d?.paragraph).toBe('Art. 73(2)');
  });

  it('sets 2 days on Art. 73(3) for BOTH of its triggers', () => {
    // The 2-day clock has two independent triggers and the product previously knew about
    // one. A surface that only models critical infrastructure under-reports.
    expect(article73Deadline('critical-infrastructure')?.days).toBe(2);
    expect(article73Deadline('critical-infrastructure')?.paragraph).toBe('Art. 73(3)');
    expect(article73Deadline('widespread-infringement')?.days).toBe(2);
    expect(article73Deadline('widespread-infringement')?.paragraph).toBe('Art. 73(3)');
  });

  it('sets 10 days on Art. 73(4), the death limb — NOT 2', () => {
    // This is the exact digit two other surfaces get wrong (see the misstatement pin below).
    const d = article73Deadline('death');
    expect(d?.days).toBe(10);
    expect(d?.paragraph).toBe('Art. 73(4)');
  });

  it('gives `not-serious` a null period rather than a day count', () => {
    // `days: null` is what stops a renderer defaulting. A 0 here would compute a deadline
    // of "today" for every incident assessed as not serious.
    expect(article73Deadline('not-serious')?.days).toBeNull();
  });

  it('carries the verbatim operative clause and a start event on every limb', () => {
    for (const d of ART_73_DEADLINES) {
      // The quote is what makes the day count checkable without trusting this file.
      expect(d.quote.length).toBeGreaterThan(80);
      // The start event is as load-bearing as the duration — the three limbs do NOT share
      // one. `not-serious` legitimately says only "No period runs."
      expect(d.startEvent.length).toBeGreaterThan(10);
      expect(d.paragraph).toMatch(/^Art\. (73\(\d\)|3\(49\))$/);
    }
  });

  it('records that Art. 73(3) runs from awareness ALONE, unlike 73(2) and 73(4)', () => {
    // 73(3) has no causal-link element at all. A clock that waited for a causal
    // determination on this branch would start late on the shortest period in the Article.
    expect(article73Deadline('critical-infrastructure')?.startEvent).toMatch(/Awareness only/);
    expect(article73Deadline('general')?.startEvent).toMatch(/causal link/);
    // 73(4)'s parallel duty has the LOWER threshold of the two: suspicion is enough.
    expect(article73Deadline('death')?.startEvent).toMatch(/suspects/);
  });

  it('takes its application date from euAiActProvenance rather than restating one', () => {
    // Article 73 is in Chapter IX, which is in none of Art. 113's exceptions, so it takes
    // the general date. The point of the assertion is that it is the SAME CONSTANT — a
    // second copy of '2026-08-02' is how five surfaces drifted apart before.
    expect(ART_73_APPLIES_FROM).toBe(EU_AI_ACT_GENERAL_APPLICATION);
  });

  it('names all four Art. 3(49) limbs and all four scope conditions', () => {
    expect(ART_73_SCOPE_CONDITIONS).toHaveLength(4);
    expect(ART_73_SCOPE_CONDITIONS.map(c => c.id)).toEqual([
      'high-risk', 'union-market', 'serious-incident', 'provider-role',
    ]);
  });

  it('pins the swapped-limb misstatement so it cannot be copied back in', () => {
    // Two surfaces SAID "2 days death or serious harm / immediate for critical
    // infrastructure". Both digits exist in the Article; they were on the wrong limbs.
    // Both were repaired 2026-11-30 — which the following two tests VERIFY rather than
    // take from the `status` field.
    expect(ART_73_KNOWN_MISSTATEMENTS.length).toBeGreaterThanOrEqual(2);
    for (const m of ART_73_KNOWN_MISSTATEMENTS) {
      // Every pinned entry names where it is, quotes the wrong claim, and says why.
      expect(m.where.length).toBeGreaterThan(10);
      expect(m.claim).toMatch(/2 days death/);
      expect(m.wrongBecause.length).toBeGreaterThan(20);
      // A machine-readable PATH, which is what makes the next test possible at all:
      // `where` is prose and cannot be resolved to a file on disk.
      expect(m.file).toMatch(/^(backend|frontend)\/[\w./-]+$/);
      expect(['open', 'fixed']).toContain(m.status);
      // A `fixed` entry without a date is an undatable claim, and this file's whole
      // premise is that a correction carries its provenance.
      if (m.status === 'fixed') expect(m.fixedOn).toMatch(/^20\d\d-\d\d-\d\d$/);
    }
    // At least one entry has to carry the actual correction, so the pin is not just a list
    // of strings with no statement of what the right answer is.
    expect(ART_73_KNOWN_MISSTATEMENTS.some(m => /TEN days|10 days/i.test(m.wrongBecause)))
      .toBe(true);
    // Both defective surfaces are named, so neither is "fixed" by copying the other.
    expect(ART_73_KNOWN_MISSTATEMENTS.some(m => /compliance_catalog\.json/.test(m.where))).toBe(true);
    expect(ART_73_KNOWN_MISSTATEMENTS.some(m => /mockData\.ts/.test(m.where))).toBe(true);
  });

  it('verifies every misstatement status against the file it names, BOTH directions', () => {
    // THE REASON THIS TEST EXISTS. Until 2026-11-30 this list was two accurate
    // accusations that nothing re-checked. Repairing the two files and flipping
    // `status` to 'fixed' by hand would have replaced them with two UNVERIFIED
    // reassurances — strictly worse, because an accusation invites a check and a
    // reassurance ends one. An exception list rots in both directions: it goes on
    // accusing a file that was repaired, and it goes silent when the defect is
    // reintroduced into a file it already names.
    //
    // So the status is a claim ABOUT A FILE, and this reads the file. `fixed` means the
    // wrong text is gone; `open` means it is still there and the entry is still true.
    // Marking something `open` that has quietly been fixed fails too — that is the
    // direction that leaves a stale accusation standing.
    const root = join(__dirname, '..', '..', '..');
    for (const m of ART_73_KNOWN_MISSTATEMENTS) {
      const src = readFileSync(join(root, m.file), 'utf-8');
      if (m.status === 'fixed') {
        expect(src, `${m.file} still carries the misstatement but is marked fixed`)
          .not.toContain(m.claim);
      } else {
        expect(src, `${m.file} is marked open but no longer carries the misstatement`)
          .toContain(m.claim);
      }
    }
  });

  it('asserts the three CORRECT limb/paragraph pairings reach each LITERAL-text site', () => {
    // ABSENCE OF THE WRONG TEXT IS NOT THE PROPERTY. Deleting the Art.73 control
    // outright would satisfy the test above completely — a pattern that matches nothing
    // is free to delete, which is a failure mode this repo has already paid for. So each
    // site that carries the text literally is asserted to state all three limbs.
    //
    // The pairings are checked TOGETHER with their paragraph numbers on purpose. "10
    // days" alone is satisfied by any text containing it, including text that attaches
    // it to the wrong limb — which IS the defect. "10 days death Art. 73(4)" can only be
    // satisfied by getting duration, limb and paragraph right at once.
    //
    // SCOPED TO `repairedBy: 'literal-text'`, which is currently the generated backend
    // artifact alone. `mockData.ts` is excluded BY DESIGN and the next test states the
    // stronger property that replaces this one for it: it restates nothing at all.
    // Asserting this text against an importing file would be asserting the defect's
    // shape back into existence.
    const root = join(__dirname, '..', '..', '..');
    const literal = ART_73_KNOWN_MISSTATEMENTS
      .filter(m => m.status === 'fixed' && m.repairedBy === 'literal-text');
    expect(literal.length).toBeGreaterThanOrEqual(1);
    for (const m of literal) {
      const src = readFileSync(join(root, m.file), 'utf-8');
      expect(src, `${m.file} is missing the general limb`)
        .toContain('15 days general Art. 73(2)');
      expect(src, `${m.file} is missing the death limb`)
        .toContain('10 days death Art. 73(4)');
      expect(src, `${m.file} is missing the Art. 73(3) limb`)
        .toContain('2 days critical infrastructure or widespread infringement Art. 73(3)');
      // "immediately" is a parallel duty in all three paragraphs, so the text must
      // distribute it over the limbs rather than attach it to one of them.
      expect(src, `${m.file} does not state the parallel immediacy duty`)
        .toContain('immediately, and no later than');
    }
  });

  it('asserts every IMPORTED-constant site restates no deadline of its own', () => {
    // THE STRONGER PROPERTY, and the reason the fix is not just a corrected string.
    // `mockData.ts` is the catalog SOURCE: the backend artifact is derived from it, so a
    // literal here is what put the wrong text on two surfaces at once. It now imports
    // ART_73_CATALOG_LABEL and states no day count of its own, which is the standing
    // rule D3 of test_audit_trail_persisted_and_art73_restatement.test.ts already
    // enforces for IncidentPlaybooks.tsx — where a local restatement had invented a
    // 14-day follow-up deadline that does not exist in the Regulation.
    //
    // ASSERTED OVER `codeOnly`, because the import carries an explanatory comment that
    // necessarily QUOTES the wrong text it replaced. Over raw source, a "no day counts
    // here" assertion would be red for documenting its own fix — a trap this repo has
    // hit in both directions.
    const root = join(__dirname, '..', '..', '..');
    const imported = ART_73_KNOWN_MISSTATEMENTS
      .filter(m => m.status === 'fixed' && m.repairedBy === 'imported-constant');
    expect(imported.length).toBeGreaterThanOrEqual(1);
    for (const m of imported) {
      const raw = readFileSync(join(root, m.file), 'utf-8');
      const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(codeOnly, `${m.file} must import the canonical label`)
        .toContain('ART_73_CATALOG_LABEL');
      // No Art. 73 period may be restated in code here, in ANY of the three spellings
      // the limbs use. The old literal matched the first of these.
      for (const restated of ['15 days general', '10 days death', '2 days critical']) {
        expect(codeOnly, `${m.file} restates an Article 73 deadline instead of importing it`)
          .not.toContain(restated);
      }
    }
  });

  it('pins the DERIVED label, so the derivation cannot quietly change what ships', () => {
    // The label reaches a customer-facing compliance checklist AND, through the catalog
    // derivation, the backend artifact. A grouping or ordering change in
    // art73CatalogLabel() would alter published statutory text with no other signal, so
    // the exact output is pinned once, here.
    expect(ART_73_CATALOG_LABEL).toBe(
      'Serious-incident reporting process (provider reports immediately, and no later '
      + 'than: 15 days general Art. 73(2) / 10 days death Art. 73(4) / 2 days critical '
      + 'infrastructure or widespread infringement Art. 73(3))',
    );
  });

  it('groups the two Art. 73(3) limbs from the DATA, not from a hard-coded pairing', () => {
    // Critical infrastructure and widespread infringement share one period, and the
    // label must say so ("2 days critical infrastructure OR widespread infringement")
    // rather than listing two rules. The point of deriving it is that nothing is told
    // they share: feed the builder a variant where they DIFFER and it must split them.
    //
    // This is the test that distinguishes a real grouping from a string that happens to
    // contain the word "or".
    const split = ART_73_DEADLINES.map(d =>
      d.limb === 'widespread-infringement' ? { ...d, days: 5, paragraph: 'Art. 73(9)' } : d,
    );
    const label = art73CatalogLabel(split);
    expect(label).toContain('2 days critical infrastructure Art. 73(3)');
    expect(label).toContain('5 days widespread infringement Art. 73(9)');
    expect(label).not.toContain('critical infrastructure or widespread infringement');
    // And still ordered longest-period-first after the regrouping.
    expect(label.indexOf('15 days')).toBeLessThan(label.indexOf('5 days widespread'));
    expect(label.indexOf('5 days widespread')).toBeLessThan(label.indexOf('2 days critical'));
  });

  it('keeps catalogPhrase and days null together as an accounting identity', () => {
    // A CLOCK-BEARING LIMB WITH NO PHRASE WOULD BE SILENTLY DROPPED from the published
    // label — a list of statutory deadlines missing one, with nothing going red. And a
    // phrase on the no-clock limb would render a limb with a blank period. Both
    // directions are failures, so this is an identity rather than two spot checks.
    for (const d of ART_73_DEADLINES) {
      expect(
        d.catalogPhrase === null,
        `${d.limb}: days and catalogPhrase must be null together — days=${d.days}, `
        + `catalogPhrase=${JSON.stringify(d.catalogPhrase)}`,
      ).toBe(d.days === null);
    }
    // The no-clock limb is genuinely excluded from the output, not merely unnamed.
    expect(ART_73_CATALOG_LABEL).not.toContain('not a serious incident');
    expect(ART_73_CATALOG_LABEL).not.toContain('null');
  });

  it('does not restate any date that euAiActProvenance owns', () => {
    // The module's whole premise, asserted against the ACTUAL owned values rather than
    // against "any date that looks like a date".
    //
    // The blunter `/'20\d\d-\d\d-\d\d'/` was wrong in both directions: it banned
    // `entryIntoForce: '2026-07-27'`, which is the AMENDING regulation's own entry into
    // force — a fact about a different instrument that euAiActProvenance does not hold and
    // this module is the right home for — while saying nothing about which dates actually
    // matter. This checks the real rule: the staged-application dates have exactly one
    // copy in the codebase, and it is not here.
    const src = readFileSync(
      join(__dirname, '..', 'components', 'govern', 'euAiActArticle73.ts'),
      'utf-8',
    );
    const codeOnly = src.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    // Every date EU_AI_ACT_APPLICATION_SCHEME owns. The list grew from 7 to 10 when
    // Reg (EU) 2026/1744 split one deferral into two and added point (d); if it is not
    // kept in step, this gate silently stops covering the new dates while still passing,
    // because it asserts ABSENCE. 2027-08-02 stays on the list even though it is now
    // superseded: it must not be restated here either, and it is pinned as superseded in
    // EU_AI_ACT_SUPERSEDED_DATES.
    //
    // 2026-07-27 IS NOW LISTED, and the reason it previously was not has been removed.
    // The old comment here said it was "the amending act's OWN entry into force - a fact
    // about a different instrument - and ART_73_AMENDMENT_RECORD legitimately carries it",
    // noting it was *also* duplicated in EU_AI_ACT_AMENDMENT. That duplication is the thing
    // that got fixed: ART_73_AMENDMENT_RECORD now carries `amendment: EU_AI_ACT_AMENDMENT`
    // and restates none of the instrument's metadata, so euAiActProvenance is the SOLE owner
    // of 2026-07-27. The list's rule is "a date euAiActProvenance owns is not restated
    // here", and that rule now covers this date on the merits. Adding it is what stops the
    // deduplication being quietly undone by the next author who wants a local copy.
    const ownedByProvenance = [
      '2024-06-13', '2024-07-12', '2024-08-01',
      '2025-02-02', '2025-08-02', '2026-07-27', '2026-08-02',
      '2026-12-02', '2027-08-02', '2027-12-02', '2028-08-02',
    ];
    for (const date of ownedByProvenance) {
      expect(codeOnly, `${date} must be imported from euAiActProvenance, not restated`)
        .not.toContain(`'${date}'`);
    }
    // And the one date this module does need is provably the imported constant, not a copy.
    expect(ART_73_APPLIES_FROM).toBe(EU_AI_ACT_GENERAL_APPLICATION);
  });

  it('keeps the amending act\'s verbatim text, with a reproducible fetch', () => {
    // Recorded as text because a SUMMARY is what went wrong once already: an earlier relay
    // of this finding reported only point (c) and missed that (a) was replaced too and that
    // a new point (d) was added. All three must stay quoted.
    const r = ART_73_AMENDMENT_RECORD;
    expect(r.article73Amended).toBe(false);
    expect(r.article349Amended).toBe(false);
    expect(r.article113Item40Verbatim).toContain('point (a) is replaced by the following');
    expect(r.article113Item40Verbatim).toContain('2 December 2026');
    expect(r.article113Item40Verbatim).toContain('Chapter III, Sections 1, 2, and 3');
    expect(r.article113Item40Verbatim).toContain('2 December 2027');
    expect(r.article113Item40Verbatim).toContain('2 August 2028');
    expect(r.article113Item40Verbatim).toContain('(d) Articles 102 to 110');
    // ITEM (39) MUST CARRY BOTH LIMBS. The field is named for the ITEM, and it held only
    // limb (a) until 2026-10-26. Limb (b) inserts a whole new Article 111(4) that nothing
    // else in the codebase records. Asserting (a) alone is what let the gap survive a
    // review, so both are pinned, by text that is unique to each limb.
    expect(r.article111Item39Verbatim).toContain('(a) paragraph 2 is replaced by the following');
    expect(r.article111Item39Verbatim).toContain('before the date of application of');
    expect(r.article111Item39Verbatim).toContain('2 August 2030');
    expect(r.article111Item39Verbatim).toContain('(b) the following paragraph is added');
    expect(r.article111Item39Verbatim).toContain('generating synthetic audio, image, video or text content');
    // "including general-purpose AI systems" is the clause a summary drops first, and
    // dropping it narrows the obligation's subject. Pinned explicitly.
    expect(r.article111Item39Verbatim).toContain('including general-purpose AI systems');
    expect(r.article111Item39Verbatim).toContain('comply with Article 50(2) by 2 December 2026');
    // The obligation is also stated plainly, with its paragraph cite, for a consumer that
    // needs the duty rather than 1,200 characters of amending text.
    expect(r.article111_4NewObligation).toContain('Art. 111(4)');
    expect(r.article111_4NewObligation).toContain('Article 50(2)');
    // The instrument's metadata is READ THROUGH the single owner, not restated here.
    // These assertions are deliberately on `r.amendment` rather than `r` — if someone
    // reintroduces local copies, the fields they add are not what this test reads.
    expect(r.amendment).toBe(EU_AI_ACT_AMENDMENT);
    // The fetch has to be repeatable by someone who does not trust this file.
    expect(r.amendment.sourceFetched).toContain('publications.europa.eu/resource/celex/32026R1744');
    expect(r.amendment.sourceFetched).toMatch(/351,287 bytes/);
    // Was pinned to `false` until 2026-10-26. The consolidated text DOES exist at
    // CELEX 02024R1689-20260727 (HTTP 200, 851,286 bytes from CELLAR); the earlier probes
    // used the bare CELEX, which legitimately 404s, and EUR-Lex, which WAF-challenges
    // everything. A gate that pins a falsehood is worse than no gate.
    expect(r.amendment.consolidatedVersionAvailable).toBe(true);
    expect(r.amendment.consolidatedSourceFetched).toContain('02024R1689-20260727');
    expect(r.amendment.consolidatedSourceFetched).toContain('851,286 bytes');
    expect(r.amendment.annexPairingIsVerbatim).toBe(true);
    expect(r.amendment.entryIntoForce).toBe('2026-07-27');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. The determination, read structurally
// ════════════════════════════════════════════════════════════════════════════

describe('recordedArticle73Limb', () => {
  it('reads a recorded limb from the store tag', () => {
    expect(recordedArticle73Limb({ tags: [`${ART_73_TAG_PREFIX}death`] })).toBe('death');
  });

  it('returns null — never a default limb — when nothing is recorded', () => {
    // The paired half of the test above. A default of 'general' here would put a 15-day
    // statutory obligation on every incident in the store.
    expect(recordedArticle73Limb({ tags: [] })).toBeNull();
    expect(recordedArticle73Limb({ tags: null })).toBeNull();
    expect(recordedArticle73Limb({})).toBeNull();
  });

  it('ignores an unreadable value after the prefix', () => {
    expect(recordedArticle73Limb({ tags: [`${ART_73_TAG_PREFIX}catastrophic`] })).toBeNull();
    // ...and still reads a good one alongside it.
    expect(
      recordedArticle73Limb({ tags: [`${ART_73_TAG_PREFIX}nope`, `${ART_73_TAG_PREFIX}general`] }),
    ).toBe('general');
  });

  it('is not confused by the demo-seed tags every live row carries', () => {
    // All six rows in the reference store carry `demo-seed` and `AVA-DEMO-SEED:<slug>`.
    expect(recordedArticle73Limb({ tags: ['demo-seed', 'AVA-DEMO-SEED:oncall-gap'] })).toBeNull();
  });

  it('offers every limb in the picker, including not-serious', () => {
    expect([...ART_73_TAG_LIMBS].sort()).toEqual(
      ['critical-infrastructure', 'death', 'general', 'not-serious', 'widespread-infringement'],
    );
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. THE COUNTDOWN GATE — every refusal paired with a render
// ════════════════════════════════════════════════════════════════════════════

describe('article73Clock renders a countdown only when both inputs are recorded', () => {
  it('RENDERS when a determination and an observed awareness time both exist', () => {
    const clock = article73Clock(clockableRow('general', '2026-08-25T00:00:00.000Z'), NOW);
    expect(clock.renderCountdown).toBe(true);
    expect(clock.dueAt).toBe('2026-09-09'); // 25 Aug + 15 days
    expect(clock.daysRemaining).toBe(8);
    expect(clock.measured).toBe(true);
    expect(clock.unclocked).toBeNull();
  });

  it('REFUSES when no determination is recorded — the live state of every row', () => {
    const clock = article73Clock(bareRow(), NOW);
    expect(clock.renderCountdown).toBe(false);
    expect(clock.unclocked).toBe('not-assessed');
    expect(clock.dueAt).toBeNull();
    expect(clock.daysRemaining).toBeNull();
    // And it says so rather than implying none applies.
    expect(clock.detail).toMatch(/No Article 73 determination has been recorded/);
  });

  it('REFUSES when the determination exists but the awareness time is self-stamped', () => {
    // `stamped` means the service used utcnow() when the row was filed. Filing time is not
    // awareness time, and a deadline derived from it falls LATER than the statutory one.
    const clock = article73Clock(
      { tags: [article73Tag('death')], detectedAt: '2026-08-25T00:00:00.000Z', timestampSource: 'stamped' },
      NOW,
    );
    expect(clock.renderCountdown).toBe(false);
    expect(clock.unclocked).toBe('no-awareness-time');
    expect(clock.dueAt).toBeNull();
    // Paired: the SAME row with a non-stamped provenance does render.
    const rendered = article73Clock(clockableRow('death', '2026-08-25T00:00:00.000Z'), NOW);
    expect(rendered.renderCountdown).toBe(true);
    expect(rendered.dueAt).toBe('2026-09-04'); // 25 Aug + 10 days
  });

  it('REFUSES when the determination exists but no onset is recorded at all', () => {
    const clock = article73Clock(
      { tags: [article73Tag('general')], detectedAt: undefined, timestampSource: 'observed' },
      NOW,
    );
    expect(clock.renderCountdown).toBe(false);
    expect(clock.unclocked).toBe('no-awareness-time');
  });

  it('REFUSES on an unparseable awareness time instead of computing from NaN', () => {
    const clock = article73Clock(clockableRow('general', 'not-a-date'), NOW);
    expect(clock.renderCountdown).toBe(false);
    expect(clock.dueAt).toBeNull();
    expect(clock.awarenessAt).toBeNull();
  });

  it('never substitutes a creation time for an awareness time', () => {
    // There is no `createdAt` on the input type at all — the strongest form of this
    // guarantee. A row with only a creation time cannot produce a clock.
    const clock = article73Clock({ tags: [article73Tag('general')] }, NOW);
    expect(clock.renderCountdown).toBe(false);
    expect(clock.awarenessAt).toBeNull();
  });
});

describe('article73Clock distinguishes assessed-not-serious from unassessed', () => {
  it('treats `not-serious` as a RECORDED determination with no period', () => {
    const clock = article73Clock({ tags: [article73Tag('not-serious')] }, NOW);
    expect(clock.limb).toBe('not-serious');
    expect(clock.renderCountdown).toBe(false);
    expect(clock.unclocked).toBe('assessed-not-serious');
    expect(clock.detail).toMatch(/recorded determination, not an absence/);
  });

  it('does NOT collapse it with "nobody looked"', () => {
    // Both render no countdown; they must not render the same sentence.
    const assessed = article73Clock({ tags: [article73Tag('not-serious')] }, NOW);
    const unassessed = article73Clock(bareRow(), NOW);
    expect(assessed.unclocked).not.toBe(unassessed.unclocked);
    expect(assessed.detail).not.toBe(unassessed.detail);
    expect(assessed.limb).not.toBeNull();
    expect(unassessed.limb).toBeNull();
  });
});

describe('article73Clock stops counting once the report is recorded as filed', () => {
  it('does not render an overdue countdown for a reported incident', () => {
    // The operations store has no `reported` status, so without the marker tag an incident
    // reported on time would start reading "overdue" — an ALARMING fall-through about a
    // filing the surface cannot see.
    const row: Article73Input = {
      tags: [article73Tag('general'), ART_73_REPORTED_TAG],
      detectedAt: '2026-07-01T00:00:00.000Z', // long past a 15-day period at NOW
      timestampSource: 'observed',
    };
    const clock = article73Clock(row, NOW);
    expect(clock.renderCountdown).toBe(false);
    expect(clock.unclocked).toBe('reported');
    // The deadline is still stated — it is a fact — just not counted down.
    expect(clock.dueAt).toBe('2026-07-16');
    expect(clock.daysRemaining).toBeNull();
  });

  it('DOES render overdue for the same incident without the reported marker', () => {
    // The paired half: this is the arm that proves the test above is not passing vacuously.
    const clock = article73Clock(clockableRow('general', '2026-07-01T00:00:00.000Z'), NOW);
    expect(clock.renderCountdown).toBe(true);
    expect(clock.daysRemaining).toBeLessThan(0);
  });

  it('reads the reported marker case-insensitively but not loosely', () => {
    expect(article73Reported({ tags: ['EU-AI-ACT-73-REPORTED'] })).toBe(true);
    expect(article73Reported({ tags: ['eu-ai-act-73-reported-maybe'] })).toBe(false);
    expect(article73Reported({ tags: [] })).toBe(false);
  });
});

describe('article73Clock separates measured from asserted awareness', () => {
  it('calls an observed awareness time measured', () => {
    expect(article73Clock(clockableRow('general', '2026-08-25T00:00:00.000Z', 'observed'), NOW).measured)
      .toBe(true);
  });

  it('renders an asserted one but does NOT call it measured', () => {
    const clock = article73Clock(clockableRow('general', '2026-08-25T00:00:00.000Z', 'asserted'), NOW);
    expect(clock.renderCountdown).toBe(true);
    expect(clock.measured).toBe(false);
    expect(clock.awarenessSource).toBe('asserted');
    expect(clock.detail).toMatch(/not independently verified/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. Coverage: three buckets, and the measured-zero / unreachable split
// ════════════════════════════════════════════════════════════════════════════

describe('article73Coverage', () => {
  it('keeps assessed + unassessed === total', () => {
    const rows = [
      bareRow(),
      bareRow(),
      clockableRow('general', '2026-08-25T00:00:00.000Z'),
      { tags: [article73Tag('not-serious')] },
    ];
    const c = article73Coverage(rows, NOW);
    expect(c.total).toBe(4);
    expect(c.assessed + c.unassessed).toBe(c.total);
    expect(c.assessed).toBe(2); // the clockable one and the not-serious one
    expect(c.unassessed).toBe(2);
  });

  it('counts a clock only when one can actually be computed', () => {
    const rows = [
      bareRow(), // no determination
      { tags: [article73Tag('general')], timestampSource: 'stamped' as const }, // no awareness
      { tags: [article73Tag('not-serious')] }, // no period
      clockableRow('general', '2026-08-25T00:00:00.000Z'), // the only clock
    ];
    const c = article73Coverage(rows, NOW);
    expect(c.assessed).toBe(3);
    expect(c.clocked).toBe(1);
    expect(c.measuredClocks).toBe(1);
  });

  it('reports a MEASURED ZERO over the six live seeded rows', () => {
    // The real shape of the reference store: six rows, all `stamped`, none carrying a
    // determination. Zero assessed is a measurement, and the surface prints 0 for it.
    const live: Article73Input[] = Array.from({ length: 6 }, () =>
      bareRow({ tags: ['agentcore', 'demo-seed', 'AVA-DEMO-SEED:x'] }),
    );
    const c = article73Coverage(live, NOW);
    expect(c.total).toBe(6);
    expect(c.assessed).toBe(0);
    expect(c.unassessed).toBe(6);
    expect(c.clocked).toBe(0);
    expect(c.overdue).toBe(0);
  });

  it('reports a measured zero over an EMPTY live store too', () => {
    const c = article73Coverage([], NOW);
    expect(c.total).toBe(0);
    expect(c.assessed).toBe(0);
    expect(c.clocked).toBe(0);
  });

  it('counts a reported row as reported and NOT as a running clock', () => {
    const c = article73Coverage(
      [{
        tags: [article73Tag('general'), ART_73_REPORTED_TAG],
        detectedAt: '2026-07-01T00:00:00.000Z',
        timestampSource: 'observed',
      }],
      NOW,
    );
    expect(c.assessed).toBe(1);
    expect(c.reported).toBe(1);
    expect(c.clocked).toBe(0);
    expect(c.overdue).toBe(0);
  });

  it('bands overdue and due-soon without letting a null slip into either', () => {
    const rows = [
      clockableRow('general', '2026-07-01T00:00:00.000Z'), // due 2026-07-16 -> overdue
      clockableRow('death', '2026-08-28T00:00:00.000Z'),   // due 2026-09-07 -> 6d, due soon
      clockableRow('general', '2026-08-30T00:00:00.000Z'), // due 2026-09-14 -> 13d, neither
      bareRow(),                                            // null clock -> neither
    ];
    const c = article73Coverage(rows, NOW, 7);
    expect(c.clocked).toBe(3);
    expect(c.overdue).toBe(1);
    expect(c.dueSoon).toBe(1);
    // The trap: `null <= 7` is TRUE, so an unguarded relational test would make the bare
    // row due-soon and push this to 2.
    expect(c.overdue + c.dueSoon).toBe(2);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. The JS traps this logic sits on
// ════════════════════════════════════════════════════════════════════════════

describe('daysBetweenIso returns null rather than a flattering or alarming number', () => {
  it('measures a real gap', () => {
    expect(daysBetweenIso('2026-09-01', '2026-09-09')).toBe(8);
    expect(daysBetweenIso('2026-09-09', '2026-09-01')).toBe(-8);
  });

  it('returns null on an unparseable end, not Infinity and not 0', () => {
    // Infinity would sort as the furthest-away deadline (reassuring); 0 as due today
    // (alarming). Both are verdicts about data that could not be read.
    expect(daysBetweenIso('2026-09-01', 'nope')).toBeNull();
    expect(daysBetweenIso('nope', '2026-09-01')).toBeNull();
    expect(daysBetweenIso('2026-09-01', 'nope')).not.toBe(Number.POSITIVE_INFINITY);
    expect(daysBetweenIso('2026-09-01', 'nope')).not.toBe(0);
  });

  it('documents the comparison traps the callers guard against', () => {
    // Pinned as executable notes: these are the exact expressions that produced real
    // defects in this module's neighbours.
    const nothing = null as number | null;
    expect(nothing! <= 7).toBe(true);   // an uncomputed clock would band as "due soon"
    expect(nothing! < 0).toBe(false);   // ...but not as overdue, so the two disagree
    expect(Boolean([])).toBe(true);     // an empty tag list is truthy
    // A measured zero through each operator. Typed through a variable rather than written
    // as the literal `0 ?? 'x'`, which tsc rejects as an unreachable right operand — the
    // compiler can see the literal is never nullish, but it cannot see that for a value
    // read off a payload, which is where this defect actually occurs.
    const measuredZero: number | null = 0;
    expect(measuredZero || 'fallback').toBe('fallback'); // hides a real zero
    expect(measuredZero ?? 'fallback').toBe(0);          // keeps it
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 6. The retired surface is actually gone, and its route still lands somewhere
// ════════════════════════════════════════════════════════════════════════════

describe('retirement of safety/IncidentManagement', () => {
  const appSrc = readFileSync(join(__dirname, '..', 'App.tsx'), 'utf-8');

  it('no longer imports the retired component', () => {
    expect(appSrc).not.toMatch(/import\s+IncidentManagement\s+from\s+'\.\/components\/govern\/safety\/IncidentManagement'/);
  });

  it('still serves /govern/safety/incidents — as a redirect, not a 404', () => {
    // The paired presence assertion. Deleting the route entirely would send a live link to
    // the catch-all and land the user on the home page.
    const route = appSrc
      .split('\n')
      .find(l => l.includes('path="/govern/safety/incidents"'));
    expect(route).toBeDefined();
    expect(route).toMatch(/Navigate/);
    expect(route).toMatch(/\/govern\/operations\/operator\?tab=incidents/);
    expect(route).toMatch(/replace/);
  });

  it('redirects to a view that the operator workspace actually mounts', () => {
    // A redirect naming a tab that does not exist would silently land on the workspace
    // default. `incidents` must really be an operator view.
    // The TABS registry moved to `operations/opsHubNav.ts` on 2026-12-10 (the renderer
    // stayed behind). Both files are read, so this keeps asserting the registry wherever it
    // lives — a path pinned to one of two files goes vacuous on the next move, and this
    // assertion went red for exactly that reason rather than because `incidents` changed.
    const hubSrc = readFileSync(
      join(__dirname, '..', 'components', 'govern', 'OperationsLanding.tsx'),
      'utf-8',
    ) + '\n' + readFileSync(
      join(__dirname, '..', 'components', 'govern', 'operations', 'opsHubNav.ts'),
      'utf-8',
    );
    expect(hubSrc).toMatch(/\{ id: 'incidents'[^}]*workspace: 'operator'/);
  });

  it('leaves no importer of the deleted fixture module behind', () => {
    const opsSrc = readFileSync(
      join(__dirname, '..', 'components', 'govern', 'operations', 'IncidentManagement.tsx'),
      'utf-8',
    );
    expect(opsSrc).not.toMatch(/incidentData/);
    // ...and the surviving surface does carry the migrated obligation.
    expect(opsSrc).toMatch(/euAiActArticle73/);
    expect(opsSrc).toMatch(/Article73Panel/);
  });

  it('keeps the operations surface free of restated Article 73 day counts', () => {
    // The migration's whole point: the numbers live in one module. A literal "15 days" or
    // "2/10/15" in the renderer would be a seventh restatement.
    const opsSrc = readFileSync(
      join(__dirname, '..', 'components', 'govern', 'operations', 'IncidentManagement.tsx'),
      'utf-8',
    );
    const withoutComments = opsSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(withoutComments).not.toMatch(/2\/10\/15/);
    expect(withoutComments).not.toMatch(/\b15[- ]day\b/);
  });
});
