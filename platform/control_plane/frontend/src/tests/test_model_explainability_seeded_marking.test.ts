/**
 * THE EXPLAINABILITY SURFACE PUBLISHES WHAT IT MEASURED, MARKS WHAT IT DID NOT, AND DOES
 * NOT RENDER WHAT IT CANNOT MEASURE AT ALL.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * RE-POINTED 2026-11-16: FIVE OF THE BLOCKS THIS GATE PROTECTED HAVE BEEN DELETED
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * This file used to assert that ten fixture-backed blocks each carried a visible
 * `MockDataBadge scope="illustrative"`. Its own header table named them. That was the right
 * gate for a surface whose attributions could not be measured, and the premise has changed:
 *
 *   `GET /govern/sagemaker/feature-attribution` returns EXACT Shapley values computed from
 *   real `InvokeEndpoint` calls against a live endpoint. So the attributions are MEASURED
 *   now, and four blocks that can never be measured are GONE rather than labelled.
 *
 * WHAT THE OLD HEADER CLAIMED, quoted because a correction that deletes what it supersedes
 * leaves the next reader unable to tell a decision from an oversight:
 *
 *     "Exactly ONE read on it is measured: `ClarifyJobsPanel` fetches SageMaker Clarify
 *      processing jobs and badges the job list and status `Live (SageMaker)`. Everything
 *      else across all five sections is a fixture out of `explainData.ts`"
 *
 *     "So 7 of 10 blocks carried nothing, and the two that were marked are the two that had
 *      previously been the subject of an honesty fix."
 *
 * TWO reads are measured now, and there are THREE sections, not five. The deletions:
 *
 *     block                      was            now
 *     Clarify job list/status    LIVE           LIVE, unchanged
 *     Explained prediction       fixture        MEASURED — instance + both predictions
 *     SHAP feature contributions fixture        MEASURED — exact phi, baseline, efficiency
 *     Quality dimensions         fixture        fixture, badged (it HAS a path: LLM-judge)
 *     LIME local feature weights fixture        DELETED
 *     Anchor decision rules      fixture        DELETED
 *     Adverse-action notice      fixture        DELETED
 *     Counterfactuals            fixture        DELETED
 *     Drift root-cause (PRNG)    fixture        fixture, badged
 *     Decision Audit Trail       fixture        fixture, badged
 *
 * Deleting beats badging: in a product whose pitch is honesty, fewer real things beat more
 * labelled-fake things. So this gate now has two jobs, not one — the markers must still be
 * right AND the deleted blocks must stay deleted, because the cheapest way to "fix" a
 * failing honesty gate is to re-add the fixture and badge it.
 *
 * ── THE PART THAT IS NOT JUST "A TOOLTIP IS WEAK" ───────────────────────────────────
 * The Clarify panel's scope sentence was ALSO rendered visibly — but only inside the
 * panel's EMPTY state. That is the state the surface was measured in when the sentence was
 * moved to a tooltip on 2026-11-09, which is why the move looked free. The moment the
 * account HAS Clarify jobs, the table replaces the empty state and the only scoping on
 * screen disappears. The customer most likely to read invented attributions as real is
 * precisely the one running Clarify. That is why `it('scopes the live read in every
 * state')` asserts the scope line sits BEFORE the three-state ternary, not merely that it
 * exists somewhere.
 *
 * AND THE SENTENCE ITSELF WENT FALSE, which is the newer lesson. It read "Every feature
 * attribution below it — the explained prediction, SHAP, LIME and Anchor — is illustrative."
 * True when written, false the moment the Shapley read landed, and nothing was watching the
 * claim's CONTENT — only its position. So there is now an assertion that the stale sentence
 * does not RENDER, beside the order assertion that keeps it quoted in the comment.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * HOW THE POPULATION IS DERIVED, because a hand-kept list of blocks would be worthless
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * This repo's most-repeated gate defect is a hand-kept list summed over itself: delete an
 * entry and both the test and the total shrink, so it passes. Twenty-nine instances were
 * found across nineteen files. So nothing here is listed except decisions.
 *
 *   SECTIONS   — stated THREE independent times in the component, each for a reason the app
 *                needs: the `Section` union (TypeScript), the `SECTIONS` array (the sub-nav
 *                strip), and the `section === 'x' && <YSection>` render guards (rendering).
 *                The gate asserts all three AGREE. Deleting a section from any one list goes
 *                RED against the other two, and a fourth cannot be added unmarked.
 *
 *   PROVENANCE — `SECTION_PROVENANCE` is the one declared thing, because no file in the repo
 *                states which sections are measured. It is TOTAL OVER THE DERIVED POPULATION
 *                IN BOTH DIRECTIONS, so a new section does not compile past this gate until
 *                someone decides what its data is, and a deleted one cannot leave a stale row.
 *
 *   MARKERS    — found by walking the RENDER TREE from each section's guarded component,
 *                limited to components defined in this file. `AttributionSection` carries no
 *                badge of its own and renders three cards that do; a body-only check would
 *                have reported it unmarked with three markers one level down. The repo's act
 *                census learned the same thing twice: a closure is not an affordance, and
 *                "does any file render <X>" is not one either — only a walk from the thing
 *                that is itself rendered answers it.
 *
 *   BADGES     — `openingTags(CODE, 'MockDataBadge')` parses the real tags out of the source
 *                brace-depth-aware, so every badge must name its missing `integration`. The
 *                population is the file's own JSX, not a list.
 *
 * ── TWO TRAPS THIS FILE DELIBERATELY AVOIDS ─────────────────────────────────────────
 * 1. A POSITIVE assertion over RAW source is satisfied by the comment that describes the
 *    line — three instances in this repo, none found by inspection. Every positive
 *    assertion here reads `CODE` (`codeOnly`, block comments stripped).
 * 2. `codeOnly` cuts the other way for a claim that lives in a COMMENT: `not.toContain`
 *    over it can never fail, while the raw form is RED for quoting what it supersedes —
 *    which a correct correction must do. The component's docblock keeps the superseded
 *    "moved to a `title=`" line AND the superseded scope sentence on purpose, so both are
 *    asserted on ORDER (`indexOf` comparison), not on absence.
 *
 * Every negative assertion below is paired with a positive one on the same value, because
 * `not.toBe`, `not.toBeNull` and `not.toEqual` all PASS on `undefined` in the installed
 * vitest, so a deletion would otherwise go green.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const FILE = resolve(__dirname, '..', 'components', 'govern', 'ModelExplainability.tsx');
const RAW = readFileSync(FILE, 'utf8');
const CODE = codeOnly(RAW);

/** The fixture module the deleted blocks were fed from. */
const DATA_FILE = resolve(__dirname, '..', 'components', 'govern', 'explainData.ts');
const DATA_CODE = codeOnly(readFileSync(DATA_FILE, 'utf8'));

/**
 * The API client, read as an INDEPENDENT population.
 *
 * Asserting that the component names a route proves only that the component names a
 * string. The client is maintained for the app, not for this test, so checking the route
 * against it is the device `test_stage_act_derive.test.ts` uses for writes.
 */
const CLIENT_CODE = codeOnly(readFileSync(resolve(__dirname, '..', 'api', 'client.ts'), 'utf8'));

/**
 * `source` with the VALUE of every double-quoted `title=` attribute removed.
 *
 * The whole point of this gate is that a statement hidden in a tooltip is not a visible
 * marker, so a gate that cannot tell the two apart would pass on the exact defect it was
 * written for. Anything still present after this pass is rendered text or code.
 *
 * TWO FORMS, AND THE SECOND WAS ADDED BECAUSE A MUTATION SURVIVED. The first draft handled
 * only `title="..."`, with a note saying a `title={expr}` form was "left alone because
 * stripping a brace expression without lexing would risk deleting real JSX". That reasoning
 * is still right about nested JSX and template literals — and it left a hole that the
 * sweep found immediately:
 *
 *     moving the caveat to `title={data.dataset_caveat}` kept
 *     `toContain('{data.dataset_caveat}')` GREEN, because the RENDERED form is a
 *     SUBSTRING of the TOOLTIP form.
 *
 * So exactly the defect this helper exists to catch passed through it. The second pass
 * neutralises `title={a.b.c}` for a PLAIN MEMBER PATH only — the shape a moved render
 * takes — and still leaves a ternary, a template literal or nested JSX untouched.
 */
function withoutTooltipText(source: string): string {
  return source
    .replace(/title="[^"]*"/g, 'title=""')
    .replace(/title=\{[A-Za-z_$][\w$.?]*\}/g, 'title={}');
}

/**
 * The body of `function <name>(...)  { ... }`, brace-matched.
 *
 * Not a line range and not a regex: a component body contains braces in JSX expressions,
 * template literals and object literals, so only matching counts the real close. The
 * signature's own braces (destructured props and their inline type) sit INSIDE the
 * parameter list, so the scan waits for paren depth to return to 0 before taking the next
 * `{` as the start of the body.
 *
 * Throws rather than returning '' on a miss. A missing anchor that yields an empty slice is
 * how two `not.toContain` assertions went vacuously green in this repo; the pessimistic
 * default is to fail loudly.
 */
function functionBody(source: string, name: string): string {
  const needle = `function ${name}(`;
  const start = source.indexOf(needle);
  if (start === -1) throw new Error(`functionBody: "function ${name}(" not found in source`);
  if (source.indexOf(needle, start + 1) !== -1) {
    throw new Error(`functionBody: "function ${name}(" is not unique in source`);
  }

  let i = start + needle.length;
  let paren = 1;
  for (; i < source.length && paren > 0; i += 1) {
    if (source[i] === '(') paren += 1;
    else if (source[i] === ')') paren -= 1;
  }
  const bodyOpen = source.indexOf('{', i);
  if (bodyOpen === -1) throw new Error(`functionBody: no body brace for ${name}`);

  let depth = 0;
  for (let j = bodyOpen; j < source.length; j += 1) {
    if (source[j] === '{') depth += 1;
    else if (source[j] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(bodyOpen, j + 1);
    }
  }
  throw new Error(`functionBody: unbalanced braces for ${name}`);
}

const countBadges = (slice: string) => openingTags(slice, 'MockDataBadge').length;

/** Badges that can render a GREEN "Live" pill. `ProvenanceBadge` renders one on its live arm. */
const countLiveCapable = (slice: string) =>
  openingTags(slice, 'LiveDataBadge').length + openingTags(slice, 'ProvenanceBadge').length;

/**
 * Attribute matchers anchored on the ATTRIBUTE BOUNDARY, not on a substring.
 *
 * ADDED after a mutation survived. `expect(tag).toContain('integration=')` passed with the
 * real attribute renamed to `data-integration=`, because the substring is right there
 * inside the longer name — the prop was gone, the badge named nothing, and the gate was
 * green. Requiring whitespace before the name rejects any `*-integration=` prefix while
 * still matching whatever order the attributes are written in.
 */
const ATTR_INTEGRATION = /\sintegration="/;
const ATTR_SCOPE = /\sscope="illustrative"/;

/** Unique sorted members, so three independently-parsed lists can be compared as sets. */
const asSet = (ids: string[]) => Array.from(new Set(ids)).sort();

const matchAll = (source: string, re: RegExp) => Array.from(source.matchAll(re));

// ── The three independent statements of the SECTION population ────────────────────────

/** `type Section = 'attribution' | 'drift' | 'audit'` — maintained for TypeScript. */
function sectionsFromUnion(): string[] {
  const m = CODE.match(/type Section\s*=\s*([^;]+);/);
  if (!m) throw new Error('sectionsFromUnion: `type Section = ...` not found');
  return asSet(matchAll(m[1], /'([a-z-]+)'/g).map((x) => x[1]));
}

/** The `SECTIONS` array — maintained for the sub-nav strip the user clicks. */
function sectionsFromStrip(): string[] {
  const start = CODE.indexOf('const SECTIONS');
  if (start === -1) throw new Error('sectionsFromStrip: `const SECTIONS` not found');
  const end = CODE.indexOf('];', start);
  if (end === -1) throw new Error('sectionsFromStrip: unterminated SECTIONS array');
  return asSet(matchAll(CODE.slice(start, end), /\{\s*id:\s*'([a-z-]+)'/g).map((x) => x[1]));
}

/** `{section === 'x' && <YSection ...>}` — maintained for rendering. id -> component. */
function sectionRenderGuards(): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of matchAll(CODE, /section === '([a-z-]+)'\s*&&\s*<(\w+)/g)) {
    found.set(m[1], m[2]);
  }
  if (found.size === 0) throw new Error('sectionRenderGuards: no `section === ...` guards found');
  return found;
}

// ── The render walk ───────────────────────────────────────────────────────────────────

/** Every top-level `function Name(` in this file. The population for the walk. */
function componentsDefinedInFile(): Set<string> {
  const names = matchAll(CODE, /^function ([A-Z]\w*)\(/gm).map((m) => m[1]);
  if (names.length === 0) throw new Error('componentsDefinedInFile: no components parsed');
  return new Set(names);
}

/**
 * `root`'s body plus the body of every component defined in THIS FILE that it renders,
 * transitively. A breadth-first walk from the thing the render guard actually mounts.
 *
 * Returns the concatenated source. Throws on an unknown root rather than returning '',
 * because an empty slice makes every `not.toContain` below pass vacuously.
 */
function renderTree(root: string): string {
  const defined = componentsDefinedInFile();
  if (!defined.has(root)) {
    throw new Error(`renderTree: "${root}" is not a component defined in this file`);
  }
  const seen = new Set<string>();
  const queue: string[] = [root];
  const parts: string[] = [];
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    const body = functionBody(CODE, name);
    parts.push(body);
    for (const m of matchAll(body, /<([A-Z]\w*)[\s/>]/g)) {
      if (defined.has(m[1]) && !seen.has(m[1])) queue.push(m[1]);
    }
  }
  return parts.join('\n');
}

/**
 * What provenance each section's data HAS. The one DECLARED thing in this file, because no
 * artefact in the repo states it.
 *
 * TOTAL OVER THE DERIVED POPULATION IN BOTH DIRECTIONS (asserted below), so a fourth
 * section cannot pass this gate until someone decides what its data is, and a deleted
 * section cannot leave a stale row behind that keeps the arithmetic looking right.
 *
 *   'measured' — at least one live-capable badge, and NO unbadged fixture
 *   'fixture'  — at least one `MockDataBadge`, and NO live-capable badge. A green Live pill
 *                over a seeded PSI is the defect this arm exists to block.
 *   'mixed'    — both, on different cards. Attribution is mixed on purpose: the Shapley read
 *                and the Clarify job list are measured, the quality dimensions are not.
 */
const SECTION_PROVENANCE: Record<string, 'measured' | 'fixture' | 'mixed'> = {
  attribution: 'mixed',
  drift: 'fixture',
  audit: 'fixture',
};

describe('ModelExplainability — the sections are one derived population', () => {
  it('states the section set three independent ways and they agree', () => {
    const fromUnion = sectionsFromUnion();
    const fromStrip = sectionsFromStrip();
    const fromGuards = asSet([...sectionRenderGuards().keys()]);

    // A CARDINALITY PIN, not a floor. This read `toBeGreaterThanOrEqual(5)` until
    // 2026-11-16, which could not notice the adverse-action and counterfactual sections
    // being deleted — a floor only catches shrinkage below itself and five was the floor.
    // Exact membership means a deletion shows up in a diff and has to be argued for.
    expect(fromUnion).toEqual(['attribution', 'audit', 'drift']);

    expect(fromStrip).toEqual(fromUnion);
    expect(fromGuards).toEqual(fromUnion);
  });

  it('declares a provenance for every section and no section that does not exist', () => {
    // Both directions. A declared row for a deleted section is how a hand-kept list keeps
    // summing correctly while describing a surface that no longer exists.
    expect(asSet(Object.keys(SECTION_PROVENANCE))).toEqual(sectionsFromUnion());
  });

  it('marks every section with the provenance its data actually has', () => {
    const guards = sectionRenderGuards();
    const wrong: string[] = [];

    for (const id of sectionsFromUnion()) {
      const component = guards.get(id);
      expect(component, `section '${id}' has no render guard naming a component`).toBeTruthy();

      // The whole render tree, not just the guarded component's own body.
      const tree = renderTree(component as string);
      expect(tree.length, `${component} render tree sliced to nothing`).toBeGreaterThan(400);

      const fixtureBadges = countBadges(tree);
      const liveBadges = countLiveCapable(tree);

      switch (SECTION_PROVENANCE[id]) {
        case 'measured':
          if (liveBadges === 0) wrong.push(`${id}: measured but no live-capable badge`);
          if (fixtureBadges > 0) wrong.push(`${id}: measured but carries a Demo badge`);
          break;
        case 'fixture':
          if (fixtureBadges === 0) wrong.push(`${id}: fixture but no Demo badge`);
          // The sharp end: a Live pill over a seeded number.
          if (liveBadges > 0) wrong.push(`${id}: fixture but carries a live-capable badge`);
          break;
        case 'mixed':
          if (liveBadges === 0) wrong.push(`${id}: mixed but no live-capable badge`);
          if (fixtureBadges === 0) wrong.push(`${id}: mixed but no Demo badge`);
          break;
      }
    }

    // Named, not just counted: a bare `toHaveLength(0)` tells the next reader nothing about
    // which surface went unmarked.
    expect(wrong).toEqual([]);
  });
});

describe('ModelExplainability — the deleted blocks stay deleted, not re-badged', () => {
  // Identifier-shaped tokens only. A prose token such as "counterfactual" appears inside a
  // live `integration=` string that EXPLAINS the deletion, and that string is code, not a
  // comment, so `codeOnly` does not strip it — asserting on the word would fail on the
  // explanation of its own fix.
  const GONE_FROM_COMPONENT = [
    'AdverseSection',
    'CounterfactualSection',
    'data.adverseAction',
    'data.counterfactual',
    'data.lime',
    'data.anchor',
    'data.prompt',
    'data.response',
    'notice.credit_bureau',
    'notice.applicant_rights',
    'notice.cfpb_contact',
    'LimeFeature',
    'ShapValue',
    "tab === 'shap'",
    "tab === 'lime'",
    "tab === 'anchor'",
  ];

  const GONE_FROM_FIXTURES = [
    'ATTRIBUTION_FIXTURE',
    'ADVERSE_ACTION_FIXTURE',
    'COUNTERFACTUAL_FIXTURE',
    'AdverseActionNotice',
    'CounterfactualAnalysis',
    'LimeExplanation',
    'AnchorExplanation',
    'ShapExplanation',
    'shap_contribution',
    'credit_bureau',
    // NOT the bare word "applicant": `buildDrift` legitimately ships a drift driver called
    // "Applicant income distribution", so the bare token is a false positive on a surviving
    // fixture. Caught on first run of this gate. The notice's own identifiers are the
    // discriminating tokens.
    'applicant_rights',
    'cfpb_contact',
    'application_type',
  ];

  it('renders no LIME, Anchor, counterfactual or adverse-action block', () => {
    // Positive first, so this describe cannot pass by the component having been emptied or
    // renamed: the measured card must be there.
    expect(CODE).toContain('function FeatureAttributionPanel()');
    expect(CODE).toContain('<FeatureAttributionPanel />');

    for (const token of GONE_FROM_COMPONENT) {
      expect(CODE, `'${token}' is back on the explainability surface`).not.toContain(token);
    }
  });

  it('keeps no fixture for them in explainData.ts either', () => {
    // Positive: the module is still real and still feeds the three surviving populations.
    expect(DATA_CODE).toContain('QUALITY_DIMENSIONS_FIXTURE');
    expect(DATA_CODE).toContain('buildDrift');
    expect(DATA_CODE).toContain('buildDecisions');

    for (const token of GONE_FROM_FIXTURES) {
      expect(DATA_CODE, `'${token}' is back in explainData.ts`).not.toContain(token);
    }
  });

  it('carries no consumer phone number, by shape rather than by value', () => {
    // The deleted notice rendered a credit bureau's real address and phone. Asserted by
    // SHAPE, because writing the number into this file to prove it is gone would put it
    // back — the mistake this repo made with an SSN twice in one sweep.
    const TOLL_FREE = /1-8\d\d-\d{3}-\d{4}/;
    // The pattern is self-tested against a reserved fictional number, so a pattern that
    // matches nothing cannot pass as a clean result.
    expect('1-800-555-0199').toMatch(TOLL_FREE);
    expect(DATA_CODE).not.toMatch(TOLL_FREE);
    expect(CODE).not.toMatch(TOLL_FREE);
  });

  it('drops the three-method chooser with the two methods that were deleted', () => {
    // The `useState<'shap' | 'lime' | 'anchor'>` union, the `as const` button array and the
    // `tab === 'x'` guards were a second derived population in this gate. Offering a choice
    // between one measured method and two deleted ones is not a choice, so all three
    // statements of it are gone. Paired with a positive: the one method that remains is
    // reached without a chooser.
    expect(CODE).not.toMatch(/useState<[^>]*'shap'[^>]*>/);
    expect(CODE).not.toMatch(/\(\[[^\]]*'shap'[^\]]*\] as const\)/);
    expect(CODE).not.toMatch(/tab === '[a-z]+'/);
    expect(functionBody(CODE, 'AttributionSection')).toContain('<FeatureAttributionPanel />');
  });
});

describe('ModelExplainability — the attribution card is measured and self-verifying', () => {
  const panel = () => functionBody(CODE, 'FeatureAttributionPanel');

  it('reaches the real route through the client, once, and never polls it', () => {
    const body = panel();
    expect(body).toContain('governSageMakerApi.featureAttribution(ATTRIBUTION_INSTANCE)');
    // A single mount-time read. The empty dependency array is the whole guarantee: 2^n real
    // InvokeEndpoint calls per render would be billed per render.
    expect(body).toMatch(/\}, \[\]\);/);
    expect(body).not.toContain('setInterval');
    expect(body).not.toContain('setTimeout');
  });

  it('names the route as the badge source, and the client really has that route', () => {
    expect(CODE).toContain("const ATTRIBUTION_API = '/govern/sagemaker/feature-attribution';");
    // An INDEPENDENT population: the client is maintained for the app. A rename there with
    // the constant left behind would go red here rather than 404 in a browser.
    expect(CLIENT_CODE).toContain('/api/v1/govern/sagemaker/feature-attribution');
    expect(CLIENT_CODE).toContain('featureAttribution:');
  });

  it('badges all three arms, with the route as the source', () => {
    const tags = openingTags(panel(), 'ProvenanceBadge');
    // Positive: exactly one, so the per-tag assertions cannot pass vacuously.
    expect(tags).toHaveLength(1);
    const tag = tags[0];
    // `loading` must be passed, or the reading state collapses onto "not connected" and the
    // surface tells the customer their account is not wired for the first seconds of every
    // visit. `source` must be the route, not a service nickname.
    expect(tag).toContain('loading={loading && !data}');
    expect(tag).toContain('live={!!measured}');
    expect(tag).toContain('source={ATTRIBUTION_API}');
    expect(tag).toMatch(ATTR_INTEGRATION);
  });

  it('renders the efficiency gap, which is the self-verification', () => {
    const body = panel();
    // It must be READ off the response ...
    expect(body).toContain('const gap = measured?.efficiency_gap;');
    // ... and RENDERED. The Shapley efficiency axiom requires sum(phi) == f(x) -
    // f(baseline); a non-zero gap means the computation is WRONG rather than imprecise,
    // because there is no sampling here to be imprecise about. Fetching it and not showing
    // it leaves a reader with numbers that merely look right.
    expect(body).toContain("{typeof gap === 'number' ? gap.toExponential(2) : 'not reported'}");
    // And it must survive having every tooltip value removed, i.e. it is on screen.
    expect(withoutTooltipText(body)).toContain('gap.toExponential(2)');
    // The verdict is rendered too, not just the number.
    expect(withoutTooltipText(body)).toContain('exact — axiom holds');
  });

  it('classifies the gap against a NAMED float tolerance, not a zero compare', () => {
    // MEASURED 2026-11-16 by driving the route: `efficiency_gap` came back as
    // 1.1102230246251565e-16 — one double-precision epsilon (2^-53) from summing four
    // doubles, not an error. A `=== 0` test would paint a provably correct computation red
    // and tell the reader not to trust it, which is the opposite of the intent.
    expect(CODE).toContain('const EFFICIENCY_TOLERANCE = 1e-9;');
    expect(panel()).toContain('Math.abs(gap) <= EFFICIENCY_TOLERANCE');
    expect(panel()).not.toContain('gap === 0');
    // The tolerance is DISCLOSED on screen rather than hidden in the source.
    expect(withoutTooltipText(panel())).toContain('EFFICIENCY_TOLERANCE.toExponential(0)');
  });

  it('renders the baseline beside the value it is contrasted with', () => {
    const body = withoutTooltipText(panel());
    // phi is defined relative to a reference point and every attribution changes with it,
    // so a Shapley value without its baseline is not a weaker statement — it is not a
    // statement. Per feature, and for the prediction.
    expect(body).toContain('{a.value}');
    expect(body).toContain('{a.baseline_value}');
    expect(body).toContain('measured.baseline.join');
    expect(body).toContain('measured.baseline_prediction');
  });

  it('renders the dataset caveat VISIBLY, not in a tooltip', () => {
    const body = panel();
    // "SageMaker really computed this" and "this tells you about production" are different
    // claims and the first is easy to present as the second. A `title=` is not a substitute
    // for a visible marker; this repo has shipped that substitution before.
    expect(body).toContain('{data.dataset_caveat}');
    expect(withoutTooltipText(body)).toContain('{data.dataset_caveat}');
    expect(withoutTooltipText(body)).toContain('Real attributions, synthetic features');

    // ABOVE the state branch, so there is no state in which a reader reaches the numbers
    // without passing it. Same device as the Clarify scope line, and for the same reason:
    // the old sentence was only visible in one of three states.
    const caveatAt = body.indexOf('{data.dataset_caveat}');
    const branchAt = body.indexOf('{loading && !data ?');
    expect(caveatAt).toBeGreaterThan(-1);
    expect(branchAt).toBeGreaterThan(-1);
    expect(caveatAt).toBeLessThan(branchAt);
  });

  it('renders the explained prediction from the response, not from a fixture', () => {
    const body = withoutTooltipText(panel());
    // This card used to render a fabricated prompt AND a fabricated completion under this
    // label — the sharpest block on the old surface, because it had the shape of a captured
    // inference. Both predictions and both points are measured now.
    expect(body).toContain('Explained prediction');
    expect(body).toContain('measured.instance_prediction');
    expect(body).toContain('measured.instance.join');
  });

  it('says which model it explains, because it is NOT the one in the selector', () => {
    const body = withoutTooltipText(panel());
    // The deleted fixture came out of `MODEL_EXPLAINABILITY[modelId]`, so it implicitly
    // claimed to be about whatever the model pill was set to. The measured read cannot: it
    // explains ONE deployed SageMaker endpoint while the selector lists Bedrock foundation
    // models. Publishing exact Shapley values for an XGBoost endpoint under a heading a
    // reader has just set to "Claude Opus 4.7" is a sharper version of the same mistake the
    // invented values were — the numbers would be real and the subject wrong.
    expect(body).toContain('Not the model selected above');
    // Read off the response rather than hard-coded, so the named endpoint cannot drift from
    // the one that was actually invoked.
    expect(body).toContain('{measured.source}');
  });

  it('renders live:false as UNMEASURED, never as zeroes', () => {
    const body = panel();
    // THE NARROWING IS THE GUARANTEE. `measured` is non-null only when the payload answered
    // AND says it is live, so no path can render an attribution out of a refusal arm. A
    // plain `live` boolean would leave `data` nullable at every use site and invite a
    // `data!`, which is exactly how an empty list becomes a row of zeroes on screen.
    expect(body).toContain('const measured = data && data.live === true ? data : null;');
    // The attributions are read through that handle and nothing else.
    expect(body).toContain('measured.attributions.map(');
    expect(body).not.toContain('data.attributions.map(');

    // And the not-live arm says what it is, including the reason zeroes are not shown.
    const visible = withoutTooltipText(body);
    expect(visible).toContain('Feature attribution unmeasured');
    expect(visible).toContain('{data?.note ??');
    expect(visible).toContain('No attribution is rendered as zero');
  });
});

describe('ModelExplainability — the live badges state their scope where they render', () => {
  const clarify = () => functionBody(CODE, 'ClarifyJobsPanel');
  const SCOPE = 'Clarify job list and status only';
  /** The sentence that followed it until 2026-11-16, and that went false. */
  const STALE_SCOPE = 'Every feature attribution below it';

  it('renders a live badge at all (the premise of the rest of this block)', () => {
    expect(openingTags(clarify(), 'LiveDataBadge').length).toBe(1);
  });

  it('carries the scope statement as RENDERED text, not only as a tooltip', () => {
    const body = clarify();
    // Positive: the statement exists.
    expect(body).toContain(SCOPE);
    // And it survives having every tooltip value removed, so it is on screen. Reverting to
    // the tooltip-only form fails HERE and nowhere else.
    expect(withoutTooltipText(body)).toContain(SCOPE);
  });

  it('scopes the live read in every state, including when the job table renders', () => {
    const body = clarify();
    const scopeAt = body.indexOf(SCOPE);
    const ternaryAt = body.indexOf('{loading ?');
    expect(scopeAt).toBeGreaterThan(-1);
    expect(ternaryAt).toBeGreaterThan(-1);
    // Above the loading/empty/table ternary == unconditional. The old sentence lived INSIDE
    // the empty-state arm, so it vanished for any account that actually had Clarify jobs.
    expect(scopeAt).toBeLessThan(ternaryAt);
  });

  it('does not restate the scope inside the empty state, which would be a second copy', () => {
    const body = clarify();
    const emptyFrom = body.indexOf("jobs.length === 0 ?");
    const emptyTo = body.indexOf('<table', emptyFrom);
    expect(emptyFrom).toBeGreaterThan(-1);
    expect(emptyTo).toBeGreaterThan(emptyFrom);

    const emptyState = body.slice(emptyFrom, emptyTo);
    // Paired: the empty state must still say the state-specific half ...
    expect(emptyState).toContain('No SageMaker Clarify explainability jobs found');
    // ... and must not duplicate the unconditional scope line above it.
    expect(emptyState).not.toContain(SCOPE);
  });

  it('no longer RENDERS the scope sentence that went false', () => {
    // The position of this sentence was gated and its CONTENT was not, so it survived the
    // arrival of a measured attribution while claiming every attribution was illustrative.
    // Over CODE, so the docblock's deliberate quotation of it does not satisfy the check.
    expect(withoutTooltipText(CODE)).not.toContain(STALE_SCOPE);
    // Paired positive on the same line of the surface: a replacement really is rendered.
    expect(withoutTooltipText(clarify())).toContain('separate measured read with their own badge');
  });
});

describe('ModelExplainability — every badge names what would make it measured', () => {
  it('gives each MockDataBadge an integration=', () => {
    const tags = openingTags(CODE, 'MockDataBadge');
    // A CARDINALITY PIN. This read `toBeGreaterThanOrEqual(10)` until 2026-11-16, which
    // could not notice six badges leaving with the blocks they marked — and a floor on a
    // count that is supposed to FALL is a gate pointing the wrong way. Four remain: the
    // Clarify not-live arm, the quality dimensions, the drift section and the audit trail.
    expect(tags).toHaveLength(4);
    for (const tag of tags) {
      expect(tag, 'a MockDataBadge states no missing integration').toMatch(ATTR_INTEGRATION);
    }
  });

  it('scopes the one fixture card left in the attribution section', () => {
    // So the pill reads "Demo · illustrative" rather than a bare "Demo", beside a card that
    // now really is measured. The attribute BOUNDARY, not a substring: a mutation proved
    // `toContain('scope=')` is satisfied by `data-scope=`.
    const tags = openingTags(functionBody(CODE, 'QualityDimensionsCard'), 'MockDataBadge');
    expect(tags).toHaveLength(1);
    expect(tags[0]).toMatch(ATTR_SCOPE);
    expect(tags[0]).toMatch(ATTR_INTEGRATION);
  });

  it('keeps the superseded tooltip decision marked as superseded, in order', () => {
    // The claim being corrected lives in a COMMENT, so `codeOnly` would strip claim and
    // correction alike and a `not.toContain` could never fail. Assert on ORDER over RAW.
    const marker = RAW.indexOf('SUPERSEDED IN PART 2026-11-15');
    const stale = RAW.indexOf('the Clarify method footer');
    expect(marker).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(stale);
  });

  it('keeps the superseded scope sentence marked as superseded, in order', () => {
    // Same device, newer claim: the docblock quotes the sentence that went false, which a
    // correct correction must do, so absence is the wrong test and order is the right one.
    //
    // THE MARKER IS THE HEADER'S, NOT THE INLINE COMMENT'S, and that is not arbitrary. The
    // first draft of this test asserted `'REWRITTEN 2026-11-16'` (the JSX comment above the
    // replaced element) and FAILED at 18644 < 9886 — because the stale sentence's FIRST
    // appearance is in the file header, 8,700 characters earlier, where the lesson is drawn.
    // A supersession marker has to lead the EARLIEST quotation of what it supersedes, so a
    // reader scrolling from the top meets the correction first.
    const marker = RAW.indexOf('THE ATTRIBUTIONS ARE MEASURED NOW');
    const stale = RAW.indexOf('Every feature attribution below it');
    expect(marker).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(stale);
    // The inline marker must exist too, at the element it explains.
    expect(RAW).toContain('REWRITTEN 2026-11-16');
  });
});
