/**
 * HOP COVERAGE: three buckets, never two — and the scope statement that stops this page's
 * findings reading as a Compliance Center rollup.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `hop_coverage` was audited as possibly terminal: produced from real AWS reads and consumed
 * by nothing. It is NOT terminal. It drives a rendered rose finding banner in `HopMatrix`
 * ("N of M hops have no audit trail") over boundaries the backend measures from AWS
 * configuration reads. What it had instead were two real gaps, and this file closes the first:
 *
 *   1. ZERO tests. Every file in src/tests/ was searched for `hop` and the only matches were
 *      the substrings "hoped" and "hope" — so the rule that decides whether an auditor sees a
 *      finding at all was completely unguarded.
 *   2. Nothing on the page told a reader that it does not roll up into the Compliance Center
 *      score. `CATALOG_CENSUS` now says so on screen, and is gated here.
 *
 * THE DOCTRINE UNDER TEST
 * -----------------------
 * `none` and `unknown` are different facts. `none` is a read that ANSWERED and found no
 * trail: a finding. `unknown` is a read that settled nothing: not a finding. The backend
 * shipped the opposite once — `_hop_coverage` blanked its probe dict on failure
 * (`d = lg.data if lg.ok else {}`) and four `or 0`s read the blank as zeros, publishing three
 * `none` hops in rose, counted in the headline, indistinguishable from the true findings
 * beside them, off a read that never happened. `or 0` was wrong in BOTH directions at once,
 * because the same default also swallowed real measured zeros.
 *
 * So the two halves asserted below are:
 *   • a failed read must never be indistinguishable from a measured absence, and
 *   • a measured zero must survive — on this surface a zero IS the finding.
 * Plus the accounting identity that makes the split checkable at all, rather than a claim.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies cannot be
 * rendered. `tallyHops` is the pure decision lifted out of `HopMatrix` for exactly that
 * reason — the established pattern in this module, see `windowCensusArm` in
 * test_window_undetermined_bucket.test.ts — and the handful of assertions that are genuinely
 * about RENDERING go through `codeOnly` source gates instead.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';
import {
  tallyHops,
  CATALOG_CENSUS,
  type HopTally,
} from '../components/govern/audit/AgentSec05Conformance';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';
import type { GovernAgentSec05Hop, GovernAgentSec05HopCoverage } from '../api/client';

const SRC = join(__dirname, '..');

/**
 * COMMENTS STRIPPED. This component's docblocks describe the defect they fixed, which means
 * quoting the broken code: the file names `or 0`, says the words "no audit trail" and spells
 * out `uncovered`. A raw-text gate would pass on the prose and prove nothing.
 */
const conformance = codeOnly(
  readFileSync(join(SRC, 'components', 'govern', 'audit', 'AgentSec05Conformance.tsx'), 'utf-8'),
);

// ─────────────────────────── Fixtures ───────────────────────────

/**
 * `coverage` is widened to `string` on purpose: the wire type is a four-member union but the
 * wire is not, and several assertions below are about a word the page has no config for.
 *
 * The account id is 123456789012, the AWS documentation account. No real account id in a
 * fixture, ever.
 */
function hop(coverage: string, name = 'caller -> agent (AgentCore Runtime InvokeAgentRuntime)'): GovernAgentSec05Hop {
  return {
    hop: name,
    coverage: coverage as GovernAgentSec05HopCoverage,
    source: 'logs:DescribeLogGroups in 123456789012',
  };
}

/** The six boundaries `_hop_coverage` returns, worded as the backend words them. */
const HOP_NAMES = [
  'caller -> agent (AgentCore Runtime InvokeAgentRuntime)',
  'agent -> model (Bedrock InvokeModel / Converse)',
  'agent -> tool (AgentCore Gateway / Lambda)',
  'agent -> memory (AgentCore Memory)',
  'agent -> agent (A2A)',
  'async boundary',
] as const;

function hops(...coverages: string[]): GovernAgentSec05Hop[] {
  return coverages.map((c, i) => hop(c, HOP_NAMES[i % HOP_NAMES.length]));
}

/**
 * THE INVARIANT, as its own predicate so every test can restate it cheaply.
 *
 * Three buckets and never two: `covered` (full + partial), `uncovered` (`none` alone) and
 * `unknown` must account for every row received. `unrecognised` is the fourth term that keeps
 * the identity total when the wire sends a word outside the vocabulary — without it a row
 * could evaporate from the census and the three would silently stop adding up.
 */
const bucketsAccountForEveryRow = (t: HopTally) =>
  t.covered + t.uncovered + t.unknown + t.unrecognised === t.total;

/**
 * The finding banner's guard, mirroring the single `uncovered > 0 &&` in `HopMatrix`. Pinned
 * as a source gate further down too, because this restatement cannot catch the guard being
 * changed in the component.
 */
const findingBannerRenders = (t: HopTally) => t.uncovered > 0;

// ─────────────────────────── tallyHops ───────────────────────────

describe('tallyHops — three buckets, never two', () => {
  it('accounts for every row: covered + uncovered + unknown === total', () => {
    // A realistic payload: four boundaries measured, two the backend hardcodes `unknown`
    // because no AWS configuration call can settle them.
    const t = tallyHops(hops('full', 'partial', 'none', 'none', 'unknown', 'unknown'));

    expect(t.total).toBe(6);
    expect(t.covered).toBe(2);
    expect(t.uncovered).toBe(2);
    expect(t.unknown).toBe(2);
    expect(t.unrecognised).toBe(0);
    expect(t.covered + t.uncovered + t.unknown).toBe(t.total);
    expect(bucketsAccountForEveryRow(t)).toBe(true);
  });

  it('holds that identity across every shape of known-vocabulary payload', () => {
    const payloads = [
      hops(),
      hops('full'),
      hops('none'),
      hops('unknown'),
      hops('partial'),
      hops('full', 'full', 'full', 'full', 'full', 'full'),
      hops('unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'),
      hops('none', 'unknown', 'full', 'partial'),
      hops('partial', 'partial', 'none'),
    ];
    for (const payload of payloads) {
      const t = tallyHops(payload);
      expect(bucketsAccountForEveryRow(t), JSON.stringify(payload.map(h => h.coverage))).toBe(true);
      expect(t.total).toBe(payload.length);
      // And the four words themselves must also add to the row count, so neither view of
      // the census can drift from the other.
      expect(t.full + t.partial + t.none + t.unknown + t.unrecognised).toBe(t.total);
    }
  });

  it('never counts `unknown` toward `uncovered` — an unmeasurable hop is not a finding', () => {
    // Every boundary unread. The honest reading is "we learned nothing", and the rose
    // "N hops have no audit trail" banner must stay off the page entirely.
    const t = tallyHops(hops('unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'));

    expect(t.unknown).toBe(6);
    expect(t.uncovered).toBe(0);
    expect(t.none).toBe(0);
    expect(findingBannerRenders(t)).toBe(false);
    expect(bucketsAccountForEveryRow(t)).toBe(true);
  });

  it('keeps a failed read DISTINGUISHABLE from a measured absence', () => {
    // The same boundary, the same renderer, two different facts. If these two ever produce
    // the same `uncovered`, the split has collapsed and the page is publishing findings it
    // did not measure.
    const measuredAbsence = tallyHops([hop('none')]);
    const failedRead = tallyHops([hop('unknown')]);

    expect(measuredAbsence.uncovered).toBe(1);
    expect(failedRead.uncovered).toBe(0);
    expect(measuredAbsence.uncovered).not.toBe(failedRead.uncovered);
    expect(findingBannerRenders(measuredAbsence)).toBe(true);
    expect(findingBannerRenders(failedRead)).toBe(false);
  });

  it('a MEASURED zero survives: `none` is the finding, not a default', () => {
    // The other half of the doctrine. The backend preserves a measured zero and scores it
    // `none`; the UI must not then quietly drop it the way `or 0` used to.
    const t = tallyHops(hops('none', 'full', 'unknown'));

    expect(t.none).toBe(1);
    expect(t.uncovered).toBe(1);
    expect(findingBannerRenders(t)).toBe(true);
    // 0 is falsy, so a truthiness test anywhere in the chain would lose exactly this row.
    expect(tallyHops(hops('full', 'full')).none).toBe(0);
    expect(tallyHops(hops('full', 'full')).none || 'dropped').toBe('dropped'); // the trap, pinned
    expect(tallyHops(hops('full', 'full')).none ?? 'dropped').toBe(0);
  });

  it('an empty hop list produces no finding at all — not "0 of 0"', () => {
    // An empty read is an empty read. It is not full coverage and it is not a finding.
    const t = tallyHops([]);

    expect(t.total).toBe(0);
    expect(t.uncovered).toBe(0);
    expect(t.covered).toBe(0);
    expect(t.unknown).toBe(0);
    expect(t.unrecognised).toBe(0);
    expect(findingBannerRenders(t)).toBe(false);
    expect(bucketsAccountForEveryRow(t)).toBe(true);
  });

  it('counts `partial` as covered for the identity, without calling it a pass', () => {
    // `covered` exists so the three buckets add up, not as a verdict: a partial trail is not
    // a non-repudiation trail, and `partial` keeps its own tile and its own amber on screen.
    const t = tallyHops(hops('partial', 'partial'));
    expect(t.covered).toBe(2);
    expect(t.full).toBe(0);
    expect(t.uncovered).toBe(0);
    expect(bucketsAccountForEveryRow(t)).toBe(true);
  });
});

describe('tallyHops — a word the page cannot render must not become a finding', () => {
  it('buckets an off-vocabulary coverage word as unrecognised, never as uncovered', () => {
    // `CoverageChip` already renders such a value raw rather than mapping it onto a
    // neighbour. The tally has to agree: inventing a finding out of a word we do not
    // understand is the same defect as inventing one out of a failed read.
    const t = tallyHops(hops('degraded', 'none', 'full'));

    expect(t.unrecognised).toBe(1);
    expect(t.uncovered).toBe(1);
    expect(t.total).toBe(3);
    expect(bucketsAccountForEveryRow(t)).toBe(true);
  });

  it('survives a prototype-chain word, which `in` would have mis-bucketed', () => {
    // `'constructor' in { full: 0 }` is TRUE through the prototype chain, so the previous
    // `if (hop.coverage in counts) counts[hop.coverage] += 1` would have done
    // `Object + 1` and written a STRING into the tally. `hasOwnProperty` is what keeps the
    // four buckets numbers.
    expect('constructor' in { full: 0 }).toBe(true); // the trap, pinned
    expect(Object.prototype.hasOwnProperty.call({ full: 0 }, 'constructor')).toBe(false);

    const t = tallyHops(hops('constructor', 'toString', 'valueOf'));

    expect(t.unrecognised).toBe(3);
    expect(t.uncovered).toBe(0);
    for (const key of ['full', 'partial', 'none', 'unknown'] as const) {
      expect(Number.isInteger(t[key]), `${key} is not an integer`).toBe(true);
      expect(t[key]).toBe(0);
    }
    expect(bucketsAccountForEveryRow(t)).toBe(true);
  });

  it('does not treat a missing coverage field as a finding either', () => {
    // A row the server sent with nothing in `coverage`. Unknowable, so unrecognised.
    const t = tallyHops([{ hop: 'async boundary', source: '', coverage: undefined as unknown as GovernAgentSec05HopCoverage }]);
    expect(t.unrecognised).toBe(1);
    expect(t.uncovered).toBe(0);
    expect(bucketsAccountForEveryRow(t)).toBe(true);
  });
});

// ─────────────────────────── The rendered scope statement ───────────────────────────

describe('CATALOG_CENSUS — the numbers on screen are gated against the catalog', () => {
  /**
   * CARRY THE METHOD WITH THE NUMBER.
   *
   * `COMPLIANCE_CENTER_FRAMEWORKS` in components/govern/mockData.ts is the single source of
   * truth for the catalog — backend/src/data/compliance_catalog.json is GENERATED from it by
   * scripts/generate-compliance-catalog.mjs, and test_compliance_catalog_drift.test.ts gates
   * that derivation. So the census is taken here against the source, not against the artifact.
   *
   * The detector: every control's `id`, `label` and `section`, every category `name`, and
   * every framework `id` / `name` / `shortName`, lowercased, searched for the substrings
   * `agentsec` and `repudiation`, and for `hop` as a WHOLE WORD. `hop` is word-bounded
   * because a loose substring hits "shop" and "hope" in prose; `agentsec` and `repudiation`
   * are specific enough to need no boundary.
   */
  const controlText = COMPLIANCE_CENTER_FRAMEWORKS.flatMap(fw =>
    fw.categories.flatMap(cat =>
      cat.controls.map(c =>
        [fw.id, fw.name, fw.shortName, cat.name, c.id, c.label, c.section ?? ''].join(' ').toLowerCase(),
      ),
    ),
  );

  const controlCount = COMPLIANCE_CENTER_FRAMEWORKS.reduce(
    (n, fw) => n + fw.categories.reduce((m, cat) => m + cat.controls.length, 0),
    0,
  );

  it('renders the real framework count', () => {
    expect(CATALOG_CENSUS.frameworks).toBe(COMPLIANCE_CENTER_FRAMEWORKS.length);
  });

  it('renders the real control count', () => {
    expect(CATALOG_CENSUS.controls).toBe(controlCount);
    // A denominator of 0 would make the sentence on screen vacuously true, so the census has
    // to have actually counted something.
    expect(controlCount).toBeGreaterThan(0);
    expect(controlText).toHaveLength(controlCount);
  });

  it('finds no AGENTSEC05 control row, which is what the page says', () => {
    const agentsec = controlText.filter(t => t.includes('agentsec'));
    const repudiation = controlText.filter(t => t.includes('repudiation'));
    const hopWord = controlText.filter(t => /\bhop\b/.test(t));

    expect(agentsec, `catalog now carries AGENTSEC05 rows: ${agentsec.join(' | ')}`).toHaveLength(0);
    expect(repudiation).toHaveLength(0);
    expect(hopWord).toHaveLength(0);
    expect(CATALOG_CENSUS.agentsec05Rows).toBe(agentsec.length);
  });

  it('holds that the only AWS lens in the catalog is the Responsible AI Lens', () => {
    // The page states this to head off the obvious objection ("there IS an AWS lens in
    // there"). The Agentic AI Lens, which defines AGENTSEC05, is a different lens.
    const lenses = COMPLIANCE_CENTER_FRAMEWORKS.filter(fw => /lens/i.test(`${fw.id} ${fw.name}`));
    expect(lenses.map(fw => fw.id)).toEqual(['aws-rai-lens']);
    expect(lenses[0].name.toLowerCase()).toContain('responsible ai');
    expect(lenses[0].name.toLowerCase()).not.toContain('agentic');
  });
});

describe('the rendered page keeps one copy of the rule and states its own scope', () => {
  it('HopMatrix calls tallyHops instead of keeping a second copy of the tally', () => {
    expect(conformance).toContain('tallyHops(hops)');
    // The extracted loop must exist exactly once. Two copies of a rule are two rules.
    expect(conformance.match(/counts\[hop\.coverage\] \+= 1/g) ?? []).toHaveLength(1);
    // And the prototype-unsafe membership test must not come back.
    expect(conformance).not.toContain('hop.coverage in counts');
  });

  it('guards the finding banner on a POSITIVE uncovered count', () => {
    expect(conformance).toContain('uncovered > 0 &&');
    // `>= 0` is always true for a count, which would render "0 of 0 hops have no audit
    // trail" over an empty read.
    expect(conformance).not.toContain('uncovered >= 0');
    // The banner's own words, so the guard cannot be proven while the banner has moved.
    expect(conformance).toContain('no audit trail');
  });

  it('says on screen that this page does not reach the Compliance Center score', () => {
    // RENDERED, not merely defined. A source gate on the wording alone would still pass with
    // the whole note orphaned — defined in the file and mounted nowhere — so the usage is
    // asserted first and the wording after it.
    expect(conformance).toContain('<RollupScopeNote />');
    expect(conformance).toContain('Scope: this record does not reach the Compliance Center score');
    expect(conformance).toContain('AGENTSEC05 is a capability of the AWS Well-Architected');
    expect(conformance).toContain('Agentic AI');
    expect(conformance).toContain('carries no control row for it');
    expect(conformance).toContain('moves no number in the Compliance Center');
    // The "absence is not a pass" half. Without it, "no control row" could be read as a
    // clean bill of health.
    expect(conformance).toContain('is not a pass');
  });

  it('says that hop_coverage drives the finding count and nothing else', () => {
    expect(conformance).toContain('drives the finding count above and nothing else');
    expect(conformance).toContain('not an input to the maturity level');
    expect(conformance).toContain('it is in no export');
  });

  it('interpolates the census rather than restating the numbers in prose', () => {
    // THE ROT GATE. A number written into a sentence has nothing that can fail when the
    // catalog moves, so the control count may appear exactly ONCE in this file — in the
    // constant that the tests above check against the catalog itself.
    //
    // The needle is derived from the constant rather than written as `826`, so a legitimate
    // catalog change is a one-line edit to `CATALOG_CENSUS` and this ratchet follows it
    // instead of becoming a second place to update.
    const needle = new RegExp(String(CATALOG_CENSUS.controls), 'g');
    expect(conformance.match(needle) ?? []).toHaveLength(1);
    expect(conformance).toContain('{CATALOG_CENSUS.controls} controls');
    expect(conformance).toContain('{CATALOG_CENSUS.frameworks} frameworks');
    expect(conformance).toContain('{CATALOG_CENSUS.agentsec05Rows} AGENTSEC05');
  });
});
