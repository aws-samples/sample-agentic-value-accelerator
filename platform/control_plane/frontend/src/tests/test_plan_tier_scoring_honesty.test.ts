/**
 * THE PLAN SCORE STEP'S RISK TIERING: fetched factors, a server-derived tier, and two writes
 * that are reported separately.
 *
 * Added 2026-12-01 with the surface it guards
 * (`components/prioritization/TierFactorScoring.tsx`, mounted by `UseCaseDrawer.tsx`).
 *
 * THE FOUR DEFECTS THIS EXISTS TO CATCH, all of which pass a typecheck and look right on
 * screen:
 *
 *   1. A HAND-TYPED FACTOR SET. The ten factors are marked `PROVISIONAL - needs operator
 *      confirmation`. A local copy of their ids, names or anchors would be scored against
 *      wording the methodology has since recalibrated, and the ids are the keys the server
 *      joins on - a drifted one is a score attached to nothing. The population here is the
 *      BACKEND MODEL, parsed out of `govern_use_case_tiering.py`, so this gate cannot be
 *      satisfied by a list somebody maintains beside it.
 *   2. A CLIENT-SIDE TIER. The rule is a max over the scored factors PLUS a separate Tier 4
 *      predicate of three conjoined conditions. A second implementation in TypeScript drifts,
 *      and a wrong tier is the one error that looks like an answer.
 *   3. THE POLARITY TRAP. The sliders directly above run 1-5 where 5 is GOOD; these run 1-3
 *      where 3 is the WORST. The statement that they differ must RENDER - a comment saying so
 *      protects nobody, which is why every assertion below runs over comment-stripped source.
 *   4. A SUCCESS BANNER OVER A PARTIAL OUTCOME. Saving the use case and proposing the tier
 *      are two writes that fail independently, and the offline localStorage fallback produces
 *      a use case with no server record at all.
 *
 * Every assertion is over `codeOnly`, and the detectors are proved able to REFUSE at the end
 * of the file rather than only asserted to pass - this repo has shipped five unfailable gates
 * in one night, every one of them satisfied by the prose describing the code.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const PRIORITIZATION = join(process.cwd(), 'src', 'components', 'prioritization');
const BACKEND_TIERING_MODEL = join(
  process.cwd(), '..', 'backend', 'src', 'models', 'govern_use_case_tiering.py',
);

/** Comments stripped, so no assertion is satisfied by the prose describing the code. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const SECTION_RAW = readFileSync(join(PRIORITIZATION, 'TierFactorScoring.tsx'), 'utf8');
const SECTION = codeOnly(SECTION_RAW);
const DRAWER = codeOnly(readFileSync(join(PRIORITIZATION, 'UseCaseDrawer.tsx'), 'utf8'));
const STORE = codeOnly(readFileSync(join(PRIORITIZATION, 'store.ts'), 'utf8'));
const PY = readFileSync(BACKEND_TIERING_MODEL, 'utf8');

/**
 * The ten factor ids, read out of the BACKEND model.
 *
 * `id="..."` with an underscore-case value. The two rule ids in the same file are
 * hyphen-cased (`rule-1-max-of-factors`), so the character class excludes them without
 * naming them - and the cardinality is pinned below, because a regex that silently matched
 * nothing would make every assertion that uses it vacuous.
 */
function backendFactorIds(py: string): string[] {
  const hits = py.match(/id="[a-z0-9_]+"/g) ?? [];
  return [...new Set(hits.map((h) => h.slice(4, -1)))];
}

/** Does `code` hand-type any of `ids`? Returns the offenders, so a failure names them. */
function handTypedIds(code: string, ids: string[]): string[] {
  return ids.filter((id) => code.includes(id));
}

/**
 * The body of a TypeScript union declaration, read LINE BY LINE rather than sliced to the
 * next semicolon.
 *
 * SLICING TO `indexOf(';')` IS THE BUG THIS REPO HAS ALREADY SHIPPED ONCE, and it bit this
 * very test on its first run: a union member written as `{ kind: 'proposed'; proposal: T }`
 * carries a semicolon INSIDE the member, so the slice returned one arm of three and the gate
 * went red for a reason that had nothing to do with the contract. Two rules out of that:
 * take the declaration by line structure, and when an extraction-based gate fails, check
 * whether the EXTRACTION moved before concluding the population did.
 */
function unionBody(code: string, declaration: string): string {
  const start = code.indexOf(declaration);
  if (start < 0) return '';
  const out: string[] = [];
  for (const line of code.slice(start).split('\n')) {
    out.push(line);
    if (out.length > 1 && /;\s*$/.test(line)) break;
  }
  return out.join('\n');
}

const FACTOR_IDS = backendFactorIds(PY);

describe('the factor set is fetched from the methodology, never typed into the Plan surface', () => {
  it('parses exactly ten factor ids out of the backend model, so the scan is not vacuous', () => {
    // A CARDINALITY PIN ON THE EXTRACTION, not on the methodology. Without it, a rename in
    // the Python that broke the regex would leave `FACTOR_IDS` empty and every
    // "no id is hand-typed" assertion below would pass over an empty list.
    expect(
      FACTOR_IDS.length,
      'the id regex no longer finds the factor set in govern_use_case_tiering.py, so the '
        + 'hand-typing scan below is ranging over nothing',
    ).toBe(10);
    // Two anchors from opposite ends of the set, so a regex that matched a DIFFERENT ten
    // things in the file cannot satisfy the count above.
    expect(FACTOR_IDS).toContain('acts_on_money_credit_or_accounts');
    expect(FACTOR_IDS).toContain('output_reliability');
  });

  it('no factor id appears in the tiering section', () => {
    expect(
      handTypedIds(SECTION, FACTOR_IDS),
      'a factor id is hand-typed in the Plan tiering section. The set is PROVISIONAL and the '
        + 'ids are join keys: a local copy scores against wording the methodology may have '
        + 'recalibrated, under a key the server may no longer recognise',
    ).toEqual([]);
    // The file is real. An empty read would also produce an empty offender list.
    expect(SECTION.length).toBeGreaterThan(4000);
  });

  it('TWO factor ids are also Plan use-case field names, which is why the scan is scoped', () => {
    // MEASURED, and it is the reason this gate reads the section rather than the whole
    // directory: `automation_scope` and `integration_depth` are both factor ids AND fields
    // the drawer legitimately submits on the use case itself. A repo-wide scan would be red
    // for two correct lines, and the usual response to that is to weaken the pattern.
    expect(FACTOR_IDS).toContain('automation_scope');
    expect(FACTOR_IDS).toContain('integration_depth');
    expect(DRAWER).toContain('automation_scope: automationScope');
    expect(DRAWER).toContain('integration_depth: integrationDepth');
  });

  it('the section iterates the fetched list and the drawer is what fetches it', () => {
    expect(SECTION).toContain('m.factors.map(');
    expect(SECTION).toContain('factor.scale.map(');
    expect(DRAWER).toMatch(/tieringMethodology\(\)/);
    // Three states for the read, because "we could not read the factors" and "there are no
    // factors" are different answers and the second renders as an empty form.
    expect(SECTION).toContain("kind: 'loading'");
    expect(SECTION).toContain("kind: 'error'");
    expect(SECTION).toContain("kind: 'ok'");
  });

  it('the provenance that says the set is unconfirmed is RENDERED, not dropped', () => {
    expect(SECTION).toContain('p.confirmed_by_operator');
    expect(SECTION).toContain('p.factor_set_fingerprint');
    expect(SECTION).toContain('p.calibration_invitation');
    // Derived from the response both ways, so a factor moving between the two groups cannot
    // leave a stale count behind it.
    expect(SECTION).toContain('methodology.factors.filter((f) => f.tier_4_component)');
    expect(SECTION).toContain('methodology.factors.filter((f) => !f.tier_4_component)');
  });
});

describe('no tier is derived on the client', () => {
  it('every rendered tier label comes from a proposal the server returned', () => {
    const all = SECTION.match(/tier_label/g) ?? [];
    const serverSourced = SECTION.match(/[a-zA-Z]*roposal\.tier_label/g) ?? [];
    expect(all.length).toBeGreaterThan(0);
    expect(
      serverSourced.length,
      'a tier label is rendered from something other than a server proposal object',
    ).toBe(all.length);
  });

  it('a null tier never renders as Tier 1', () => {
    expect(SECTION).toContain('proposal.tier === null ?');
    // The exact coercion that would turn an unscored use case into a low-risk one.
    expect(SECTION).not.toContain('?? 1');
    expect(SECTION).not.toContain('|| 1');
  });

  it('the only max taken anywhere is over a factor scale, never over the answers', () => {
    const extremes = SECTION.match(/Math\.(?:max|min)\(\.\.\.[A-Za-z]+\)/g) ?? [];
    expect(extremes.length).toBe(2);
    for (const e of extremes) {
      expect(
        e,
        'a max or min is taken over something other than a factor scale. A max over the '
          + "operator's answers IS the tier for tiers 1-3, which the server owns",
      ).toContain('levelScores');
    }
    // And nothing reduces the answers into a single number at all.
    expect(SECTION).not.toContain('Math.max(...Object.values(scores)');
  });

  it('the section says in rendered text that it shows no tier while scoring', () => {
    expect(SECTION).toContain('No tier is shown while you score');
  });
});

describe('the inverted polarity is stated on screen, not only in a comment', () => {
  it('names both directions in rendered text', () => {
    // OVER COMMENT-STRIPPED SOURCE, and that is the load-bearing part: this file's own
    // docblock and the section's both explain the polarity trap at length, so a raw-source
    // assertion would be green on a screen that said nothing.
    expect(SECTION).toContain('This scale runs the other way');
    expect(SECTION).toContain('5 is good');
    expect(SECTION).toContain('is the HIGHEST RISK');
  });

  it('renders every level anchor rather than hiding it in a tooltip', () => {
    expect(SECTION).toContain('{lv.anchor}');
    expect(
      SECTION,
      'the per-level anchor is only a tooltip. It is the only thing that says what a middle '
        + 'score MEANS for this factor, and the anchors are factor-specific on purpose',
    ).not.toContain('title={lv.anchor}');
  });

  it('tints each level by risk band derived from the factor\'s own bounds', () => {
    expect(SECTION).toContain('levelTone(lv.score, fMin, fMax, selected)');
    expect(SECTION).toContain("const band = score >= max ? 'high' : score <= min ? 'low' : 'mid'");
  });

  it('tells the reader an unscored factor is not the bottom of the scale', () => {
    expect(SECTION).toContain('rather than treated as {fMin}');
  });
});

describe('a proposal is never rendered as an approval', () => {
  it('the request body is annotated so an approver cannot be added', () => {
    expect(DRAWER).toContain('const body: TierProposalRequest = {');
    const body = DRAWER.slice(DRAWER.indexOf('const body: TierProposalRequest = {'));
    const end = body.indexOf('};');
    expect(end).toBeGreaterThan(0);
    expect(
      body.slice(0, end),
      'the proposal body names an approver. The server refuses one BY NAME with a 422, and '
        + 'a proposal that carried one would manufacture the signature the gate looks for',
    ).not.toContain('approver');
  });

  it('says UNSIGNED beside the tier and names the scorer as not an approver', () => {
    expect(SECTION).toContain('UNSIGNED');
    expect(SECTION).toContain('not an approver');
    expect(SECTION).toContain('proposal.proposed_by');
  });
});

describe('the two writes are reported separately, and the offline path claims nothing', () => {
  it('the outcome type has exactly three arms', () => {
    const union = unionBody(SECTION, 'export type TierProposalOutcome =');
    expect(union).toContain('export type TierProposalOutcome =');
    expect(union).toContain("kind: 'proposed'");
    expect(union).toContain("kind: 'not-attempted'");
    expect(union).toContain("kind: 'failed'");
    expect((union.match(/kind: '/g) ?? []).length).toBe(3);
  });

  it('a local save issues no POST at all', () => {
    expect(DRAWER).toContain("const serverId = saved.source === 'api' ? saved.use_case_id : null");
    expect(DRAWER).toContain("kind: 'not-attempted'");
    // The guard runs BEFORE the call, which an unordered `toContain` pair cannot show.
    expect(DRAWER.indexOf("saved.source === 'api'"))
      .toBeLessThan(DRAWER.indexOf('proposeTierFor(serverId)'));
  });

  it('scoring nothing proposes nothing', () => {
    expect(DRAWER).toContain('if (scoredFactorCount === 0)');
    expect(DRAWER.indexOf('if (scoredFactorCount === 0)'))
      .toBeLessThan(DRAWER.indexOf('proposeTierFor(serverId)'));
  });

  it('the notice renders both halves and never collapses them into one success', () => {
    expect(SECTION).toContain('Tier proposal NOT recorded');
    expect(SECTION).toContain('THIS BROWSER ONLY');
    expect(SECTION).toContain('const allWell = savedToServer && tierRecorded');
  });

  it('the save result carries the SOURCE, not just the id', () => {
    expect(STORE).toContain('export interface UseCaseSaveResult');
    const decl = STORE.slice(STORE.indexOf('export interface UseCaseSaveResult'));
    const body = decl.slice(0, decl.indexOf('}'));
    expect(body).toContain('use_case_id: string');
    expect(
      body,
      'the save result drops `source`, so a caller cannot tell a server record from an '
        + 'offline one and will POST a proposal against an id the server has never seen',
    ).toContain('source: Source');
  });

  it('a provisional tier is reported as a FLOOR with its missing factors named', () => {
    expect(SECTION).toContain('proposal.unscored_factors.map(factorName)');
    expect(SECTION).toContain('FLOOR');
  });
});

describe('editing pre-fills, and a failed pre-fill is a third state', () => {
  it('reads the existing proposal and seeds the form from it', () => {
    expect(DRAWER).toContain('.tierProposal(id)');
    expect(DRAWER).toContain('setTierScores(p.factor_scores)');
  });

  it('a null read claims nothing, and a FAILED read says so', () => {
    // Null covers both "nobody proposed one" and "the store did not answer", so the section
    // renders the prior-proposal block only when there IS one.
    expect(SECTION).toContain('priorProposal !== null &&');
    expect(DRAWER).toContain('setPriorProposalError(');
    expect(SECTION).toContain('priorProposalError !== null &&');
    expect(SECTION).toContain('may not reflect it');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// The detectors can refuse
// ─────────────────────────────────────────────────────────────────────────────────────────
//
// Asserted against SYNTHETIC sources rather than by editing the real files, so the proof
// lives in the repository instead of in a session's scratch directory. Each one reproduces
// the exact shape the gate above is defending against.

describe('the detectors can refuse', () => {
  it('the id scan catches a hand-typed factor set and names the offenders', () => {
    const synthetic = "const FACTORS = ['data_sensitivity', 'hard_to_undo'];";
    expect(handTypedIds(codeOnly(synthetic), FACTOR_IDS).sort())
      .toEqual(['data_sensitivity', 'hard_to_undo']);
  });

  it('the id extraction refuses a model file it cannot parse', () => {
    expect(backendFactorIds('RISK_FACTORS = []  # nothing to find here')).toEqual([]);
  });

  it('the polarity scan is NOT satisfied by a comment that explains the polarity', () => {
    const synthetic = `
      // The sub-criteria run 1-5 where 5 is good; these run 1-3 and 3 is the HIGHEST RISK.
      /* This scale runs the other way, which the banner used to say. */
      export const Section = () => <div>Score the factors</div>;
    `;
    const stripped = codeOnly(synthetic);
    expect(stripped).not.toContain('This scale runs the other way');
    expect(stripped).not.toContain('is the HIGHEST RISK');
    expect(stripped).not.toContain('5 is good');
  });

  it('the tier-label scan catches a label rendered from a local derive', () => {
    const synthetic = 'const label = localTier.tier_label;';
    const all = synthetic.match(/tier_label/g) ?? [];
    const serverSourced = synthetic.match(/[a-zA-Z]*roposal\.tier_label/g) ?? [];
    expect(all.length).toBe(1);
    expect(serverSourced.length).toBe(0);
  });

  it('the union extractor counts arms, and would see one go missing', () => {
    const two = [
      'export type Outcome =',
      "  | { kind: 'proposed'; proposal: T }",
      "  | { kind: 'failed'; reason: string };",
      '',
      'export interface Next {}',
    ].join('\n');
    const body = unionBody(two, 'export type Outcome =');
    expect((body.match(/kind: '/g) ?? []).length).toBe(2);
    expect(body).not.toContain('export interface Next');
    // And it refuses a declaration that is not there, rather than returning the whole file.
    expect(unionBody(two, 'export type Absent =')).toBe('');
  });

  it('the body scan catches an approver smuggled into the proposal', () => {
    const synthetic = [
      'const body: TierProposalRequest = {',
      '  factor_scores: tierScores,',
      "  approver: 'me',",
      '};',
    ].join('\n');
    const sliced = synthetic.slice(synthetic.indexOf('const body: TierProposalRequest = {'));
    expect(sliced.slice(0, sliced.indexOf('};'))).toContain('approver');
  });
});
