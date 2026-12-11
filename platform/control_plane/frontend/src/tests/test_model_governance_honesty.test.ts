/**
 * GATE: `ModelGovernance.tsx` may not render a fabricated compliance figure unbadged, and
 * its four measured framework tiles may not publish a figure they did not measure.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT CHANGED 2026-11-12: THE FOUR TILES ARE MEASURED, SO THE GATE MOVED WITH THEM
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Each tile now reads `GET /govern/compliance/frameworks/{framework_id}/summary`. Driven
 * against the running backend before any of this was written:
 *
 *     tile          framework_id   assessed / total   live   orphaned
 *     SR 26-2       sr26-2              2 / 36        true       0
 *     OSFI E-23     osfi-e23            0 / 26        true       0
 *     NIST AI RMF   nist-ai-rmf         3 / 62        true       3
 *     EU AI Act     eu-ai-act           0 / 65        true       0
 *
 * ── THE TWO HARD PARTS, AND WHICH ASSERTION OWNS EACH ──────────────────────────────
 *  1. THE MAPPING. Fetching was never the risk; naming the wrong instrument was. A real
 *     id under the wrong label resolves to a real framework, so the tile would publish a
 *     genuinely MEASURED number against the wrong regulator and nothing would look
 *     unhealthy. Owned by `each tile is mapped to a framework the REAL catalog contains`,
 *     which imports the catalog (an independent population) and exercises both refusal
 *     conditions, including the real-id-wrong-label one.
 *  2. ZERO AGAINST NOT MEASURED. Two of the four frameworks measure 0, and the route's
 *     own `live: false` arm sends the SAME zeroes to mean "NOT ASSESSED, not zero"
 *     (`backend/src/api/routes/govern_compliance.py:288`). Owned by `the four arms that
 *     are NOT measured never publish a number`, which calls the derive with each arm.
 *
 * ── WHY THIS GATE CALLS THE DERIVE INSTEAD OF GREPPING FOR IT ───────────────────────
 * Every honesty assertion in this repo's history has eventually turned out to be
 * satisfiable by the comment that describes the line, and three such were found by
 * mutation in one day. `frameworkFigure` is exported and exercised: a call with
 * `{ live: false, assessed_count: 0 }` that must come back `assessed: null` cannot be
 * satisfied by a docblock. The source assertions that remain cover structure the derive
 * cannot express — which badge is inside which map, which string reaches the screen.
 *
 * ── AND THE PART OF THIS FILE THAT WAS ITSELF A DEFECT ──────────────────────────────
 * `the control-level posture read is labelled as NOT the per-model attestation count`
 * PINNED a clause that became false. It asserted the rendered string still ended "...which
 * is what the four tiles above count", which stopped being true the moment the tiles
 * stopped counting models — so a false statement about this surface was being held in
 * place by a green test. It is `the pooled read names the gap instead of attributing it
 * to the tiles` now, and the superseded clause is asserted ABSENT.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT, MEASURED 2026-11-10 BEFORE ANY OF THIS WAS WRITTEN
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Counted over the file as it then stood:
 *
 *   grep -c '<MockDataBadge'   ->  0
 *   grep -c '<LiveDataBadge'   ->  1   (source="Bedrock", on the model selector)
 *   references to MODELS / MODEL_DETAILS from ./mockData  ->  14
 *
 * And it is on screen: `ModelManagement.tsx` mounts it on the Evidence tab's compliance
 * sub-tab (pinned independently by `test_model_tab_ia.test.ts`, which asserts the panel
 * renders `<ModelGovernance`). So a reader of a GRC product saw a green "Live (Bedrock)"
 * pill and, one tab across, a row of regulatory attestation tiles computed entirely from
 * seeded data with no provenance mark of any kind. That is the worst available content for
 * this product: a fabricated attestation count read as a compliance position.
 *
 * Worse, the Live badge did not even cover what it sat over. The rows beneath it are
 * `assessments`, derived from the five models in `mockData.ts`; the live catalog it named
 * was merged into a `unifiedModels` memo that nothing else consumed. The badge's only
 * effect on screen was to make seeded rows look measured.
 *
 * ── AND THE SR 26-2 TILE WAS WRONG TWICE OVER ──────────────────────────────────────
 * Its count was taken against an instrument whose own footnote 3 places generative and
 * agentic AI OUTSIDE its scope. `sr26Provenance.ts` has held that fact, sourced from the
 * attachment rather than the cover note, since 2026-10-23. So the gate here is not only
 * "disclose the scope" but "disclose it BY IMPORT": that module exists because an earlier
 * false claim about this same letter reached six rendered strings and six code comments,
 * each looking researched because the previous one said so. A paraphrase in this file
 * would restart exactly that, so `the SR 26-2 scope facts are IMPORTED` below fails on a
 * literal restatement in code, and pairs every such negative with a positive proving the
 * phrase really does live in the provenance module.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHY THE ASSERTIONS ARE SHAPED THE WAY THEY ARE
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * 1. A COUNT, NOT A `toContain`. One `toContain('<MockDataBadge')` is satisfied by a
 *    single badge on a page with eleven seeded figures, which is the shape CLAUDE.md
 *    names as "not a gate". Three independent layers here instead:
 *      - the badge ids are an accounting identity against the `SeededBlockId` union;
 *      - the per-tile badge is rendered INSIDE the `.map`, asserted to be inside it, so
 *        it cannot be present on three tiles and forgotten on the fourth;
 *      - and `every seeded card carries a mock badge` derives its own population by
 *        splitting the RENDER REGION into cards and asking which of them read seeded
 *        identifiers. A new unbadged card rendering `MODELS` fails that twice: on its own
 *        missing badge, and on the pinned count of seeded cards.
 *
 * 2. Source assertions read `codeOnly(...)`, because a positive `toContain` over raw text
 *    is satisfied by the comment DESCRIBING the line - this repo has three instances of
 *    exactly that, all found by mutation and none by inspection. The one place raw source
 *    is used is noted at its use.
 *
 * 3. `not.toBe`, `not.toBeNull` and `not.toEqual` ALL PASS against `undefined` in vitest
 *    4.1.2, so a deleted field satisfies a gate whose only check is one of them. Nothing
 *    below is guarded by one of those alone; every negative is paired with a positive on
 *    the same value in the same `it()`.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { codeOnly, openingTags } from './sourceText';
/**
 * The REAL control catalog, and the component's own derive — two independent populations
 * for the tile -> `framework_id` mapping, which is the decision this surface turns on.
 *
 * Importing the derive is what makes the honesty assertions EXERCISED rather than grepped.
 * Importing the catalog is what makes the mapping VERIFIED rather than declared beside the
 * thing it is supposed to be checking.
 */
import { COMPLIANCE_CENTER_FRAMEWORKS as CATALOG } from '../components/govern/mockData';
import {
  FRAMEWORK_TILES,
  catalogFrameworkFor,
  frameworkFigure,
  type FrameworkSummaryWire,
} from '../components/govern/ModelGovernance';

/** The fixture shape IS the wire shape, so a field rename fails at compile time. */
type FrameworkSummaryLike = FrameworkSummaryWire;

const GOVERN = resolve(__dirname, '..', 'components', 'govern');
const RAW = readFileSync(resolve(GOVERN, 'ModelGovernance.tsx'), 'utf8');
const CODE = codeOnly(RAW);
const PROVENANCE = readFileSync(resolve(GOVERN, 'sr26Provenance.ts'), 'utf8');

/**
 * Both anchors asserted. `indexOf` returns -1 for a missing one and `slice(-1, -1)` is the
 * empty string, which would make every assertion over the slice pass vacuously - the exact
 * failure mode the rest of this file exists to refuse.
 */
function slice(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  expect(a, `open anchor not found: ${start}`).toBeGreaterThan(-1);
  const b = src.indexOf(end, a + start.length);
  expect(b, `close anchor not found: ${end}`).toBeGreaterThan(a);
  return src.slice(a, b);
}

/** The JSX only. Module scope reads seeded identifiers legitimately; the render is judged. */
const RENDER = (() => {
  const a = CODE.indexOf('return (\n    <div className="space-y-6">');
  expect(a, 'the component render could not be located').toBeGreaterThan(-1);
  return CODE.slice(a);
})();

const SEEDED_BLOCKS_SRC = slice(
  CODE,
  'const SEEDED_BLOCKS: Record<SeededBlockId, string> = {',
  '\n};',
);
const UNION_SRC = slice(CODE, 'type SeededBlockId =', ';');
const TILES_SRC = slice(CODE, 'const FRAMEWORK_TILES: readonly FrameworkTile[] = [', '\n];');

/** The record keys, two-space indented at the top level of the literal. */
const BLOCK_KEYS = [...SEEDED_BLOCKS_SRC.matchAll(/^ {2}([a-zA-Z]+):/gm)].map(m => m[1]);
/** The quoted members of the union that types those keys. */
const UNION_IDS = [...UNION_SRC.matchAll(/'([a-zA-Z]+)'/g)].map(m => m[1]);
/** Every `integration:` value in the record, so the strings themselves can be judged. */
const BLOCK_VALUES = [...SEEDED_BLOCKS_SRC.matchAll(/^ {4}'((?:[^'\\]|\\.)+)',$/gm)].map(m => m[1]);

describe('ModelGovernance renders no fabricated compliance figure unbadged', () => {
  it('the file under test was really read, and it is the component', () => {
    // A gate over an empty string passes everything. This is the floor under all of it.
    expect(CODE.length).toBeGreaterThan(8000);
    expect(CODE).toContain('export default function ModelGovernance()');
    expect(RENDER.length).toBeGreaterThan(4000);
    expect(PROVENANCE.length).toBeGreaterThan(4000);
  });

  // ─────────────────────── layer 1: the badge ids are an identity ───────────────────────

  it('every SeededBlockId has an integration string and vice versa, and the count is pinned', () => {
    expect(BLOCK_KEYS.length, 'parsed no keys out of SEEDED_BLOCKS').toBeGreaterThan(0);
    expect(UNION_IDS.length, 'parsed no members out of the SeededBlockId union').toBeGreaterThan(0);
    // Both directions. An id with no string fails here; a string with no id fails here;
    // and since the record is annotated `Record<SeededBlockId, string>`, both also fail
    // `tsc`. The test pins what the compiler cannot: that the union did not simply shrink.
    expect([...BLOCK_KEYS].sort()).toEqual([...UNION_IDS].sort());
    // CARDINALITY PIN. There is no independent population for "how many illustrative cards
    // should exist" - it is a product fact - so the only device left is to pin the exact
    // membership, which makes a deletion show up as a diff instead of as silence.
    expect([...BLOCK_KEYS].sort()).toEqual([
      'fleetRiskSummary',
      'modelCards',
      'modelSelector',
      'perModelFrameworks',
      'reviewSchedule',
      'riskMatrix',
      'riskRegister',
    ]);
    expect(BLOCK_KEYS.length).toBe(7);
  });

  it('each integration string names a real source rather than hand-waving', () => {
    expect(BLOCK_VALUES.length, 'parsed no integration strings').toBe(BLOCK_KEYS.length);
    for (const value of BLOCK_VALUES) {
      // Long enough to be a sentence about a source, not a label.
      expect(value.length, `too short to name a source: ${value}`).toBeGreaterThan(80);
      // And it must point at something concrete. `integration="Needs integration"` is the
      // failure this guards: it satisfies the badge while telling the reader nothing.
      expect(
        /mockData\.ts|store|register/.test(value),
        `names no concrete source: ${value}`,
      ).toBe(true);
      expect(value, 'no em dash in a rendered string').not.toContain('—');
    }
  });

  it('every integration string reaches exactly one badge', () => {
    for (const id of BLOCK_KEYS) {
      const uses = RENDER.match(new RegExp(`integration=\\{SEEDED_BLOCKS\\.${id}\\}`, 'g')) ?? [];
      // COUNT, not presence: a `toContain` is satisfied by either of two copies, and two
      // copies means one card is wearing another card's explanation.
      expect(uses.length, `SEEDED_BLOCKS.${id} must be rendered exactly once`).toBe(1);
    }
  });

  it('the number of mock badges equals the seeded cards exactly, with none over a tile', () => {
    const mockBadges = openingTags(RENDER, 'MockDataBadge');
    /**
     * EXACT, with no `+ 1`. The `+ 1` that used to be here was the single
     * `<MockDataBadge integration={kpi.integration}` inside `FRAMEWORK_TILES.map` - four
     * badges from one tag, because all four tiles were seeded.
     *
     * The tiles are MEASURED now (one `/frameworks/{id}/summary` read each), so the mock
     * badge over them would be a false claim in the other direction, and the tile's badge
     * is a `ProvenanceBadge` that resolves to Pending / Live / Demo from the payload. So
     * the honest count of mock badges on this surface is exactly the seven seeded cards.
     */
    expect(mockBadges.length).toBe(BLOCK_KEYS.length);
    // The per-tile badge still carries the tile's own `integration` string, which is what
    // the NOT-LIVE arm of `ProvenanceBadge` renders. Counted, not merely present: two
    // copies would mean one tile is wearing another tile's setup guidance.
    const perTile = RENDER.match(/integration=\{kpi\.integration\}/g) ?? [];
    expect(perTile.length, 'the per-tile badge must exist exactly once').toBe(1);
    // ...and it must be INSIDE the map, or it is one badge beside four tiles rather than
    // one badge per tile.
    const tileRender = slice(RENDER, '{FRAMEWORK_TILES.map(kpi => {', '{FRAMEWORK_TILES.flatMap(');
    expect(tileRender).toContain('<ProvenanceBadge');
    expect(tileRender).toContain('integration={kpi.integration}');
    // And no mock badge survives inside the tile map, which is the regression this pins:
    // re-seeding a tile must be a visible diff, not a badge quietly reappearing.
    expect(tileRender, 'a mock badge is back over a measured tile').not.toContain('<MockDataBadge');
  });

  // ──────────── layer 3: a population derived from the render, not declared ────────────

  it('every seeded card carries a mock badge, over a population derived from the render', () => {
    /**
     * THE LAYER THAT CATCHES A CARD NOBODY REMEMBERED TO ENROL.
     *
     * The two layers above are both anchored on `SEEDED_BLOCKS`, so they cannot see a card
     * that never asked for an entry. This one derives its own population: split the render
     * on the house card marker, then ask which chunks READ seeded identifiers. A new card
     * rendering `MODELS` fails twice - on its own missing badge, and on the pinned count.
     *
     * The marker is `backdrop-blur-sm rounded-xl`, which covers all three card forms in
     * this file (`bg-white/80 ...`, the interpolated `${kpi.bg} ...`, and the amber scope
     * card). Chunk boundaries are card starts, so a badge found in chunk N belongs to card
     * N. There are no nested cards in this file, and the chunk count below would move if
     * one were introduced, which is the right moment to re-read this comment.
     */
    const chunks = RENDER.split(/backdrop-blur-sm rounded-xl/);
    // Non-vacuity: a marker that stopped matching would yield one chunk and pass silently.
    expect(chunks.length, 'the card marker matched nothing').toBeGreaterThanOrEqual(9);

    const SEEDED_IDENTIFIER = /\b(MODELS|MODEL_DETAILS|assessments|selectedAssessment|stats)\b/;
    const seeded = chunks.filter(c => SEEDED_IDENTIFIER.test(c));
    // The detector must still FIND them. An empty result is what a broken scan returns.
    expect(seeded.length, 'no chunk read a seeded identifier').toBeGreaterThan(0);
    // Pinned, so a new seeded card is a diff here rather than silence. Seven: the fleet
    // summary, the model selector, the risk matrix, the risk register, the per-model
    // framework card, the model cards and the review schedule.
    expect(seeded.length).toBe(7);
    for (const chunk of seeded) {
      const head = chunk.slice(0, 160).replace(/\s+/g, ' ');
      expect(chunk, `a seeded card with no mock badge: ${head}`).toContain('<MockDataBadge');
    }
    // And the converse, which is the half that keeps the pin honest: a chunk NOT reading
    // seeded data must not wear a mock badge either, or the two sets stop meaning anything.
    const badgedButNotSeeded = chunks.filter(
      c => c.includes('<MockDataBadge') && !SEEDED_IDENTIFIER.test(c),
    );
    /**
     * ZERO now, and that number moved for a real reason rather than by adjustment.
     *
     * It was ONE: the tile map, whose seeded values came from module-scope
     * `FRAMEWORK_TILES` rather than from a seeded identifier in the JSX, so the detector
     * could not see them and the badge looked unexplained. The tiles read
     * `/frameworks/{id}/summary` now, so there is no longer any card on this surface
     * wearing a mock badge without reading seeded data - the two sets coincide exactly.
     *
     * Paired with a positive, because zero is also what a broken `includes` reports: the
     * seeded set above is non-empty, pinned at seven, and every member of it IS badged.
     */
    expect(badgedButNotSeeded.length).toBe(0);
    const badged = chunks.filter(c => c.includes('<MockDataBadge'));
    expect(badged.length, 'the mock-badge detector found nothing at all').toBe(seeded.length);
  });

  // ──────────────────────── no live claim over a seeded figure ────────────────────────

  it('no LiveDataBadge exists on this surface, and all three live reads use ProvenanceBadge', () => {
    // Every read on this surface has a three-state answer (in flight / live / not live),
    // which is what ProvenanceBadge is for. A bare LiveDataBadge cannot express "the read
    // has not answered yet", so it would have to claim one of the other two, and the
    // honest count is zero.
    expect(openingTags(CODE, 'LiveDataBadge').length).toBe(0);
    // Paired positive, because "zero of a thing" is also what an empty file reports.
    // THREE: the Bedrock catalog read, the pooled posture read, and the per-tile framework
    // summary read added 2026-11-12 (one tag, four badges at runtime).
    const provenance = openingTags(RENDER, 'ProvenanceBadge');
    expect(provenance.length).toBe(3);
    for (const tag of provenance) {
      // `live={true}` is the defect the convention exists to prevent. `live={false}` is
      // the mirror of it - a badge that can never report a measurement it did make.
      expect(tag, `a hardcoded live arm: ${tag}`).not.toContain('live={true}');
      expect(tag, `a hardcoded not-live arm: ${tag}`).not.toContain('live={false}');
      // In flight is not "answered with nothing".
      expect(tag, `no loading arm: ${tag}`).toContain('loading={');
    }

    /**
     * EVERY LIVE EXPRESSION IS PINNED EXACTLY, AND THE DERIVED ONE IS TRACED TO ITS SOURCE.
     *
     * This used to be `toMatch(/live=\{\w+(\?)?\.live === true\}/)` over every tag, which
     * says "the flag is read off a payload" and was right while every badge read a payload
     * directly. The tile badge does not: its flag is computed in `frameworkFigure`, so that
     * regex would have had to be LOOSENED to accept it - and loosening the one assertion
     * that stops a hardcoded live arm, in the same change that adds a live arm, is exactly
     * the move CLAUDE.md records as how these gates die.
     *
     * So it is pinned the other way instead, and ends up stronger: the exact set of live
     * expressions is asserted (a new badge is a diff here, not silence), AND the derived
     * one is followed into the derive, where the flag must be born from the payload's own
     * `live` - counted, so a second origin cannot be added beside it.
     */
    const liveExprs = provenance.map(t => (t.match(/live=\{([^}]+)\}/) ?? [, 'ABSENT'])[1]);
    expect([...liveExprs].sort()).toEqual([
      'catalog?.live === true',
      'figure.live',
      'postureData?.live === true',
    ]);
    // The tile's flag has exactly ONE origin and it is the payload's own field.
    expect((CODE.match(/const live = s\.live === true;/g) ?? []).length).toBe(1);
    expect((CODE.match(/s\.live === true/g) ?? []).length).toBe(1);
    // ...and it is the figure's `live`, not some other local, that reaches the badge.
    expect(CODE).toContain('live: true,');
    expect(CODE).toContain('live={figure.live}');
  });

  it('the catalog badge covers the catalog count and not the seeded rows beside it', () => {
    // The old `<LiveDataBadge source="Bedrock" detail={...unifiedModels...} />` sat in the
    // same header as `assessments.map`, so its green pill covered five seeded rows.
    const selector = slice(RENDER, '>Select Model<', '{assessments.map(');
    expect(selector).toContain('<MockDataBadge integration={SEEDED_BLOCKS.modelSelector} />');
    expect(selector).toContain('source="Bedrock ListFoundationModels"');
    // The live number and the seeded count are in SEPARATE strings. One sentence spanning
    // both is how a live denominator lends its badge to a seeded numerator.
    // `total` is DISTINCT models reachable from the governed region set (verified against
    // `FoundationModelCatalog` in `backend/src/models/govern_models.py:68`), so the string
    // must not claim "in this account", which would overstate the read.
    expect(selector).toContain(
      '`${catalog.total} distinct models reachable in the governed Bedrock catalog`',
    );
    expect(selector, 'overstates the catalog read').not.toContain("in this account's Bedrock");
    expect(selector).toContain('`None of the ${assessments.length} rows below is joined to that catalog`');
    // And the merge that used to manufacture the live look is gone.
    expect(CODE, 'unifiedModels merged live ids onto seeded rows').not.toContain('unifiedModels');
    expect(CODE, 'showingLiveData badged seeded rows').not.toContain('showingLiveData');
  });

  // ───────────────────────────── the SR 26-2 carve-out ─────────────────────────────

  it('the SR 26-2 scope facts are IMPORTED from sr26Provenance, never restated here', () => {
    const importBlock = slice(CODE, 'from \'../../api/client\';', 'from \'./sr26Provenance\';');
    for (const binding of [
      'SR26_AI_SCOPE_IS_INFERENCE',
      'SR26_ATTACHMENT_URL',
      'SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED',
    ]) {
      expect(importBlock, `${binding} must be imported`).toContain(binding);
      expect(PROVENANCE, `${binding} must still be exported`).toContain(`export const ${binding}`);
    }
    // The whole construct, not a fragment: the tile carries the imported names, and the
    // qualifier and footnote are not swapped for each other.
    expect(TILES_SRC).toContain('qualifier: SR26_AI_SCOPE_IS_INFERENCE');
    expect(TILES_SRC).toContain('footnote: SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED');
    expect(TILES_SRC).toContain('url: SR26_ATTACHMENT_URL');

    /**
     * NO LITERAL RESTATEMENT IN CODE.
     *
     * Each phrase is asserted ABSENT here and PRESENT in the provenance module, in the
     * same `it()`. The pairing is the point: a bare `not.toContain` over a phrase that
     * lives nowhere is free to pass, and this file's own CLAUDE.md records a gate that
     * passed for precisely that reason. Checking the destination proves the fact is real
     * and that this file is deferring to it rather than ignoring it.
     *
     * `codeOnly` is correct for this direction and only this direction: the component's
     * docblock legitimately explains the carve-out, and stripping comments is what lets
     * the explanation coexist with the ban on a code literal.
     */
    // Compared CASE-INSENSITIVELY, because "Footnote 3" at the head of a sentence and
    // "footnote 3" mid-sentence are the same restatement, and a case-sensitive gate is
    // satisfied by capitalising the copy.
    const codeLower = CODE.toLowerCase();
    const provenanceLower = PROVENANCE.toLowerCase();
    for (const phrase of [
      'not within the scope of this guidance',
      'footnote 3',
      'generative and agentic ai',
      'generative ai and agentic ai',
    ]) {
      expect(codeLower, `${phrase} must be imported, not retyped`).not.toContain(phrase);
      expect(provenanceLower, `${phrase} is not actually in sr26Provenance`).toContain(phrase);
    }
  });

  it('the imported qualifier REACHES the screen, with the footnote on hover', () => {
    // Importing a fact and not rendering it is the same disclosure failure with a tidier
    // diff. Gated at both ends: the scope card is driven off the tiles, and it renders the
    // imported string rather than a label about it.
    expect(RENDER).toContain('{FRAMEWORK_TILES.flatMap(');
    expect(RENDER).toContain('{scope.qualifier}');
    expect(RENDER).toContain('title={scope.footnote}');
    expect(RENDER).toContain('href={scope.url}');
    // The tile itself carries the footnote too, because the tile is what a reader lands on.
    expect(RENDER).toContain('title={kpi.scope ? kpi.scope.footnote : undefined}');
  });

  it('exactly one tile declares a scope caveat, and the other three decline it explicitly', () => {
    // NOT generalised. OSFI E-23's AI/ML scope is the regulator's own, so a blanket copy
    // of SR 26-2's exclusion would invent a second wrong claim for the sake of symmetry.
    const labels = [...TILES_SRC.matchAll(/^ {4}label: '([^']+)',$/gm)].map(m => m[1]);
    expect(labels).toEqual(['SR 26-2', 'OSFI E-23', 'NIST AI RMF', 'EU AI Act']);
    const withScope = TILES_SRC.match(/^ {4}scope: \{$/gm) ?? [];
    const withoutScope = TILES_SRC.match(/^ {4}scope: null,$/gm) ?? [];
    expect(withScope.length).toBe(1);
    expect(withoutScope.length).toBe(3);
    // Every tile decides, so a fifth one cannot arrive silently undecided. `tsc` enforces
    // the same thing through the required field; this pins that the field stayed required.
    expect(withScope.length + withoutScope.length).toBe(labels.length);
    expect(CODE).toContain('scope: { qualifier: string; footnote: string; url: string } | null;');
    // And the one that declines it is the OSFI tile, i.e. the caveat did not migrate.
    const osfi = slice(TILES_SRC, "label: 'OSFI E-23'", "label: 'NIST AI RMF'");
    expect(osfi).toContain('scope: null');
    expect(osfi).not.toContain('SR26_');
  });

  // ──────────────── the live cross-reference, and what it must not claim ────────────────

  it('the pooled read names the gap instead of attributing it to the tiles', () => {
    expect(CODE).toContain('const POSTURE_IS_NOT_PER_MODEL =');
    expect(RENDER).toContain('{POSTURE_IS_NOT_PER_MODEL}');
    const sentence = slice(CODE, 'const POSTURE_IS_NOT_PER_MODEL =', ';');
    /**
     * CORRECTED 2026-11-12, and this is the rule-4 case in miniature: the gate was PINNING
     * the clause that went false.
     *
     * It asserted `toContain('controls across every framework in the catalog, not models')`
     * and `toContain('cannot say')` against a string ending "...which is what the four
     * tiles above count". That last clause was true only while the tiles counted models
     * from `mockData`. Once they became per-framework control reads it became a false
     * statement ABOUT THIS SURFACE, rendered to users, defended by a green test.
     *
     * Three clauses are pinned now, each a fact about a read rather than about another
     * card: what this one pools, what a tile covers, and that NEITHER answers the
     * per-model question — which is named as unmeasured instead of being attributed.
     */
    /**
     * ASSERTED OVER THE RECONSTRUCTED SENTENCE, NOT THE SOURCE SLICE, and both reasons
     * were found by this gate failing rather than by inspection:
     *
     *  - the slice ends at the first `;` after the declaration, so a semicolon INSIDE the
     *    string truncates it. The first draft of the correction had one, and three of its
     *    four clauses were going unchecked.
     *  - the string is a `+` concatenation across three lines, so any phrase spanning a
     *    join ("...how many models " + "are attested...") is absent from the raw text while
     *    being present on screen. A `toContain` over the source therefore tests the line
     *    WRAPPING as much as the words.
     *
     * Joining the quoted segments gives the string a reader actually sees, which is the
     * thing this gate is about.
     */
    const rendered = [...sentence.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map(m => m[1]).join('');
    expect(rendered.length, 'reconstructed no sentence from the declaration').toBeGreaterThan(150);
    expect(rendered).toContain('pools all fifteen frameworks in the catalog');
    expect(rendered).toContain('Each tile above is one framework');
    expect(rendered).toContain('Neither counts models');
    expect(rendered).toContain('how many models are attested is not measured anywhere');
    // The superseded clause must not survive anywhere in the rendered string.
    expect(rendered, 'the false clause came back').not.toContain('which is what the four tiles above count');
    // The card heading says the same thing where a reader scanning headings will see it.
    expect(RENDER).toContain('Measured compliance position, at control level');
    // The cross-reference is gated at BOTH ENDS: this card names where the tiles sit in
    // relation to it, AND the tiles are asserted to publish the per-framework figure (see
    // 'every count on this surface renders with its denominator'). A cross-reference
    // checked at one end is how two of this repo's rotted.
    expect(RENDER).toContain('four of the fifteen contributors to this number');
  });

  it('no tile reads the pooled posture payload or any seeded identifier', () => {
    /**
     * TWO SUBSTITUTIONS GUARDED, and the second one replaced the first on 2026-11-12.
     *
     * The original: swapping the fabricated per-model count for the POOLED control-level
     * one from `/posture`. That trades a wrong number for a number answering a different
     * question, which is a new wrong number and not a fix. Still forbidden - a tile
     * labelled with one instrument must never publish a figure covering fifteen.
     *
     * The new one: the tiles must no longer read `mockData` at all. The assertions here
     * used to be `toContain('MODEL_DETAILS')` and
     * `toContain('d.attestation.sr26_2.attested')` - the seeded reads, pinned as PRESENT,
     * because at the time they were the honest thing for a badged seeded tile to do. Their
     * absence is the fix now, so they are asserted absent, and the positive that keeps
     * this from passing vacuously is the framework id each tile reads instead.
     */
    expect(TILES_SRC, 'a tile value came from the pooled posture read').not.toContain('postureData');
    expect(TILES_SRC, 'a tile went back to reading seeded models').not.toContain('MODEL_DETAILS');
    // The SEEDED FIELD ACCESS, not the word: the tiles' `integration` strings legitimately
    // talk about the attestation store, which is the source they read. `d.attestation
    // .sr26_2.attested` is the thing that must not come back.
    expect(TILES_SRC, 'a tile went back to the seeded attestation flags').not.toContain('.attestation');
    // Paired positives on the same slice, so a deleted or emptied tile array cannot pass.
    const ids = [...TILES_SRC.matchAll(/^ {4}frameworkId: '([^']+)',$/gm)].map(m => m[1]);
    expect(ids).toEqual(['sr26-2', 'osfi-e23', 'nist-ai-rmf', 'eu-ai-act']);
  });

  it('each tile is mapped to a framework the REAL catalog contains, under its own name', () => {
    /**
     * ══════════════════════════════════════════════════════════════════════════════════
     * THE ASSERTION THIS WHOLE CHANGE TURNS ON, AND ITS POPULATION IS INDEPENDENT
     * ══════════════════════════════════════════════════════════════════════════════════
     *
     * Fetching was never the hard part. The tile -> `framework_id` mapping is a design
     * decision, and getting it wrong publishes a confident, genuinely MEASURED number
     * against the wrong instrument - strictly worse than the seeded value it replaced,
     * because nothing on the surface would look unhealthy.
     *
     * So the mapping is not declared here and compared to a list declared next to it.
     * `COMPLIANCE_CENTER_FRAMEWORKS` is imported and the ids are parsed out of the
     * component's own source: two independent populations. And the check is not mere
     * membership but IDENTITY - the resolved entry's `shortName` must equal the tile's
     * label - because a one-character typo in an id can still resolve, to a real
     * framework, and membership alone would pass it.
     *
     * The catalog is the right authority rather than a convenience: the backend's
     * `FRAMEWORK_META` is GENERATED from this exact array
     * (`backend/src/core/compliance_catalog.py`), so an id present here is an id the
     * summary route accepts, and the 404 arm is unreachable by construction instead of by
     * hope. Verified beyond that by driving the running backend on 2026-11-12: all four
     * ids returned HTTP 200 with `live: true`.
     */
    const ids = [...TILES_SRC.matchAll(/^ {4}frameworkId: '([^']+)',$/gm)].map(m => m[1]);
    const labels = [...TILES_SRC.matchAll(/^ {4}label: '([^']+)',$/gm)].map(m => m[1]);
    // Non-vacuity on both parses before anything is concluded from them.
    expect(ids.length, 'parsed no framework ids out of the tile array').toBe(4);
    expect(labels.length, 'parsed no labels out of the tile array').toBe(4);
    expect(CATALOG.length, 'the real catalog was not loaded').toBeGreaterThan(10);

    for (const [i, id] of ids.entries()) {
      const entry = CATALOG.find(f => f.id === id);
      expect(entry, `tile "${labels[i]}" names framework id "${id}", absent from the catalog`)
        .toBeDefined();
      // The identity check. `toBe`, not `not.toBe`: an absent `shortName` fails this.
      expect(entry?.shortName, `tile "${labels[i]}" resolves to a differently-named instrument`)
        .toBe(labels[i]);
    }

    // ── AND THE COMPONENT'S OWN RESOLVER, EXERCISED ────────────────────────────────────
    // All four tiles resolve through the real function, so the component agrees with the
    // catalog rather than merely being adjacent to it.
    expect(FRAMEWORK_TILES.length).toBe(4);
    for (const t of FRAMEWORK_TILES) {
      expect(catalogFrameworkFor(t)?.id, `tile "${t.label}" does not resolve`).toBe(t.frameworkId);
    }
    // ...and BOTH refusal conditions actually refuse. Without these two the resolver could
    // be `() => entry` and every assertion above would still pass.
    const unknownId = { ...FRAMEWORK_TILES[0], frameworkId: 'sr26-2-typo' };
    expect(catalogFrameworkFor(unknownId), 'an id absent from the catalog resolved').toBeNull();
    // The sharp one: a REAL id under the WRONG label. This is the failure that would
    // publish a true measurement of the wrong instrument, and membership alone passes it.
    const wrongInstrument = { ...FRAMEWORK_TILES[0], frameworkId: 'osfi-e23' };
    expect(catalogFrameworkFor(wrongInstrument), 'SR 26-2 resolved to OSFI E-23').toBeNull();

    // The unmapped arm must be reached from BOTH places that would otherwise fabricate:
    // the fetch (which must not fire) and the figure (which must not claim). TWO call
    // sites, counted rather than `toContain`ed, because one `toContain` is satisfied by
    // either of them and losing the fetch guard alone would 404 every unmapped tile and
    // present a design gap as a failed read.
    expect((CODE.match(/catalogFrameworkFor\(/g) ?? []).length).toBe(2);
    expect(CODE).toContain('const mapped = catalogFrameworkFor(tile) !== null;');
    expect(CODE).toContain('t => catalogFrameworkFor(t) !== null && frameworkReads[t.frameworkId] === undefined,');
    // ...and an unmapped tile says so instead of showing a figure or an error.
    const unmapped = frameworkFigure(unknownId, undefined);
    expect(unmapped.assessed).toBeNull();
    expect(unmapped.sub).toContain('no catalog framework is mapped');
  });

  it('the four arms that are NOT measured never publish a number, including a live zero', () => {
    /**
     * EXERCISED, NOT GREPPED. Every source assertion in this repo's history has eventually
     * been satisfied by the comment describing the line; a call that must come back
     * `assessed: null` cannot be.
     *
     * The five arms, and the two pairs that must not collapse into each other:
     *   - a MEASURED ZERO (`live: true, assessed_count: 0`) must publish `0`. That is the
     *     true answer for osfi-e23 and eu-ai-act, driven 2026-11-12.
     *   - a NON-LIVE payload carrying the same zeroes must publish NOTHING. The route
     *     documents those counts as "NOT ASSESSED, not zero"
     *     (`govern_compliance.py:288`), so this is the arm where `?? 0` would invent a
     *     measurement out of an outage.
     */
    const tile = FRAMEWORK_TILES[0];
    expect(tile.frameworkId, 'the tile registry did not load').toBe('sr26-2');

    // `= {}` so the no-override call is legal. It was a required parameter and `summary()`
    // still RAN (spreading `undefined` is a no-op), so vitest reported 20/20 green over a
    // type error only `tsc` could see - the reminder that these are two separate gates.
    const summary = (over: Partial<FrameworkSummaryLike> = {}): FrameworkSummaryLike => ({
      framework_id: 'sr26-2', framework_name: 'SR 26-2', total_controls: 36,
      pass_count: 0, in_progress_count: 0, fail_count: 0, not_started_count: 36,
      coverage_pct: 0, assessed_count: 0, assessed_pct: 0, live: true, ...over,
    });
    const figure = (read: Parameters<typeof frameworkFigure>[1]) => frameworkFigure(tile, read);

    // 1. Unread. Nothing has been requested, so there is nothing to report.
    expect(figure(undefined).assessed).toBeNull();
    expect(figure(undefined).live).toBe(false);
    // 2. In flight. A pending read is not evidence of anything.
    expect(figure({ state: 'loading' }).assessed).toBeNull();
    expect(figure({ state: 'loading' }).loading).toBe(true);
    expect(figure({ state: 'loading' }).live).toBe(false);
    // 3. Failed. UNKNOWN, and the sentence says so rather than showing a figure.
    expect(figure({ state: 'failed' }).assessed).toBeNull();
    expect(figure({ state: 'failed' }).live).toBe(false);
    expect(figure({ state: 'failed' }).sub).toContain('unknown');
    // 4. Answered, NOT live - carrying zeroes that mean nothing.
    const notLive = figure({ state: 'answered', summary: summary({ live: false }) });
    expect(notLive.assessed, 'a non-live zero reached the screen as a measurement').toBeNull();
    expect(notLive.live).toBe(false);
    expect(notLive.sub).toContain('NOT ASSESSED');
    // 5. Answered live, but the field is absent (a backend predating `assessed_count`).
    const noField = figure({
      state: 'answered',
      summary: summary({ assessed_count: undefined }),
    });
    expect(noField.assessed, 'an absent field was read as zero').toBeNull();
    expect(noField.live).toBe(false);

    // ── AND THE ONE ARM THAT DOES PUBLISH ──────────────────────────────────────────────
    // A MEASURED ZERO. `toBe(0)`, not `toBeFalsy()`: `null` is falsy too, and the whole
    // point is that these two are different answers.
    const measuredZero = figure({ state: 'answered', summary: summary() });
    expect(measuredZero.assessed).toBe(0);
    expect(measuredZero.live).toBe(true);
    expect(measuredZero.method).toContain('measured zero, not an unread one');
    // A measured non-zero, with its denominator and its verdict split.
    const measured = figure({
      state: 'answered',
      summary: summary({ assessed_count: 2, pass_count: 1, in_progress_count: 1 }),
    });
    expect(measured.assessed).toBe(2);
    expect(measured.live).toBe(true);
    expect(measured.sub).toContain('of 36');
    expect(measured.method).toContain('1 pass, 1 in progress, 0 fail');
    // The split must NOT be published when there is nothing to split, or an all-zero
    // breakdown reads as a set of measured verdicts.
    expect(measuredZero.method).not.toContain('0 pass, 0 in progress, 0 fail');
    // `coverage_pct` is never rendered: the route emits 0.0 both for "all assessed
    // controls failed" and for "nothing assessed", which is an `or 0` on its side of
    // the wire.
    expect(CODE, 'coverage_pct cannot be published, it is ambiguous at 0').not.toContain('coverage_pct');
    /**
     * ORPHANED ROWS: surfaced when present, silent when not — and the silent case is
     * tested AT ZERO, which is the whole correction here.
     *
     * CAUGHT BY MUTATION, not inspection. This assertion was
     * `expect(measured.method).not.toContain('further stored attestation')`, and `measured`
     * never set `orphaned_attestation_count`, so the fixture carried `undefined`. Deleting
     * the `=== 0` arm of the guard left the gate GREEN (survivor M8 of 10), because the
     * mutated code still returned '' on the `undefined` branch the fixture exercised. It is
     * the exact shape CLAUDE.md names: a fixture that does not cross the branch the code
     * branches on.
     *
     * All three states are driven now: a real count, an explicit measured 0, and the field
     * absent. A reader must never be told "0 further attestations are hidden from you".
     */
    const withOrphans = figure({
      state: 'answered',
      summary: summary({ assessed_count: 3, orphaned_attestation_count: 3 }),
    });
    expect(withOrphans.method).toContain('3 further stored attestation');
    expect(withOrphans.method).toContain('EXCLUDED from this count');
    // ZERO orphans, stated explicitly: this is the boundary the mutation crossed.
    const zeroOrphans = figure({
      state: 'answered',
      summary: summary({ assessed_count: 2, orphaned_attestation_count: 0 }),
    });
    expect(zeroOrphans.method, 'reported zero hidden rows as a finding').not.toContain(
      'further stored attestation',
    );
    // ...and the field absent entirely, which must also stay silent rather than render
    // "undefined further stored attestations".
    expect(measured.method).not.toContain('further stored attestation');
    expect(measured.method).not.toContain('undefined');
    // The orphan count is never folded into the published figure: it is excluded by the
    // backend and the tile's number is unchanged by its presence.
    expect(withOrphans.assessed).toBe(3);
    expect(zeroOrphans.assessed).toBe(2);
  });

  it('the posture read is lazy, and a failed read renders a sentence rather than a zero', () => {
    expect(CODE).toContain('complianceApi.getPosture()');
    // Not on mount: this component mounts on a tab that does not render the card, and the
    // read is a DynamoDB scan joined against the 826-row control catalog.
    expect(CODE).toContain("if (activeTab !== 'attestation'");
    // A failed read is UNKNOWN, never 0. The error arm renders prose and no number.
    expect(RENDER).toContain('{postureError}');
    const errorSentence = slice(CODE, 'setPostureError(', ');');
    expect(errorSentence).toContain('did not answer');
    expect(errorSentence).toContain('unknown');
    // The triple is read off the payload itself, structurally, because the shared client
    // type omits it. Pinned so a later edit cannot quietly hardcode the live arm.
    expect(CODE).toContain('type PostureWire = CompliancePosture & {');
    expect(CODE).toContain('detail={postureData?.note ?? undefined}');
  });

  // ──────────────────────── null is never zero, counts carry denominators ────────────────────────

  it('no measured quantity is coerced through ?? 0 or || 0', () => {
    expect(CODE, 'a null measurement coerced to zero').not.toContain('?? 0');
    expect(CODE, 'a null measurement coerced to zero').not.toContain('|| 0');
    // Paired positives on the places the null actually has to be handled. Without these,
    // deleting the derive entirely would satisfy the two negatives above.
    //
    // RE-POINTED 2026-11-12. The first of these used to be the `avgFrameworkCompliance`
    // derive's `pct: ... : null` line, which was the null guard while the tiles computed a
    // seeded mean. That derive is gone - the tiles read a measured count now - so pinning
    // its text would have been pinning a deleted function. The equivalent guards on the
    // live path are pinned instead.
    expect(RENDER).toContain("{figure.assessed === null ? 'Not measured' : figure.assessed}");
    expect(RENDER).toContain("{tile.value === undefined ? 'Not measured' : tile.value}");
    // The measured arm requires BOTH the payload's liveness and the field's presence.
    // Either one alone is a way to publish a number nobody measured.
    expect(CODE).toContain('if (live && count !== undefined) {');
    // And the behaviour, not only the text: the two collapses this guards are exercised in
    // 'the four arms that are NOT measured never publish a number'.
  });

  it('every count on this surface renders with its denominator', () => {
    /**
     * The four regulatory tiles, EXERCISED over the real registry.
     *
     * This used to parse a static `sub:` template out of each tile and assert it contained
     * `of ${`. The denominator is on the wire now (`total_controls` differs per framework:
     * 36 / 26 / 62 / 65, driven 2026-11-12), so there is no static string left to parse —
     * and a regex that matches nothing passes silently, which is how this would have died.
     *
     * So every tile's MEASURED arm is driven instead, and each must carry its own
     * denominator. A fifth tile is covered automatically, because the registry is the
     * population rather than a list of four.
     */
    expect(FRAMEWORK_TILES.length, 'the tile registry did not load').toBe(4);
    for (const t of FRAMEWORK_TILES) {
      const fig = frameworkFigure(t, {
        state: 'answered',
        summary: {
          framework_id: t.frameworkId, framework_name: t.label, total_controls: 41,
          pass_count: 1, in_progress_count: 0, fail_count: 0, not_started_count: 40,
          coverage_pct: 100, assessed_count: 1, assessed_pct: 2.4, live: true,
        },
      });
      expect(fig.assessed, `tile "${t.label}" published no measurement`).toBe(1);
      expect(fig.sub, `tile "${t.label}" renders a count with no denominator`).toContain('of 41');
      // The unit is named, so a control count cannot be read as a model count. That
      // misreading is the one this whole change had to avoid.
      expect(fig.sub, `tile "${t.label}" does not say what it counted`).toContain('controls');
      expect(fig.method).toContain('This counts CONTROLS, not models.');
    }
    // The fleet risk counts: mitigated, critical-or-high, and each severity tile.
    const overTotalRisks = RENDER.match(/of \$\{stats\.totalRisks\}/g) ?? [];
    expect(overTotalRisks.length).toBe(3);
    expect(RENDER).toContain('`${stats.totalRisks} risks across ${assessments.length} models`');
    // The model card sections, which used to render a bare "100% Complete" over five
    // sections all driven by ONE seeded boolean.
    expect(RENDER).toContain('`${completeSections} of ${sections.length} sections`');
    expect(RENDER, 'the bare percentage came back').not.toContain('{completePct}% Complete');
    // And the posture tiles, whose denominator is itself nullable on the wire.
    expect(RENDER).toContain('`of ${postureData.total_controls} in the control catalog`');
    const nullDenominator = RENDER.match(/'denominator not measured'/g) ?? [];
    expect(nullDenominator.length).toBe(3);
  });

  // ──────────────────────────── house rules this file must keep ────────────────────────────

  it('renders no paragraph tag, which is this file\'s ceiling in the prose gate', () => {
    // `test_model_prose_density.test.ts` owns the ceiling and sets it to 0 for this file.
    // Echoed here so an honesty edit cannot quietly spend the allowance: a caption in this
    // module's house style is a div or a span.
    expect((CODE.match(/<p[\s>]/g) ?? []).length).toBe(0);
  });

  it('uses the Icon component and no emoji, and no em dash reaches a rendered string', () => {
    expect(RENDER).toContain('<Icon name="exclamation-triangle"');
    // Em dashes already in the file's pre-existing headings are measured rather than
    // forbidden retroactively - this pins that the honesty work added none. Three: the
    // Risk Matrix heading, the Risk Register heading and the mitigation placeholder arrow.
    const emDashes = RENDER.match(/—/g) ?? [];
    expect(emDashes.length).toBeLessThanOrEqual(2);
    expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(RENDER), 'an emoji reached the UI').toBe(
      false,
    );
  });
});
