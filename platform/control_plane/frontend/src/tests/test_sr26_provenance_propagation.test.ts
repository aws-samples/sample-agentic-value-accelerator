/**
 * SR 26-2 is ONE instrument, and every surface must describe the one it actually is.
 *
 * WHAT WAS WRONG
 * --------------
 * The product asserted seven mutually exclusive identities for one supervisory-letter
 * number across seven files — an interagency MRM revision, an "Interagency Guidance on
 * AI", an OCC third-party-AI letter, a "Federal Reserve AI Guidance" with 47 controls,
 * and (in one README) the NY DFS AI regulation. Four different effective dates, four
 * different control counts. Nothing on any surface told a reader the identity was in
 * question.
 *
 * The dispute was resolved against the primary source — the Federal Reserve letter at
 * https://www.federalreserve.gov/supervisionreg/srletters/sr2602.htm — and the verified
 * facts live in exactly one module, `components/govern/sr26Provenance.ts`.
 *
 * WHAT THESE TESTS PIN
 * --------------------
 * Each of the wrong claims was a single string on a single line, nothing in CI regenerates
 * them, and a re-added one is invisible on screen: a reader cannot tell "Interagency
 * Guidance on AI" from the real title without fetching the letter. So the refuted claims
 * are asserted ABSENT, by substring, over the real catalogs.
 *
 * The REFUTED facts are the load-bearing ones:
 *   - it is a model risk management letter, not AI guidance. Applying it to autonomous
 *     agents is AVA's own reading and must be attributed to AVA. NOTE: the original
 *     version of this file asserted the stronger claim that the letter "never mentions
 *     AI". That was read off the cover page. The attached guidance mentions AI in
 *     footnote 3, in order to place generative and agentic AI OUTSIDE its scope — so the
 *     attribution to AVA is now firmer, not weaker, and the "never mentions" form is
 *     asserted ABSENT below.
 *   - SR 11-7 is NOT concurrently in force: SR 26-2 supersedes and replaces it.
 *   - the letter runs I-VII with named sub-headings. It has no section VIII, no lettered
 *     or decimal subsections and no appendices, and the product carried three separate
 *     invented schemes for it.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

import {
  SR26_AI_SCOPE_IS_INFERENCE,
  SR26_NO_APPENDICES,
  SR26_NO_LETTERED_SUBSECTIONS,
  SR26_REAL_STRUCTURE,
  SR26_REAL_SUBHEADINGS,
  SR26_SOURCE_URL,
  SR26_SUPERSEDES,
  SR26_VERIFIED_ISSUED,
  SR26_VERIFIED_TITLE,
} from '../components/govern/sr26Provenance';
import {
  REGULATORY_FRAMEWORKS,
  gapSeverity,
  getFrameworkStats,
  mandatoryFrameworksForGaps,
  type AssessmentQuestion,
  type Gap,
} from '../components/govern/assessment/governanceAssessmentFramework';
import { FRAMEWORK_DEEP_DIVE_MAP } from '../components/govern/ComplianceCenter';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';

const sr26 = () => REGULATORY_FRAMEWORKS.find((f) => f.id === 'SR_26_2')!;
const sr117 = () => REGULATORY_FRAMEWORKS.find((f) => f.id === 'SR_11_7')!;
const sr26Catalog = () => COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'sr26-2')!;

describe('the provenance module is the single source of truth', () => {
  it('states the verified identity and nothing more', () => {
    expect(SR26_VERIFIED_TITLE).toBe('Revised Guidance on Model Risk Management');
    expect(SR26_VERIFIED_ISSUED).toBe('2026-04-17');
    // Three surfaces previously linked SR 26-2 to `sr1107.htm` — the letter it REPLACES.
    expect(SR26_SOURCE_URL).toContain('sr2602.htm');
    expect(SR26_SOURCE_URL).not.toContain('sr1107');
  });

  it('records BOTH superseded instruments, not just SR 11-7', () => {
    // The SR 21-8 limb existed in only one place in the product before the source check.
    expect(SR26_SUPERSEDES.join(' ')).toContain('SR 11-7');
    expect(SR26_SUPERSEDES.join(' ')).toContain('SR 21-8');
  });

  it('attributes the AI reading to AVA, not to the agencies', () => {
    expect(SR26_AI_SCOPE_IS_INFERENCE).toMatch(/AVA|this product/i);
    // This used to assert /does not mention AI/, which was read off the COVER PAGE. The
    // attached guidance (SR2602a1.pdf) mentions AI three times in footnote 3, and does so
    // to put generative and agentic AI OUT of scope. So the disclosure must say the
    // instrument EXCLUDES them, which is a stronger statement than silence — asserting
    // silence here would now be the fabrication.
    expect(SR26_AI_SCOPE_IS_INFERENCE).not.toMatch(/does not mention AI/i);
    expect(SR26_AI_SCOPE_IS_INFERENCE).toMatch(/not within the scope|outside its scope/i);
    expect(SR26_AI_SCOPE_IS_INFERENCE).toMatch(/agentic/i);
  });

  it('records the real I-VII structure, with no section VIII and no lettered subsections', () => {
    // The direct analogue of the OSFI E-23 finding: the product carried a previous (or
    // invented) instrument's shape onto this text. SR 26-2 runs I-VII and the string
    // "VIII" does not occur in it.
    expect(SR26_REAL_STRUCTURE).toHaveLength(7);
    expect(SR26_REAL_STRUCTURE[0]).toMatch(/^I\. INTRODUCTION/);
    expect(SR26_REAL_STRUCTURE[6]).toMatch(/^VII\. VENDOR AND OTHER THIRD-PARTY PRODUCTS/);
    expect(SR26_REAL_STRUCTURE.join(' ')).not.toMatch(/VIII/);
    expect(SR26_NO_LETTERED_SUBSECTIONS).toMatch(/no section VIII/i);
    expect(SR26_NO_APPENDICES).toMatch(/no appendices/i);
  });

  it('cites no section the letter does not have', () => {
    // Guards every SR 26-2 section string in the catalog at once. A citation must either
    // be a Roman numeral the letter actually has, optionally followed by one of its real
    // named sub-headings, or be explicitly flagged as AVA's own extension.
    const real = new Set(['I', 'II', 'III', 'IV', 'V', 'VI', 'VII']);
    const controls = sr26Catalog().categories.flatMap(c => c.controls);
    expect(controls).toHaveLength(36);
    // `section` is optional on the control type, so narrow explicitly rather than
    // non-null-asserting: a control that silently lost its citation must fail here, not
    // slip through as `undefined`.
    const missing = controls.filter(c => typeof c.section !== 'string').map(c => c.id);
    expect(missing, `SR 26-2 controls with no section: ${missing.join(', ')}`).toEqual([]);
    const sections = controls.map(c => c.section as string);
    for (const s of sections) {
      if (s.startsWith('AVA extension')) continue;
      const m = /^§([IVX]+)(?: (.+))?$/.exec(s);
      expect(m, `unparseable SR 26-2 section: ${s}`).not.toBeNull();
      const [, numeral, sub] = m!;
      expect(real.has(numeral), `SR 26-2 has no section ${numeral}`).toBe(true);
      if (sub) {
        expect(SR26_REAL_SUBHEADINGS[numeral] ?? [], `${numeral} has no sub-heading "${sub}"`)
          .toContain(sub);
      }
    }
    // The five AI controls are AVA's extension past an express carve-out and have no
    // clause in the letter to cite. They previously carried invented section-VIII refs.
    expect(sections.filter(s => s.startsWith('AVA extension'))).toHaveLength(5);
  });
});

describe('the assessment catalog describes the letter that exists', () => {
  it('carries the verified title, not "Interagency Guidance on AI"', () => {
    expect(sr26().name).toContain(SR26_VERIFIED_TITLE);
    // The exact refuted string, pinned absent. It is one line to re-add.
    expect(sr26().name).not.toContain('Interagency Guidance on AI');
    expect(sr26().name).not.toMatch(/\bAI\b/);
  });

  it('carries the ISSUANCE date and none of the three invented dates', () => {
    expect(sr26().effectiveDate).toBe(SR26_VERIFIED_ISSUED);
    // A 2026-01-01 "effective" date for a letter issued 2026-04-17 is impossible; the
    // other two were never on the letter page either. An invented date carrying a hedge
    // still anchors a reader's planning, which is why they were removed not caveated.
    for (const invented of ['2026-01-01', '2026-07-01', '2025-06-15']) {
      expect(sr26().effectiveDate).not.toBe(invented);
    }
  });

  it('names all three agencies and attributes the AI scope to AVA', () => {
    const d = sr26().description;
    for (const agency of ['Federal Reserve', 'OCC', 'FDIC']) {
      expect(d).toContain(agency);
    }
    // THIS ASSERTION USED TO BE UNFAILABLE. It read `toMatch(/does not mention AI|AVA/i)`,
    // an alternation whose second limb matches the word "AVA" — which the description has
    // carried throughout. So the refuted silence claim could sit in this field forever and
    // this test would pass on the other branch. It did exactly that.
    //
    // Now both halves are asserted separately: the carve-out must be stated, and the
    // silence claim must be absent.
    expect(d).toMatch(/AVA/);
    expect(d).toMatch(/outside its scope/i);
    expect(d).toMatch(/footnote 3/i);
    expect(d).not.toMatch(/does not mention AI/i);
    expect(d).not.toMatch(/never mentions AI/i);
  });

  it('discloses the carve-out and the non-enforceability in `applicability`, without reclassifying', () => {
    // THE PRECEDENT, followed deliberately: three framework contradictions in this catalog
    // are DISCLOSED rather than fixed — OSFI E-23 is binding but not in force, CRI's
    // regions are US-only, and APRA's PPGs create no enforceable requirements. None had
    // its `mandatory` flag flipped, because `gapSeverity()` reads that flag and
    // `getFrameworkStats().mandatory === 5` is pinned below. SR 26-2 now carries TWO
    // contradictions by the same route.
    const a = sr26().applicability;
    expect(a).toContain('not within the scope of this guidance');
    expect(a).toMatch(/does not set forth enforceable standards/i);
    expect(a).toMatch(/overstates its force/i);
    // ...and the flag is still set. Disclose, do not reclassify.
    expect(sr26().mandatory).toBe(true);
  });

  it('does not assert an unverified OCC Bulletin or FDIC FIL number', () => {
    const all = REGULATORY_FRAMEWORKS.map((f) => `${f.name} ${f.description} ${f.applicability}`).join(' ');
    expect(all).not.toContain('OCC Bulletin 2026-13');
    expect(all).not.toContain('2026-13');
  });

  it('never describes SR 26-2 as the NY DFS AI regulation', () => {
    const all = REGULATORY_FRAMEWORKS.map((f) => `${f.name} ${f.description}`).join(' ');
    expect(all).not.toMatch(/NY ?DFS/i);
  });
});

describe('SR 11-7 is superseded, so it does not bind', () => {
  it('is no longer declared mandatory', () => {
    expect(sr117().mandatory).toBe(false);
    // ...while SR 26-2, which really is in force, still is.
    expect(sr26().mandatory).toBe(true);
  });

  it('says so in the name, because the name is what the picker renders', () => {
    expect(sr117().name).toMatch(/supersed/i);
    expect(sr117().name).toContain('SR 26-2');
  });

  it('is RETAINED in the catalog so a stored assessment scoped to it still renders', () => {
    // Deleting the entry would make `FRAMEWORK_MANDATORY.has('SR_11_7')` false, and
    // `gapSeverity` returns 'undetermined' for a question whose only declared frameworks
    // have no catalog entry. Flipping the flag is the change; removing the row is not.
    expect(sr117()).toBeDefined();
  });

  it('is no longer named as a breached binding obligation', () => {
    const gap = (frameworks: Gap['frameworks']): Gap => ({
      domainId: 'd', questionId: 'q', severity: 'critical', currentState: '', targetState: '',
      remediation: '', effort: 'low', impact: 'high', timeline: '', frameworks,
    } as unknown as Gap);
    const named = mandatoryFrameworksForGaps([gap(['SR_11_7'])]);
    expect(named).not.toContain('SR_11_7');
  });

  it('drops the mandatory framework count from six to five', () => {
    // Stated rather than left to be discovered: this is the one user-visible number the
    // `mandatory` flip moves.
    expect(getFrameworkStats().mandatory).toBe(5);
  });
});

describe('the mandatory flip moves no gap severity', () => {
  // The flag is NOT cosmetic — `gapSeverity` escalates a gap one band when any framework
  // the question declares is mandatory. The effect here is nil, and that is a measured
  // claim rather than a hope: every question that declares SR_11_7 also declares at
  // least one framework that is still mandatory, so `anyMandatory` stays satisfied.
  it('every SR 11-7 question still declares a binding framework', () => {
    const stillMandatory = new Set(
      REGULATORY_FRAMEWORKS.filter((f) => f.mandatory).map((f) => f.id as string),
    );
    expect(stillMandatory.has('SR_11_7')).toBe(false);

    const q = (frameworks: string[], weight = 3): AssessmentQuestion =>
      ({ id: 'q', text: '', type: 'scale', weight, frameworks } as unknown as AssessmentQuestion);

    // The eight real declaration sets in the catalog, as authored.
    const authored = [
      ['NIST_AI_RMF', 'SR_26_2', 'SR_11_7', 'ISO_42001', 'HKMA_ART'],
      ['SR_11_7', 'NIST_AI_RMF', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
      ['SR_11_7', 'NIST_AI_RMF', 'EU_AI_ACT', 'OSFI_E23', 'HKMA_ART'],
      ['SR_11_7', 'EU_AI_ACT', 'OSFI_E23', 'HKMA_ART'],
      ['SR_11_7', 'OSFI_E23', 'CRI_FS_AI_RMF', 'HKMA_ART'],
      ['SR_11_7', 'NIST_AI_RMF', 'OSFI_E23', 'HKMA_ART'],
      ['SR_11_7', 'OSFI_E23', 'HKMA_ART'],
      ['SR_11_7', 'EU_AI_ACT', 'ISO_42001', 'OSFI_E23', 'HKMA_ART'],
    ];
    for (const set of authored) {
      expect(set.some((id) => stillMandatory.has(id))).toBe(true);
      // Weight 3 + a binding sibling = still escalated to critical, exactly as before.
      expect(gapSeverity(q(set, 3))).toBe('critical');
      expect(gapSeverity(q(set, 1))).toBe('medium');
    }
  });

  it('a question declaring ONLY SR 11-7 drops one band, which is the honest outcome', () => {
    // No such question exists in the catalog today, so this is a statement of what the
    // change MEANS rather than a regression guard: a gap whose sole cited instrument is
    // superseded is no longer escalated as a breach of a binding obligation.
    const only = { id: 'q', text: '', type: 'scale', weight: 3, frameworks: ['SR_11_7'] } as unknown as AssessmentQuestion;
    expect(gapSeverity(only)).toBe('high'); // was 'critical' while the flag read true
  });
});

describe('the deep-dive navigation actually lands', () => {
  // THE BUG: a second, hand-written map meant to be this one's inverse had drifted on
  // three of ten entries ('sr-26-2' for 'sr26-2', 'owasp-llm-top-10' for
  // 'owasp-llm-top10', 'osfi-e-23' for 'osfi-e23'). `allFrameworks.find` returned
  // undefined, an `if (fw)` guard swallowed it, and the click did NOTHING.
  it('every key is a real catalog framework id', () => {
    const real = new Set(COMPLIANCE_CENTER_FRAMEWORKS.map((f) => f.id));
    for (const catalogId of Object.keys(FRAMEWORK_DEEP_DIVE_MAP)) {
      expect(real.has(catalogId), `${catalogId} is not a COMPLIANCE_CENTER_FRAMEWORKS id`).toBe(true);
    }
  });

  it('maps SR 26-2 by its REAL id, with no stray hyphen', () => {
    expect(FRAMEWORK_DEEP_DIVE_MAP['sr26-2']).toBe('sr26');
    // The id the broken reverse map used. It is not a framework.
    expect(FRAMEWORK_DEEP_DIVE_MAP['sr-26-2']).toBeUndefined();
  });

  it('inverts losslessly, so the derived reverse map cannot drop a framework', () => {
    const tabIds = Object.values(FRAMEWORK_DEEP_DIVE_MAP);
    expect(new Set(tabIds).size).toBe(tabIds.length);

    // The exact inversion the navigation handler performs.
    const reverse = Object.fromEntries(
      Object.entries(FRAMEWORK_DEEP_DIVE_MAP).map(([catalogId, tabId]) => [tabId, catalogId]),
    );
    const real = new Set(COMPLIANCE_CENTER_FRAMEWORKS.map((f) => f.id));
    for (const [tabId, catalogId] of Object.entries(reverse)) {
      expect(real.has(catalogId), `reverse['${tabId}'] = '${catalogId}' is not a real id`).toBe(true);
    }
    // The three that were broken, now round-tripping.
    expect(reverse['sr26']).toBe('sr26-2');
    expect(reverse['owasp-llm']).toBe('owasp-llm-top10');
    expect(reverse['osfi-e23']).toBe('osfi-e23');
  });
});

/**
 * ─── THE REFUTED-SILENCE RATCHET ───────────────────────────────────────────────────
 *
 * WHY THIS HAS TO SCAN SOURCE AND NOT JUST THE CATALOGS
 * ----------------------------------------------------
 * The claim that SR 26-2 "does not mention AI" was asserted in SIX rendered strings across
 * five files (the assessment catalog's `description`, the Compliance Center's second
 * framework map's `summary`, two places in `Documentation.tsx`, the OSFI cross-border
 * comparison prose, and the MRM explorer's `overview`) and in SEVEN code comments that each
 * stated it as settled fact. Only two of those six strings are reachable from an exported
 * catalog object, so the data-level assertions above could never have caught the other four.
 *
 * And the comments are the propagation mechanism, not harmless noise: every one of them was
 * written as the EXPLANATION of a previous fix, so the next author restating it in a new
 * string was doing what the file told them was true. That is how one bad read of a cover
 * note became six user-visible assertions.
 *
 * So the refuted phrasings are banned by source scan, with an explicit allowlist for the
 * places the phrase is TRUE OF A DIFFERENT INSTRUMENT. APRA CPG 235's description really
 * does say "It does not mention AI or machine learning anywhere" — verified against the
 * 17-page 2013 guide, which contains zero occurrences — so a blanket ban would be a false
 * positive that pressures someone into deleting a correct statement. The allowlist is
 * asserted PRESENT as well as permitted, so if APRA's wording moves this test fails loudly
 * rather than silently widening.
 */
const SILENCE_PHRASES = [
  /does not mention AI/i,
  /never mentions AI/i,
  /not mention AI/i,
  /no mention of AI/i,
  /silent on AI/i,
  /is silent about AI/i,
];

/**
 * Lines where an AI-silence phrase is TRUE and must stay. Keyed by the file it lives in
 * plus a discriminator that must appear on the same line, so the exemption cannot drift
 * onto an SR 26-2 line in the same file.
 *
 * Both entries are about OTHER instruments:
 *  - APRA CPG 235 (2013 data-risk guide) genuinely contains no AI/ML token.
 *  - OSFI E-23's own provenance module contrasts E-23 against SR 11-7, the 2011 letter.
 */
const TRUE_OF_ANOTHER_INSTRUMENT: { file: string; discriminator: RegExp }[] = [
  // APRA CPG 235's catalog description.
  { file: 'components/govern/assessment/governanceAssessmentFramework.ts', discriminator: /machine learning anywhere/i },
  // The same claim, pinned by the date-label test.
  { file: 'tests/test_date_label_and_citation_provenance.test.ts', discriminator: /apra/i },
  // ../osfiE23Provenance contrasts E-23 with SR 11-7 (2011), not SR 26-2.
  { file: 'components/govern/osfiE23Provenance.ts', discriminator: /never mentions AI/i },
];

/** Files allowed to contain the phrase because their job is to assert it ABSENT. */
const METAFILES = [
  'components/govern/sr26Provenance.ts',
  'tests/test_sr26_provenance_propagation.test.ts',
  'tests/test_osfi_e23_provenance_propagation.test.ts',
];

/**
 * A line may QUOTE the refuted claim in order to record that it was refuted. That is the
 * house style across this repo and it is how the correction stays legible to the next
 * author — deleting the history would just set up the same mistake again.
 *
 * So the rule is not "the phrase may not appear", it is "the phrase may not be ASSERTED".
 * A line carrying a silence phrase must also carry a correction marker. An author
 * restating the claim as fact writes no such marker, which is precisely the case to catch;
 * the first version of this gate banned the phrase outright and flagged all thirteen
 * correction comments, which would have pressured someone into deleting the record.
 *
 * Known limitation, stated rather than hidden: a line could in principle contain both the
 * claim and the word "refuted" and still read as an assertion. This gate catches the
 * honest restatement, not a determined one.
 */
const CORRECTION_MARKERS = [
  /used to/i,
  /was read off/i,
  /\bwas read\b/i,
  /refuted/i,
  /NOT silent/i,
  /previously/i,
];

/**
 * ─── THE TWO PATTERN LISTS CANNOT QUIETLY SHRINK ───────────────────────────────────
 *
 * Both were mutation-confirmed open on 2026-11-09. `SILENCE_PHRASES` without
 * `/silent on AI/i` and `CORRECTION_MARKERS` without `/previously/i` each left this file
 * at 31 passed, because every consumer is a `.some(re => re.test(...))` over the list
 * itself: narrowing the list narrows the ban and there is nothing else to notice.
 *
 * The ADD direction was already closed on the markers — a catch-all `/[aeiou]/i` is caught
 * by the planted-claim self-test, which is the right shape — and `METAFILES` is likewise
 * closed, because a file exempted from the ban also drops out of the recorded-corrections
 * presence check. Only shrinking was open, on both lists.
 *
 * WHY A CARDINALITY PIN AND NOT A POPULATION. These are PHRASINGS, not facts: the set is
 * "ways an author might restate a refuted claim", which no file, response or enum can
 * enumerate — `/no mention of AI/i` and `/is silent about AI/i` occur NOWHERE in the tree
 * except in this declaration, measured 2026-11-09, and that is by design: they are banned
 * in advance. So the membership is stated, and each pattern is additionally shown to be
 * non-vacuous against a sentence built from its own literal — a pattern that matches
 * nothing is worse than no pattern, because it reports success.
 */
describe('the phrase and marker lists are pinned and non-vacuous', () => {
  /** A regex source with `\b` anchors removed, for building a sentence it must match. */
  const literalOf = (re: RegExp) => re.source.replace(/\\b/g, '');

  it('SILENCE_PHRASES is exactly the six refuted phrasings', () => {
    expect(SILENCE_PHRASES.map((re) => re.source)).toEqual([
      'does not mention AI',
      'never mentions AI',
      'not mention AI',
      'no mention of AI',
      'silent on AI',
      'is silent about AI',
    ]);
    expect(new Set(SILENCE_PHRASES.map((re) => re.source)).size).toBe(6);
  });

  it('CORRECTION_MARKERS is exactly the six correction markers', () => {
    expect(CORRECTION_MARKERS.map((re) => re.source)).toEqual([
      'used to', 'was read off', '\\bwas read\\b', 'refuted', 'NOT silent', 'previously',
    ]);
    expect(new Set(CORRECTION_MARKERS.map((re) => re.source)).size).toBe(6);
  });

  it('every pattern in both lists matches its own literal, case-insensitively', () => {
    // Per-entry non-vacuity. Without it the pins above would survive a pattern mangled
    // into something unmatchable, which is the other half of the same hole: the list would
    // be the right length and ban nothing.
    for (const re of [...SILENCE_PHRASES, ...CORRECTION_MARKERS]) {
      const literal = literalOf(re);
      expect(literal, `${re} has no literal to test`).toBeTruthy();
      expect(/[.*+?^${}()|[\]\\]/.test(literal.replace(/\\b/g, '')), `${re} is not a plain literal`)
        .toBe(false);
      expect(re.test(`the guidance ${literal} anywhere in its text`), `${re} matches nothing`)
        .toBe(true);
      expect(re.test(`the guidance ${literal.toUpperCase()} ANYWHERE`), `${re} is case-sensitive`)
        .toBe(true);
      expect(re.test('an unrelated sentence about model risk management'), `${re} is too broad`)
        .toBe(false);
    }
  });
});

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const SRC_DIR = join(__dirname, '..');
const rel = (p: string) => p.slice(SRC_DIR.length + 1).replace(/\\/g, '/');

/**
 * THE SCANS RUN ONCE, AT MODULE SCOPE, DELIBERATELY.
 *
 * Reading ~250 files is slower than vitest's 5s per-test default, so doing it inside an
 * `it` made two of these gates fail as TIMEOUTS rather than on their assertions. Lazy
 * memoisation did not fix it either — whichever test ran first still paid the whole cost.
 * A gate that reports "timed out" tells a reviewer nothing about whether the invariant
 * holds, which makes it worse than no gate.
 *
 * At module scope the work happens during collection, outside the test timeout, and every
 * `it` below reads a plain array.
 */
const SOURCE_FILES: readonly string[] = walk(SRC_DIR);

const PROVENANCE_FILE = 'components/govern/sr26Provenance.ts';

/**
 * Candidate consumer files, comment-STRIPPED. Same module-scope reasoning as above.
 *
 * Comments are stripped because a code comment naming a constant is NOT a surface, and
 * that distinction is the entire defect this gate exists for: the only reference to the
 * agentic carve-out outside its own module was the comment
 * "See SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED" — a pointer to a disclosure no user can
 * read. A scan that counted comments would have scored the orphan as covered.
 */
const STRIPPED_SOURCES: readonly { file: string; code: string }[] = SOURCE_FILES
  .map(rel)
  .filter(f => f !== PROVENANCE_FILE && !f.startsWith('tests/'))
  .map(f => ({
    file: f,
    code: readFileSync(join(SRC_DIR, f), 'utf-8')
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, ''),
  }));

/** Every (file, line) in src/ that carries one of the refuted phrasings. */
const SILENCE_CLAIMS: readonly { file: string; line: number; text: string }[] = (() => {
  const hits: { file: string; line: number; text: string }[] = [];
  for (const path of SOURCE_FILES) {
    const relPath = rel(path);
    readFileSync(path, 'utf-8').split(/\r?\n/).forEach((text, i) => {
      if (!SILENCE_PHRASES.some(re => re.test(text))) return;
      hits.push({ file: relPath, line: i + 1, text: text.trim() });
    });
  }
  return hits;
})();

describe('the refuted "SR 26-2 is silent on AI" claim cannot come back', () => {
  // A FLOOR, so a broken walker cannot pass this suite vacuously. Nine agents have now
  // produced verification runs that passed by never reaching the thing under test.
  it('actually scanned the source tree', () => {
    const files = SOURCE_FILES;
    expect(files.length).toBeGreaterThan(200);
    expect(files.map(rel)).toContain('components/govern/sr26Provenance.ts');
    expect(files.map(rel)).toContain('components/govern/mockData.ts');
  });

  // SELF-VERIFYING: the matcher must catch a planted violation. A ban that matches nothing
  // is worse than no ban, because it reports success.
  it('the matcher catches a planted claim and tolerates a recorded correction', () => {
    const asserted = "summary: 'SR 26-2 does not mention AI or ML; applying it is AVA\\'s reading.'";
    expect(SILENCE_PHRASES.some(re => re.test(asserted))).toBe(true);
    expect(CORRECTION_MARKERS.some(re => re.test(asserted))).toBe(false);

    // The same phrase inside a record of its own correction must NOT fail.
    const recorded = '// This used to say the letter "does not mention AI or ML". It was read off the cover note.';
    expect(SILENCE_PHRASES.some(re => re.test(recorded))).toBe(true);
    expect(CORRECTION_MARKERS.some(re => re.test(recorded))).toBe(true);

    // And the corrected wording trips nothing at all.
    const corrected = 'summary: \'SR 26-2 places generative and agentic AI outside its scope (footnote 3).\'';
    expect(SILENCE_PHRASES.some(re => re.test(corrected))).toBe(false);
  });

  // PRESENCE half of the allowlist: each exemption must still be real. If APRA's wording
  // changes, this fails and a human re-reads the instrument instead of the list quietly
  // covering nothing.
  it('every allowlisted exemption is still present and still about another instrument', () => {
    const hits = SILENCE_CLAIMS;
    for (const { file, discriminator } of TRUE_OF_ANOTHER_INSTRUMENT) {
      const matching = hits.filter(h => h.file === file && discriminator.test(h.text));
      expect(
        matching.length,
        `allowlisted exemption no longer found: ${file} /${discriminator.source}/`,
      ).toBeGreaterThan(0);
    }
  });

  // PRESENCE half, the one that matters most: the corrections are actually recorded. If
  // these all vanished the absence assertion below would pass trivially, which is how a
  // gate ends up proving nothing.
  //
  // THE POPULATION IS THE SCAN, and membership is pinned against it in both directions.
  // Until 2026-11-09 this named five files with `toContain` under a `>= 10` floor, and the
  // hole was mutation-confirmed: dropping `'components/govern/OsfiE23View.tsx'` left this
  // file at 31 passed with that file's record of the correction guarded by nothing. A
  // `toContain` loop can only ever get stricter as the list grows and weaker as it shrinks,
  // which is the wrong way round for a presence check.
  //
  // Set equality instead. A file that loses its record drops out of the scan and fails;
  // an entry deleted from the pin is still in the scan and fails; an entry invented is in
  // the pin and not the scan and fails. Measured 2026-11-09: 13 lines across these 12
  // component files.
  //
  // `tests/` is excluded on purpose. Test files that QUOTE the phrase are covered by the
  // allowlist and the metafile list below, and pinning them here would make an unrelated
  // new test file that mentions the correction fail this gate — a false red on a file with
  // nothing wrong with it.
  const RECORDED_IN = [
    'components/Documentation.tsx',
    'components/govern/FrameworkSelectionGuide.tsx',
    'components/govern/HallucinationDetection.tsx',
    'components/govern/MRMFrameworkExplorer.tsx',
    'components/govern/OsfiE23View.tsx',
    'components/govern/Sr26MappingView.tsx',
    'components/govern/assessment/assessmentFrameworkCatalog.ts',
    'components/govern/assessment/governanceAssessmentFramework.ts',
    'components/govern/mockData.ts',
    'components/govern/operations/FrameworkReportsModule.tsx',
    'components/govern/ragEvalData.ts',
    'components/guardrails/GuardrailComplianceReports.tsx',
  ];

  it('the corrections are on record across the files that carried the claim', () => {
    const recorded = SILENCE_CLAIMS.filter(
      h => !METAFILES.includes(h.file)
        && !h.file.startsWith('tests/')
        && CORRECTION_MARKERS.some(re => re.test(h.text)),
    );
    expect(
      [...new Set(recorded.map(r => r.file))].sort(),
      'the files carrying a recorded correction are no longer the pinned set. A file that '
      + 'DROPPED OFF lost its record of the correction, which is how one bad read of a '
      + 'cover note became six user-visible assertions; a file that APPEARED needs adding '
      + 'here deliberately.',
    ).toEqual(RECORDED_IN);
    // Line floor as well as the file set: two corrections in one file and none in another
    // would otherwise be invisible.
    expect(recorded.length).toBeGreaterThanOrEqual(13);
  });

  // ACCOUNTING, so no phrase line is covered by nothing. Every hit in the tree must be in
  // exactly one bucket: a metafile (its job is to assert the claim absent), an allowlisted
  // other-instrument line, or a recorded correction. The absence test below enforces the
  // same partition negatively; this one states it as an identity, which is what catches a
  // line that is silently in TWO buckets or in none.
  it('every phrase line in the tree is accounted for exactly once', () => {
    const buckets = SILENCE_CLAIMS.map(h => {
      const names: string[] = [];
      if (METAFILES.includes(h.file)) names.push('metafile');
      if (TRUE_OF_ANOTHER_INSTRUMENT.some(a => a.file === h.file && a.discriminator.test(h.text))) {
        names.push('other-instrument');
      }
      if (!METAFILES.includes(h.file) && CORRECTION_MARKERS.some(re => re.test(h.text))) {
        names.push('recorded-correction');
      }
      return { where: `${h.file}:${h.line}`, names };
    });
    expect(SILENCE_CLAIMS.length, 'the scan found no phrase lines at all').toBeGreaterThan(20);
    expect(
      buckets.filter(b => b.names.length === 0).map(b => b.where),
      'phrase line(s) in no bucket: not a metafile, not allowlisted as another '
      + 'instrument, and carrying no correction marker — i.e. a fresh assertion',
    ).toEqual([]);
    expect(
      buckets.filter(b => b.names.length > 1).map(b => `${b.where} -> ${b.names.join('+')}`),
      'phrase line(s) in more than one bucket. Two exemptions covering one line means '
      + 'removing either leaves it covered, so neither can be shown to matter.',
    ).toEqual([]);
  });

  // ABSENCE half: nothing else in the tree may ASSERT the claim.
  it('no source line asserts that SR 26-2 is silent on AI', () => {
    const offenders = SILENCE_CLAIMS.filter(h => {
      if (METAFILES.includes(h.file)) return false;
      // A recorded correction is allowed; a fresh assertion is not.
      if (CORRECTION_MARKERS.some(re => re.test(h.text))) return false;
      return !TRUE_OF_ANOTHER_INSTRUMENT.some(
        a => a.file === h.file && a.discriminator.test(h.text),
      );
    });
    expect(
      offenders.map(o => `${o.file}:${o.line} ${o.text}`),
      'SR 26-2 does mention AI — footnote 3 of SR2602a1.pdf excludes generative and agentic '
      + 'AI from scope. Import SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED instead of asserting '
      + 'silence. If the line is about a DIFFERENT instrument, allowlist it explicitly.',
    ).toEqual([]);
  });
});

/**
 * ─── THE ORPHAN-EXPORT GATE ────────────────────────────────────────────────────────
 *
 * `SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED` was exported from sr26Provenance.ts and
 * imported by NOTHING. The single most consequential sentence in the instrument for a
 * product that governs agents was written down, committed, reviewed — and reached no
 * surface. Its only reference outside its own module was a code comment saying "See
 * SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED", which is a pointer to a disclosure a user
 * cannot read. `SR26_NOT_ENFORCEABLE` and `SR26_UNVERIFIED_CLAIMS` were in the same state.
 *
 * EXISTENCE IS NOT COVERAGE. A provenance module's whole purpose is to reach surfaces, so
 * an unimported DISCLOSURE is a defect in it, not a spare part.
 *
 * TWO KINDS OF EXPORT, and the first version of this gate wrongly treated them as one.
 * Banning every orphan reported five more — SR26_SUPERSEDES, SR26_REAL_STRUCTURE,
 * SR26_REAL_SUBHEADINGS, SR26_NO_LETTERED_SUBSECTIONS, SR26_NO_APPENDICES — and those are
 * not disclosures a reader should be shown. They are VALIDATORS: the tests above use them
 * to check that no catalog cites a section the letter does not have. Forcing them onto a
 * surface to satisfy a gate would be padding a page to make a test pass.
 *
 * So the exports are classified, and the classification is asserted COMPLETE: a new export
 * must be deliberately placed in one bucket or the other, and `MUST_REACH_A_SURFACE` is at
 * zero tolerance. That is the ratchet — it cannot be sidestepped by adding a constant and
 * saying nothing.
 */
describe('every documented SR 26-2 fact reaches a surface', () => {
  const PROVENANCE = PROVENANCE_FILE;

  /**
   * DISCLOSURES: reader-facing prose. A user must be able to read these, so each needs at
   * least one non-test importer. Zero tolerance.
   */
  const MUST_REACH_A_SURFACE = [
    'SR26_PROVENANCE_NOTE',
    'SR26_AI_SCOPE_IS_INFERENCE',
    'SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED',
    'SR26_NOT_ENFORCEABLE',
    'SR26_UNVERIFIED_CLAIMS',
  ];

  /**
   * VALIDATORS and raw facts, with the reason each is legitimately not on a surface.
   * Rendering any of these would be padding, not disclosure.
   */
  const TEST_ONLY: Record<string, string> = {
    // Used by the citation gate above to reject a section the letter does not have.
    SR26_REAL_STRUCTURE: 'validator: checks catalog section citations against the real I-VII',
    SR26_REAL_SUBHEADINGS: 'validator: checks the named sub-headings on a citation',
    SR26_NO_LETTERED_SUBSECTIONS: 'rule stated for authors; the gate enforces it mechanically',
    SR26_NO_APPENDICES: 'rule stated for authors; the gate enforces it mechanically',
    // Its content is carried to the screen inside SR26_PROVENANCE_NOTE, which IS rendered.
    SR26_SUPERSEDES: 'content reaches the screen via SR26_PROVENANCE_NOTE',
    // Identity fields, interpolated into names/dates on many surfaces.
    SR26_VERIFIED_TITLE: 'identity field, interpolated into framework names',
    SR26_VERIFIED_ISSUED: 'identity field, interpolated into date labels',
    SR26_SOURCE_URL: 'link target',
    SR26_ATTACHMENT_URL: 'link target',
  };

  const exportedNames = (): string[] => {
    const src = readFileSync(join(SRC_DIR, PROVENANCE), 'utf-8');
    return [...src.matchAll(/^export const (SR26_[A-Z0-9_]+)/gm)].map(m => m[1]);
  };

  const importersOf = (name: string): string[] =>
    STRIPPED_SOURCES
      .filter(({ code }) => new RegExp(`\\b${name}\\b`).test(code))
      .map(({ file }) => file);

  it('found the exports (floor, so a broken parser cannot pass)', () => {
    const names = exportedNames();
    expect(names.length).toBeGreaterThanOrEqual(13);
    expect(names).toContain('SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED');
    expect(names).toContain('SR26_NOT_ENFORCEABLE');
    expect(names).toContain('SR26_UNVERIFIED_CLAIMS');
  });

  // THE RATCHET: every export must be classified. A new constant cannot be added without
  // deciding, on the record, whether a reader needs to see it.
  it('every export is classified as a disclosure or a validator', () => {
    const unclassified = exportedNames().filter(
      n => !MUST_REACH_A_SURFACE.includes(n) && !(n in TEST_ONLY),
    );
    expect(
      unclassified,
      'Classify each new SR 26-2 export: add it to MUST_REACH_A_SURFACE if a reader needs '
      + 'to see it, or to TEST_ONLY with the reason it is not reader-facing.',
    ).toEqual([]);
  });

  it('no DISCLOSURE is an orphan', () => {
    const orphans = MUST_REACH_A_SURFACE.filter(n => importersOf(n).length === 0);
    expect(
      orphans,
      'These SR 26-2 disclosures are written down and reach no surface. Render them — a '
      + 'disclosure nobody can read is not a disclosure. This is the exact defect the gate '
      + 'exists for: SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED, the carve-out the whole agent '
      + 'framing turns on, was exported and imported by nothing.',
    ).toEqual([]);
  });

  it('the agentic carve-out specifically reaches the surfaces that market the framework', () => {
    // Named rather than counted, because WHICH surfaces carry it is the point. Each of
    // these asserts SR 26-2 governs agents, so each owes a reader the letter's own
    // statement that agentic AI is outside its scope.
    //
    // SET EQUALITY, NOT A `toContain` LOOP. Mutation-confirmed open on 2026-11-09:
    // dropping `'components/govern/mockData.ts'` — the second framework-description map,
    // the one that was MISSED when the first was corrected — left this file at 31 passed.
    // `importersOf` is the independent population, so a surface that stops carrying the
    // carve-out fails, an entry deleted from the pin fails because the scan still finds
    // it, and a new surface has to be enrolled deliberately rather than inheriting
    // coverage it does not have.
    //
    //   Sr26MappingView            the SR 26-2 deep dive, titled "Agent Model Risk" and
    //                              described as the letter "reframed for autonomous
    //                              agents" — the strongest agent claim in the product
    //   ComplianceCenter           sets `mandatory: true` for SR 26-2 in the comparison
    //   governanceAssessmentFramework  the assessment catalog's `applicability`
    //   mockData                   the second framework-description map
    //   MRMFrameworkExplorer       the SR 26-2 framework card's overview
    //   modelOperationsProvenance  the model-module provenance registry
    //   ModelGovernance            ENROLLED 2026-11-10. Its regulatory tile row rendered an
    //                              "SR 26-2: N of 5 attested" count built from seeded data
    //                              with NO honesty badge anywhere in the file, on a page
    //                              that carried a Live badge elsewhere — so it marketed the
    //                              framework twice over: a fabricated attestation count,
    //                              against an instrument that excludes the models counted.
    //                              It now renders the carve-out VERBATIM from
    //                              `sr26Provenance.ts` as a visible qualifier, and quotes
    //                              footnote 3 in the tooltip.
    //
    // THIS PIN FAILING IS THE GATE WORKING. It went red because the set grew to seven,
    // which is exactly the "a file that APPEARED needs adding here deliberately" case the
    // sibling assertion above spells out. Adding the entry is the deliberate act.
    const carryIt = importersOf('SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED');
    expect(
      [...carryIt].sort(),
      'the surfaces carrying the agentic carve-out are no longer the pinned set',
    ).toEqual([
      'components/govern/ComplianceCenter.tsx',
      'components/govern/MRMFrameworkExplorer.tsx',
      'components/govern/ModelGovernance.tsx',
      'components/govern/Sr26MappingView.tsx',
      'components/govern/assessment/governanceAssessmentFramework.ts',
      'components/govern/mockData.ts',
      'components/govern/modelOperationsProvenance.ts',
    ]);
  });
});

describe('the control count is the one the catalog can attest', () => {
  it('SR 26-2 carries 36 controls across 7 categories', () => {
    // The authoritative count, and the reconciliation of the four the product carried:
    //  36 — this catalog, the set the Compliance Center scores against
    //  16 — the PREVIOUS catalog size, kept as the "Was" column in govern/README.md
    //  11 — the requirement rows in the FrameworkReportsModule MOCK report fixture,
    //       which measures "requirements illustrated", not "controls"
    //  47 — unsourced, matching no catalog or subset. Removed, not reconciled.
    const fw = COMPLIANCE_CENTER_FRAMEWORKS.find((f) => f.id === 'sr26-2')!;
    expect(fw).toBeDefined();
    expect(fw.categories).toHaveLength(7);
    expect(fw.categories.reduce((n, c) => n + c.controls.length, 0)).toBe(36);
  });
});
