/**
 * HALLUCINATION DETECTION: THE SEEDED TABS MUST SAY THEY ARE SEEDED.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE TWO DEFECTS, both measured by grepping the component on 2026-11-09
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * 1. THE INCIDENTS TAB RENDERED SEEDED DATA WITH ZERO BADGES. `MOCK_INCIDENTS` is four
 *    hand-authored rows — a Basel IV LTV answer, an SR 26-2 answer, a GDPR penalty, a PHI
 *    guardrail answer — carrying authored grounding scores, authored claim verdicts and, in
 *    one case, authored CITATIONS. Counted inside the `activeTab === 'incidents'` block:
 *    **0 badges**, in the table and in the expanded per-claim detail alike. The Overview's
 *    non-live arm already rendered an "Illustrative Examples" banner over the SAME four
 *    rows, so the identical data read as demo on one tab and as measured on the next.
 *
 *    This is the exact shape of the AGENTSEC05 finding recorded in CLAUDE.md — fabricated
 *    evidence rendered as evidence — and the claim detail is its sharpest form: `hal-002`'s
 *    own source comment records that two of its claims once carried `verified: true` against
 *    `sr-26-2-section-4.pdf` and `sr-26-2-appendix-b.pdf`, neither of which exists.
 *
 * 2. THE CONFIGURATION TAB'S CONTROLS WRITE NOTHING AND SAID NOTHING ABOUT IT. Four
 *    `type="range"` sliders wired to `setThresholds` and four toggles wired to
 *    `toggleStrategy` — eight controls, all `useState` setters, no `apiClient` call in the
 *    block, **0 badges**. A reader moves the grounding slider from 75% to 90% and leaves
 *    believing a live threshold changed. Nothing is being built here: there is no backend
 *    endpoint for a hallucination policy, so the available fix is the true statement.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THREE MORE DEFECTS, all on the OVERVIEW tab, added 2026-11-09 — and the heading above is
 * SUPERSEDED: "THE TWO DEFECTS" was never the file's defect count, only this gate's first
 * instalment
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Each was reported by the agent that fixed the Incidents and Configuration tabs and then
 * RE-VERIFIED against the component before being fixed, because a report is second-hand.
 * All three reports were accurate. All three were an absent badge, not a wrong number.
 *
 * 3. "RECENT BLOCKED & FLAGGED RESPONSES" RENDERED THREE AUTHORED INCIDENTS UNDER THE LIVE
 *    TILES. The card sits OUTSIDE the `guardrailsData?.live ? … : …` ternary, so it renders
 *    on BOTH arms: when the guardrail read succeeds, four measured tiles are followed
 *    immediately by three seeded cards carrying a full user query, a full blocked response,
 *    per-claim chips and two authored scores. **Zero badges in the card.** The only
 *    disclaimer was the word "(Illustrative)" inside a JSX comment, which renders to nothing.
 *    The sharpest of the three, and the reason the notice states TWO facts rather than one:
 *    that the rows are authored, AND that they render regardless of the live arm. A badge
 *    cannot carry the second claim, so the gate asserts the sentence too.
 *
 * 4. "MITIGATION OUTCOMES" DERIVED EVERY PIE SLICE FROM `MOCK_INCIDENTS`. Two of the four
 *    values come via `stats`, which reduces the same array; the other two filter it directly.
 *    It shared a row with the trend chart, which carries a badge on both arms — and an
 *    unbadged card beside a badged one reads as the measured one.
 *
 * 5. "DETECTION METHODS" RENDERED SIX AUTHORED ACCURACY FIGURES AS DATA, PLUS SIX TOGGLES
 *    THAT PERSIST NOTHING. 99/94/75/48/76/47% and 180/120/2100/350/4500/15ms are literals in
 *    the component; only the first has a published AWS source and none was measured here. The
 *    toggle calls `setMethods` and nothing else — the same `useState`-only defect as the
 *    Configuration tab, on a card that looked like benchmark output. Two defects in one card,
 *    so the disclosure makes two statements and this gate asserts both.
 *
 * THE SLICING GOT FINER FOR A MEASURED REASON. The Overview now holds FOUR `MockDataBadge`
 * tags, so the per-TAB slice that caught defects 1 and 2 is green against any one unfixed
 * Overview card — the same trap one level down from the whole-file assertion that would have
 * been green against the unfixed file. The Overview is therefore re-sliced per CARD on four
 * in-order anchors, with an exact length identity (`Σ cards === overviewBlock.length -
 * iRecentCard`) that only holds when the anchors are found and ordered, and a per-card
 * cardinality pin so a badge moved between cards fails rather than passing.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * HOW THIS GATE IS BUILT, against the five traps CLAUDE.md names
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * · **`codeOnly`, not raw source.** A positive source assertion over raw text is satisfied
 *   by the comment that describes the line — measured three times in this repo in one day,
 *   including a `toContain('apply: true')` that passed over a call mutated to
 *   `apply: false` because the docblock quoted it. The component's new comments describe
 *   these badges at length, so over raw source every assertion below would be unfailable.
 *
 * · **Whole constructs, not fragments.** Each badge is asserted as its complete
 *   `<MockDataBadge integration="..." />` tag. `toContain('MockDataBadge')` would be
 *   satisfied by the import line on line 53.
 *
 * · **The matches are COUNTED, because the guard must exist in three places.** Two badges in
 *   the incidents block and one in the config block; a `toContain` for either incidents
 *   badge is satisfied by the other, so `openingTags(...).toHaveLength(n)` pins the
 *   cardinality per block. Deleting one badge and duplicating the other then still fails.
 *
 * · **Per-block slices, not whole-file searches.** The file already carried one
 *   `MockDataBadge` before this change — the Overview's 24-hour trend chart — so a
 *   whole-file assertion would have been GREEN against the unfixed file. The slices are
 *   anchored on the three `activeTab === '...'` guards, their order is asserted, and each
 *   slice's length is bounded so an `indexOf` returning `-1` cannot silently widen a slice
 *   to the whole file (the window-from-the-first-match trap that
 *   `test_model_prose_density` records failing on).
 *
 * · **Every negative is paired with a positive on the same value.** `not.toBe`,
 *   `not.toBeNull` and `not.toEqual` all PASS against `undefined` in vitest 4.1.2, and a
 *   deleted field reads as `undefined`. Nothing here is graded by a bare negative.
 *
 * KNOWN LIMIT, disclosed rather than hidden: `codeOnly` deliberately leaves TRAILING `//`
 * comments alone (it cannot tell one from the `//` in a URL without lexing strings), so a
 * badge tag written inside a trailing comment would satisfy these assertions. That is the
 * helper's documented miss and is narrow enough to accept; the cardinality pins make it
 * harder still, since the commented copy would have to replace a real one exactly.
 *
 * MUTATION RESULT, run by hand before this file was committed: deleting the Configuration
 * tab's `<MockDataBadge ... />` line took this file to 3 failures (the exact-tag assertion,
 * the cardinality pin, and the cross-block count), and deleting the incidents table badge
 * took it to 3 (exact tag, cardinality 2 -> 1, cross-block count). Both restored.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const FILE = join(__dirname, '..', 'components', 'govern', 'HallucinationDetection.tsx');

/** Comment-stripped source. See the docblock: raw source makes all of this unfailable. */
const src = codeOnly(readFileSync(FILE, 'utf8'));

/** JSX text wraps across source lines, so rendered sentences are matched whitespace-flat. */
const squash = (s: string) => s.replace(/\s+/g, ' ');

/**
 * The three tab panels, sliced on the guards that actually switch them.
 *
 * Not a whole-file search: the Overview already carried a `MockDataBadge` for its 24-hour
 * trend chart, so every assertion in this file would have passed against the UNFIXED
 * component if the badges were merely counted file-wide.
 */
const AT_OVERVIEW = "activeTab === 'overview' &&";
const AT_INCIDENTS = "activeTab === 'incidents' &&";
const AT_CONFIG = "activeTab === 'config' &&";

const iOverview = src.indexOf(AT_OVERVIEW);
const iIncidents = src.indexOf(AT_INCIDENTS);
const iConfig = src.indexOf(AT_CONFIG);

const overviewBlock = src.slice(iOverview, iIncidents);
const incidentsBlock = src.slice(iIncidents, iConfig);
const configBlock = src.slice(iConfig);

/**
 * THE OVERVIEW, RE-SLICED PER CARD.
 *
 * The per-tab slice above is no longer fine enough: four `MockDataBadge` tags now live in
 * the Overview, so `expect(overviewBlock).toContain(<any one of them>)` is satisfied by a
 * sibling card's badge and would be GREEN against an unfixed card. These four anchors are
 * each unique in the comment-stripped Overview — `Detection Methods` does not match
 * `DETECTION_METHODS` (case and underscore), and the new rendered notices deliberately say
 * "illustrative examples" in lower case so they cannot match the `Illustrative Examples`
 * heading anchor.
 *
 * THE RECENT CARD ENDS AT THE CHARTS ROW, NOT AT THE TREND HEADING. This was measured, not
 * assumed: ending it at `24-Hour Detection Trend` let the slice run past the card's own
 * closing tag and swallow the trend heading's `{trendLive ? …}` ternary, which turned the
 * "nothing in this card branches on the live read" assertion RED for the wrong reason. The
 * structural boundary is the charts-row wrapper, and the `<div className="` prefix keeps that
 * anchor from matching the methods grid's `lg:grid-cols-3 gap-4`.
 */
/**
 * RE-POINTED 2026-11-20 FROM `guardrailsData?.live ? (` to `guardrailsMeasured ? (`.
 *
 * Not a weakening and not a different question. The Overview used to carry TWO spellings of
 * one rule: this card's correct `guardrailsData?.live ?` and the Live Grounding strip's
 * `guardrailsData ?`, which is a test of ARRIVAL and let five figures render over a degrade
 * response full of zeros. Both now read the single narrowed `guardrailsMeasured`, derived
 * from the exported `guardrailTelemetryArm` predicate, so the two copies cannot drift.
 *
 * `LIVE_TERNARY` is a constant because THREE assertions in this file anchor on it; three
 * literals is how one of them would be left behind pointing at a string that no longer
 * exists, which is what happened here.
 */
const LIVE_TERNARY = 'guardrailsMeasured ? (';
const iLiveTernary = overviewBlock.indexOf(LIVE_TERNARY);
const iIllustrative = overviewBlock.indexOf('Illustrative Examples');
const iRecentCard = overviewBlock.indexOf('Recent Blocked & Flagged Responses');
const iChartsRow = overviewBlock.indexOf('<div className="grid grid-cols-3 gap-4">');
const iTrendCard = overviewBlock.indexOf('24-Hour Detection Trend');
const iPieCard = overviewBlock.indexOf('Mitigation Outcomes');
const iMethodsCard = overviewBlock.indexOf('Detection Methods');

const recentCard = overviewBlock.slice(iRecentCard, iChartsRow);
const trendCard = overviewBlock.slice(iChartsRow, iPieCard);
const pieCard = overviewBlock.slice(iPieCard, iMethodsCard);
const methodsCard = overviewBlock.slice(iMethodsCard);

/**
 * The exact tags. Whole constructs - a fragment is satisfied by the import line.
 *
 * ── THREE OF THESE MOVED TO A CONSTANT ON 2026-11-10, AND THE REASON IS THE POINT ───────
 * `integration=` took a literal string on every badge in this file, and three of those
 * strings described prompt/completion capture, blocked-response capture and grounding
 * verification as integrations nobody had wired. The measured truth is different: Bedrock
 * invocation logging is ON and CONTENT delivery is OFF (`textDataDeliveryEnabled: false`,
 * probed 2026-11-10), so no body is stored anywhere to read. Those panels are behind a
 * privacy decision, not a ticket.
 *
 * The fact therefore lives in `bedrockCaptureProvenance.ts` and the three badges consume it
 * as an EXPRESSION. This gate's assertions were written against quoted literals, so they
 * went red - correctly, and for the right reason: the strings they pinned really did stop
 * existing. What they were defending is unchanged and is still asserted, now in the form
 * the source actually takes.
 *
 * The OTHER four keep their literals, because no shared fact explains them: a write path
 * that does not exist, guardrail intervention counts, per-method accuracy against real
 * traffic, and invocation logging itself. Moving those to constants would group four
 * unrelated gaps under one name.
 */
const INCIDENT_TABLE_BADGE =
  '<MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED} />';
const CLAIM_DETAIL_BADGE =
  '<MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED_SHORT} />';
const CONFIG_BADGE =
  '<MockDataBadge integration="A write path for detection thresholds and mitigation strategies" />';
const RECENT_RESPONSES_BADGE =
  '<MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED} />';
const PIE_BADGE =
  '<MockDataBadge integration="Mitigation outcome counts from Bedrock guardrail intervention logs" />';
const METHODS_BADGE =
  '<MockDataBadge integration="Per-method accuracy and latency measured against real traffic in this account" />';
const TREND_BADGE = '<MockDataBadge integration="Bedrock invocation logging (CloudWatch Logs)" />';

describe('the slices this gate asserts over are real, in order, and bounded', () => {
  /**
   * THE NON-VACUITY CHECK, first, because everything below is a slice.
   *
   * `String.slice` with a `-1` from `indexOf` does not throw — it silently returns a
   * different region, and `src.slice(-1, …)` is the last character. A renamed guard or a
   * reordered JSX tree would therefore turn every assertion below into a search of the
   * wrong text, which is how a gate passes while defending nothing.
   */
  it('finds all three tab guards, in render order', () => {
    expect(iOverview).toBeGreaterThan(0);
    expect(iIncidents).toBeGreaterThan(iOverview);
    expect(iConfig).toBeGreaterThan(iIncidents);
  });

  it('gives each block a plausible size, so no slice is the whole file or empty', () => {
    // Measured 2026-11-09 after the fix: overview ~19.5k chars, incidents ~6.1k, config
    // ~6.4k, file ~48k of code. Bounded loosely on both sides — the point is that a slice
    // can be neither degenerate nor the entire component.
    for (const [name, block] of [
      ['overview', overviewBlock],
      ['incidents', incidentsBlock],
      ['config', configBlock],
    ] as const) {
      expect(block.length, `${name} block`).toBeGreaterThan(2_000);
      expect(block.length, `${name} block`).toBeLessThan(src.length - 2_000);
    }
    // ...and the three together must account for most of the component, or a fourth panel
    // has appeared and this gate is no longer looking at the whole surface.
    const covered = overviewBlock.length + incidentsBlock.length + configBlock.length;
    expect(covered).toBeGreaterThan(src.length * 0.6);
  });

  it('each block really is the panel it claims to be', () => {
    // Anchored on content only that panel renders, so a slice cannot drift onto a sibling.
    expect(overviewBlock).toContain('Illustrative Examples');
    expect(incidentsBlock).toContain('Recent Hallucination Incidents');
    expect(incidentsBlock).toContain('Claim-Level Analysis');
    expect(configBlock).toContain('Detection Thresholds');
    expect(configBlock).toContain('Mitigation Strategies');
  });
});

describe('DEFECT 1 — the Incidents tab discloses that its rows are seeded', () => {
  it('badges the incident table where the rows are, not only in a header far above', () => {
    expect(incidentsBlock).toContain(INCIDENT_TABLE_BADGE);
    // Paired positive on the same region: the badge sits on the table's own heading line,
    // which is the element directly above `MOCK_INCIDENTS.map`. A badge elsewhere in the
    // panel would satisfy the line above but not this.
    const heading = incidentsBlock.indexOf('Recent Hallucination Incidents');
    const rows = incidentsBlock.indexOf('MOCK_INCIDENTS.map');
    expect(heading).toBeGreaterThan(0);
    expect(rows).toBeGreaterThan(heading);
    const aboveTheRows = incidentsBlock.slice(heading, rows);
    expect(aboveTheRows).toContain(INCIDENT_TABLE_BADGE);
  });

  it('states the count and its scope in words a reader sees without hovering', () => {
    const flat = squash(incidentsBlock);
    // The count is INTERPOLATED from the constant, never retyped: a hardcoded "4" goes
    // stale the moment a fifth demo row is added, and a stale count under a seeded banner
    // is the same class of defect one layer down.
    expect(flat).toContain('All {MOCK_INCIDENTS.length} rows below are illustrative examples.');
    expect(flat).toContain('No timestamp, grounding score, claim or verdict on this tab was read from this account.');
  });

  it('badges the per-claim detail SEPARATELY from the table', () => {
    expect(incidentsBlock).toContain(CLAIM_DETAIL_BADGE);
    // The two must be different tags, or one badge is doing duty for both and deleting
    // either leaves the other's assertion green.
    expect(CLAIM_DETAIL_BADGE).not.toBe(INCIDENT_TABLE_BADGE);
    // Paired positive: the claim badge is inside the expanded-detail branch, which only
    // renders once a row is clicked. A badge in the table header does not reach it.
    const detail = incidentsBlock.indexOf('selectedIncident && (');
    expect(detail).toBeGreaterThan(0);
    expect(incidentsBlock.slice(detail)).toContain(CLAIM_DETAIL_BADGE);
    expect(squash(incidentsBlock.slice(detail)))
      .toContain('Each claim verdict below is authored demo content: nothing here was checked against a real source document.');
  });

  it('carries EXACTLY two Demo badges in this panel, so deleting one cannot pass', () => {
    /**
     * THE CARDINALITY PIN. A single `toContain` is satisfied by either copy — the rule
     * CLAUDE.md states as "when a guard must exist in two places, COUNT the matches".
     * `openingTags` is brace-depth aware, so an `integration={cond ? a : b}` would not
     * truncate the tag and produce a false failure.
     */
    const tags = openingTags(incidentsBlock, 'MockDataBadge');
    expect(tags).toHaveLength(2);
    expect(new Set(tags).size).toBe(2);
    // Neither may be a bare `<MockDataBadge />`, which renders "Demo data for illustration"
    // with no statement of what is missing.
    for (const tag of tags) expect(tag).toMatch(/integration=(?:"[^"]{20,}"|\{BEDROCK_CONTENT_NOT_CAPTURED(?:_SHORT)?\})/);
  });

  it('does not claim a Live badge anywhere on this panel', () => {
    // Negative, PAIRED with the positive cardinality assertion above in the same file and
    // with the Overview's own live badges below: the absence asserted here is meaningful
    // only because something proves `LiveDataBadge` is still used where it is earned.
    expect(openingTags(incidentsBlock, 'LiveDataBadge')).toHaveLength(0);
    expect(openingTags(overviewBlock, 'LiveDataBadge').length).toBeGreaterThanOrEqual(2);
  });
});

describe('DEFECT 2 — the Configuration tab says it persists nothing', () => {
  it('badges the panel and leads with the statement, visible without hovering', () => {
    expect(configBlock).toContain(CONFIG_BADGE);
    expect(configBlock).toContain('Nothing on this tab is saved');
    // FIRST, above both control cards. A disclosure a reader reaches after moving a slider
    // is a disclosure that arrives too late.
    const notice = configBlock.indexOf('Nothing on this tab is saved');
    expect(notice).toBeGreaterThan(0);
    expect(notice).toBeLessThan(configBlock.indexOf('Detection Thresholds'));
    expect(notice).toBeLessThan(configBlock.indexOf('Mitigation Strategies'));
    expect(notice).toBeLessThan(configBlock.indexOf('type="range"'));
  });

  it('names the eight controls and what does NOT happen when you move one', () => {
    const flat = squash(configBlock);
    expect(flat).toContain('The four sliders and four strategy toggles below change this browser tab only.');
    expect(flat).toContain('There is no API call behind them');
    expect(flat).toContain('moving one alters no threshold, no guardrail and no mitigation setting in AWS');
    expect(flat).toContain('a reload restores the values shown here');
  });

  it('carries EXACTLY one Demo badge, and no Live badge, on this panel', () => {
    const tags = openingTags(configBlock, 'MockDataBadge');
    expect(tags).toHaveLength(1);
    expect(tags[0]).toBe(CONFIG_BADGE);
    // A Live badge on a panel that reads nothing and writes nothing would be the worst
    // available outcome. Paired with the exact positive above.
    expect(openingTags(configBlock, 'LiveDataBadge')).toHaveLength(0);
  });

  it('the eight controls the notice describes are really there, and really local', () => {
    // THE DISCLOSURE MUST STAY TRUE, which means pinning the thing it describes. If a write
    // path is built, this goes red and the notice must be rewritten rather than left to
    // become a stale denial — the failure mode CLAUDE.md calls "a correction that lands only
    // in a chat reply".
    expect((configBlock.match(/type="range"/g) ?? [])).toHaveLength(1);   // one mapped input
    expect(configBlock).toContain('Object.entries(thresholds).map');       // over four keys
    expect(Object.keys({ groundingScore: 0, faithfulnessScore: 0, citationCoverage: 0, confidenceThreshold: 0 }))
      .toHaveLength(4);
    expect(configBlock).toContain('onChange={e => setThresholds(t => ({ ...t, [key]: parseInt(e.target.value) / 100 }))}');
    expect(configBlock).toContain('onClick={() => toggleStrategy(strategy.id)}');
    expect(configBlock).toContain('strategies.map(strategy =>');
    // ...and the four strategies the toggles iterate.
    expect((src.match(/^\s{4}id: '(?:block|flag-review|add-disclaimer|escalate-human)',$/gm) ?? []))
      .toHaveLength(4);
  });
});

describe('the Overview card slices are real, in order, and exactly partition the tab tail', () => {
  /**
   * THE NON-VACUITY CHECK FOR THE FINER SLICES, for the same reason as the per-tab one:
   * `String.slice` with a `-1` does not throw, it searches different text.
   */
  it('finds the live ternary, both of its arms, and all four cards, in render order', () => {
    expect(iLiveTernary).toBeGreaterThan(0);
    // The non-live arm's banner is INSIDE the ternary and the recent card is AFTER both arms.
    // This ordering is what makes the "renders on both arms" claim below checkable at all.
    expect(iIllustrative).toBeGreaterThan(iLiveTernary);
    expect(iRecentCard).toBeGreaterThan(iIllustrative);
    // The charts row is the recent card's structural end, and the trend heading sits inside
    // it — so this also pins that the trend card has not been moved out of the row.
    expect(iChartsRow).toBeGreaterThan(iRecentCard);
    expect(iTrendCard).toBeGreaterThan(iChartsRow);
    expect(iPieCard).toBeGreaterThan(iTrendCard);
    expect(iMethodsCard).toBeGreaterThan(iPieCard);
  });

  it('partitions the tab tail exactly, which only holds if every anchor was found', () => {
    // Contiguous slices sum to `length - start` by construction — but ONLY when the four
    // indexes are non-decreasing. A missing or reordered anchor makes one slice empty and
    // breaks the identity, so this is a cheap total-coverage pin rather than a tautology.
    const covered = recentCard.length + trendCard.length + pieCard.length + methodsCard.length;
    expect(covered).toBe(overviewBlock.length - iRecentCard);
    for (const [name, card] of [
      ['recent', recentCard],
      ['trend', trendCard],
      ['pie', pieCard],
      ['methods', methodsCard],
    ] as const) {
      expect(card.length, `${name} card`).toBeGreaterThan(600);
      expect(card.length, `${name} card`).toBeLessThan(overviewBlock.length - 600);
    }
  });

  it('each card really is the card it claims to be', () => {
    expect(recentCard).toContain('RECENT_DEMO_INCIDENTS.map');
    expect(trendCard).toContain('<LineChart data={trendData}>');
    expect(pieCard).toContain('data={pieData}');
    expect(methodsCard).toContain('methods.map(method =>');
  });

  it('holds EXACTLY one distinct Demo badge per card, summing to the tab total', () => {
    /**
     * THE PER-CARD CARDINALITY PIN plus the accounting identity. A `toContain` for any one
     * badge is satisfied by a sibling's, and a badge MOVED out of a card into the tab header
     * would keep the tab total at four — so the per-card counts must sum to it.
     */
    const perCard = [
      ['recent', recentCard, RECENT_RESPONSES_BADGE],
      ['trend', trendCard, TREND_BADGE],
      ['pie', pieCard, PIE_BADGE],
      ['methods', methodsCard, METHODS_BADGE],
    ] as const;
    let summed = 0;
    for (const [name, card, badge] of perCard) {
      const tags = openingTags(card, 'MockDataBadge');
      expect(tags, `${name} card`).toHaveLength(1);
      expect(tags[0], `${name} card`).toBe(badge);
      summed += tags.length;
    }
    const tabTags = openingTags(overviewBlock, 'MockDataBadge');
    expect(summed).toBe(tabTags.length);
    expect(tabTags).toHaveLength(4);
    // Four DISTINCT tags: duplicating one and deleting another would hold every count above.
    expect(new Set(tabTags).size).toBe(4);
    for (const tag of tabTags) expect(tag).toMatch(/integration=(?:"[^"]{20,}"|\{BEDROCK_CONTENT_NOT_CAPTURED(?:_SHORT)?\})/);
  });
});

describe('DEFECT 3 — the three seeded response cards say so, and say they always render', () => {
  it('badges the card on its own heading line', () => {
    expect(recentCard).toContain(RECENT_RESPONSES_BADGE);
    // Paired positive on the same region: the badge is between the heading and the rows, not
    // in the tab header far above. A badge anywhere else in the Overview fails this.
    const rows = recentCard.indexOf('RECENT_DEMO_INCIDENTS.map');
    expect(rows).toBeGreaterThan(0);
    expect(recentCard.slice(0, rows)).toContain(RECENT_RESPONSES_BADGE);
    /**
     * ── DISTINCTNESS REPLACED BY A COUNT, 2026-11-10 ───────────────────────────────────
     *
     * This asserted `RECENT_RESPONSES_BADGE !== INCIDENT_TABLE_BADGE`, whose purpose was
     * that neither badge's deletion could hide behind the other's assertion. Good property.
     *
     * The two badges are now byte-identical, because they have the SAME measured cause:
     * Bedrock content delivery is off, so neither the blocked responses nor the incident
     * rows can be read. Inventing two different strings to restore the inequality would be
     * fake differentiation - two names for one fact, which is the drift the shared constant
     * exists to prevent.
     *
     * So the device changes and the property is kept: the file must carry EXACTLY TWO
     * occurrences of the long constant, one in each card. Deleting either drops the count
     * to one and this fails - which is what distinctness was buying.
     */
    expect(RECENT_RESPONSES_BADGE).toBe(INCIDENT_TABLE_BADGE);
    expect((src.match(/integration=\{BEDROCK_CONTENT_NOT_CAPTURED\}/g) ?? [])).toHaveLength(2);
    // ...and one of the two really is in THIS card's heading region, which is the half the
    // whole-file count cannot see.
    expect(recentCard.slice(0, rows)).toContain(RECENT_RESPONSES_BADGE);
    // The cause is named rather than implied: the badge must say capture is off, not just
    // that something is missing.
    expect(RECENT_RESPONSES_BADGE).toContain('BEDROCK_CONTENT_NOT_CAPTURED');
  });

  it('states the count, that it renders on BOTH arms, and that nothing was read', () => {
    const flat = squash(recentCard);
    // The count is INTERPOLATED, and from the rendered array rather than `MOCK_INCIDENTS`:
    // four rows exist and three render, so `MOCK_INCIDENTS.length` would overstate by one.
    expect(flat).toContain('All {RECENT_DEMO_INCIDENTS.length} responses below are illustrative examples, and they render whether or not the tiles above came back live.');
    expect(flat).toContain('No query, response body, claim or grounding score here was read from this account.');
    expect(flat).not.toContain('All {MOCK_INCIDENTS.length} responses');
  });

  it('the "renders on both arms" claim is TRUE: the card is outside the live ternary', () => {
    // THE DISCLOSURE MUST STAY TRUE. Nothing in this card may branch on the guardrail read —
    // if it ever does, the sentence becomes a stale denial and this goes red.
    // Paired positive, because a bare negative proves nothing: the ternary exists, both arms
    // are above this card, and the live arm really is keyed on the guardrail read.
    expect(overviewBlock).toContain(LIVE_TERNARY);
    expect(overviewBlock.slice(iLiveTernary, iRecentCard)).toContain('Illustrative Examples');
    // BOTH NAMES BANNED FROM THIS CARD, not just the current one: the disclosure says this
    // card renders on either arm, so it may branch on neither the raw payload nor the
    // narrowed one. Checking only `guardrailsMeasured` would have let the old name back in.
    expect(recentCard).not.toContain('guardrailsData');
    expect(recentCard).not.toContain('guardrailsMeasured');
    expect(recentCard).not.toContain('trendLive');
  });

  it('the rendered count and the rows come from ONE expression, used in exactly 3 places', () => {
    // Whole construct, squashed: a hoisted const is only worth having if the banner and the
    // `.map` really share it. Three uses — the declaration, the `.length`, the `.map`.
    expect(squash(src)).toContain(
      "const RECENT_DEMO_INCIDENTS = MOCK_INCIDENTS.filter(i => i.status === 'blocked' || i.status === 'flagged').slice(0, 3);"
    );
    expect((src.match(/RECENT_DEMO_INCIDENTS/g) ?? [])).toHaveLength(3);
    // The old inline form must be gone, or two populations exist and one is unbadged.
    expect(recentCard).not.toContain("MOCK_INCIDENTS.filter(i => i.status === 'blocked'");
  });

  it('carries no Live badge, and the evidence it renders is still there to be badged', () => {
    // Paired: the negative is meaningful only because the seeded evidence this card exists
    // to show is confirmed present in the same slice.
    expect(openingTags(recentCard, 'LiveDataBadge')).toHaveLength(0);
    expect(recentCard).toContain('{incident.query}');
    expect(recentCard).toContain('{incident.response}');
    expect(recentCard).toContain('incident.claims.filter(c => !c.verified).map');
  });
});

describe('DEFECT 4 — the Mitigation Outcomes pie says every slice is seeded', () => {
  it('badges the chart on its heading line and names the count in words', () => {
    expect(pieCard).toContain(PIE_BADGE);
    const chart = pieCard.indexOf('data={pieData}');
    expect(chart).toBeGreaterThan(0);
    expect(pieCard.slice(0, chart)).toContain(PIE_BADGE);
    const flat = squash(pieCard);
    expect(flat).toContain('Every slice counts the {MOCK_INCIDENTS.length} illustrative incidents. No mitigation outcome in this chart was read from this account.');
  });

  it('the claim is TRUE: every slice still reduces MOCK_INCIDENTS and nothing else', () => {
    // Whole construct. If a slice is ever wired to live telemetry this goes red and the
    // notice must be rewritten rather than left as a stale denial.
    expect(squash(src)).toContain(
      "const pieData = [ { name: 'Blocked', value: stats.blocked }, { name: 'Flagged', value: stats.flagged }, "
      + "{ name: 'Escalated', value: MOCK_INCIDENTS.filter(i => i.status === 'escalated').length }, "
      + "{ name: 'Resolved', value: MOCK_INCIDENTS.filter(i => i.status === 'resolved').length }, ];"
    );
    // ...and the two values that arrive via `stats` reduce the same array, which is the limb
    // a reader of `pieData` alone would miss.
    expect(squash(src)).toContain('const total = MOCK_INCIDENTS.length;');
    expect(squash(src)).toContain("const blocked = MOCK_INCIDENTS.filter(i => i.status === 'blocked').length;");
    expect(squash(src)).toContain("const flagged = MOCK_INCIDENTS.filter(i => i.status === 'flagged').length;");
    expect(openingTags(pieCard, 'LiveDataBadge')).toHaveLength(0);
  });
});

describe('DEFECT 5 — the Detection Methods card disowns its numbers AND its toggles', () => {
  it('badges the card on its heading line, above the figures', () => {
    expect(methodsCard).toContain(METHODS_BADGE);
    const figures = methodsCard.indexOf('{method.accuracy}%');
    expect(figures).toBeGreaterThan(0);
    expect(methodsCard.slice(0, figures)).toContain(METHODS_BADGE);
    expect(methodsCard).toContain('{method.latencyMs}ms');
  });

  it('makes BOTH statements — authored figures, and toggles that write nothing', () => {
    const flat = squash(methodsCard);
    // The count is interpolated from the rendered array, and the second sentence avoids a
    // second literal ("the toggles beside them") so there is only one number to go stale.
    expect(flat).toContain('All {methods.length} accuracy and latency figures below are published or authored reference values, not measurements of this account.');
    expect(flat).toContain('The toggles beside them change this browser tab only: there is no API call behind them, so switching one enables and disables nothing in AWS.');
  });

  it('the notice is placed BEFORE the first figure a reader could trust', () => {
    const notice = methodsCard.indexOf('accuracy and latency figures below are published');
    expect(notice).toBeGreaterThan(0);
    expect(notice).toBeLessThan(methodsCard.indexOf('{method.accuracy}%'));
    expect(notice).toBeLessThan(methodsCard.indexOf('toggleMethod'));
  });

  it('the six figures it describes are really authored literals in this file', () => {
    // Six is the cardinality the interpolated `methods.length` resolves to, and `accuracy` is
    // unique to DetectionMethod (MitigationStrategy has no such field), so this is the
    // method count rather than a coincidence of both arrays.
    expect((src.match(/^\s{4}accuracy: \d+,$/gm) ?? [])).toHaveLength(6);
    expect((src.match(/^\s{4}latencyMs: \d+,$/gm) ?? [])).toHaveLength(6);
    expect(src).toContain('useState<DetectionMethod[]>(DETECTION_METHODS)');
  });

  it('the toggles really are local: one writer, and it only maps over state', () => {
    // Whole construct, squashed. Plus a cardinality pin on the WRITER: two occurrences of
    // `setMethods` exist (the hook destructure and this one), so a third — an API-backed
    // writer — fails, and the notice gets rewritten instead of silently becoming false.
    expect(squash(src)).toContain(
      'const toggleMethod = (id: string) => { setMethods(ms => ms.map(m => m.id === id ? { ...m, enabled: !m.enabled } : m)); };'
    );
    expect((src.match(/setMethods/g) ?? [])).toHaveLength(2);
    expect(methodsCard).toContain('onClick={() => toggleMethod(method.id)}');
    expect(openingTags(methodsCard, 'LiveDataBadge')).toHaveLength(0);
  });
});

describe('the honesty claims the two notices make are true of the whole component', () => {
  it('the component makes no write call at all, which is what the config notice asserts', () => {
    // Paired: a READ exists (so this is not passing because the file calls nothing), and no
    // write does. `governGuardrailsApi.telemetry` and `governInvocationSafetyApi.telemetry`
    // are the only two API calls in the file.
    expect(src).toContain('governGuardrailsApi.telemetry(30)');
    expect(src).toContain('governInvocationSafetyApi.telemetry(7)');
    expect(src).not.toMatch(/\.(?:post|put|patch|delete)\s*\(/);
    expect(src).not.toContain('apply: true');
  });

  it('every MockDataBadge in the file names its missing integration', () => {
    const tags = openingTags(src, 'MockDataBadge');
    // 4 (Overview: trend chart, recent responses, mitigation pie, detection methods)
    // + 2 (incidents) + 1 (config) = 7. Was 4 before the three Overview defects were fixed;
    // the Overview arm of that sum was 1, which is the number this file's docblock explains
    // made a whole-tab assertion green against three unfixed cards.
    expect(tags).toHaveLength(7);
    for (const tag of tags) expect(tag).toMatch(/integration=(?:"[^"]{20,}"|\{BEDROCK_CONTENT_NOT_CAPTURED(?:_SHORT)?\})/);
    /**
     * SIX DISTINCT NAMES ACROSS SEVEN BADGES, 2026-11-10. This asserted seven distinct, and
     * the purpose was that no badge does duty for a second surface.
     *
     * Two of the seven now share a string because they share a measured CAUSE: Bedrock
     * content delivery is off (`textDataDeliveryEnabled: false`), so neither the blocked
     * responses card nor the incident rows can be read. Two different wordings for one fact
     * is exactly the drift the shared constant removes.
     *
     * The property is preserved by pinning the multiplicity rather than the uniqueness: six
     * distinct strings, and the one that repeats repeats EXACTLY TWICE. A badge deleted,
     * added, or quietly reused for a third surface all fail.
     */
    expect(new Set(tags).size).toBe(6);
    const repeated = tags.filter(
      (t) => t.includes('integration={BEDROCK_CONTENT_NOT_CAPTURED}'),
    );
    expect(repeated).toHaveLength(2);
    // ...and every OTHER badge is still unique, so the shared one is the only exception.
    const others = tags.filter((t) => !repeated.includes(t));
    expect(new Set(others).size).toBe(others.length);
    expect(others).toHaveLength(5);
    // Cross-block accounting: the per-panel pins above plus the Overview's four must sum to
    // the file total, so a badge cannot be moved out of a panel and still be counted.
    const perBlock = openingTags(overviewBlock, 'MockDataBadge').length
      + openingTags(incidentsBlock, 'MockDataBadge').length
      + openingTags(configBlock, 'MockDataBadge').length;
    expect(perBlock).toBe(tags.length);
    expect(openingTags(overviewBlock, 'MockDataBadge')).toHaveLength(4);
  });

  it('no LiveDataBadge is rendered with live={false}, which would be a quiet downgrade', () => {
    // `LiveDataBadge live={false}` renders AS a MockDataBadge, so it is not dishonest — but
    // it hides the degrade from a reader of the source and from `openingTags` counts above.
    // Paired with the positive that live badges exist and name their source.
    const live = openingTags(src, 'LiveDataBadge');
    expect(live.length).toBeGreaterThanOrEqual(2);
    for (const tag of live) expect(tag).not.toContain('live={false}');
    expect(live.some((t) => t.includes('source="Bedrock invocation logs"'))).toBe(true);
  });

  it('renders ZERO paragraphs, the ceiling this file is enrolled at', () => {
    // src/tests/test_model_prose_density.test.ts pins this file at `max: 0` through the
    // model shell's import graph. Re-asserted here because this change ADDS rendered text,
    // which is exactly the direction that ceiling exists to catch, and the two notices are
    // deliberately `div`s.
    expect((src.match(/<p[ >]/g) ?? [])).toHaveLength(0);
  });
});
