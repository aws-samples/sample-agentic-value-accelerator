/**
 * THE MODEL MANAGEMENT TAB IA: LIFECYCLE ORDER, AND NOT ONE BROKEN LINK.
 *
 * On 2026-11-03 all eight tab ids in `ModelManagement.tsx` were replaced with seven in
 * lifecycle order (overview, inventory, evaluate, approve, operate, enforce, evidence).
 * Renaming a tab id is the kind of change `tsc` is completely blind to: every id travels
 * as a `?tab=` STRING from files that never import this module, so a rename compiles
 * cleanly and silently lands eleven inbound links on the default tab.
 *
 * WHAT THIS FILE DEFENDS, and why each one is a VALUE assertion:
 *
 *   1. EVERY OLD ID STILL RESOLVES. Measured by grep on 2026-11-03, SIXTEEN call sites in
 *      eleven files outside this module deep-link into `/govern/models?tab=`. They were not
 *      edited; TAB_ALIASES is the entire reason they work. Each is pinned below WITH its
 *      file and line, resolved through the real `resolveModelTab`, and asserted to reach
 *      the tab AND sub-tab it reached before the rename — not merely "some tab".
 *      Five of the sixteen were ALREADY DEAD before this change and now resolve; the
 *      census carries that per row, because "the alias map preserved eleven links" and
 *      "the alias map preserved eleven and repaired five" are different claims.
 *
 *   2. THE FIXTURE CROSSES THE BRANCH. The failure mode this repo keeps hitting is a
 *      fixture that cannot fail: an alias test where the old and new ids are the same
 *      string passes whether or not the map exists. So every old id is additionally
 *      asserted NOT to be a canonical id — if someone "fixes" a broken link by renaming a
 *      tab back to its old name, that assertion goes red and this gate still means
 *      something.
 *
 *   3. AN UNRECOGNISED ID IS ANNOUNCED. `?tab=approvals` must fall back AND say so. The
 *      precedent is one layer down: `presetForStage` in `dossier/modelListDerive.ts`
 *      rendered all 134 models captioned "All models" for `?stage=gated`, under a url that
 *      still claimed a filter. Falling back is right; falling back quietly is the defect.
 *
 *   4. THE THREE-LEVEL OVERVIEW SURVIVED THE MERGE. `pipeline` and `dashboard` collapsed
 *      into one tab, and the drill-down (`?stage=` -> list, `?model=` -> dossier) had to
 *      come through intact at all three levels with its MODEL > STAGE > LEVEL 1 precedence.
 *
 *   5. THE ENFORCE TAB STATES THE GAP AND DOES NOTHING ELSE. It renders `ENFORCE_GAP` by
 *      interpolation rather than restating it, and it performs no write — the tab is a
 *      finding, not a half-built control.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * SUPERSEDED IN PART ON 2026-11-10 — THE MERGE OF POINT 4 WAS UNDONE, AND THE ALIAS
 * CONTRACT FLIPPED DIRECTION
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * The user asked for the split back: "i also think we need a dashboard in the module, and
 * model pipline can be its own tab right or should that become a dashboard instead of
 * overview". Dashboard and Pipeline are separate tabs now, so:
 *
 *   · THE BAR IS EIGHT WIDE, NOT SEVEN, and `overview` IS NOT AN ID AT ALL. Every "seven
 *     tabs" claim in this file is superseded by the count below; the CLAIM those gates made
 *     — the bar's order is the control loop — is unchanged and is now asserted against the
 *     module's own transition table rather than against a hand-typed tuple, because two of
 *     the eight tabs are not rungs of anything.
 *
 *   · THE ALIAS MAP POINTS THE OTHER WAY FOR THREE NAMES. `pipeline` and `dashboard` were
 *     aliases TO `overview`; they are canonical ids and `overview` is the alias. That makes
 *     point 2's branch-crossing assertion ("not one of them is still a tab id") FALSE as
 *     written for two of its own rows, so the fixture is split in two — `OLD_TAB_IDS` for
 *     the seven that are aliases, `PROMOTED_IDS` for the two that were and are not — and
 *     the branch is now crossed in BOTH directions. The nine names are the same nine; only
 *     which registry each one lives in changed.
 *
 *   · THE LANDING NO LONGER HOLDS THE BOARD. `/govern/models` renders the dashboard alone;
 *     `ModelLoopView` and the two-view strip moved into `ViewBody`'s `case 'pipeline':`.
 *     The three drill levels and their MODEL > STAGE > LEVEL 1 precedence stayed on the
 *     landing, which is still the only component that reads `?stage=`.
 *
 * MUTATIONS RUN AGAINST THIS FILE: see the report for the table. Every assertion here was
 * confirmed to go RED against a deliberate break before being kept.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  EVIDENCE_SUB_TABS,
  EVIDENCE_SUB_TAB_DEFAULT,
  MODEL_ROUTE_VIEWS,
  MODEL_TABS,
  NEXT_STEPS,
  OPS_SUB_TABS,
  OPS_SUB_TAB_DEFAULT,
  ROUTABLE_TAB_IDS,
  TAB_ALIASES,
  TAB_DEFAULT,
  evidenceSubTabParam,
  isEvidenceSubTabId,
  isOpsSubTabId,
  modelHref,
  opsSubTabParam,
  resolveEvidenceSubTab,
  resolveModelTab,
  resolveOpsSubTab,
  type ModelRouteView,
  type ModelTabId,
} from '../components/govern/ModelManagement';
import {
  EVAL_SUB_TABS,
  EVAL_SUB_TAB_DEFAULT,
  EVAL_SUB_TAB_PARAM,
  evalSubTabParam,
  resolveEvalSubTab,
} from '../components/govern/deploymentGateData';
import { ENFORCE_GAP } from '../components/govern/loop/modelLoopDerive';
import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const CODE = codeOnly(readFileSync(join(GOVERN, 'ModelManagement.tsx'), 'utf8'));

/**
 * The text between `open` and the matching close, or '' when `open` is absent.
 *
 * Every slice assertion below is paired with a length check, because an assertion over an
 * empty slice is unfailable — `expect('').not.toContain(x)` passes for every x, which is
 * the quietest possible way for a gate to stop gating.
 */
function slice(source: string, open: string, close: string): string {
  const start = source.indexOf(open);
  if (start === -1) return '';
  const end = source.indexOf(close, start + open.length);
  return source.slice(start, end === -1 ? source.length : end + close.length);
}

/** One top-level `function Name(...)` declaration, to the start of the next one. */
function fnBody(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) return '';
  const next = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

/**
 * The text from `open` up to (not including) `close`.
 *
 * Needed for the two EXPORTED components, which `fnBody` cannot bound: its `\nfunction `
 * terminator does not match `export function` or `export default function`, so a slice of
 * the landing would have run on through the workspace shell and every exclusivity
 * assertion below would have been satisfied by the wrong component.
 *
 * BOTH ANCHORS MUST BE CODE. An anchor in a comment is deleted by `codeOnly` before this
 * ever runs, `indexOf` returns -1, and the slice silently becomes the whole rest of the
 * file — which is how the analysis-tools gate in test_model_dashboard_tab once asserted
 * on a component it was never about. Every slice here is paired with a length check.
 */
function section(source: string, open: string, close: string): string {
  const start = source.indexOf(open);
  if (start === -1) return '';
  const end = source.indexOf(close, start + open.length);
  return source.slice(start, end === -1 ? source.length : end);
}

/** `/govern/models` — the overview landing, alone. */
const LANDING = section(
  CODE, 'export default function ModelManagement()', 'export function ModelWorkspace(',
);
/** `/govern/models/<view>` — the sub-route shell, alone. */
const WORKSPACE = section(CODE, 'export function ModelWorkspace(', 'export type ToolId');
/** The one `switch` that maps a route to a body. */
const VIEW_BODY = section(CODE, 'function ViewBody(', 'const MODEL_LANDING_SOURCES');
/**
 * `case 'pipeline':` — the arm the seven-stage board moved INTO on 2026-11-10.
 *
 * Bounded by the next arm rather than by the end of the switch, so an assertion scoped
 * here cannot be satisfied by `case 'runtime':` sitting underneath it. Paired with a
 * length check at every use, for the reason `section` above gives.
 *
 * `section`, not `slice`: `slice` INCLUDES its close anchor, so the arm would carry the
 * first line of the runtime arm and "it is bounded" could not be asserted by checking the
 * anchor is absent. Both helpers return '' for a missing open anchor and the whole
 * remainder for a missing close one, which is why the bound is checked rather than assumed.
 */
const PIPELINE_ARM = section(VIEW_BODY, "case 'pipeline':", "case 'runtime':");

// ════════════════════════════════════════════════════════════════════════════════
// 1. The tab list IS the lifecycle, and the default is its first rung
// ════════════════════════════════════════════════════════════════════════════════

describe('eight tabs, six of which are the order the control loop runs', () => {
  /**
   * SUPERSEDES the seven-wide tuple this asserted until 2026-11-10:
   *
   *   ['overview', 'inventory', 'evaluate', 'approve', 'operate', 'enforce', 'evidence']
   *
   * which in turn superseded the eight-wide pre-2026-11-03 bar (Pipeline, Dashboard,
   * Registry, Availability, Evaluations, Explainability, Compliance, Operations — eight
   * tabs whose sequence contradicted the seven-stage loop drawn on the first of them).
   *
   * Still an ordered tuple, because the ORDER of the bar is the product. But the TITLE of
   * the old gate — "is exactly the lifecycle sequence" — is no longer true of the whole
   * list and saying it would be the easy lie here: `dashboard` is a verdict surface and
   * `pipeline` is the board that draws the stages. Neither is a rung. The sequence claim
   * therefore moved to its own test below, over the six tabs that ARE rungs, and it is
   * DERIVED from the module's transition table instead of being typed out twice.
   */
  it('is exactly the bar, in order, with its width pinned', () => {
    expect([...MODEL_TABS]).toEqual([
      'dashboard', 'pipeline', 'inventory', 'evaluate', 'approve', 'operate', 'enforce',
      'evidence',
    ]);
    // A cardinality pin beside the tuple: `toEqual` already covers it, and it is restated
    // because the width is the number every "seven tabs" claim in this module keyed off.
    expect(MODEL_TABS).toHaveLength(8);
  });

  /**
   * THE LIFECYCLE SEQUENCE, DERIVED — not a second hand-typed copy of the tuple above.
   *
   * `NEXT_STEPS` is the module's own transition table (`Record<ModelRouteView, NextStep |
   * null>`, exhaustive by `satisfies`), and each entry names the section the loop moves to
   * NEXT. Walking it from `inventory` therefore reconstructs the loop from a population
   * that is independent of `MODEL_TABS`: reorder the bar and this goes red, re-point a
   * step and this goes red, and neither list can be quietly shrunk to match the other
   * because the walk is bounded by the bar's own width.
   *
   * The two tabs the walk does NOT visit are asserted by NAME at the end. That is the
   * accounting identity: every tab is either a rung of the loop or one of the two the
   * 2026-11-10 split created, so a ninth tab added without a place in either goes red.
   */
  it('the six stage-bearing tabs ARE the loop, walked from the transition table', () => {
    const chain: string[] = [];
    let at: ModelRouteView = 'inventory';
    for (let i = 0; i <= MODEL_TABS.length; i += 1) {
      chain.push(at);
      const step = NEXT_STEPS[at];
      // `toBeTruthy` rather than `not.toBeNull`: the latter PASSES on `undefined` against
      // the installed vitest, so a deleted entry would read as "this section has a step".
      expect(step, `${at} must offer a next move`).toBeTruthy();
      const next: string = step!.target.tab;
      expect(MODEL_TABS as readonly string[], `${at} -> ${next}`).toContain(next);
      if (next === TAB_DEFAULT) break;
      at = next as ModelRouteView;
    }
    expect(chain).toEqual([
      'inventory', 'evaluate', 'approve', 'operate', 'enforce', 'evidence',
    ]);
    // ...and the last hop closes the loop on the front door, which is where the acts are.
    expect(NEXT_STEPS.evidence.target.tab).toBe(TAB_DEFAULT);

    // THE TWO TABS THAT ARE NOT RUNGS, named. Derived by subtraction from `MODEL_TABS`, so
    // this is the assertion a ninth tab has to get past.
    const offLoop = (MODEL_TABS as readonly string[]).filter((t) => !chain.includes(t));
    expect(
      offLoop,
      'a tab that is neither a rung of the loop nor one of the two the split created',
    ).toEqual(['dashboard', 'pipeline']);
  });

  it('the front door is first AND is the default', () => {
    // SUPERSEDES `'overview'` on both lines, 2026-11-10. The front door did not MOVE: the
    // id was renamed and the board was lifted off it, and `overview` is the alias that
    // points here — asserted below so the rename cannot be read as a relocation.
    expect(MODEL_TABS[0]).toBe('dashboard');
    expect(TAB_DEFAULT).toBe('dashboard');
    // Pinned so a future reorder cannot leave the two disagreeing. (Before 2026-11-03 the
    // default was `dashboard` and it was the SECOND tab, so an unparameterised url landed
    // past the front door. The name is the same; the position is what was wrong.)
    expect(TAB_DEFAULT).toBe(MODEL_TABS[0]);
    expect(resolveModelTab('overview', null).tab).toBe(TAB_DEFAULT);
  });

  it('has no duplicate ids', () => {
    expect(new Set(MODEL_TABS).size).toBe(MODEL_TABS.length);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 2. THE ALIAS MAP — the contract that keeps every pre-rename link alive
// ════════════════════════════════════════════════════════════════════════════════

/**
 * The eight ids the tab bar carried before 2026-11-03, read directly out of the file's own
 * `type Tab` union at the time, and the tab + sub each one must still reach.
 *
 * `sub: null` means "the owning tab's default", which is how the url expresses it.
 */
const OLD_TAB_IDS: { old: string; tab: ModelTabId; sub: string | null }[] = [
  // SPLIT IN TWO ON 2026-11-10, AND THE SPLIT IS THE POINT.
  //
  // This list carried EIGHT rows — the eight ids the bar had before 2026-11-03, including
  // `pipeline` and `dashboard`. Those two were promoted to canonical tab ids and `overview`
  // became the alias in their place, so the list is seven rows now and the two promoted
  // names live in `PROMOTED_IDS` below. The same nine names are still accounted for; only
  // the registry each one lives in changed, which `HISTORICAL_TAB_IDS` pins as a sum.
  //
  // Keeping them in ONE list would have broken the branch-crossing gate below rather than
  // re-pointing it: a row here is asserted to be an alias and NOT a tab, and for `pipeline`
  // and `dashboard` both halves of that are now false.
  { old: 'overview', tab: 'dashboard', sub: null },
  { old: 'registry', tab: 'inventory', sub: null },
  { old: 'availability', tab: 'operate', sub: 'availability' },
  { old: 'evaluations', tab: 'evaluate', sub: null },
  { old: 'explainability', tab: 'evidence', sub: null },
  { old: 'compliance', tab: 'evidence', sub: 'governance' },
  { old: 'operations', tab: 'operate', sub: null },
];

/**
 * The two ids that were ALIASES and are now canonical tabs.
 *
 * They are asserted here rather than dropped, for the reason the alias census exists at
 * all: both names were live links before the split (`pipeline` and `dashboard` pointed at
 * `overview`), so promoting them must not strand them. The assertions are the MIRROR of the
 * `OLD_TAB_IDS` ones — in `MODEL_TABS`, not in `TAB_ALIASES`, resolving to themselves with
 * no rewrite — which is what keeps the fixture crossing the branch in both directions.
 */
const PROMOTED_IDS = ['pipeline', 'dashboard'] as const;

describe('the alias map keeps the old ids working', () => {
  it('every one of the seven aliased old ids resolves to its new home', () => {
    for (const { old, tab, sub } of OLD_TAB_IDS) {
      const r = resolveModelTab(old, null);
      expect(r.tab, `?tab=${old}`).toBe(tab);
      expect(r.sub, `?tab=${old} sub`).toBe(sub);
      expect(r.unrecognized, `?tab=${old} must not be rejected`).toBeNull();
      expect(r.aliasedFrom, `?tab=${old} must report its alias`).toBe(old);
    }
    // CARDINALITY PIN, superseding `toBe(8)`. There is no mechanical population for "ids
    // this bar used to carry" — it is history — so the only device that stops a row being
    // deleted along with its own check is the count, and the two counts are pinned as a
    // SUM so moving a name between the two lists cannot change the total unnoticed.
    expect(OLD_TAB_IDS.length, 'seven aliases: the eight pre-2026-11-03 ids, minus the '
      + 'two promoted on 2026-11-10, plus `overview` which they displaced').toBe(7);
    expect(PROMOTED_IDS.length).toBe(2);
    const historical = [...OLD_TAB_IDS.map((o) => o.old), ...PROMOTED_IDS];
    expect(new Set(historical).size, 'a name in both lists').toBe(9);
  });

  it('every PROMOTED id resolves to itself, canonically and with no rewrite', () => {
    // The other half of the 2026-11-10 flip. These two used to arrive here as aliases and
    // be rewritten; they are the destination now, so a rewrite would burn a history entry
    // on every arrival and the address bar would disagree with nothing.
    for (const id of PROMOTED_IDS) {
      const r = resolveModelTab(id, null);
      expect(r.tab, `?tab=${id}`).toBe(id);
      expect(r.unrecognized, `?tab=${id}`).toBeNull();
      expect(r.aliasedFrom, `?tab=${id} is not an alias any more`).toBeNull();
      expect(r.rewrite, `?tab=${id} must be served as it was asked for`).toBe(false);
    }
  });

  it('AND NOT ONE OF THEM IS STILL A TAB ID — the fixture crosses the branch', () => {
    // THE WHOLE POINT. A map whose keys are also its values cannot fail: delete
    // TAB_ALIASES entirely and `resolveModelTab('registry')` would still answer
    // 'registry' if 'registry' were a canonical id. Every old id must be gone from
    // MODEL_TABS for the first assertion above to be testing the map at all.
    for (const { old } of OLD_TAB_IDS) {
      expect(MODEL_TABS as readonly string[], `${old} must no longer be a tab`)
        .not.toContain(old);
      expect(Object.keys(TAB_ALIASES), `${old} must be aliased`).toContain(old);
    }
    // RE-EXPRESSED 2026-11-10, BECAUSE THE OLD FORM BECAME FALSE FOR TWO OF ITS OWN ROWS.
    // It looped nine names and asserted every one was absent from `MODEL_TABS`; `pipeline`
    // and `dashboard` are tabs now, so that assertion had to go — and the PROPERTY it
    // bought (a fixture that cannot pass vacuously) has to survive it. The property is the
    // same one stated as a disjointness: the two registries must not overlap, each of the
    // nine historical names must be in exactly one of them, and `overview` specifically
    // must be on the alias side.
    for (const id of PROMOTED_IDS) {
      expect(MODEL_TABS as readonly string[], `${id} is a canonical tab now`).toContain(id);
      expect(Object.keys(TAB_ALIASES), `${id} must not ALSO be an alias`).not.toContain(id);
    }
    const overlap = Object.keys(TAB_ALIASES)
      .filter((k) => (MODEL_TABS as readonly string[]).includes(k));
    expect(
      overlap,
      'an alias that shadows a tab is dead code — `resolveModelTab` checks MODEL_TABS '
      + 'first — that reads as the live contract',
    ).toEqual([]);
    expect(Object.keys(TAB_ALIASES), 'overview must be the alias now').toContain('overview');
    expect(MODEL_TABS as readonly string[], 'overview must not be a tab').not.toContain('overview');
  });

  it('no alias shadows a canonical tab id', () => {
    for (const key of Object.keys(TAB_ALIASES)) {
      expect(MODEL_TABS as readonly string[], `alias ${key} shadows a tab`).not.toContain(key);
    }
  });

  it('every alias points at a tab that exists, and at a sub-tab that tab owns', () => {
    // The discriminated `TabTarget` union makes a wrong pairing a compile error. This is
    // the value half: a cast, an `as any` or a widened annotation would get past `tsc`.
    const subsByTab: Record<string, readonly string[]> = {
      evaluate: EVAL_SUB_TABS,
      operate: OPS_SUB_TABS,
      evidence: EVIDENCE_SUB_TABS,
    };
    for (const [key, target] of Object.entries(TAB_ALIASES)) {
      expect(MODEL_TABS as readonly string[], `alias ${key} target`).toContain(target.tab);
      const sub = 'sub' in target ? target.sub : undefined;
      if (sub !== undefined) {
        expect(subsByTab[target.tab] ?? [], `alias ${key} -> ${target.tab}?sub=${sub}`)
          .toContain(sub);
      }
    }
    expect(Object.keys(TAB_ALIASES).length).toBeGreaterThanOrEqual(8);
  });

  it('ROUTABLE_TAB_IDS is the canonical ids plus the aliases, with nothing invented', () => {
    expect(ROUTABLE_TAB_IDS).toEqual([...MODEL_TABS, ...Object.keys(TAB_ALIASES)]);
    expect(new Set(ROUTABLE_TAB_IDS).size).toBe(ROUTABLE_TAB_IDS.length);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 3. THE SIXTEEN INBOUND DEEP LINKS, each pinned to its file and line
// ════════════════════════════════════════════════════════════════════════════════

/**
 * THE COMPLETE CENSUS, and the method matters more than the count.
 *
 * Measured 2026-11-03 by `grep -rE '/govern/models\?tab=([a-z-]+)(&sub=([a-z-]+))?'` over
 * `frontend/src`, i.e. by matching the URL SHAPE rather than by searching for the ids that
 * had been reported. That distinction found five call sites a targeted grep missed, and all
 * five turn out to have been BROKEN already (see `WAS` below). None of these files was
 * edited; `TAB_ALIASES` is the only thing pointing them anywhere.
 *
 * `was` is what the link did BEFORE the 2026-11-03 rename, so this table doubles as the
 * evidence that the sub-tab shortcut half of the alias map is a fix and not decoration:
 * `dead` means `TAB_IDS.includes(...)` was false and the url silently rendered `dashboard`
 * — which `deploymentGateData.ts:76-78` had independently measured and written down for
 * one of the five.
 */
const INBOUND_LINKS: {
  from: string; url: string; tab: ModelTabId; sub: string | null; was: 'worked' | 'dead';
}[] = [
  // ?tab=evaluations -> evaluate
  { from: 'AgentCoreEvaluations.tsx:191', url: 'evaluations', tab: 'evaluate', sub: null, was: 'worked' },
  { from: 'HallucinationDetection.tsx:451', url: 'evaluations', tab: 'evaluate', sub: null, was: 'worked' },
  { from: 'UnifiedGuide.tsx:1137', url: 'evaluations', tab: 'evaluate', sub: null, was: 'worked' },
  // ?tab=explainability -> evidence (default sub IS explainability, so no sub is carried)
  { from: 'BiasFairness.tsx:69', url: 'explainability', tab: 'evidence', sub: null, was: 'worked' },
  { from: 'safetyCaseData.ts:209', url: 'explainability', tab: 'evidence', sub: null, was: 'worked' },
  { from: 'safetyData.ts:43', url: 'explainability', tab: 'evidence', sub: null, was: 'worked' },
  { from: 'safetyData.ts:49', url: 'explainability', tab: 'evidence', sub: null, was: 'worked' },
  // ?tab=operations -> operate. NOT in the brief for this change; found by the shape grep.
  { from: 'GovernanceCommandCenter.tsx:744', url: 'operations', tab: 'operate', sub: null, was: 'worked' },
  { from: 'RagEvaluations.tsx:255', url: 'operations', tab: 'operate', sub: null, was: 'worked' },
  { from: 'safetyData.ts:87', url: 'operations', tab: 'operate', sub: null, was: 'worked' },
  { from: 'safetyData.ts:89', url: 'operations', tab: 'operate', sub: null, was: 'worked' },
  // ── the five that were ALREADY BROKEN and now resolve ──
  // Link text: "Bias & fairness testing has its own tab →" / "Bias & Fairness".
  { from: 'ModelExplainability.tsx:57', url: 'bias', tab: 'evidence', sub: 'bias', was: 'dead' },
  { from: 'ComplianceGapGuidance.tsx:285', url: 'bias', tab: 'evidence', sub: 'bias', was: 'dead' },
  // Link text: "Monitoring" / "Grounding / hallucination monitoring".
  { from: 'ModelExplainability.tsx:448', url: 'monitoring', tab: 'operate', sub: 'monitoring', was: 'dead' },
  { from: 'safetyCaseData.ts:167', url: 'monitoring', tab: 'operate', sub: 'monitoring', was: 'dead' },
  // The one `deploymentGateData.ts:77` names as landing on the Dashboard.
  { from: 'FrontierThresholds.tsx:175', url: 'gate', tab: 'evaluate', sub: 'gate', was: 'dead' },
];

describe('the inbound deep links from files outside this module', () => {
  it('all sixteen land on the surface they named', () => {
    for (const link of INBOUND_LINKS) {
      const r = resolveModelTab(link.url, null);
      expect(r.tab, link.from).toBe(link.tab);
      expect(r.sub, link.from).toBe(link.sub);
      expect(r.unrecognized, link.from).toBeNull();
    }
    expect(INBOUND_LINKS.length).toBe(16);
  });

  it('the five that were dead before the rename are the sub-tab shortcuts', () => {
    // Crosses the branch in the other direction: these five ids are NOT old tab ids, so
    // they could only ever have resolved through the shortcut half of the map. If someone
    // prunes that half as "not needed for the rename", this goes red and names the links.
    const dead = INBOUND_LINKS.filter((l) => l.was === 'dead');
    expect(dead.length).toBe(5);
    for (const link of dead) {
      expect(OLD_TAB_IDS.map((o) => o.old), `${link.from} was never a tab id`)
        .not.toContain(link.url);
      expect(Object.keys(TAB_ALIASES), `${link.from} needs a shortcut`).toContain(link.url);
      // And each one lands on a NAMED sub-tab, not merely on the owning tab's default —
      // that is the difference between the link working and the link looking like it works.
      expect(resolveModelTab(link.url, null).sub, link.from).not.toBeNull();
    }
  });

  it('`?tab=evaluations&sub=gate` still opens the Deployment Gate', () => {
    // `deploymentGateData.ts:78` publishes this exact form as THE addressable one, and it
    // is the only inbound link that carries a second param. The url's own `sub` has to
    // survive the tab mapping or the link lands on Model Evaluations instead.
    const r = resolveModelTab('evaluations', 'gate');
    expect(r.tab).toBe('evaluate');
    expect(r.sub).toBe('gate');
    expect(resolveEvalSubTab(r.sub)).toBe('gate');
    expect(resolveEvalSubTab(r.sub)).not.toBe(EVAL_SUB_TAB_DEFAULT);
  });

  it("the url's own `sub` BEATS the alias's default sub", () => {
    // `availability` is the only alias whose target sub is not the tab default, so it is
    // the only one where these two can disagree — which makes it the only fixture that
    // crosses this branch. `sub ?? aliasSub` and `aliasSub ?? sub` differ ONLY here.
    const r = resolveModelTab('availability', 'monitoring');
    expect(r.tab).toBe('operate');
    expect(r.sub).toBe('monitoring');
    expect(r.sub).not.toBe('availability');
    // ...and with no url sub, the alias's own sub is what lands.
    expect(resolveModelTab('availability', null).sub).toBe('availability');
  });

  it('a sub from another namespace rides along without hijacking the tab', () => {
    // `?tab=operations&sub=gate` is nonsense but reachable by hand. The tab must still be
    // operate, and the ops tab must fall back to its own default rather than to nothing.
    const r = resolveModelTab('operations', 'gate');
    expect(r.tab).toBe('operate');
    expect(resolveOpsSubTab(r.sub)).toBe(OPS_SUB_TAB_DEFAULT);
    expect(isOpsSubTabId(r.sub)).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4. REWRITE POLICY: an alias is canonicalised, an unknown token is served as is
// ════════════════════════════════════════════════════════════════════════════════

describe('rewrite vs serve-as-is', () => {
  it('an alias is rewritten', () => {
    for (const { old } of OLD_TAB_IDS) {
      expect(resolveModelTab(old, null).rewrite, `?tab=${old}`).toBe(true);
    }
    // CROSSES THE BRANCH, and it did not until 2026-11-10: this loop used to include
    // `pipeline` and `dashboard`, so every row was an alias and `rewrite` was true for the
    // whole fixture. Two of those names are canonical ids now and must NOT be rewritten,
    // which is what makes `rewrite` a discriminator here rather than a constant.
    for (const id of PROMOTED_IDS) {
      expect(resolveModelTab(id, null).rewrite, `?tab=${id}`).toBe(false);
    }
  });

  it('a canonical id is NOT rewritten, so the address bar is left alone', () => {
    for (const id of MODEL_TABS) {
      const r = resolveModelTab(id, null);
      expect(r.rewrite, `?tab=${id}`).toBe(false);
      expect(r.tab).toBe(id);
      expect(r.aliasedFrom).toBeNull();
    }
  });

  it('an absent param is the default and is not rewritten', () => {
    for (const absent of [null, undefined, '', '   ']) {
      const r = resolveModelTab(absent, null);
      expect(r.tab).toBe(TAB_DEFAULT);
      expect(r.rewrite).toBe(false);
      expect(r.unrecognized).toBeNull();
    }
  });

  it('a mis-cased or padded canonical id IS rewritten, to the clean spelling', () => {
    const r = resolveModelTab('  Evaluate ', null);
    expect(r.tab).toBe('evaluate');
    expect(r.rewrite).toBe(true);
    expect(r.unrecognized).toBeNull();
    // Case-insensitive on aliases too, or a bookmarked `?tab=Evaluations` would be
    // rejected rather than mapped.
    expect(resolveModelTab('EVALUATIONS', null).tab).toBe('evaluate');
  });

  it('an UNRECOGNISED token is NOT rewritten — the evidence stays in the url', () => {
    // The deliberate asymmetry. Rewriting an alias loses nothing (the ids are synonyms);
    // rewriting a rejected token deletes the one copy of it the reader can inspect.
    const r = resolveModelTab('approvals', null);
    expect(r.rewrite).toBe(false);
    expect(r.unrecognized).toBe('approvals');
  });

  it('rewriting is idempotent: resolving the result changes nothing', () => {
    // The canonicalising effect writes `?tab=` from `resolution.tab` and re-reads it. If a
    // second pass could still want a rewrite, that effect loops forever.
    for (const id of [...MODEL_TABS, ...Object.keys(TAB_ALIASES), 'Evaluate', 'bogus']) {
      const once = resolveModelTab(id, null);
      const twice = resolveModelTab(once.tab, once.sub);
      expect(twice.tab, `${id} second pass tab`).toBe(once.tab);
      expect(twice.rewrite, `${id} second pass must settle`).toBe(false);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 5. AN UNRECOGNISED TAB MUST NOT SILENTLY FALL BACK
// ════════════════════════════════════════════════════════════════════════════════

describe('a rejected ?tab= is reported, not swallowed', () => {
  it('reports the token VERBATIM, with its original casing and spacing', () => {
    // The reader has to recognise what they typed. Lower-casing it here would hide a
    // capitalisation mistake behind a message about a token they never wrote.
    expect(resolveModelTab('Approvals', null).unrecognized).toBe('Approvals');
    expect(resolveModelTab(' my-tab ', null).unrecognized).toBe(' my-tab ');
    expect(resolveModelTab('APPROVALS', null).unrecognized).toBe('APPROVALS');
  });

  it('still renders the default rather than nothing', () => {
    const r = resolveModelTab('approvals', null);
    expect(r.tab).toBe(TAB_DEFAULT);
    expect(MODEL_TABS as readonly string[]).toContain(r.tab);
  });

  it('and `unrecognized` is null for everything that DID resolve', () => {
    // Both halves, because a field that is always set is as useless as one that never is.
    for (const id of [...MODEL_TABS, ...Object.keys(TAB_ALIASES)]) {
      expect(resolveModelTab(id, null).unrecognized, id).toBeNull();
    }
    expect(resolveModelTab('nope', null).unrecognized).not.toBeNull();
  });

  it('the surface renders the notice ONLY on a rejected token', () => {
    // Source-gated because the notice is JSX. Scoped to the guard expression, not the
    // component name, so an unconditional `<UnrecognizedTabNotice />` cannot satisfy it.
    expect(CODE).toContain('{resolution.unrecognized !== null && (');
    expect(CODE).toContain('<UnrecognizedTabNotice token={resolution.unrecognized}');
  });

  it('the notice names the token and both id vocabularies', () => {
    const body = fnBody(CODE, 'UnrecognizedTabNotice');
    expect(body.length).toBeGreaterThan(400);
    expect(body).toContain('{token}');
    // Derived from the registries, never hand-typed: a hand-typed list goes stale on the
    // next rename and the help text then describes a map that no longer exists.
    expect(body).toContain('MODEL_TABS.join(');
    expect(body).toContain('Object.keys(TAB_ALIASES).join(');
    expect(body).not.toContain('overview · inventory');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 6. ONE `?sub=` PARAM, THREE NAMESPACES
// ════════════════════════════════════════════════════════════════════════════════

describe('the shared sub-tab param', () => {
  it('each namespace round-trips every one of its own ids', () => {
    for (const id of EVAL_SUB_TABS) expect(resolveEvalSubTab(evalSubTabParam(id))).toBe(id);
    for (const id of OPS_SUB_TABS) expect(resolveOpsSubTab(opsSubTabParam(id))).toBe(id);
    for (const id of EVIDENCE_SUB_TABS) {
      expect(resolveEvidenceSubTab(evidenceSubTabParam(id))).toBe(id);
    }
    // Eight since 2026-11-04: `dependencies` was added when the 13.8s dependency read was
    // moved off the Operate section's arrival path. Pinned as a number so a sub-tab added
    // without a panel, or a panel without a strip entry, fails here.
    expect(OPS_SUB_TABS.length).toBe(8);
    // Five since 2026-11-04: `changes` (the model change register) joined the Evidence
    // strip. Pinned as a number for the same reason as the ops count.
    expect(EVIDENCE_SUB_TABS.length).toBe(5);
  });

  it('each default is expressed as the ABSENCE of the param', () => {
    expect(opsSubTabParam(OPS_SUB_TAB_DEFAULT)).toBeNull();
    expect(evidenceSubTabParam(EVIDENCE_SUB_TAB_DEFAULT)).toBeNull();
    expect(evalSubTabParam(EVAL_SUB_TAB_DEFAULT)).toBeNull();
    // ...and a non-default is NOT null, or the param would never be written at all.
    expect(opsSubTabParam('availability')).toBe('availability');
    expect(evidenceSubTabParam('lifecycle')).toBe('lifecycle');
  });

  it('the namespaces do not answer for each other', () => {
    // This is what lets one param serve three tabs: a token from the wrong namespace fails
    // its own guard, so the owning tab keeps its default instead of rendering a blank.
    expect(isOpsSubTabId('gate')).toBe(false);
    expect(isOpsSubTabId('lifecycle')).toBe(false);
    expect(isEvidenceSubTabId('monitoring')).toBe(false);
    expect(isEvidenceSubTabId('gate')).toBe(false);
    // ...while each DOES answer for its own, so the guards are not vacuously false.
    expect(isOpsSubTabId('monitoring')).toBe(true);
    expect(isEvidenceSubTabId('lifecycle')).toBe(true);
  });

  it('junk and nulls fall back without throwing', () => {
    for (const junk of [null, undefined, '', 'bogus', 'OVERVIEW']) {
      expect(resolveOpsSubTab(junk)).toBe(OPS_SUB_TAB_DEFAULT);
      expect(resolveEvidenceSubTab(junk)).toBe(EVIDENCE_SUB_TAB_DEFAULT);
    }
  });

  it('the two MERGE defaults are the pre-merge landings, not a preference', () => {
    // Four files link to `?tab=operations` with link text "Hallucination Detection" and
    // "Model Monitoring (drift)"; four link to `?tab=explainability`. Both aliases carry no
    // `sub`, so these two constants are what those eight links land on. Changing either
    // silently re-points them, which is why they are pinned as values here.
    expect(OPS_SUB_TAB_DEFAULT).toBe('monitoring');
    expect(EVIDENCE_SUB_TAB_DEFAULT).toBe('explainability');
    expect(resolveModelTab('operations', null).sub).toBeNull();
    expect(resolveOpsSubTab(resolveModelTab('operations', null).sub)).toBe('monitoring');
    expect(resolveEvidenceSubTab(resolveModelTab('explainability', null).sub))
      .toBe('explainability');
  });

  it('one param name, imported rather than restated', () => {
    expect(EVAL_SUB_TAB_PARAM).toBe('sub');
    expect(CODE).toContain('const SUB_PARAM = EVAL_SUB_TAB_PARAM');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 7. THE DASHBOARD LANDING kept all three drill-down levels, and the board moved out
// ════════════════════════════════════════════════════════════════════════════════

/**
 * RE-POINTED 2026-11-10, AND THE DESCRIBE WAS CALLED `overview = pipeline + dashboard`.
 *
 * That merge is undone. The landing is the DASHBOARD alone; `ModelLoopView` and the
 * two-view strip are in `ViewBody`'s `case 'pipeline':` arm, reachable at
 * `/govern/models/pipeline`. Everything below is the same set of properties read at the
 * new locations — nothing was dropped, and the two surfaces are now asserted to be
 * DISJOINT, which the merged version could not express at all.
 */
describe('the drill levels live on the pipeline route, and the landing redirects to it', () => {
  /**
   * ══════════════════════════════════════════════════════════════════════════════════════
   * RE-POINTED 2026-11-10: THE LEVELS MOVED, THE CLAIMS DID NOT
   * ══════════════════════════════════════════════════════════════════════════════════════
   *
   * This block was titled "the dashboard landing is three levels deep" and read every
   * assertion off `LANDING`. That was true until the drill levels moved to
   * `/govern/models/pipeline`, and the title had become the clearest possible statement of
   * something false — the landing is ONE level deep now.
   *
   * WHY THEY MOVED, because it matters for reading the assertions: `?stage=` and `?model=`
   * were read ONLY by the landing, so after the Dashboard/Pipeline split, clicking a stage
   * on the Pipeline rail sent the reader to the DASHBOARD's url to see that stage's models.
   * Two wrong fixes were tried first and both are recorded in `ModelManagement.tsx`. The
   * right one is one reader, on the route whose rail does the drilling.
   *
   * NOT ONE ASSERTION WAS DELETED. Each moved from `panel` to `PIPELINE_ARM`, or became a
   * statement about the redirect. The precedence, the exclusivity and the level-1 census
   * are all still pinned; what changed is which slice they are pinned against.
   */
  const panel = LANDING;

  it('the panel exists and is substantial', () => {
    // Guards every assertion below: a slice gate over '' is unfailable.
    expect(panel.length).toBeGreaterThan(800);
    // ...and it is BOUNDED. Without a real close anchor this would be the rest of the
    // file and the exclusivity assertions further down would all pass vacuously.
    expect(panel.length).toBeLessThan(CODE.length / 2);
    expect(panel).not.toContain('export function ModelWorkspace(');
    // Same two guards for the arm the board moved into. `slice` returns '' when its open
    // anchor is missing, and the close anchor (`case 'runtime':`) is what stops this
    // running on through the rest of the switch.
    expect(PIPELINE_ARM.length).toBeGreaterThan(200);
    expect(PIPELINE_ARM).not.toContain("case 'runtime':");
    expect(PIPELINE_ARM).not.toContain("case 'inventory':");
  });

  it('renders the four surfaces that answer the governance question', () => {
    // SPLIT ACROSS TWO LOCATIONS ON 2026-11-10. All four still mount, and WHICH ONE mounts
    // WHERE is now the claim: the three that answer "how is governance doing" are on the
    // landing, and the board that answers "where is each model" is on its own route.
    //
    // `openingTags`, NOT `toContain(`<${surface}`)`, and the reason was measured: mutation
    // M14 renamed the findings mount to `<ModelGovernanceFindingsX`, which CONTAINS
    // `<ModelGovernanceFindings`, so a `toContain` of the bare name is satisfied by a
    // component that is not the one being asserted. `openingTags` rejects a longer
    // identifier by construction — the trap its own docblock in `sourceText.ts` names.
    // ── RE-PARTITIONED 2026-11-10. All four still mount exactly once in the module; the
    //    split is now three on the PIPELINE route and one on the landing. Previously all
    //    three of the first group were asserted against the landing.
    for (const surface of [
      'ModelDossier',            // level 3
      'ModelList',               // level 2
      'ModelLoopView',           // level 1 of the pipeline — the board
    ]) {
      expect(openingTags(PIPELINE_ARM, surface), `the pipeline route must render ${surface}`)
        .toHaveLength(1);
      expect(openingTags(panel, surface), `${surface} must not be back on the landing`)
        .toHaveLength(0);
    }
    expect(openingTags(panel, 'ModelGovernanceFindings'), 'the landing renders the findings')
      .toHaveLength(1);
    // ONE MOUNT EACH IN THE WHOLE MODULE, so nothing is in two places at once. This is the
    // assertion that makes the two-sided checks above mean something: without it, a second
    // copy of the dossier somewhere else in the file would satisfy both.
    for (const surface of ['ModelDossier', 'ModelList', 'ModelLoopView', 'ModelGovernanceFindings']) {
      expect(openingTags(CODE, surface), `${surface} mounts exactly once`).toHaveLength(1);
    }
  });

  it('the landing REDIRECTS a drill param instead of reading it, and cannot loop', () => {
    /**
     * THE OTHER HALF OF THE MOVE. Sixteen inbound `?tab=` links in eleven files, plus every
     * bookmark anyone made of `/govern/models?stage=score`, must still land — so the old
     * url forwards rather than 404ing or, worse, rendering the dashboard with the param
     * silently ignored.
     *
     * TWO PROPERTIES, and the second is the one that would hurt: it must redirect, and it
     * must TERMINATE. A redirect loop here is an unresponsive page rather than a wrong
     * number, which is the only failure mode in this file that a reader cannot work around.
     */
    expect(panel).toContain('const drilling = stageFromUrl !== null || pipelineModelId !== null;');
    // The whole construct, not the component name: `<Navigate` alone is satisfied by the
    // `?tab=` hop that already lives in this component.
    expect(panel).toContain(
      '<Navigate to={`${modelHref(\'pipeline\')}?${searchParams.toString()}`} replace />',
    );
    // `replace`, so Back goes where the reader came from rather than bouncing off the
    // redirect — pinned by the whole tag above, and stated here because it is a property
    // and not an implementation detail.
    //
    // IT TERMINATES BECAUSE THE TARGET IS A DIFFERENT COMPONENT. `/govern/models/pipeline`
    // is served by `ModelWorkspace`, so this component is not re-entered. Asserted as the
    // target NOT being this route's own path, which is the mistake that would loop.
    expect(panel).not.toContain('<Navigate to={`${modelHref(TAB_DEFAULT)}');
    // And the landing no longer READS either param for rendering — one reader, which was
    // the point. `stageFromUrl`/`pipelineModelId` survive only to feed `drilling`.
    expect(panel).not.toContain('<ModelList');
    expect(panel).not.toContain('<ModelDossier');
  });

  it('and does NOT mount the runtime deck, which is what the split was for', () => {
    // MEASURED by the operator on 2026-11-04: with the deck stacked here the overview
    // fired 48 requests on one arrival, 12 of them redundant, and only 10 of the 36
    // unique endpoints were model-related. The deck and the two platform hooks that fed
    // its four tiles are now behind `/govern/models/runtime`.
    expect(panel).not.toContain('<DashboardTab');
    expect(panel).not.toContain('<ModelRuntimeView');
    expect(panel).not.toContain('useGovernanceAggregator');
    expect(panel).not.toContain('useGuardrailMetrics');
    // It IS reachable, from the two-view strip rather than from nowhere — and the strip
    // MOVED WITH THE BOARD on 2026-11-10, which is the correction to this assertion rather
    // than its deletion. It was `expect(panel).toContain(...)` when the landing held the
    // loop; the strip is a switch between the loop and the deck, so it belongs to the
    // pipeline half. Asserted as the WHOLE prop (`active="loop"`), not the component name,
    // so the `active="runtime"` copy in the workspace cannot satisfy it.
    expect(PIPELINE_ARM).toContain('<OverviewViewStrip active="loop"');
    expect(panel, 'the strip belongs to the pipeline half now')
      .not.toContain('<OverviewViewStrip');
    expect(VIEW_BODY).toContain('<ModelRuntimeView');
  });

  it('keeps the precedence MODEL > STAGE > LEVEL 1', () => {
    // Asserted as ORDER inside the ternary chain, which is what the precedence IS. A
    // mere `toContain` of all three is satisfied by any arrangement, including the one
    // where a stale `?stage=` beats an explicitly shared `?model=` link.
    //
    // THE LEVEL-1 ANCHOR MOVED, NOT THE PRECEDENCE. This read `<ModelLoopView` until
    // 2026-11-10; level 1 of the landing is the findings card now, so the third rung of
    // the chain is read off the surface that actually renders there. Reading a surface
    // that left the component would have made `indexOf` return -1 and the comparison
    // would have gone red for the wrong reason.
    // ── THE WHOLE CHAIN MOVED TO THE PIPELINE ARM, 2026-11-10. Same precedence, same
    //    reason, read off the route that now owns it. The anchors are the guard
    //    conditions, which is what the precedence IS.
    const model = PIPELINE_ARM.indexOf('if (drillModelId !== null) {');
    const stage = PIPELINE_ARM.indexOf('if (drillStage !== null) {');
    const level1 = PIPELINE_ARM.indexOf('<ModelLoopView');
    expect(model).toBeGreaterThanOrEqual(0);
    expect(stage).toBeGreaterThan(model);
    expect(level1).toBeGreaterThan(stage);
    // TRI-STATE, not truthiness. `if (drillStage)` would treat an empty `?stage=` as
    // absent, which is a different claim than "no stage was asked for" — and this module
    // has already shipped a `?stage=gated` that captioned every model "All models".
    expect(PIPELINE_ARM).not.toContain('if (drillModelId)');
    expect(PIPELINE_ARM).not.toContain('if (drillStage)');
  });

  it('the findings card names where the re-parented findings went, and NOT "below"', () => {
    /**
     * ══════════════════════════════════════════════════════════════════════════════════════
     * A STALE CROSS-REFERENCE, SHIPPED, AND THIS IS THE GATE IT NEEDED
     * ══════════════════════════════════════════════════════════════════════════════════════
     *
     * The card's heading tooltip said the four stage findings are "in the board below".
     * True when the board was 500px down this page; FALSE from the moment the
     * Dashboard/Pipeline split moved the board to its own tab. The one sentence whose job
     * is to say where every finding lives was the sentence that went wrong, and nothing
     * caught it — the gate that replaced the earlier false claim ("every exposure check is
     * in the one list below") pinned the CARD's end of the reference and not its direction.
     *
     * This repo's own rule for a cross-reference is that it must be gated at BOTH ENDS,
     * because its history is two references that rotted when nothing checked the
     * destination. So: the stale wording is banned, the destination is named, and the
     * destination must still be a real tab.
     */
    const card = section(CODE, 'function ModelGovernanceFindings(', 'function SpineHeadline(');
    expect(card.length, 'the card slice must not be empty').toBeGreaterThan(2000);

    // ── THE STALE WORDING IS BANNED, over `codeOnly` so the comment that RECORDS the fix
    //    does not satisfy the ban it describes.
    expect(card).not.toContain('in the board below');
    expect(card).not.toContain('the board below');

    // ── THE DESTINATION IS NAMED, and it is a real tab id. Derived from `MODEL_TABS`
    //    rather than spelled, so renaming the tab breaks this instead of silently leaving
    //    a reference to a tab that no longer exists.
    expect(MODEL_TABS as readonly string[]).toContain('pipeline');
    expect(card).toContain("onSeeSection('pipeline', null, null)");

    // ── AND IT IS VISIBLE, not hover-only. A reader must be able to discover that four
    //    fifths of the findings are one tab away without hovering a heading — which is the
    //    actual defect, the stale wording being how it was found.
    expect(card).toContain('Stage findings on the Pipeline');
  });

  it('the findings card is titled "Model ops", in both of its arms', () => {
    /**
     * USER'S WORDS: *"these are kind of model ops"*, on being asked what to rename
     * "What needs attention" to.
     *
     * THE OLD TITLE HAD STOPPED BEING TRUE, which is the stronger reason: it promises the
     * list of everything wrong, and four of the five findings were re-parented onto the
     * stages that produce them the day before. A reader was told this was the attention
     * list and shown one cost finding.
     *
     * BOTH ARMS, counted. The card returns early on a failed read with its own header, and
     * a rename that touches one arm leaves a reader of the other looking at a differently
     * named surface — which reads as a different card rather than a failed read of this
     * one. `toContain` alone is satisfied by either copy.
     */
    const card = section(CODE, 'function ModelGovernanceFindings(', 'function SpineHeadline(');
    // `>\s*Model ops\s*<`, not `>Model ops<`: the live arm's `<h3>` carries a className and
    // a title so it spans lines, while the failed arm's is a one-liner. The tight form
    // matched ONE of the two and reported the rename half-done — which is exactly the
    // failure this assertion exists to catch, arriving as a false negative instead.
    expect((card.match(/>\s*Model ops\s*</g) ?? [])).toHaveLength(2);
    expect(card).not.toContain('What needs attention');

    // NOT "Operations"/"Operate": this module already has an `operate` tab and a
    // `ModelOperations.tsx`, and two surfaces with one name is how four disjoint
    // populations of "model" happened in the first place.
    expect(card).not.toContain('>Model operations<');
    expect(MODEL_TABS as readonly string[]).toContain('operate');
  });

  it('the dossier opens the id the URL named, not the one coerced for the pill', () => {
    /**
     * A GATE HOLE FOUND BY MUTATION, 2026-11-10, and it was mine: swapping the dossier's
     * `modelFromUrl` for `selectedModelId` left every assertion in this file green.
     *
     * The two are NOT interchangeable and the difference is user-visible. `selectedModelId`
     * is validated against `MODELS`, the illustrative list the Evaluate/Evidence pill
     * selects from, so a CANONICAL catalog id (`anthropic.claude-sonnet-5`) is not in it and
     * falls back to `MODELS[0]`. Routing the dossier through that opens the full dossier for
     * a DIFFERENT, fabricated model under a url naming a real one — a wrong number on
     * screen with no symptom, which is the worst class of defect this module tracks.
     *
     * Passing the raw param instead makes the dossier report an id it cannot find, which is
     * the honest degrade. The landing's own docblock already recorded this distinction for
     * the version of the code that lived there; nothing asserted it.
     */
    expect(WORKSPACE).toContain("drillModelId={view === 'pipeline' ? modelFromUrl : null}");
    // The coerced id must NOT reach the drill prop. Stated as the whole binding so a
    // rename of the variable cannot satisfy it by accident.
    expect(WORKSPACE).not.toContain("drillModelId={view === 'pipeline' ? selectedModelId : null}");
    // And the dossier is rendered FROM that prop, so the binding above is not decorative.
    expect(PIPELINE_ARM).toContain('<ModelDossier modelId={drillModelId} />');
    // NON-VACUITY: the coerced id does exist and is used — for the pill, which is correct.
    // Without this, the negative above would pass on a file that had lost `selectedModelId`
    // altogether, and `not.toContain` cannot tell those two apart.
    expect(WORKSPACE).toContain('value={selectedModelId}');
  });

  it('levels 2 and 3 render INSTEAD of level 1, not stacked under it', () => {
    /**
     * EXCLUSIVITY. The property is unchanged and the DEVICE changed with the code: this was
     * a ternary chain on the landing, asserted against its arm boundaries; it is three
     * EARLY RETURNS in the pipeline arm now.
     *
     * Early returns make exclusivity structural rather than something to be checked — you
     * cannot fall through one — so what is asserted is that each level really does return
     * rather than merely render: a mutation that dropped a `return` would render the
     * dossier AND the board stacked under it, which is the failure the old arm-boundary
     * assertion existed to catch.
     */
    const model = PIPELINE_ARM.indexOf('if (drillModelId !== null) {');
    const stage = PIPELINE_ARM.indexOf('if (drillStage !== null) {');
    expect(model).toBeGreaterThanOrEqual(0);
    expect(stage).toBeGreaterThan(model);

    // Each guarded level is INSIDE its own block: the dossier between the first guard and
    // the second, the list between the second guard and the board.
    const dossier = PIPELINE_ARM.indexOf('<ModelDossier');
    const list = PIPELINE_ARM.indexOf('<ModelList');
    const board = PIPELINE_ARM.indexOf('<ModelLoopView');
    expect(dossier).toBeGreaterThan(model);
    expect(dossier).toBeLessThan(stage);
    expect(list).toBeGreaterThan(stage);
    expect(list).toBeLessThan(board);

    // ...AND BOTH GUARDS RETURN. Counted, because one `toContain('return (')` is satisfied
    // by either block or by the board's own return — the substring trap this file has been
    // bitten by twice. Three `return (` in the arm: dossier, list, board.
    expect((PIPELINE_ARM.match(/return \(/g) ?? [])).toHaveLength(3);
  });

  /**
   * THE ORDER FLIPPED ON 2026-11-04, AND THE ORDER IS THE PRODUCT.
   *
   * It was strip -> loop -> findings. The loop view's second card is a 678px seven-step
   * explainer, measured in a browser, so the page's second element was a diagram that
   * TEACHES: the surface explained itself before it told anyone what was wrong. The
   * verdict and the merged attention list lead now, and the drop-off shape follows.
   *
   * Asserted as an ORDER rather than as presence, which is what the brief actually was.
   * A `toContain` of all three is satisfied by any arrangement, including the one this
   * change exists to undo.
   *
   * SUPERSEDED IN PART ON 2026-11-10. The drop-off is not on this page any more, so the
   * `strip -> findings -> loop` order cannot be read here — the two halves of it are each
   * asserted where they now live: the findings card leads the landing and the two
   * reference panels follow it (below), and the strip leads the board on the pipeline
   * route (the last two assertions). The claim "the verdict comes before the explainer" is
   * the same claim; it now spans two routes instead of one page.
   */
  it('level 1 leads with the verdict, then the reference material behind it', () => {
    const findings = panel.indexOf('<ModelGovernanceFindings');
    expect(findings).toBeGreaterThan(0);
    // ONE DATA CARD AND NOTHING ELSE, where this pinned three. A fourth DATA card here is
    // what 4,390px of scroll grew out of last time, so the count is still pinned — the
    // number changed because two of the three moved to `/govern/models/pipeline`, not
    // because the ceiling was relaxed. The two reference panels are deliberately not among
    // them: both are collapsed by default and issue no fetch.
    //
    // `UnifiedGuide` JOINED THIS SET ON 2026-11-05 by moving, not by being added. It was
    // the first element under the tab bar, so the module's front door opened with "Populate
    // the model registry and evaluations from Bedrock + a metadata store" — setup
    // instructions above the measured exposure, shown to an operator arriving to govern an
    // estate that already exists. It now sits with `DataSourceInfo`, and the ORDER
    // assertion below is the real claim: reference material comes after the work.
    // ── THREE DATA CARDS NOW, 2026-11-10, AND THE CEILING WAS ARGUED NOT RELAXED ────────
    // The user, on the dashboard the tab split produced: *"the dashboard needs a lot of
    // work"*. Measured on the rendered page: one findings card publishing TWO findings, no
    // totals, no cost, ~400px of dead space — it said less than the page it replaced,
    // because the split moved four of the five findings onto the pipeline's stages.
    //
    // The two additions are a count row and ONE join, not a fourth near-identical list,
    // which is what the 4,390px of scroll was made of. `DashboardKpis` is five tiles and a
    // sparkline; `SpendUnderGovernance` joins spend to governance state and is the question
    // this module exists to answer. Both go through `useModelOnboarding`, so the three
    // cards together still issue ONE model-list read — the de-duplication is what makes a
    // third data card affordable here at all, and it is pinned in
    // `test_model_sub_route_ia` alongside the rule that the landing itself fetches nothing.
    // ── THE ANCHOR CHANGED WITH THE CODE, 2026-11-10. This filtered on `) : (`, the last
    //    arm of the landing's ternary chain. The chain is gone — the drill levels moved —
    //    so the stack is anchored on its own first card instead. If that card is ever
    //    removed the `indexOf` is -1, every component matches, and this goes RED rather
    //    than quietly measuring the whole component.
    const mounted = [...panel.matchAll(/<([A-Z][A-Za-z]+)[\s/>]/g)].map((m) => m[1]);
    const stackStart = panel.indexOf('<DashboardKpis');
    expect(stackStart).toBeGreaterThan(0);
    const level1 = mounted.filter((c) => panel.indexOf(`<${c}`) >= stackStart);
    expect(new Set(level1)).toEqual(new Set([
      'DashboardKpis', 'SpendUnderGovernance',
      'ModelGovernanceFindings', 'DataSourceInfo', 'UnifiedGuide',
    ]));
    // ── AND THE WORK COMES IN ORDER OF ALTITUDE ─────────────────────────────────────────
    // Tiles, then the spend join, then the findings. A reader who sees the totals first
    // knows what the findings below are a share OF. Asserted because "the dashboard reads
    // top-down" is otherwise a claim nothing checks.
    expect(panel.indexOf('<DashboardKpis')).toBeLessThan(panel.indexOf('<SpendUnderGovernance'));
    expect(panel.indexOf('<SpendUnderGovernance')).toBeLessThan(findings);
    // REFERENCE AFTER WORK. Both panels must follow the findings, or the front door opens
    // with how-to again.
    expect(panel.indexOf('<UnifiedGuide')).toBeGreaterThan(findings);
    expect(panel.indexOf('<DataSourceInfo')).toBeGreaterThan(findings);
    // ...and the guide is mounted ONCE, on the landing only - not re-added per section.
    expect((CODE.match(/<UnifiedGuide/g) ?? []).length).toBe(1);
    // THE OTHER HALF OF THE OLD ORDER, at its new address: the switch between the loop and
    // the deck comes before the board it switches, so the pipeline route opens on its own
    // navigation rather than halfway down a diagram.
    const strip = PIPELINE_ARM.indexOf('<OverviewViewStrip');
    const loop = PIPELINE_ARM.indexOf('<ModelLoopView');
    expect(strip).toBeGreaterThanOrEqual(0);
    expect(loop).toBeGreaterThan(strip);
  });

  it('the drill-down changes the PATH, and writes no tab param at all', () => {
    /**
     * SUPERSEDES "the drill-down writes the CANONICAL tab id, never the alias", which
     * asserted `toContain('setTabParam(next, TAB_DEFAULT)')`.
     *
     * That was the right gate while the drill was a param write on one page: `?tab=` had to
     * carry the canonical id, because writing the `pipeline` ALIAS would trip the
     * canonicalising rewrite and burn a history entry per click.
     *
     * The drill is a cross-route NAVIGATION now, so there is no `?tab=` to get right — the
     * path carries the destination. The old assertion would have gone green forever on a
     * file that had stopped writing a tab param at all, which is why it is replaced rather
     * than deleted: an assertion about a mechanism that no longer exists cannot fail.
     */
    // Neither form of the old bug, and `?tab=` is not written by the drill at all.
    expect(CODE).not.toContain("next.set('tab', 'pipeline')");
    expect(panel).not.toContain('setTabParam');
    // Both drill acts go through `modelHref`, so the one place that knows a tab's url stays
    // the one place. Whole constructs, and COUNTED — one `toContain` of `modelHref` is
    // satisfied by either of them, or by the redirect above.
    expect(panel).toContain("navigate(`${modelHref('pipeline')}?stage=${encodeURIComponent(stage)}`)");
    expect(panel).toContain("navigate(`${modelHref('pipeline')}?model=${encodeURIComponent(modelId)}`)");
    // And the workspace's own rail drill points at the same route, which is the condition
    // the earlier revert was waiting on — it pointed at the LANDING while the landing was
    // the only reader.
    expect(WORKSPACE).toContain("navigate(`${modelHref('pipeline')}?stage=${encodeURIComponent(stage)}`)");
    expect(WORKSPACE).not.toContain('navigate(`${modelHref(TAB_DEFAULT)}?stage=');
  });

  /**
   * REWRITTEN 2026-11-04, and the property got wider rather than narrower.
   *
   * It used to pin two named callbacks — `onSeeApprovals` and `onSeeGateStage` — because
   * the panel had exactly two ways out and both had once pointed at a tab that no longer
   * existed. The panel now carries an act on EVERY problem row, so the shape that matters
   * is not "these two props are consumed" but:
   *
   *   1. every act resolves through ONE dispatcher, so there is a single place to read to
   *      know everywhere this card can send a reader;
   *   2. the dispatcher's arms are navigations, and A URL MAY PRESELECT BUT MAY NEVER ACT:
   *      no write endpoint, no `apply`, and no act derived from a search parameter;
   *   3. nothing points at the screen it is already on (`onSeePipeline`, the original
   *      defect, stays banned).
   */
  it('every act on the findings panel is a navigation, through one dispatcher', () => {
    const body = fnBody(CODE, 'ModelGovernanceFindings');
    expect(body.length).toBeGreaterThan(1000);
    // ONE dispatcher, with one arm per kind of destination and an exhaustiveness check,
    // so a fourth kind of target stops compiling instead of rendering a dead button.
    expect(body).toMatch(/const actOn = \(target: AttentionTarget\): void => \{/);
    // The section arm forwards `scope` too, as of 2026-11-05: the finding's own key, so the
    // destination can show the rows this row counted. A target field the dispatcher does
    // not forward is a silent drop, which is what this whole assertion is for.
    expect(body).toContain(
      "case 'section': onSeeSection(target.section, target.sub, target.scope); return;",
    );
    expect(body).toContain("case 'stage': onSeeStage(target.stage); return;");
    expect(body).toContain("case 'model': onSelectModel(target.modelId); return;");
    expect(body).toContain('const unhandled: never = target;');
    // The original defect: a button to the screen it is already on.
    expect(body).not.toContain('onSeePipeline');
    // A URL MAY PRESELECT, A URL MAY NEVER ACT. The panel reads no location of any kind
    // and calls no write — the same shape the two write drawers are gated to in
    // test_model_write_derive.
    for (const forbidden of ['useSearchParams', 'searchParams', 'URLSearchParams',
      'location.search', 'location.hash', 'window.location',
      'apply=', 'apply: true', '.apply(', 'client.post', 'client.delete']) {
      expect(body, `the findings panel must not contain ${forbidden}`)
        .not.toContain(forbidden);
    }
  });

  it('a tab change rewrites `sub` instead of leaving a foreign token behind', () => {
    // `?sub=` is shared by three namespaces, so carrying `sub=gate` from Evaluate onto
    // Operate hands that tab a token it cannot read. `changeTab` writes `target.sub`
    // (which is null for most aliases, i.e. deletes the param) on every change.
    expect(CODE).toContain('setSubParam(next, target.sub)');
  });

  it('and still does NOT redraw the disjoint funnel', () => {
    // Carried forward from test_model_dashboard_tab: the two spine readings are both
    // correct and contradict each other under identical labels. One drawing, one tab.
    expect(CODE).not.toContain('by_stage');
    expect(CODE).not.toContain('ModelOnboardingFunnel');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 8. APPROVE is a tab, not a panel on somebody else's tab
// ════════════════════════════════════════════════════════════════════════════════

describe('the approval surface was promoted out of Inventory', () => {
  it('the approve panel renders the approval component, WITH a model in scope', () => {
    const panel = slice(VIEW_BODY, "case 'approve':", "case 'operate':");
    expect(panel.length).toBeGreaterThan(40);
    expect(panel).toContain('<ApproveTab');
    /*
     * CORRECTED 2026-11-04, AND THE OLD FORM OF THIS ASSERTION WAS PINNING A DEFECT.
     *
     * It read `.toContain('<ModelApprovalPanel />')` — prop-less, which is exactly what the
     * operator found when they tried to approve a model through the UI and could not. The
     * panel scopes every verdict and every control to a canonical model id, so with no
     * model in scope the create / approve / deny controls take their null arms and the page
     * renders ZERO buttons matching /open deploy approval/. A gate that pins the shape that
     * cannot work is worse than no gate: it makes the fix look like the regression.
     *
     * The mount's full contract now lives in `test_model_journey.test.ts` section 1, which
     * follows `?model=` from the URL through the workspace and `ViewBody` into the panel.
     * Here we assert only what this file is about — the panel is mounted by this tab, once,
     * and it is NOT mounted blind.
     */
    const body = fnBody(CODE, 'ApproveTab');
    expect(body).toContain('<ModelApprovalPanel');
    expect(body).not.toContain('<ModelApprovalPanel />');
    expect(body).toContain('modelId={modelParam}');
  });

  it('and the inventory panel no longer does', () => {
    // The finding — that no model in the estate carries an approval — was rendering above
    // a registry table. (Whether that is a measured zero or an unprovisioned store is
    // CONTESTED between two dated readings; see the ApproveTab docblock. Either way it is
    // not a sub-heading.) One mention here and the panel is back where it was.
    const panel = slice(VIEW_BODY, "case 'inventory':", "case 'evaluate':");
    expect(panel.length).toBeGreaterThan(40);
    expect(panel).toContain('<ModelRegistry embedded />');
    expect(panel).not.toContain('ModelApprovalPanel');
  });

  it('the module mounts the approval panel exactly once', () => {
    expect(CODE.split('<ModelApprovalPanel').length - 1).toBe(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 9. ENFORCE states the gap, by interpolation, and does nothing else
// ════════════════════════════════════════════════════════════════════════════════

describe('the enforce tab is a finding, not a half-built control', () => {
  const body = fnBody(CODE, 'EnforceTab');

  it('exists and is reached from its own tab', () => {
    expect(body.length).toBeGreaterThan(600);
    const panel = slice(VIEW_BODY, "case 'enforce':", "case 'evidence':");
    expect(panel.length).toBeGreaterThan(40);
    expect(panel).toContain('<EnforceTab');
  });

  it('renders all five ENFORCE_GAP fields, each reaching the screen', () => {
    // `{ENFORCE_GAP.x}` is a JSX expression and cannot be satisfied by a comment — and
    // `codeOnly` has stripped the comments anyway, including the one that explains this.
    //
    // UPDATED 2026-11-05. `verdict` no longer appears as a bare `{ENFORCE_GAP.verdict}`
    // paragraph: it is now the shared `SectionOpener`'s verdict line, and `what`/`why` feed
    // that opener's tooltip as well as the card below. The CLAIM is unchanged — every field
    // must reach the screen — so the assertion follows the field to its new expression
    // rather than being dropped, which is what would have made this gate quietly smaller.
    // `plan` joined the const on the same day and is asserted here for the first time.
    for (const field of ['what', 'why', 'method', 'plan']) {
      expect(body, `ENFORCE_GAP.${field} must reach the screen`)
        .toContain(`{ENFORCE_GAP.${field}}`);
    }
    // `verdict` travels through the opener's typed `verdict` prop, whose `measured: true`
    // says this is a measured finding rather than a failed read.
    expect(body, 'ENFORCE_GAP.verdict must reach the screen')
      .toContain('verdict={{ text: ENFORCE_GAP.verdict, measured: true }}');
    // And the section still opens by naming its own stage, through the shared component.
    //
    // THE STAGE IS A NAME, NOT A NUMBER, SINCE 2026-11-09. This asserted `stage={7}`, and
    // the number was the problem: `SectionOpener` took a bare `stage: number`, so any
    // integer compiled and two of the six call sites were WRONG — Inventory claimed stage 2
    // (`submit`, which happens on Evaluate) and Evaluate claimed stage 3 while covering
    // stages 2 to 4, leaving stage 4 claimed by nothing under a grammar that insists on
    // seven. The prop is a `LoopStage` now, so the stage this section names is checked by
    // `tsc` against the canonical ordered array rather than by a reader's arithmetic.
    // The full accounting identity — every stage covered once or declared sectionless with
    // a reason — lives in test_model_section_opener.test.ts.
    expect(body).toContain('stage="enforce"');
    expect(body).not.toMatch(/stage=\{\d+\}/);
  });

  it('RESTATES none of it — the const is the single source', () => {
    // The failure mode being blocked, and it has a history here: a false claim about
    // SR 26-2 reached six rendered strings because each author restated what the previous
    // comment said. `ENFORCE_GAP.verdict` is value-gated in test_model_loop_derive to NOT
    // match /enforced|closed|complete/; a hand-typed copy would sit outside that gate.
    for (const sentence of [ENFORCE_GAP.verdict, ENFORCE_GAP.what, ENFORCE_GAP.why,
      ENFORCE_GAP.method]) {
      expect(sentence.length).toBeGreaterThan(20);
      expect(CODE, 'ENFORCE_GAP text must not be hand-copied').not.toContain(sentence);
    }
  });

  it('performs no write, and claims no enforcement', () => {
    // The brief for this tab was explicit: render the existing gap, build nothing. A
    // sibling agent is specifying a PLAN-ONLY read separately.
    for (const write of ['.post(', '.put(', '.patch(', '.delete(', 'PutRolePolicy',
      'AttachRolePolicy', 'create(', 'apply(']) {
      expect(body, `EnforceTab must not ${write}`).not.toContain(write);
    }
    expect(body).not.toMatch(/\benforced\b/i);
  });

  it('returns to the board, which is a canonical id and a real route again', () => {
    // SUPERSEDES "is the one in-module caller that travels the alias path", and the
    // supersession is the whole content of this gate.
    //
    // It used to assert `resolveModelTab('pipeline').tab === TAB_DEFAULT` and that
    // `MODEL_TABS` did NOT contain `'pipeline'` — i.e. that this button worked only
    // because the alias map mapped it, the same path the sixteen external links take. The
    // 2026-11-10 split promoted `pipeline` to a tab id with its own route, so BOTH of
    // those are now false and the call travels the canonical path instead. The property
    // being defended is unchanged and is what the old title was really about: this button
    // must LAND somewhere, and it must be a real navigation to a different section rather
    // than a link to the screen it is already on.
    expect(body).toContain('onSeePipeline');
    expect(CODE).toContain("onNavigateTab('pipeline')");
    expect(CODE).toContain('onNavigateTab={changeTab}');
    expect(resolveModelTab('pipeline', null).tab).toBe('pipeline');
    expect(resolveModelTab('pipeline', null).aliasedFrom).toBeNull();
    expect(MODEL_TABS as readonly string[]).toContain('pipeline');
    // IT LANDS. A canonical id with no entry in the route table would resolve cleanly and
    // then 404 into App.tsx's catch-all, which is worse than the old silent wrong-tab.
    expect(Object.keys(MODEL_ROUTE_VIEWS)).toContain('pipeline');
    expect(modelHref('pipeline')).toBe('/govern/models/pipeline');
    // ...and it is a different section from the one Enforce renders, so this is a move.
    expect(modelHref('pipeline')).not.toBe(modelHref('enforce'));
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 10. The merged tabs render everything their halves used to
// ════════════════════════════════════════════════════════════════════════════════

describe('nothing was dropped in the two merges', () => {
  it('operate holds availability AND every operations sub-tab', () => {
    const body = fnBody(CODE, 'OperateTab');
    expect(body.length).toBeGreaterThan(800);
    for (const surface of ['AvailabilityRoutingTab', 'ModelMonitoring',
      'ModelDependencyPanel', 'HallucinationDetection', 'AIQualityMonitor',
      'LlmMonitoringPatterns', 'ModelOperations', 'ToolsPanel']) {
      expect(body, `operate must render ${surface}`).toContain(`<${surface}`);
    }
    // One sub-tab, one panel — asserted against the registry so the strip and the id list
    // cannot drift.
    for (const id of OPS_SUB_TABS) expect(body, id).toContain(`subTab === '${id}'`);
  });

  it('the 13.8s dependency read is BEHIND a sub-tab, not above the strip', () => {
    // `ModelDependencyPanel` used to mount unconditionally above the Operate strip, so
    // every arrival at the section paid `GET /govern/model-dependencies` — 13.8s warm and
    // 213s cold (`loop/useModelControlLoop.ts:26`), the most expensive read in the module,
    // on a section whose default sub-tab is monitoring. The house rule is that a
    // sub-route's default view is its CHEAPEST read.
    expect(OPS_SUB_TABS as readonly string[]).toContain('dependencies');
    expect(OPS_SUB_TAB_DEFAULT).not.toBe('dependencies');
    // Mounted exactly once, and inside the `dependencies` arm. Two mentions would mean
    // the unconditional mount is back alongside the sub-tab.
    expect(CODE.split('<ModelDependencyPanel').length - 1).toBe(1);
    const body = fnBody(CODE, 'OperateTab');
    expect(body).toMatch(/subTab === 'dependencies' &&[\s\S]{0,120}<ModelDependencyPanel/);
  });

  it('evidence holds both explainability sub-tabs AND both compliance sub-tabs', () => {
    const body = fnBody(CODE, 'EvidenceTab');
    expect(body.length).toBeGreaterThan(600);
    // `ModelChangeTimeline` added 2026-11-04 — the change register is evidence, and the
    // guide already locates the decommission register in this section.
    for (const surface of ['ModelExplainability', 'BiasFairness', 'ModelGovernance',
      'ModelLifecycle', 'ModelChangeTimeline']) {
      expect(body, `evidence must render ${surface}`).toContain(`<${surface}`);
    }
    for (const id of EVIDENCE_SUB_TABS) expect(body, id).toContain(`subTab === '${id}'`);
  });

  it('every sub-tab change goes through the URL writer, not the raw setter', () => {
    // Otherwise a sub-tab is unshareable: the old Operations and Compliance tabs passed
    // `setOpsSubTab` / `setComplianceSubTab` straight through and nothing reached `?sub=`.
    expect(CODE).toContain('onSubTabChange={changeOpsSubTab}');
    expect(CODE).toContain('onSubTabChange={changeEvidenceSubTab}');
    expect(CODE).not.toContain('onSubTabChange={setOpsSubTab}');
    expect(CODE).not.toContain('onSubTabChange={setEvidenceSubTab}');
  });

  it('every section id has a body, and no old id does', () => {
    // Was a `<GovernTabPanel id="...">` census. The panels are ROUTES now, so the same
    // property is asserted against the one `switch` that maps a route to a body: a
    // leftover arm for a dead id would read as a live surface to the next person editing
    // this file, and a missing arm is a blank page.
    expect(VIEW_BODY.length).toBeGreaterThan(1000);
    // The seven ALIASES. `pipeline` and `dashboard` left this loop on 2026-11-10 when they
    // stopped being aliases, and they left it in opposite directions — `pipeline` acquired
    // a `case`, `dashboard` is the landing and must not have one. Both are covered by the
    // `MODEL_TABS` loop below, which is the independent population; keeping them here
    // would have asserted that a live arm was gone.
    for (const { old } of OLD_TAB_IDS) {
      expect(VIEW_BODY, `case '${old}' must be gone`).not.toContain(`case '${old}':`);
    }
    // Every section EXCEPT the default, which is the landing route and has no `case`.
    for (const id of MODEL_TABS) {
      if (id === TAB_DEFAULT) {
        expect(VIEW_BODY, 'the dashboard is the landing, not a case')
          .not.toContain(`case '${id}':`);
        continue;
      }
      expect(VIEW_BODY, `case '${id}' must exist`).toContain(`case '${id}':`);
    }
    // THE TWO PROMOTED IDS, SPELLED OUT, because the loop above would still pass if the
    // split had been reverted and both were back to being aliases: `dashboard` would be
    // skipped as the default and `pipeline` would have no arm to find. Naming them is what
    // makes this gate notice the shape of the change rather than just its consistency.
    expect(VIEW_BODY, "the board is a route now").toContain("case 'pipeline':");
    expect(VIEW_BODY, 'the dashboard is the landing').not.toContain("case 'dashboard':");
  });

  it('the model pill follows the two per-model tabs to their new ids', () => {
    expect(CODE).toContain("const MODEL_CONTEXT_TABS: ModelTabId[] = ['evaluate', 'evidence']");
    // ...and it is driven by the DERIVED section, not by a stored one. The pill renders on
    // the two sub-routes whose content is per-model, so the registry has to be consulted
    // against the route's own tab — which is also why `?model=` survives a section change
    // only for those two (see `useChangeTab`).
    expect(WORKSPACE).toContain('MODEL_CONTEXT_TABS.includes(tab)');
    expect(WORKSPACE).toContain('{showModelPill && (');
  });
});

describe('the on-page guide cannot name a tab that does not exist', () => {
  /**
   * `MODELS_GUIDE` renders on the Model Management page ABOVE the tab bar, so a stale
   * step instructs the reader to visit a tab that is not on the screen beneath it.
   *
   * Measured 2026-11-03, before the fix: it named "Registry", "Explainability &
   * Fairness", "Monitoring", "Governance" and "Lifecycle" — four of which had just
   * stopped being tabs. It also republished a FABRICATION that had already been deleted
   * from the gate itself ("mapped to SageMaker ModelApprovalStatus"): a SageMaker model
   * package carries no Bedrock model id, so the join is impossible, which is why the
   * decision moved to the approval store.
   *
   * These gates read the guide's own text against `MODEL_TABS`, so the next tab rename
   * fails here instead of shipping a guide that contradicts the tab bar.
   */
  const guideSrc = () =>
    readFileSync(
      join(__dirname, '..', 'components', 'govern', 'UnifiedGuide.tsx'),
      'utf8',
    );

  const modelsGuideBlock = () => {
    const src = guideSrc();
    const start = src.indexOf('export const MODELS_GUIDE');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('export const RISK_GUIDE');
    expect(end).toBeGreaterThan(start);
    return src.slice(start, end);
  };

  /**
   * RE-POINTED 2026-11-10, AND THIS ONE IS A NARROWING, SO IT IS STATED PLAINLY.
   *
   * This asserted `titles.map(lowercase)).toEqual([...MODEL_TABS])` — every step title is
   * a CANONICAL tab id, in bar order, with the count equal to the bar's width. Two things
   * broke it, and only one of them is a test problem:
   *
   *   · the bar is EIGHT wide and the guide has SEVEN steps, because the split added
   *     Pipeline and the guide was not given a step for it. That is an accounting fact and
   *     it is pinned below as the single named exception, so a NINTH tab arriving without
   *     a guide step goes red rather than widening the hole.
   *
   *   · the guide's first step is still titled "Overview", which is an ALIAS now and not a
   *     tab id — so the guide names a label the tab bar beneath it does not show. The gate
   *     therefore resolves each title through `resolveModelTab` (a title that names NOTHING
   *     still fails, which is the property) and the LABEL divergence is pinned separately
   *     in the test after this one rather than being dropped.
   *
   * Resolving through the module's own resolver is also what stops this becoming a
   * tautology: `UnifiedGuide.tsx` is a different file from `ModelManagement.tsx`, so the
   * title text and the registry it is checked against remain independent populations.
   */
  it('every step title resolves to a real section, in the bar order', () => {
    /**
     * ── THE EXCEPTION IS CLOSED, 2026-11-10: EIGHT STEPS FOR EIGHT TABS ────────────────
     *
     * This allowed exactly one uncovered tab, `pipeline`, because the split added the tab
     * and the guide was not given a step for it. The guide has one now, so the exception
     * and its non-vacuity companion are gone and the identity is the plain one: the step
     * titles ARE the tab bar, in order, one each.
     *
     * That is strictly stronger. The old form subtracted a hardcoded `'pipeline'` from the
     * expected list, so the day the guide covered it the gate would have gone red for the
     * right reason — which is what it did.
     */
    const block = modelsGuideBlock();
    const titles = [...block.matchAll(/\{\s*title:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(titles).toHaveLength(MODEL_TABS.length);
    const resolved = titles.map((t) => {
      const r = resolveModelTab(t, null);
      expect(r.unrecognized, `guide step "${t}" names nothing in this module`).toBeNull();
      expect(MODEL_TABS as readonly string[], `guide step "${t}"`).toContain(r.tab);
      return r.tab;
    });
    // ORDER MATTERS: the guide walks the pipeline, and a guide whose order disagrees with
    // the tab bar teaches a different sequence than the screen shows. No subtraction now —
    // every tab has a step, so a reorder of either side goes red.
    expect(resolved).toEqual([...MODEL_TABS]);
    // ...and nothing is covered twice, which a length check plus an order check would
    // otherwise miss only if two tabs swapped. Cheap, and it is the assertion a ninth tab
    // bolted on as a duplicate step has to get past.
    expect(new Set(resolved).size).toBe(MODEL_TABS.length);
  });

  it('NO title disagrees with the tab bar any more', () => {
    /**
     * ── THE DIVERGENCE IS CLOSED, AND THIS IS NOW THE GATE THE OLD TITLE ASKED FOR ─────
     *
     * This read `toEqual(['Overview'])` — a KNOWN, PINNED divergence rather than a silent
     * one. The guide's first step was titled "Overview" while the bar's first tab read
     * "Dashboard"; the link landed, because `overview` is an alias, so it was a wording
     * defect and not a dead link. But a reader was told to visit a tab that is not on the
     * screen beneath them, which is what this describe block exists to prevent.
     *
     * The old comment said: "When `MODELS_GUIDE`'s first step is renamed to 'Dashboard'
     * this goes RED on purpose: change it to `toEqual([])`." It was renamed on 2026-11-10,
     * it did go red, and this is that change.
     *
     * ── WHAT THE RENAME FOUND, WHICH WAS WORSE THAN THE TITLE ──────────────────────────
     * The step's DESCRIPTION was about the wrong tab entirely — it described the stage
     * drop-off and "click to drill into that list", which is the Pipeline's content and had
     * been since the split. And it rendered two words this module bans from user-visible
     * text, inside a `title:`/`desc:` pair the jargon scan did not reach. The scan covers
     * those two keys now; `test_model_prose_density` owns that half.
     */
    const titles = [...modelsGuideBlock().matchAll(/\{\s*title:\s*'([^']+)'/g)]
      .map((m) => m[1]);
    const notATabId = titles
      .filter((t) => !(MODEL_TABS as readonly string[]).includes(t.toLowerCase()));
    expect(notATabId, 'guide titles that are not a tab id').toEqual([]);
    // NON-VACUITY, because `[]` is also what a broken parse returns and this file has been
    // bitten by exactly that: an empty offender list is indistinguishable from an empty
    // scan. So the titles really were read, and they really are the width of the bar.
    expect(titles).toHaveLength(MODEL_TABS.length);
    expect(titles[0]).toBe('Dashboard');
  });

  it('no step names a tab that was removed', () => {
    const block = modelsGuideBlock();
    // Only the step DESCRIPTIONS and titles, not the explanatory comment above them,
    // which deliberately quotes the old names to record what changed. Scoping this is the
    // substring trap in reverse — asserting over the whole block fails on its own history.
    const prose = [...block.matchAll(/desc:\s*'([^']*)'/g)].map((m) => m[1]).join(' ');
    for (const dead of ['in the Registry', 'Explainability & Fairness', 'in Monitoring',
      'in Governance', 'in Lifecycle']) {
      expect(prose).not.toContain(dead);
    }
  });

  it('the deleted SageMaker approval fabrication is not republished', () => {
    const prose = [...modelsGuideBlock().matchAll(/desc:\s*'([^']*)'/g)]
      .map((m) => m[1]).join(' ');
    expect(prose).not.toMatch(/ModelApprovalStatus/);
    expect(prose).not.toMatch(/cleared \/ conditional \/ blocked/);
    // And the verdict must be described with its real arity.
    expect(prose).toMatch(/four-state/i);
  });

  it('the guide describes enforcement by CAPABILITY, never by a live state it cannot know', () => {
    const prose = [...modelsGuideBlock().matchAll(/desc:\s*'([^']*)'/g)]
      .map((m) => m[1]).join(' ');
    /*
     * RE-POINTED TWICE, AND THE SECOND TIME IS THE INSTRUCTIVE ONE.
     *
     *   2026-11-11  asserted /Not built/i          — false once the apply arm shipped
     *   2026-11-11  asserted /Built and refusing/i — false once two unsatisfiable guards
     *                                                were narrowed and the act ran
     *   2026-11-13  (unchanged, now false)         — a canary attach landed, so
     *                                                /nothing is attached/i was wrong too
     *
     * THE GUIDE IS A STATIC CONSTANT. It has no access to the deny plan, so every state it
     * asserts has a shelf life measured in days and expires while the gate stays green. Both
     * previous re-points swapped one state claim for another and bought a few days each.
     *
     * So the assertion is now about CAPABILITY and about what the prose must NOT claim. A
     * guide may say the control exists, what it is, and what gates it; the attachment state
     * belongs to the thing that measures it (`attached` / `ATTACHED_STATEMENT` on the plan
     * response), and the guide must defer to it rather than guess.
     */
    expect(prose).toMatch(/proven to prevent/i);
    // It must still name the mechanism, or "prevents" is unfalsifiable prose.
    expect(prose).toMatch(/IAM Deny on model invocation/i);
    expect(prose).toMatch(/requires ADMIN/i);
    // It must DEFER on the live state rather than asserting one in either direction.
    expect(prose).toMatch(/measured on the Enforce tab/i);
    expect(prose).not.toMatch(/nothing is attached/i);
    expect(prose).not.toMatch(/Not built|and refusing/i);
    // The per-principal floor is a durable property and must survive the rewrite.
    expect(prose).toMatch(/per-principal/i);
    // An approval that does not gate anything must not be described as a control.
    expect(prose).toMatch(/record, not a control/i);
  });
});
