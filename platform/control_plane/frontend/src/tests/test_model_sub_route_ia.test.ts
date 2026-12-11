/**
 * MODEL MANAGEMENT IS NINE ROUTES, AND THE ACTIVE VIEW IS NEVER STORED.
 *
 * ── SUPERSEDES "EIGHT ROUTES", 2026-11-10 ─────────────────────────────────────────────
 * `overview` was split into a Dashboard and a Pipeline at the user's request, so
 * `MODEL_ROUTE_VIEWS` carries EIGHT literal segments beside the bare landing (it carried
 * seven) and `runtime` re-points from the landing's tab to `pipeline`. The route table is
 * still the single source and App.tsx is still compared against it, which is why this
 * header is the only place the count had to be corrected.
 *
 * Two things landed together on 2026-11-04 and this file gates both, because the second
 * one is unsafe without the first.
 *
 * ── 1. THE BUG THAT HAD TO BE FIXED FIRST ─────────────────────────────────────────────
 *
 * `ModelManagement.tsx` held the active tab in `useState<ModelTabId>(resolution.tab)` with
 * a `[resolution.tab, activeTab]` effect to re-sync it. `OperationsLanding.tsx:774-796`
 * documents, with a Playwright trace, that this pattern is SILENTLY BROKEN under
 * sub-routes:
 *
 *   /govern/operations/executive?tab=fleet
 *     -> the cross-workspace guard redirects to /govern/operations/operator?tab=fleet
 *     -> React reuses the same component instance (same type, same position), so
 *        `useState(initial)` never re-runs
 *     -> `tabParam` never CHANGED ('fleet' before and after), so the effect never fires
 *     -> rendered: the executive default panel under an operator tab row with NO tab
 *        highlighted, at a URL that says `?tab=fleet`
 *
 * Adding a dependency would patch that instance of the bug. DERIVING removes the class of
 * it, because there is no second copy of the answer that can disagree with the URL. So the
 * section comes from the ROUTE, and all three sub-tab namespaces plus the model pill come
 * from the query string, every render, with no state and no effect in between.
 *
 * `ReportsLanding.tsx:105`/`:110` still carries the original pattern. It has no sub-routes
 * today, so it is latent there rather than live, and it is out of scope here — but it is
 * the next place this bug will appear.
 *
 * ── 2. WHY THE ROUTES EXIST ───────────────────────────────────────────────────────────
 *
 * MEASURED in the browser by the operator at 1440px on 2026-11-04, on `?tab=overview`:
 * 4,390px of scroll, 2,086 words of which 1,249 (60%) were prose, and **48 API requests on
 * ONE arrival** — 36 unique, 12 redundant, and only 10 of the 36 model-related. The
 * sanctioned fix (`components/govern/README.md:645-662`, applied to `audit` and
 * `operations`) is a cheap landing plus literal sub-routes.
 *
 * Every gate below is a VALUE assertion against the module's own exported registry, or a
 * SOURCE assertion scoped to one component. `MODEL_ROUTE_VIEWS` is the single source for
 * the route table, so a hand-typed second copy here would agree on the day it was written
 * and then stop meaning anything — which is why App.tsx is read and compared against the
 * registry rather than against a list in this file.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  MODEL_ROUTE_VIEWS,
  MODEL_TABS,
  ROUTABLE_TAB_IDS,
  TAB_ALIASES,
  TAB_DEFAULT,
  modelHref,
  resolveModelTab,
  tabHop,
  type ModelRouteView,
} from '../components/govern/ModelManagement';
import { codeOnly, openingTags } from './sourceText';

const SRC = join(__dirname, '..');
const CODE = codeOnly(readFileSync(join(SRC, 'components', 'govern', 'ModelManagement.tsx'), 'utf8'));
const APP = codeOnly(readFileSync(join(SRC, 'App.tsx'), 'utf8'));

/**
 * The text from `open` up to (not including) `close`.
 *
 * BOTH ANCHORS MUST BE CODE: `codeOnly` deletes comments before this runs, so an anchor in
 * a comment makes `indexOf` return -1 and the slice silently becomes the rest of the file.
 * Every slice below is paired with a length check and an "it is bounded" assertion, because
 * an assertion over an unbounded or empty slice is the quietest way for a gate to stop
 * gating — `expect('').not.toContain(x)` passes for every x.
 */
function section(source: string, open: string, close: string): string {
  const start = source.indexOf(open);
  if (start === -1) return '';
  const end = source.indexOf(close, start + open.length);
  return source.slice(start, end === -1 ? source.length : end);
}

const LANDING = section(
  CODE, 'export default function ModelManagement()', 'export function ModelWorkspace(',
);
const WORKSPACE = section(CODE, 'export function ModelWorkspace(', 'export type ToolId');

const ROUTE_VIEWS = Object.keys(MODEL_ROUTE_VIEWS) as ModelRouteView[];

/**
 * ── THE THREE DERIVED POPULATIONS ─────────────────────────────────────────────────────
 *
 * Each replaces a hand-typed list that was mutation-confirmed unsafe on 2026-11-09. The
 * general rule, from CLAUDE.md: a list whose only consumer is a loop over itself cannot
 * fail when an entry is deleted, because the entry's check leaves with it. Where an
 * independent population exists, it is read; where one cannot (a ban on a superset), the
 * membership and length are pinned instead.
 */

/** Every `const X = lazy(() => import(` in the module. 29 of them, vs the 17 that were
 *  hand-typed here. */
const LAZY_CHILDREN = [...CODE.matchAll(/^const (\w+) = lazy\(\(\) => import\(/gm)]
  .map((m) => m[1]);

/** Every API client `api/client.ts` exports under the `govern*Api` convention. */
const GOVERN_API_EXPORTS = [
  ...readFileSync(join(SRC, 'api', 'client.ts'), 'utf8').matchAll(/^export const (govern\w*Api)\b/gm),
].map((m) => m[1]);

/** The module the expensive platform hooks moved TO, so each ban can be shown to be real. */
const RUNTIME_VIEW = readFileSync(
  join(SRC, 'components', 'govern', 'models', 'ModelRuntimeView.tsx'), 'utf8',
);

// ════════════════════════════════════════════════════════════════════════════════
// 0. The slices are real. Everything below depends on this.
// ════════════════════════════════════════════════════════════════════════════════

describe('the component slices are bounded and non-empty', () => {
  it('the landing is a real slice that stops before the workspace', () => {
    expect(LANDING.length).toBeGreaterThan(1500);
    expect(LANDING).not.toContain('export function ModelWorkspace(');
    // NON-VACUITY ANCHOR, RE-POINTED 2026-11-10. This read `<ModelLoopView`, which moved
    // out of the landing and into `ViewBody`'s `case 'pipeline':` arm when the user split
    // the Dashboard from the Pipeline. The anchor's job is to prove the slice really is
    // the landing component rather than an empty string, so it has to be something the
    // landing still renders: the findings card is now its ONLY data surface, which makes
    // it the strongest available anchor rather than merely an available one.
    //
    // `openingTags`, NOT `toContain`, AND THE DIFFERENCE WAS MEASURED. The first version of
    // this line was `expect(LANDING).toContain('<ModelGovernanceFindings')` and mutation
    // M14 renamed the mount to `<ModelGovernanceFindingsX` — which CONTAINS that substring,
    // so this file stayed GREEN over a landing that renders nothing. `openingTags` rejects a
    // longer identifier by construction, which is the reason it exists in `sourceText.ts`.
    const findings = openingTags(LANDING, 'ModelGovernanceFindings');
    expect(findings, 'the landing must mount the findings card exactly once')
      .toHaveLength(1);
    expect(findings[0]).toContain('onSeeSection=');
    // ...and the board is NOT here, which is the half the old anchor can no longer say.
    expect(openingTags(LANDING, 'ModelLoopView')).toHaveLength(0);
  });

  it('the workspace is a real slice that stops before ViewBody', () => {
    expect(WORKSPACE.length).toBeGreaterThan(1500);
    expect(WORKSPACE).not.toContain('function ViewBody(');
    expect(WORKSPACE).toContain('<ViewBody');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 1. THE ROUTE TABLE — one source, and App.tsx is compared against it
// ════════════════════════════════════════════════════════════════════════════════

describe('every section is reachable at a literal path', () => {
  it('the registry covers every tab except the default, and nothing invented', () => {
    // The default IS the landing, so it must NOT have a child path — `/govern/models/
    // overview` would be a second url for the same screen.
    for (const tab of MODEL_TABS) {
      if (tab === TAB_DEFAULT) {
        expect(ROUTE_VIEWS as string[], 'the overview is the landing').not.toContain(tab);
        continue;
      }
      expect(ROUTE_VIEWS as string[], `${tab} needs a route`).toContain(tab);
    }
    // Every registry value is a real tab, so no route can highlight a section that does
    // not exist in the bar.
    for (const [view, tab] of Object.entries(MODEL_ROUTE_VIEWS)) {
      expect(MODEL_TABS as readonly string[], `${view} -> ${tab}`).toContain(tab);
    }
    // EIGHT, superseding SEVEN on 2026-11-10: the seven non-default sections (the six
    // lifecycle ones plus `pipeline`, which the split promoted out of the landing) and
    // `runtime`. Asserted as an ACCOUNTING IDENTITY derived from `MODEL_TABS` rather than
    // as a remembered number, so neither half can drift: the segments are exactly the
    // tabs minus the default, plus the one segment that is not a tab.
    expect(new Set(ROUTE_VIEWS)).toEqual(new Set([
      ...(MODEL_TABS as readonly string[]).filter((t) => t !== TAB_DEFAULT),
      'runtime',
    ]));
    expect(ROUTE_VIEWS).toHaveLength(8);
    expect(ROUTE_VIEWS as string[]).toContain('runtime');
    expect(MODEL_TABS as readonly string[], 'runtime is a view, never a tab')
      .not.toContain('runtime');
    // RE-POINTED 2026-11-10. This asserted `runtime` highlighted `TAB_DEFAULT`, which was
    // right while the loop and the deck were two views of ONE landing tab. They are not:
    // the strip switches between the board and the deck, so both belong to `pipeline` and
    // the deck must not light up the Dashboard. The registry's own docblock states the
    // same re-point, and this is the value half of it.
    expect(MODEL_ROUTE_VIEWS.runtime).toBe('pipeline');
    expect(MODEL_ROUTE_VIEWS.runtime).not.toBe(TAB_DEFAULT);
    // Two SEGMENTS, one TAB — the only pair in the table that shares a highlight, and the
    // reason the identity above adds exactly one for `runtime`.
    expect(MODEL_ROUTE_VIEWS.pipeline).toBe('pipeline');
  });

  it('App.tsx mounts every one of them, literally', () => {
    for (const view of ROUTE_VIEWS) {
      expect(APP, `route for ${view}`).toContain(`path="/govern/models/${view}"`);
      expect(APP, `shell for ${view}`).toContain(`<ModelWorkspace view="${view}" />`);
    }
    expect(APP).toContain('path="/govern/models"');
    expect(APP).toContain('<ModelManagement />');
  });

  it('and mounts NOTHING ELSE under /govern/models', () => {
    // A route App.tsx has and the registry does not is a page nothing links to and no
    // gate covers. Compared as sets in both directions, which is the half a `toContain`
    // loop misses.
    const mounted = [...APP.matchAll(/path="\/govern\/models\/([a-z-]+)"/g)].map((m) => m[1]);
    expect(new Set(mounted)).toEqual(new Set(ROUTE_VIEWS));
    expect(mounted).toHaveLength(ROUTE_VIEWS.length);
  });

  it('NO param route, because it would shadow every future child page', () => {
    // The README states this for the audit split and App.tsx states it for the three
    // standalone AGENTSEC05 routes: `/govern/audit/:workspace` would have swallowed
    // `/govern/audit/posture`. Same trap, same rule.
    expect(APP).not.toMatch(/path="\/govern\/models\/:/);
    expect(APP).not.toMatch(/path="\/govern\/models\/\*"/);
  });

  it('the one workspace shell is parameterised, not copy-pasted seven times', () => {
    expect(CODE).toContain('export function ModelWorkspace({ view }: { view: ModelRouteView })');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 2. modelHref IS the mapping. Nothing else writes a path.
// ════════════════════════════════════════════════════════════════════════════════

describe('modelHref', () => {
  it('sends the default to the bare landing, never to /overview', () => {
    expect(modelHref(TAB_DEFAULT)).toBe('/govern/models');
    // ...and that is not an accident of string building: a non-default is a child path.
    expect(modelHref('evaluate')).toBe('/govern/models/evaluate');
    expect(modelHref('evaluate')).not.toBe('/govern/models');
  });

  it('gives every section its own path', () => {
    const paths = MODEL_TABS.map((t) => modelHref(t));
    expect(new Set(paths).size).toBe(MODEL_TABS.length);
    for (const tab of MODEL_TABS) {
      if (tab === TAB_DEFAULT) continue;
      expect(modelHref(tab)).toBe(`/govern/models/${tab}`);
    }
    expect(modelHref('runtime')).toBe('/govern/models/runtime');
  });

  it('carries a sub-tab as `?sub=`, and drops it when there is none', () => {
    expect(modelHref('evaluate', 'gate')).toBe('/govern/models/evaluate?sub=gate');
    expect(modelHref('operate', 'availability')).toBe('/govern/models/operate?sub=availability');
    for (const empty of [null, '']) {
      expect(modelHref('evaluate', empty)).toBe('/govern/models/evaluate');
    }
  });

  it('EVERY alias resolves to a path App.tsx actually routes', () => {
    // THE WHOLE POINT OF THE CHANGE, as one property: sixteen inbound `?tab=` links in
    // eleven files were not edited, so each one now has to resolve to a section AND that
    // section has to have a literal route. A missing route would 404 into App.tsx's
    // catch-all redirect to Home — a worse failure than the old silent wrong-tab.
    for (const alias of Object.keys(TAB_ALIASES)) {
      const r = resolveModelTab(alias, null);
      const href = modelHref(r.tab, r.sub);
      const path = href.split('?')[0];
      expect(r.unrecognized, alias).toBeNull();
      if (r.tab === TAB_DEFAULT) {
        expect(path, `${alias} -> landing`).toBe('/govern/models');
      } else {
        expect(APP, `${alias} -> ${path}`).toContain(`path="${path}"`);
      }
    }
    /*
     * THE FLOOR WAS 19 UNTIL 2026-11-10, AND A FLOOR WAS THE WRONG DEVICE ANYWAY.
     *
     * The split moved three names between the two registries: `pipeline` and `dashboard`
     * left `TAB_ALIASES` for `MODEL_TABS`, and `overview` went the other way. So the alias
     * map is 18 keys where it was 19, and a `>= 19` floor fails for a change that invented
     * nothing and stranded nothing.
     *
     * Replaced with the CONSERVATION IDENTITY, which is the real property and which a
     * floor could never state: the number of ids `?tab=` accepts did not change. Three
     * names crossed between the registries in a net-neutral direction, so the total is
     * still 26, and `ROUTABLE_TAB_IDS` is read as the independent third population that
     * has to agree with both. A deleted alias now fails on the sum rather than sliding
     * under a floor.
     */
    expect(MODEL_TABS.length + Object.keys(TAB_ALIASES).length).toBe(26);
    expect(ROUTABLE_TAB_IDS).toHaveLength(26);
    expect(Object.keys(TAB_ALIASES)).toHaveLength(18);
    expect(new Set(ROUTABLE_TAB_IDS).size, 'a name in both registries')
      .toBe(ROUTABLE_TAB_IDS.length);
  });

  it('and the eval deep link published as THE addressable form still works', () => {
    // `deploymentGateData.ts:78` publishes `?tab=evaluations&sub=gate`. Under routes it
    // has to land on `/govern/models/evaluate?sub=gate` — both halves, or the link opens
    // Model Evaluations instead of the Deployment Gate.
    const r = resolveModelTab('evaluations', 'gate');
    expect(modelHref(r.tab, r.sub)).toBe('/govern/models/evaluate?sub=gate');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 2b. THE HOP TERMINATES. A loop here is an unresponsive page.
// ════════════════════════════════════════════════════════════════════════════════

describe('tabHop', () => {
  const hop = (query: string) => {
    const params = new URLSearchParams(query);
    return tabHop(params, resolveModelTab(params.get('tab'), params.get('sub')));
  };

  it('drops `tab=` — which is the only reason the redirect terminates', () => {
    // The PATH carries the section after the hop. If `tab=` survived, the landing would
    // resolve it again, hop again, and never settle; `replace` makes that invisible in the
    // history and visible only as a hung tab.
    for (const query of ['tab=evaluations', 'tab=dashboard', 'tab=gate&sub=gate',
      'tab=availability', 'tab=Evaluate', 'tab=compliance&model=x']) {
      expect(hop(query), query).not.toContain('tab=');
    }
  });

  it('is idempotent: a second pass over the result wants no hop at all', () => {
    // The real loop test. Re-resolve what the hop produced; `rewrite` must be false and
    // the section must already be the landing's default, which is what "no hop" means.
    for (const query of ['tab=evaluations&sub=gate', 'tab=pipeline&stage=gate',
      'tab=monitoring', 'tab=bias']) {
      const after = new URLSearchParams(hop(query).split('?')[1] ?? '');
      const second = resolveModelTab(after.get('tab'), after.get('sub'));
      expect(second.rewrite, query).toBe(false);
      expect(second.tab, query).toBe(TAB_DEFAULT);
      expect(second.unrecognized, query).toBeNull();
    }
  });

  /**
   * RE-POINTED 2026-11-10, AND THE FIXTURE THAT BROKE IS WORTH THE PARAGRAPH.
   *
   * This asserted `hop('tab=pipeline&stage=gate') === '/govern/models?stage=gate'`. That
   * was correct while `pipeline` was an ALIAS for the landing: the hop dropped `tab=`,
   * landed on the bare landing, and `?stage=` arrived at the one component that reads it.
   *
   * `pipeline` is a canonical tab with its own route now, so the same input produces
   * `/govern/models/pipeline?stage=gate` — which is what `pathOfTab` must do for a
   * non-default tab, and is right for the URL that was asked for. MEASURED rather than
   * assumed, by reading the two functions the brief named:
   *
   *   · `pathOfTab` (ModelManagement.tsx:567) returns the bare landing ONLY for
   *     `TAB_DEFAULT`, which is `dashboard`. `pipeline` therefore gets `/govern/models/
   *     pipeline`, and `tabHop` copies every surviving param onto it.
   *   · `stageHref` (ModelManagement.tsx:1120) navigates to
   *     `${modelHref(TAB_DEFAULT)}?stage=`, i.e. to `/govern/models` — NOT to the pipeline
   *     route. And `searchParams.get('stage')` occurs exactly once in the module
   *     (line 844), inside the LANDING; `ModelWorkspace` never reads it and no component
   *     under `loop/` or `models/` reads it either.
   *
   * So `?stage=` is a DASHBOARD-LANDING param, not a pipeline one, and the consequence is
   * recorded here rather than papered over: `/govern/models/pipeline?stage=gate` renders
   * the board with a `stage` nothing consumes. That is the shape of the defect
   * "a stage drill from a sub-route NAVIGATES to the landing" below was written for, and
   * it is reachable only by hand-editing a url or by a legacy `?tab=pipeline&stage=`
   * link — the inbound census in test_model_tab_ia lists no such link.
   *
   * The PROPERTY this test is about — every other param survives the hop — is therefore
   * asserted on BOTH shapes: the alias hop that lands on the stage's own reader, and the
   * canonical hop that keeps its own path.
   */
  it('carries every other param across the hop', () => {
    // `&stage=`, `&model=` and anything a future caller adds. The old canonicalising
    // effect preserved them by building from the current params; so does this.
    //
    // THE ALIAS HOP, which is where `?stage=` is actually read.
    expect(hop('tab=overview&stage=gate')).toBe('/govern/models?stage=gate');
    // THE CANONICAL HOP: `pipeline` keeps its own path and the param rides along.
    expect(hop('tab=pipeline&stage=gate')).toBe('/govern/models/pipeline?stage=gate');
    expect(hop('tab=evaluations&model=anthropic.claude')).toBe(
      '/govern/models/evaluate?model=anthropic.claude',
    );
    expect(hop('tab=evaluations&sub=gate&model=x')).toContain('sub=gate');
    expect(hop('tab=evaluations&sub=gate&model=x')).toContain('model=x');
  });

  it('and writes the alias\'s own sub when the url carried none', () => {
    // `availability` is the only alias whose target sub is not its tab's default, so it
    // is the only fixture that crosses this branch.
    expect(hop('tab=availability')).toBe('/govern/models/operate?sub=availability');
    // ...while a url sub BEATS the alias sub, unchanged from the pre-route contract.
    expect(hop('tab=availability&sub=monitoring')).toBe('/govern/models/operate?sub=monitoring');
  });

  it('leaves a bare landing bare, with no stray `?`', () => {
    // `tab=pipeline` WAS one of these two fixtures and is not any more: it is a canonical
    // tab with its own path, so the hop it produces is no longer the landing. `overview`
    // takes its place as the alias that collapses to the bare landing, which is the pair
    // this gate is about — an empty query must not leave a trailing `?` behind.
    expect(hop('tab=overview')).toBe('/govern/models');
    expect(hop('tab=dashboard')).toBe('/govern/models');
    // ...and the same no-stray-`?` property on a non-default path, which is the arm the
    // two fixtures above cannot exercise at all.
    expect(hop('tab=pipeline')).toBe('/govern/models/pipeline');
    expect(hop('tab=registry')).toBe('/govern/models/inventory');
    for (const query of ['tab=overview', 'tab=dashboard', 'tab=pipeline', 'tab=registry']) {
      expect(hop(query), query).not.toContain('?');
    }
  });
});

describe('the eval deep link, again, through the component path', () => {
  it('resolves and hops to the Deployment Gate', () => {
    // `deploymentGateData.ts:78` publishes `?tab=evaluations&sub=gate`. Under routes it
    // has to land on `/govern/models/evaluate?sub=gate` — both halves, or the link opens
    // Model Evaluations instead of the Deployment Gate.
    const r = resolveModelTab('evaluations', 'gate');
    expect(modelHref(r.tab, r.sub)).toBe('/govern/models/evaluate?sub=gate');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 3. DERIVE, NEVER STORE — the bug that had to be fixed before adding routes
// ════════════════════════════════════════════════════════════════════════════════

describe('the active view is derived from the URL', () => {
  it('no tab state and no re-sync effect survives anywhere in the file', () => {
    // The exact pattern that was removed, and the three sub-tab copies of it. Each is
    // asserted as the DECLARATION, so a renamed setter cannot slip past: the state would
    // have to be declared somewhere.
    expect(CODE).not.toContain('useState<ModelTabId>');
    expect(CODE).not.toContain('setActiveTab');
    expect(CODE).not.toContain('useState<EvalSubTab>');
    expect(CODE).not.toContain('useState<OpsSubTab>');
    expect(CODE).not.toContain('useState<EvidenceSubTab>');
    expect(CODE).not.toContain('setEvalSubTab');
    expect(CODE).not.toContain('setOpsSubTab');
    expect(CODE).not.toContain('setEvidenceSubTab');
    expect(CODE).not.toContain('setSelectedModelId');
  });

  it('the section comes from the route and the sub-tabs from `?sub=`', () => {
    // The positive half. A lone negative assertion is not coverage — and two vitest
    // matchers (`not.toBe`, `not.toBeNull`) silently pass on `undefined`, so a negative
    // over a field that stopped existing reads as a pass.
    expect(WORKSPACE).toContain('const tab = MODEL_ROUTE_VIEWS[view]');
    expect(WORKSPACE).toContain('resolveEvalSubTab(subFromUrl)');
    expect(WORKSPACE).toContain('resolveOpsSubTab(subFromUrl)');
    expect(WORKSPACE).toContain('resolveEvidenceSubTab(subFromUrl)');
    expect(WORKSPACE).toContain("searchParams.get('model')");
  });

  it('the landing holds NO state and runs NO effect', () => {
    // It resolves the url, hops if it must, and renders. Anything else here is a second
    // copy of something the url already says.
    expect(LANDING).not.toContain('useState');
    expect(LANDING).not.toContain('useEffect');
  });

  it('the workspace holds exactly ONE piece of state, and it is the modal', () => {
    // A modal is the one thing on this page that is legitimately NOT addressable: nothing
    // links to an open dialog and a reload should not reopen one. Pinned as a COUNT so a
    // second `useState` cannot appear beside it without this going red.
    expect(WORKSPACE.match(/useState/g) ?? []).toHaveLength(1);
    expect(WORKSPACE).toContain('useState<ToolId | null>(null)');
    expect(WORKSPACE).not.toContain('useEffect');
  });

  it('a stage drill from a sub-route NAVIGATES to the pipeline, which reads the param', () => {
    // FOUND BY INSPECTION OF MY OWN DIFF, 2026-11-04, and it is the failure mode the
    // brief warned about: the first version wrote `?stage=` with `setSearchParams` from
    // the workspace, producing `/govern/models/approve?stage=approve` — a path that
    // renders the approval panel and a param only the LANDING reads. The address bar
    // would have changed and nothing else would, which is worse than a dead button.
    /**
     * ── THE TARGET CHANGED ON 2026-11-10, AND ONLY BECAUSE THE READER DID ───────────────
     *
     * This pinned `modelHref(TAB_DEFAULT)` — the landing — and that was correct for as long
     * as the landing was the only place `?stage=` was read. Re-pointing it at the pipeline
     * was in fact tried and REVERTED once, because at that moment the pipeline route
     * ignored the param: the drill would have changed the address bar and rendered an
     * unfiltered list, which is worse than a dead button.
     *
     * The levels now live on the pipeline route, so the condition that revert was waiting
     * on is met. The gate below is the SAME property — a drill must land where its param
     * is read — stated against the route that reads it. The pairing is what makes it a
     * property rather than a coordinate: both halves are asserted, so a future author
     * moving the reader back without moving the target goes red.
     */
    expect(WORKSPACE).toContain('const stageHref = (stage: string)');
    expect(WORKSPACE).toMatch(
      /navigate\(`\$\{modelHref\('pipeline'\)\}\?stage=\$\{encodeURIComponent\(stage\)\}`\)/,
    );
    // THE OTHER HALF: the target really does read the param. Without this the assertion
    // above is a coordinate, and the reverted version of this change would have satisfied
    // it perfectly while the list silently refused to filter.
    expect(WORKSPACE).toContain("const drillStage = view === 'pipeline' ? searchParams.get('stage') : null;");
    // Over `CODE` rather than a slice because `ViewBody` sits outside this file's
    // `WORKSPACE` boundary (`section(... 'export type ToolId')`). The string names its own
    // prop binding, so it is unambiguous without one — and counted, so a second list
    // rendered from a different source shows up.
    expect((CODE.match(/<ModelList stage=\{drillStage\}/g) ?? [])).toHaveLength(1);
    // ...and the landing is NOT the target any more, which is the half a rename would miss.
    expect(WORKSPACE).not.toContain('modelHref(TAB_DEFAULT)}?stage=');
    expect(WORKSPACE).toContain('onSelectStage={stageHref}');
    // ...and the param is NOT written in place from here. `setSearchParams` is legitimate
    // in this component for `?sub=` and `?model=`, which the route DOES read; it is never
    // legitimate for `?stage=`.
    expect(WORKSPACE).not.toMatch(/next\.set\('stage'/);
  });

  it('a cross-section `?tab=` is REDIRECTED, not silently ignored', () => {
    // `/govern/models/evaluate?tab=approve` must render Approve, at Approve's url. The
    // guard is the reason deriving was mandatory first: this redirect reuses the same
    // component instance, which is precisely when a `useState` initializer does not re-run.
    expect(WORKSPACE).toContain('resolution.tab !== tab');
    expect(WORKSPACE).toContain('<Navigate to={tabHop(searchParams, resolution)} replace />');
    expect(LANDING).toContain('<Navigate to={tabHop(searchParams, resolution)} replace />');
  });

  it('an unrecognised `?tab=` is announced on BOTH the landing and a sub-route', () => {
    // Eight urls can now show this notice. It was mounted once, on one tab, and said "the
    // default" — which would have been false on seven of them.
    expect(LANDING).toContain('<UnrecognizedTabNotice token={resolution.unrecognized}');
    expect(WORKSPACE).toContain('<UnrecognizedTabNotice token={resolution.unrecognized}');
    expect(CODE).not.toMatch(/the default — not a match/);
    // ...and it is CONDITIONAL in both places. An unconditional notice would be worse
    // than none.
    expect((LANDING.match(/resolution\.unrecognized !== null &&/g) ?? [])).toHaveLength(1);
    expect((WORKSPACE.match(/resolution\.unrecognized !== null &&/g) ?? [])).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4. THE LANDING IS THE CHEAPEST ARRIVAL IN THE MODULE
// ════════════════════════════════════════════════════════════════════════════════

describe('nothing expensive mounts on arrival at /govern/models', () => {
  it('the two platform hooks are not imported by the shell at all', () => {
    // `useGovernanceAggregator` issues ~18 reads (including `govern/command-center/data`
    // at 5.3s and `govern/compliance/posture` at 5.4s) and `useGuardrailMetrics` two more.
    // Both existed on this page ONLY to fill the four Deployed Inventory tiles on the
    // runtime deck, so both moved with it. Asserted on the IMPORT, which is the thing a
    // future edit would reach for first.
    //
    // THE LIST'S OWN SIZE IS PINNED, AND EVERY ENTRY IS VERIFIED AGAINST THE FILE THAT NOW
    // OWNS IT. Mutation-confirmed open on 2026-11-09: dropping `'LiveHeader'` left this
    // file at 33 passed, so the ban on the single most expensive import on the page was
    // one deletion away from covering four names instead of five. There is no mechanical
    // population for "identifiers this shell must not reach for" — it bans a superset of
    // what any one edit would reintroduce — so the device is a cardinality pin, paired
    // with a per-name check against `models/ModelRuntimeView.tsx`, which is where each of
    // them went. That pairing closes the stale direction too: a name invented here, or one
    // that later moves somewhere else, fails rather than sitting in the list banning air.
    const MOVED_TO_THE_RUNTIME_DECK = [
      'useGovernanceAggregator', 'useGuardrailMetrics', 'measuredCount',
      'LiveModelInventory', 'LiveHeader',
    ];
    expect(MOVED_TO_THE_RUNTIME_DECK).toHaveLength(5);
    expect(new Set(MOVED_TO_THE_RUNTIME_DECK).size).toBe(5);
    for (const hook of MOVED_TO_THE_RUNTIME_DECK) {
      expect(CODE, `${hook} belongs to the runtime route now`).not.toContain(hook);
      expect(RUNTIME_VIEW, `${hook} is banned here but nothing owns it`).toContain(hook);
    }
  });

  it('the landing issues no model API call of its own', () => {
    // The spine read belongs to `ModelGovernanceFindings` and to the loop view's hook,
    // each of which badges its own source. The landing itself fetches nothing.
    //
    // THE POPULATION IS `api/client.ts`, not a list here. Until 2026-11-09 this looped six
    // hand-typed symbols and the hole was mutation-confirmed: dropping `'useGovernModels'`
    // left the file at 33 passed. Every `govern*Api` the client exports is enumerated off
    // the declaration instead, so the ban covers all 71 of them rather than the five
    // someone remembered — and a seventy-second one is covered on the day it is written.
    expect(GOVERN_API_EXPORTS.length, 'parsed no govern*Api exports out of api/client.ts')
      .toBeGreaterThanOrEqual(60);
    const called = GOVERN_API_EXPORTS.filter((api) => LANDING.includes(api));
    expect(called, 'API clients reached from the landing block').toEqual([]);
    // ...and no `useGovern*` hook either, which is the other way a read gets mounted.
    expect([...LANDING.matchAll(/\buseGovern\w*\b/g)].map((m) => m[0])).toEqual([]);
    // Non-vacuity for the two above: the slice really is the landing, and the symbols
    // really do occur in this module (just not in that block).
    expect(LANDING.length).toBeGreaterThan(1500);
    expect(GOVERN_API_EXPORTS.filter((api) => CODE.includes(api)).length).toBeGreaterThan(0);
  });

  it('the dashboard\'s three cards share ONE model-list read, not three', () => {
    /**
     * THE ASSERTION THAT MADE THE THIRD DATA CARD AFFORDABLE.
     *
     * `/govern/models/onboarding` is this module's most expensive read — 40.3s cold against
     * a 60s client timeout. The dashboard rebuild on 2026-11-10 took it from one consumer
     * to three, and the obvious fix was to hoist the fetch into the landing. The two
     * assertions above rejected that, correctly: a landing that fetches on its children's
     * behalf lets a card render a number whose provenance it never saw.
     *
     * So the de-duplication lives in a hook, and this is what stops it from quietly
     * becoming three calls again — because NOTHING ELSE WOULD NOTICE. Three parallel reads
     * of a warm endpoint look exactly like one on screen; the symptom is a 2-minute cold
     * arrival that a developer with a warm cache never sees.
     */
    // `codeOnly`, so every assertion below is about the code and not about the docblock
    // that describes it. Both directions matter here: a positive assertion over raw source
    // is satisfied by the comment explaining the line, and the negative ones further down
    // defend CODE constructs, which is exactly what `codeOnly` leaves intact.
    const HOOK = codeOnly(readFileSync(
      join(SRC, 'components', 'govern', 'models', 'useModelOnboarding.ts'), 'utf8',
    ));

    // ── ONE CALL SITE IN THE WHOLE MODULE, and it is inside the hook ──────────────────
    // Counted rather than merely located: `toContain` is satisfied by any one of several
    // copies, which is how a guard that must exist in one place ends up existing in three.
    const callSites = (CODE.match(/governModelOnboardingApi\.get\(\)/g) ?? []).length;
    expect(callSites, 'the shell must not call the model-list API directly at all')
      .toBe(0);
    expect((HOOK.match(/governModelOnboardingApi\.get\(\)/g) ?? []).length).toBe(1);

    // ── THE SHARING MECHANISM IS MODULE-SCOPED AND CLEARED ON SETTLE ───────────────────
    // A promise held at module scope is what lets two components that know nothing about
    // each other share one request. The `finally` is the half that is easy to omit and
    // expensive to omit: without it a rejected read stays pinned here and every later
    // mount awaits the same dead promise and re-fails against it, so one transient
    // failure becomes a permanently broken page.
    expect(HOOK).toContain('let inFlight: Promise<AwsModelOnboardingResponse> | null = null;');
    expect(HOOK).toContain('.finally(() => { inFlight = null; });');
    expect(HOOK).toContain('if (inFlight === null) {');

    // ── AND IT IS NOT A RESULT CACHE ───────────────────────────────────────────────────
    // The distinction is the honesty property. An in-flight dedupe shares a request;
    // a result cache would hand a later reader a model list of unknown age under a Live
    // badge, which is this module's definition of a wrong number. Asserted as the absence
    // of the two things a cache needs — a stored result and a timestamp to age it.
    expect(HOOK).not.toContain('let cached:');
    expect(HOOK).not.toContain('Date.now()');

    // ── EVERY CONSUMER GOES THROUGH IT, AND IT IS THE CALL THAT COUNTS ─────────────────
    // Pinned as exact membership so a fourth consumer shows up in a diff rather than
    // silently arriving with its own fetch.
    //
    // MATCHED ON `useModelOnboarding(`, THE INVOCATION, NOT THE BARE IDENTIFIER — and this
    // is the one mutation of five that came back green on the first run. Replacing the
    // hook CALL in `DashboardKpis.tsx` with a hardcoded value left the test passing,
    // because the now-unused `import { useModelOnboarding }` line still contained the
    // name. That is this repo's catalogued substring trap, in a file whose own comments
    // warn about it: an import, a type reference or a sibling's identical line satisfies a
    // `toContain` just as well as the construct you meant. An import has no parenthesis
    // after the name; a call does.
    const callsTheHook = (src: string) => /\buseModelOnboarding\(\)/.test(src);
    const consumers = ['DashboardKpis.tsx', 'SpendUnderGovernance.tsx']
      .filter((f) => callsTheHook(codeOnly(readFileSync(
        join(SRC, 'components', 'govern', 'models', f), 'utf8',
      ))));
    expect(consumers).toEqual(['DashboardKpis.tsx', 'SpendUnderGovernance.tsx']);
    // ...and the findings card, which lives in the shell rather than in `models/`. The
    // WHOLE destructure, not a fragment, so a card that stopped reading `failed` — and
    // therefore stopped telling a reader the difference between an unread list and an
    // empty one — does not slip through.
    expect(CODE).toContain('const { data, loading, failed } = useModelOnboarding();');
  });

  it('every route-level child is behind lazy(), including the runtime deck', () => {
    // Routes stop a panel MOUNTING; `lazy()` stops its code and its transitive imports
    // (recharts, @xyflow, jspdf) being parsed on arrival. The exemplar keeps 19 children
    // lazy for the same reason.
    //
    // THE POPULATION IS THE FILE'S OWN `lazy()` DECLARATIONS, and finding that out is what
    // this fix was worth. The hand list this replaces carried 17 names; the module declares
    // TWENTY-NINE lazy children, so TWELVE were enrolled in nothing — not the "must be
    // lazy" check and, more importantly, not the "must not ALSO be a static import" check
    // that is the one a future edit can actually break. Exactly the shape CLAUDE.md
    // records for the prose ratchet: a hand-kept list summed over itself, defending the
    // half of the module someone happened to type out.
    //
    // Membership is pinned in BOTH directions against that derived set, because a floor
    // alone would let one child stop being lazy while another was added.
    expect(LAZY_CHILDREN.length, 'parsed no lazy() declarations').toBeGreaterThanOrEqual(30);
    // ── THIS GATE'S OWN FAILURE MESSAGE USED TO MISDIRECT, fixed 2026-11-12 ─────────────
    //
    // The duplicate check below interpolated the ENTIRE `LAZY_CHILDREN` array into its
    // message. vitest renders that string in the same frame as whichever assertion
    // actually failed, so when the MEMBERSHIP pin further down failed on one missing
    // entry, a duplicate-sounding dump appeared immediately above it — and the membership
    // failure itself truncates to `expected [ 'AIQualityMonitor', …(30) ] to deeply equal
    // [ …(29) ]`, which reads like a COUNT check rather than a set-equality check.
    //
    // Two readers (two separate Claude sessions, 2026-11-12) independently concluded "a
    // lazy child is declared twice", built a mechanism for it, and went hunting a
    // duplicate that did not exist. `:682` had passed; the real failure was one unenrolled
    // name. A gate that misdescribes its own failure costs more than the bug it catches,
    // so: the duplicate message now names ONLY the duplicates, and the membership pin
    // carries a message naming the exact set difference in both directions.
    const seenOnce = new Set<string>();
    const declaredTwice = LAZY_CHILDREN.filter((n) => seenOnce.size === seenOnce.add(n).size);
    expect(new Set(LAZY_CHILDREN).size, `lazy child(ren) declared twice: ${declaredTwice.join(', ') || '(none)'}`)
      .toBe(LAZY_CHILDREN.length);

    /** The enrolled set. A new lazy child must be added here in the same commit. */
    const PINNED_LAZY_CHILDREN = [
      'AIQualityMonitor', 'BiasFairness', 'DeploymentGate', 'GateThresholdArm',
      'HallucinationDetection',
      // ENROLLED 2026-12-01 with the latent invoke-capability panel. Lazy AND
      // fetch-on-action, like the deny plan beside it, and for a compounded version of the
      // same cost argument: its read pays a PAGINATED `iam:GetAccountAuthorizationDetails`
      // as well as a Logs Insights query billed per GB scanned.
      //
      // ALPHABETICAL POSITION, per the warning on `ModelScpPanel` below: the list is
      // compared against its own `.sort()`, and `.sort()` is UTF-16 ordered, so this sits
      // between `HallucinationDetection` and `LlmMonitoringPatterns` ('a' < 'l') and NOT
      // next to the sibling enforce panels where it reads naturally.
      'LatentInvokeCapabilityPanel',
      'LlmMonitoringPatterns', 'MRMFrameworkExplorer', 'ModelApprovalPanel',
      'ModelChangeTimeline', 'ModelComparison', 'ModelDenyPlanPanel',
      'ModelDependencyGraph', 'ModelDependencyPanel', 'ModelDeprecationExposure',
      'ModelDossier', 'ModelDriftPanel', 'ModelEvaluations', 'ModelExplainability',
      'ModelGovernance', 'ModelLifecycle', 'ModelLineageViewer', 'ModelList',
      'ModelLoopView', 'ModelMonitoring', 'ModelOperations', 'ModelRegistry',
      // ENROLLED 2026-11-12 with the file that created it. `ModelRetirementRegister` is the
      // reporting surface for the decommission write, mounted in Evidence -> Lifecycle. It
      // MUST stay lazy for a sharper reason than bundle size: its read is 73s cold, so a
      // static import would put a minute-long Logs-Insights-backed read one step from the
      // module's arrival path. The component additionally does not fetch on mount.
      'ModelRetirementRegister',
      // ENROLLED 2026-11-13 with the SCP scaling arm. Lazy for the same reason as the deny
      // panel: the Enforce tab's arrival cost must not grow because a SECOND enforcement
      // mechanism exists beside the first.
      //
      // ALPHABETICAL POSITION MATTERS HERE and cost a failed run. The list is compared
      // against its own `.sort()`, so enrolling correctly is not enough — I first inserted
      // this next to `ModelDenyPlanPanel`, where it reads naturally beside its sibling, and
      // the gate failed with "declared but NOT enrolled: [none]. Enrolled but no longer
      // declared: [none]" while the arrays still differed. That message's closing line
      // ("Neither of those is a duplicate — read this sentence before theorising about
      // one") is what pointed at ordering rather than membership, and it earned its keep.
      //
      // Unlike the deny plan this panel DOES fetch on mount once loaded: it reads
      // Organizations metadata and the onboarding spine, not a billable Logs Insights
      // query, so the cost argument for deferring the fetch does not apply to it.
      'ModelRuntimeView', 'ModelScpPanel',
      'RagEvaluations', 'RiskScoringCalculator', 'RunProbeAction',
    ];

    const sorted = [...LAZY_CHILDREN].sort();
    const missingFromPin = sorted.filter((n) => !PINNED_LAZY_CHILDREN.includes(n));
    const goneFromSource = PINNED_LAZY_CHILDREN.filter((n) => !sorted.includes(n));
    expect(
      sorted,
      `lazy children declared but NOT enrolled in this list: [${missingFromPin.join(', ') || 'none'}]. `
      + `Enrolled here but no longer declared in the module: [${goneFromSource.join(', ') || 'none'}]. `
      + 'Neither of those is a duplicate — read this sentence before theorising about one.',
    ).toEqual(PINNED_LAZY_CHILDREN);

    for (const child of LAZY_CHILDREN) {
      // NOT also statically imported, which would defeat the split silently.
      expect(CODE, `${child} must not be a static import`).not.toMatch(
        new RegExp(`^import ${child} from`, 'm'),
      );
      expect(CODE, `${child} must not be re-imported inline`).not.toMatch(
        new RegExp(`^import \\{[^}]*\\b${child}\\b[^}]*\\} from`, 'm'),
      );
    }
  });

  it('and every lazy child is inside a Suspense boundary', () => {
    // A lazy component rendered outside one THROWS rather than suspending. Three
    // boundaries: the landing's drill levels, the workspace body, and the modals.
    expect((CODE.match(/<Suspense/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(LANDING).toContain('<Suspense fallback={<ViewSkeleton />}>');
    expect(WORKSPACE).toContain('<Suspense fallback={<ViewSkeleton />}>');
    expect(WORKSPACE).toContain('<Suspense fallback={null}>');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 5. The DataSourceInfo panel — the house's destination for method prose
// ════════════════════════════════════════════════════════════════════════════════

describe('how this data is collected is a panel, not paragraphs', () => {
  it('is mounted on the landing, and only there', () => {
    // Module-level reference content above section-level work, repeated eight times, is
    // noise — the reason AuditIncidents gives for mounting it on its chooser alone.
    expect(LANDING).toContain('<DataSourceInfo');
    expect(WORKSPACE).not.toContain('<DataSourceInfo');
    expect(CODE.split('<DataSourceInfo').length - 1).toBe(1);
  });

  it('declares the page and defaults collapsed', () => {
    expect(CODE).toContain('pageId="models"');
    expect(CODE).toContain('pageTitle="Model Management"');
    // `defaultExpanded` is false in the component; passing it true here would put the
    // whole panel back above the fold, which is the prose problem again.
    expect(CODE).not.toContain('defaultExpanded');
  });

  it('describes the LANDING\'s own reads, which the shared registry does not carry', () => {
    // `getPageDataSources('models')` covers catalog / runtime-metrics / cost / guardrails
    // — all on the sub-routes. The overview reads the onboarding spine and its two
    // enrichments, and none of those three was documented anywhere on screen.
    expect(CODE).toContain('const MODEL_LANDING_SOURCES: DataSourceDefinition[]');
    expect(CODE).toContain("...getPageDataSources('models')");

    // THE POPULATION IS THE BLOCK, and membership is pinned against it in both
    // directions. Until 2026-11-09 this looped five hand-typed names and
    // mutation-confirmed green with `'Model Dependencies'` deleted — the source whose
    // absence from the panel was the original finding. Reading the `name:` fields means a
    // source RENAMED in the component fails here (the old form was satisfied by a
    // substring match anywhere in the file, including in a comment) and a source DELETED
    // from the component fails here too.
    const block = section(CODE, 'const MODEL_LANDING_SOURCES', 'const MODEL_DATA_SOURCES');
    expect(block.length).toBeGreaterThan(2000);
    const names = [...block.matchAll(/^ {4}name: '([^']+)',$/gm)].map((m) => m[1]);
    expect(names).toEqual([
      'Model Onboarding Spine', 'In-Production Predicate',
      'Approval & Retirement Decisions', 'Evaluation Drift', 'Model Dependencies',
    ]);
  });

  it('every landing source names real API actions and IAM permissions', () => {
    // The point of the panel is that an auditor can re-run the reads. A source with an
    // empty action list is decoration. Scoped to the landing block so the registry's own
    // entries are not re-gated here.
    const block = section(CODE, 'const MODEL_LANDING_SOURCES', 'const MODEL_DATA_SOURCES');
    expect(block.length).toBeGreaterThan(2000);
    expect((block.match(/apiActions: \[/g) ?? [])).toHaveLength(5);
    expect((block.match(/iamPermissions: \[/g) ?? [])).toHaveLength(5);
    expect((block.match(/description:/g) ?? [])).toHaveLength(5);
    // NO EMPTY LIST — and this is the assertion that actually gates it.
    //
    // MUTATION M17 replaced one source's actions with `apiActions: []` and the three
    // counts above STAYED GREEN, because `apiActions: [],` still contains the substring
    // `apiActions: [`; so did the per-action loop below, because every action it names
    // appears in some OTHER source in the same block. A count of a prefix is not a count
    // of a populated field.
    expect(block).not.toMatch(/apiActions: \[\s*\]/);
    expect(block).not.toMatch(/iamPermissions: \[\s*\]/);
    expect(block).not.toMatch(/description:\s*''/);

    // EVERY entry in EVERY array must be a service-prefixed action, enumerated off the
    // block rather than spot-checked against five remembered strings. The hand list this
    // replaces was mutation-confirmed green with `'s3:GetObject'` removed from it, and it
    // could never have caught the thing it was for: a bare verb added to a SIXTH source,
    // or to any of the ten arrays other than the ones those five names happen to live in.
    const arrays = [...block.matchAll(/(apiActions|iamPermissions): \[([^\]]*)\]/g)];
    expect(arrays.length, 'parsed no action arrays out of the landing block').toBe(10);
    const malformed: string[] = [];
    for (const [, field, body] of arrays) {
      const items = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      if (items.length === 0) malformed.push(`${field}: empty`);
      for (const item of items) {
        if (!/^[a-z0-9-]+:[A-Z][A-Za-z0-9]*$/.test(item)) malformed.push(`${field}: ${item}`);
      }
    }
    expect(
      malformed,
      'entries that are not a `service:ApiAction` pair. The point of the panel is that an '
      + 'auditor can re-run the reads; a bare verb cannot be re-run.',
    ).toEqual([]);
    // Non-vacuity: the parse really found actions, not ten empty matches.
    expect(arrays.flatMap(([, , b]) => [...b.matchAll(/'([^']+)'/g)]).length)
      .toBeGreaterThanOrEqual(30);
  });
});
