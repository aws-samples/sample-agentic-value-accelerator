/**
 * THE MODEL MANAGEMENT JOURNEY: THE APPROVE SECTION CAN APPROVE, AND NO SECTION DEAD-ENDS.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT WAS MEASURED, IN THE RUNNING APP, BEFORE ANY OF THIS WAS WRITTEN
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * 1. THE APPROVE TAB COULD NOT APPROVE. The operator tried to approve a model through the
 *    UI on 2026-11-04, could not, and used the API instead. Cause: `ApproveTab` mounted
 *    `<ModelApprovalPanel />` with NO PROPS, so `canonicalId` was null, so the per-action
 *    policy rows, the scoped queue and the "Open deploy approval request" control all took
 *    their null arms — **zero buttons matching /open deploy approval/ on the page**. The
 *    create path existed in `approvals/ModelApprovalPanel.tsx`, behind a two-step confirm,
 *    and was reachable from no screen in the product.
 *
 * 2. SIX OF SEVEN SECTIONS HAD NO ONWARD STEP. Measured by grep over `ModelManagement.tsx`
 *    for `tabHop` / `hubHref` / `to="/govern/models`: `evaluate` had one, the rest zero.
 *
 * ── WHAT THIS FILE DEFENDS, and why each is a VALUE assertion rather than a type ────────
 *
 *   A. THE WIRING CHAIN, END TO END. `?model=` -> `ModelWorkspace` -> `ViewBody` ->
 *      `ApproveTab` -> the panel's `modelId`. Every link is a prop name `tsc` is perfectly
 *      happy to see pointed at the WRONG variable: `modelParam={selectedModelId}` compiles
 *      and silently scopes a real approval decision to an illustrative model.
 *
 *   B. THE CHOOSER'S ORDERING AND ITS TRI-STATES. `approved === false` is urgent,
 *      `approved == null` is NOT, and `in_use === true` is not truthiness. Every one of
 *      those is invisible to the compiler, and the fixture below is built so that the
 *      flattering mutation (rank by traffic, treat null as false, use `rows.length` as the
 *      denominator) changes a VALUE and goes red.
 *
 *   C. ONE NEXT STEP PER SECTION, IN LOOP ORDER, LANDING ON A ROUTE THAT EXISTS. Asserted
 *      against `App.tsx` itself, so a path that stops being declared goes red here.
 *
 *   D. THE OVERVIEW IS UNTOUCHED. The landing must not mount the next-step card: it already
 *      leads with the verdict and carries an act beside each problem row.
 *
 * MUTATIONS RUN: see the report accompanying this change. Every assertion here was taken
 * red against a deliberate break before it was kept.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  MODEL_ROUTE_VIEWS,
  MODEL_TABS,
  NEXT_STEPS,
  TAB_DEFAULT,
  isEvidenceSubTabId,
  isOpsSubTabId,
  nextStepHref,
  type ModelRouteView,
  type NextStep,
} from '../components/govern/ModelManagement';
import { EVAL_SUB_TABS, EVAL_SUB_TAB_PARAM } from '../components/govern/deploymentGateData';
import {
  approvalPicker,
  matchSpineRow,
  resolveSpineSelection,
  type PickerRowLike,
} from '../components/govern/approvals/modelApprovalDerive';
import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

const CODE = read('ModelManagement.tsx');
const PANEL = read('approvals', 'ModelApprovalPanel.tsx');
const DRAWER = read('ModelDrawer.tsx');
const APP = codeOnly(readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8'));

/**
 * The text from `open` up to (not including) `close`, with the length checked by every
 * caller. An assertion over an empty slice is unfailable — `expect('').not.toContain(x)`
 * passes for every x — which is the quietest way for a gate to stop gating, and this suite
 * has already shipped that mistake twice.
 */
function section(source: string, open: string, close: string): string {
  const start = source.indexOf(open);
  if (start === -1) return '';
  const end = source.indexOf(close, start + open.length);
  return source.slice(start, end === -1 ? source.length : end);
}

/** One top-level `function Name(...)` declaration, to the start of the next one. */
function fnBody(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) return '';
  const next = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

const LANDING = section(
  CODE, 'export default function ModelManagement()', 'export function ModelWorkspace(',
);
const WORKSPACE = section(CODE, 'export function ModelWorkspace(', 'export type ToolId');
const VIEW_BODY = section(CODE, 'function ViewBody(', 'const MODEL_LANDING_SOURCES');

// ════════════════════════════════════════════════════════════════════════════════
// 1. THE CHAIN THAT MAKES THE APPROVE CONTROLS REACHABLE
// ════════════════════════════════════════════════════════════════════════════════

describe('the Approve section is given a model, so its controls exist', () => {
  it('the panel is mounted ONCE, with a model and a selection writer', () => {
    const mounts = openingTags(CODE, 'ModelApprovalPanel');
    // Two mounts would mean the old prop-less copy survived beside the wired one.
    expect(mounts).toHaveLength(1);
    const [mount] = mounts;
    // THE DEFECT, pinned: `<ModelApprovalPanel />` is what shipped, and it is the reason
    // nothing could be approved through the UI.
    expect(mount, 'the panel must not mount prop-less').not.toBe('<ModelApprovalPanel />');
    expect(mount).toContain('modelId={modelParam}');
    expect(mount).toContain('onSelectModel={onSelectModel}');
    // The RAW param, never the pill's coerced value: `MODELS`-validated ids name
    // illustrative models and a decision is recorded against a canonical catalog id.
    expect(mount).not.toContain('modelId={modelId}');
    expect(mount).not.toContain('modelId={selectedModelId}');
  });

  it('and it is mounted inside ApproveTab, not somewhere incidental', () => {
    const body = fnBody(CODE, 'ApproveTab');
    expect(body.length).toBeGreaterThan(400);
    expect(body).toContain('<ModelApprovalPanel');
  });

  it('ViewBody hands the approve arm the raw param and the writer', () => {
    const arm = section(VIEW_BODY, "case 'approve':", "case 'operate':");
    expect(arm.length).toBeGreaterThan(60);
    expect(arm).toContain('<ApproveTab');
    expect(arm).toContain('modelParam={modelParam}');
    expect(arm).toContain('onSelectModel={onSelectModel}');
  });

  it('the workspace reads `?model=` VERBATIM for that prop', () => {
    expect(WORKSPACE.length).toBeGreaterThan(2000);
    // THE MUTATION THIS EXISTS FOR: `modelParam={selectedModelId}` compiles, renders, and
    // scopes the approval controls to MODELS[0] whenever the url names a canonical id.
    expect(WORKSPACE).toContain('modelParam={modelFromUrl}');
    expect(WORKSPACE).not.toContain('modelParam={selectedModelId}');
    // `modelId` keeps carrying the coerced value, because that is what the pill selects.
    expect(WORKSPACE).toContain('modelId={selectedModelId}');
  });

  it('ViewBodyProps declares the raw param as nullable, beside the coerced id', () => {
    const props = section(CODE, 'interface ViewBodyProps {', '}');
    expect(props.length).toBeGreaterThan(100);
    expect(props).toContain('modelParam: string | null;');
    expect(props).toContain('modelId: string;');
  });

  it('the chooser is offered only to a caller that asked for one', () => {
    // The drawer is already scoped to one model. A chooser there would let a reader change
    // the subject of a drawer whose header names a different model.
    expect(PANEL).toContain("const choosable = typeof onSelectModel === 'function';");
    expect(PANEL).toMatch(/\{choosable && picker\.groups\.length > 0 && \(/);
    const drawerMounts = openingTags(DRAWER, 'ModelApprovalPanel');
    expect(drawerMounts).toHaveLength(1);
    expect(drawerMounts[0]).not.toContain('onSelectModel');
  });

  it('choosing a model is a NAVIGATION and nothing else', () => {
    // A URL may PRESELECT, a URL may never ACT. The chooser writes `?model=` through the
    // callback the section passes it; it does not call an endpoint, and the four write
    // controls below it are unchanged — each still opens from local state on a click.
    const chooser = section(PANEL, 'id="approval-model-choice"', '</select>');
    expect(chooser.length).toBeGreaterThan(200);
    expect(chooser).toContain('onSelectModel!(e.target.value)');
    for (const write of ['.create(', '.approve(', '.deny(', 'apply=', 'apply: true']) {
      expect(chooser, `the chooser must not ${write}`).not.toContain(write);
    }
    // The create control still guards on all four conditions, so a model that is already
    // approved, or has a request open, or is ungoverned for deploy, offers nothing.
    expect(PANEL).toContain("governedFor('deploy').verdict === 'governed'");
    expect(PANEL).toContain("queue.state === 'empty'");
    expect(PANEL).toContain("decision.state !== 'approved'");
    // ...and it is still two clicks: arm, then confirm.
    expect(PANEL).toContain("setConfirming('open')");
    expect(PANEL).toContain('Confirm: open deploy approval request');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 2. RESOLVING A SELECTION TO A ROW — EXACTLY, WHERE AN EXACT ANSWER EXISTS
// ════════════════════════════════════════════════════════════════════════════════

/**
 * THE AMBIGUITY IS REAL AND MEASURED. Live 2026-11-04, 9 display names are shared by more
 * than one catalog row. These three are the measured "Nova Pro" trio.
 */
const NOVA = [
  { model_id: 'amazon.nova-pro-v1:0', display_name: 'Nova Pro', approved: true, stage: 'in_use' },
  { model_id: 'amazon.nova-pro-v1:0:24k', display_name: 'Nova Pro', approved: false, stage: 'candidate' },
  { model_id: 'amazon.nova-pro-v1:0:300k', display_name: 'Nova Pro', approved: false, stage: 'candidate' },
  {
    model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    display_name: 'Claude Haiku 4.5',
    approved: false,
    stage: 'in_use',
  },
];

describe('a canonical id resolves to ITSELF, never to a sibling variant', () => {
  it('the fuzzy matcher really does substitute — which is why the exact path exists', () => {
    // THE FIXTURE CROSSES THE BRANCH. If this assertion ever reads `...:300k`, the hazard
    // the exact path guards has gone away and the function below is pointless. It has not:
    // `matchSpineRow` keys on the normalised display name as well as the id, so all three
    // variants match and the shortest id wins.
    expect(matchSpineRow(NOVA, { id: 'amazon.nova-pro-v1:0:300k', name: 'Nova Pro' }).row?.model_id)
      .toBe('amazon.nova-pro-v1:0');
  });

  it('so the exact resolver hands back the row the reader actually picked', () => {
    const hit = resolveSpineSelection(NOVA, { id: 'amazon.nova-pro-v1:0:300k', name: 'Nova Pro' });
    expect(hit.row?.model_id).toBe('amazon.nova-pro-v1:0:300k');
    expect(hit.exact).toBe(true);
    // One row matched exactly, so there is no ambiguity to disclose.
    expect(hit.candidateCount).toBe(1);
  });

  it('the base id still resolves to the base row', () => {
    const hit = resolveSpineSelection(NOVA, { id: 'amazon.nova-pro-v1:0', name: 'Nova Pro' });
    expect(hit.row?.model_id).toBe('amazon.nova-pro-v1:0');
    expect(hit.exact).toBe(true);
  });

  it('a SEEDED drawer id is unchanged — it falls through to the fuzzy path', () => {
    const seeded = { id: 'haiku-4-5', name: 'Claude Haiku 4.5' };
    const hit = resolveSpineSelection(NOVA, seeded);
    expect(hit.exact).toBe(false);
    expect(hit.row?.model_id).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
    // Byte-identical to what the drawer got before this function existed.
    expect(hit.row).toBe(matchSpineRow(NOVA, seeded).row);
  });

  it('an id nothing carries resolves to NOTHING, not to a nearest guess', () => {
    const hit = resolveSpineSelection(NOVA, { id: 'meta.llama-nope', name: 'Nope' });
    expect(hit.row).toBeNull();
    expect(hit.exact).toBe(false);
    expect(hit.candidateCount).toBe(0);
  });

  it('an empty catalog resolves to nothing without throwing', () => {
    expect(resolveSpineSelection(null, { id: 'amazon.nova-pro-v1:0' }).row).toBeNull();
    expect(resolveSpineSelection([], { id: 'amazon.nova-pro-v1:0' }).row).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 3. THE CHOOSER'S ORDER, ITS PRESELECT, AND ITS THREE TRI-STATES
// ════════════════════════════════════════════════════════════════════════════════

/**
 * EIGHT ROWS, BUILT TO CROSS EVERY BRANCH THE DERIVE BRANCHES ON.
 *
 *   r-urgent-head   in production, no approval, 1,352 calls   -> the preselect
 *   r-urgent-tail   in production, no approval, 1 call        -> proves the traffic order AND
 *                                                               the singular. The live
 *                                                               payload has a 1-call model.
 *   r-no-count      in production, no approval, calls == null -> urgent, and its count must
 *                                                               NOT render as 0
 *   r-approved      in production, APPROVED, 16,939 calls     -> the highest traffic of all,
 *                                                               and NOT urgent. A mutation
 *                                                               that ranks by traffic alone
 *                                                               preselects this one.
 *   r-unknown       in production, approved == null           -> NOT urgent. null is not false.
 *   r-not-serving   in_use == null, no approval               -> not serving. null is not true.
 *   r-shared-a/b    two rows sharing one display name         -> the id must disambiguate
 *
 * The live account's shape measured the same day, by running this derive over the real
 * payload: 133 rows, 9 serving, 8 of those with no approval on record, and
 * `funnel.in_use_unapproved: 8` — so this screen's predicate and the backend's agreed. The
 * fixture deliberately does NOT agree in one of the cases below.
 */
function rows(): PickerRowLike[] {
  return [
    { model_id: 'r-urgent-head', display_name: 'Urgent Head', approved: false, in_use: true, invocations: 1352 },
    { model_id: 'r-urgent-tail', display_name: 'Urgent Tail', approved: false, in_use: true, invocations: 1 },
    { model_id: 'r-no-count', display_name: 'Uncounted', approved: false, in_use: true, invocations: null },
    { model_id: 'r-approved', display_name: 'Signed Off', approved: true, in_use: true, invocations: 16939 },
    { model_id: 'r-unknown', display_name: 'Never Read', approved: null, in_use: true, invocations: 500 },
    { model_id: 'r-not-serving', display_name: 'Not Serving', approved: false, in_use: null, invocations: null },
    { model_id: 'r-shared-a', display_name: 'Shared Name', approved: false, in_use: false, invocations: 0 },
    { model_id: 'r-shared-b', display_name: 'Shared Name', approved: false, in_use: false, invocations: 0 },
  ];
}

const measured = {
  rows: rows(),
  approvalsMeasured: true,
  invocationsMeasured: true,
  publishedUnapproved: 3,
};

describe('the chooser puts the decision that cannot wait first', () => {
  it('preselects the busiest UNAPPROVED serving model, not the busiest one', () => {
    const v = approvalPicker(measured);
    expect(v.preselect?.model_id).toBe('r-urgent-head');
    // The one a traffic-only ranking would have chosen. 12x the invocations, already signed
    // off, so it needs no decision at all.
    expect(v.preselect?.model_id).not.toBe('r-approved');
    expect(v.preselectReason).toContain('Urgent Head');
    // The disclosure that the address bar does not name this choice.
    expect(v.preselectReason).toContain('address bar');
  });

  it('orders the serving group urgent-first, then by traffic', () => {
    const v = approvalPicker(measured);
    expect(v.groups[0].key).toBe('serving');
    expect(v.groups[0].options.map((o) => o.row.model_id))
      .toEqual(['r-urgent-head', 'r-urgent-tail', 'r-no-count', 'r-approved', 'r-unknown']);
    // Everything not serving, by name. `r-not-serving` is here because `in_use` is NULL:
    // read as truthy it would have joined the serving group.
    expect(v.groups[1].key).toBe('other');
    expect(v.groups[1].options.map((o) => o.row.model_id))
      .toEqual(['r-not-serving', 'r-shared-a', 'r-shared-b']);
  });

  it('publishes the urgent count WITH the denominator a reader needs', () => {
    const v = approvalPicker(measured);
    // 5 serving, not 8 rows: a mutation to `rows.length` reads "3 of 8" and is wrong in the
    // flattering direction for the estate and the alarming one for the serving set.
    expect(v.urgentText).toBe('3 of 5 models serving traffic have no approval on record');
    expect(v.urgentMeasured).toBe(true);
  });

  it('each option carries the decision on record, and the null arm is distinguishable', () => {
    const v = approvalPicker(measured);
    const text = (id: string) =>
      v.groups.flatMap((g) => g.options).find((o) => o.row.model_id === id)!.text;
    expect(text('r-urgent-head')).toContain('No approval on record');
    expect(text('r-urgent-head')).toContain('1,352 calls');
    // A single call is "1 call". Found by running the derive over the live payload, where
    // one model is serving traffic with exactly one invocation.
    expect(text('r-urgent-tail')).toContain('· 1 call');
    expect(text('r-urgent-tail')).not.toContain('1 calls');
    // A serving model whose count did not come back says so rather than reading as zero.
    expect(text('r-no-count')).toContain('call count not measured');
    expect(text('r-no-count')).not.toContain('0 calls');
    expect(text('r-approved')).toContain('Approved');
    // `approved == null` must NOT read as either of the other two.
    expect(text('r-unknown')).toContain('No decision read');
    expect(text('r-unknown')).not.toContain('No approval on record');
  });

  it('disambiguates ONLY the names that are actually ambiguous', () => {
    const v = approvalPicker(measured);
    const text = (id: string) =>
      v.groups.flatMap((g) => g.options).find((o) => o.row.model_id === id)!.text;
    // Two rows share "Shared Name", so both carry their id and are told apart.
    expect(text('r-shared-a')).toContain('(r-shared-a)');
    expect(text('r-shared-b')).toContain('(r-shared-b)');
    // A unique name does not pay for the noise.
    expect(text('r-urgent-head')).not.toContain('(r-urgent-head)');
  });

  it('compares itself to the backend count and says which way it went', () => {
    expect(approvalPicker(measured).agreesWithPublished).toBe(true);
    expect(approvalPicker(measured).method).toContain('agree');

    const off = approvalPicker({ ...measured, publishedUnapproved: 5 });
    expect(off.agreesWithPublished).toBe(false);
    expect(off.method).toContain('DISAGREE');
    expect(off.method).toContain('floor');

    // Nothing to compare is NOT agreement.
    const blind = approvalPicker({ ...measured, publishedUnapproved: null });
    expect(blind.agreesWithPublished).toBeNull();
    expect(blind.method).toContain('nothing to compare');
  });
});

describe('an unanswered read degrades the chooser instead of flattering it', () => {
  it('no approval read: nothing is urgent, nothing is preselected, and it says so', () => {
    const v = approvalPicker({ ...measured, approvalsMeasured: false });
    expect(v.urgentMeasured).toBe(false);
    expect(v.urgentText).toContain('cannot tell');
    // The denominator survives: the serving set IS known, only the decisions are not.
    expect(v.urgentText).toContain('of 5 models serving traffic');
    expect(v.preselect).toBeNull();
    expect(v.preselectReason).toContain('approval read did not answer');
    // Every option still renders, with the unknown decision label.
    expect(v.groups.flatMap((g) => g.options)).toHaveLength(8);
    expect(v.groups[0].options[0].text).toContain('No decision read');
  });

  it('no invocation read: there is no serving group at all', () => {
    const v = approvalPicker({ ...measured, invocationsMeasured: false });
    expect(v.groups.map((g) => g.key)).toEqual(['other']);
    expect(v.groups[0].label).toBe('Every model in the catalog');
    expect(v.groups[0].options).toHaveLength(8);
    expect(v.urgentMeasured).toBe(false);
    expect(v.urgentText).toContain('cannot tell which models are serving traffic');
    expect(v.preselect).toBeNull();
    expect(v.preselectReason).toContain('invocation read did not answer');
  });

  it('no rows at all is NOT an empty catalog and NOT a zero', () => {
    for (const empty of [null, undefined, []]) {
      const v = approvalPicker<PickerRowLike>({ ...measured, rows: empty });
      expect(v.groups).toEqual([]);
      expect(v.preselect).toBeNull();
      expect(v.urgentMeasured).toBe(false);
      expect(v.urgentText).toContain('cannot tell');
      // The flattering lie this blocks: "0 of 0 models serving traffic have no approval".
      expect(v.urgentText).not.toContain('0 of 0');
      expect(v.agreesWithPublished).toBeNull();
      expect(v.preselectReason).toContain('did not answer');
    }
  });

  it('a clean estate preselects nothing and does not invent an urgency', () => {
    // Every serving model signed off. There IS nothing to decide, which is a finding, and
    // the reason must not read like a failed read.
    const clean = rows().map((r) => (r.in_use === true ? { ...r, approved: true } : r));
    const v = approvalPicker({
      rows: clean, approvalsMeasured: true, invocationsMeasured: true, publishedUnapproved: 0,
    });
    expect(v.preselect).toBeNull();
    expect(v.urgentText).toBe('0 of 5 models serving traffic have no approval on record');
    expect(v.urgentMeasured).toBe(true);
    expect(v.agreesWithPublished).toBe(true);
    expect(v.preselectReason).not.toContain('did not answer');
    expect(v.preselectReason).toContain('already has a decision');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4. ONE ONWARD STEP PER SECTION, IN LOOP ORDER, TO A ROUTE THAT EXISTS
// ════════════════════════════════════════════════════════════════════════════════

const STEP_ENTRIES = Object.entries(NEXT_STEPS) as Array<[ModelRouteView, NextStep | null]>;

describe('every section offers the next move, exactly once', () => {
  it('the table covers every route view and nothing else', () => {
    expect(Object.keys(NEXT_STEPS).sort()).toEqual(Object.keys(MODEL_ROUTE_VIEWS).sort());
  });

  it('`runtime` is the ONE section with no step, and it is the one that has a strip', () => {
    const blank = STEP_ENTRIES.filter(([, s]) => s === null).map(([v]) => v);
    expect(blank).toEqual(['runtime']);
    // The thing that makes the exemption honest rather than an omission.
    expect(WORKSPACE).toContain("{view === 'runtime' && (");
    expect(WORKSPACE).toContain('<OverviewViewStrip active="runtime" />');
  });

  /**
   * RE-POINTED 2026-11-10, AND THE TABLE GREW BY A ROW THAT IS NOT A LOOP TRANSITION.
   *
   * It read, and the supersession is worth quoting because the closing hop's destination
   * is the thing that changed name:
   *
   *   { inventory: 'evaluate', evaluate: 'approve', approve: 'operate',
   *     operate: 'enforce', enforce: 'evidence', evidence: 'overview' }
   *
   * Two things moved. `overview` is not a tab id any more — the user split it into a
   * Dashboard and a Pipeline — so the closing hop lands on `dashboard`, which is the same
   * surface under its new name and is still `TAB_DEFAULT`. And `pipeline` became a route
   * of its own, so `NEXT_STEPS` had to name a step for it or stop compiling.
   *
   * THAT NEW ROW IS NOT A RUNG, which is the judgement this gate now has to express. The
   * loop is a chain: each stage has exactly one successor and the last returns to the
   * front door. `pipeline` is a BOARD of the whole chain, so its step joins the chain at
   * the first stage that can write (`evaluate`) rather than extending it. Asserting it in
   * the same object as the chain would have said the loop has two entry points into
   * Evaluate and no way to tell which is the sequence.
   *
   * So the chain is pinned as the chain, the off-chain entries are enumerated by
   * SUBTRACTION from the table itself, and each is named with its reason. A new route that
   * acquires a step is then forced into one list or the other.
   */
  it('the steps are the control loop, in order, and the last one closes it', () => {
    // Pinned as a table rather than derived from the tab order, because the CLAIM is that
    // these are the loop's own transitions. Swapping any two is a value change here.
    const chain = Object.fromEntries(
      STEP_ENTRIES.filter(([, s]) => s !== null).map(([v, s]) => [v, s!.target.tab]),
    );
    const LOOP: Record<string, string> = {
      inventory: 'evaluate',
      evaluate: 'approve',
      approve: 'operate',
      operate: 'enforce',
      enforce: 'evidence',
      evidence: 'dashboard',
    };
    for (const [from, to] of Object.entries(LOOP)) {
      expect(chain[from], `${from} must offer a next move`).toBeTruthy();
      expect(chain[from], `${from} -> ${to}`).toBe(to);
    }
    // ...and the closing hop lands on the front door, which is where the acts are.
    expect(NEXT_STEPS.evidence.target.tab).toBe(TAB_DEFAULT);
    expect(LOOP.evidence).toBe(TAB_DEFAULT);

    // THE OFF-CHAIN STEPS, derived by subtracting the chain from the table rather than
    // listed, so a route that acquires a step cannot avoid being named. `pipeline` is the
    // only one: it is the board of the whole loop, and it enters at the first stage with a
    // write — deliberately the same destination the dashboard's own finding offers, because
    // two surfaces naming one finding must not send a reader to two different places.
    const offChain = Object.fromEntries(
      Object.entries(chain).filter(([from]) => !(from in LOOP)),
    );
    expect(offChain, 'a section with a next step that is not a loop transition')
      .toEqual({ pipeline: 'evaluate' });
    // NON-VACUITY, both directions: the chain really was read off the table (not an empty
    // object that trivially satisfies the subtraction), and `runtime` is still the one
    // route with no step at all.
    expect(Object.keys(chain)).toHaveLength(Object.keys(LOOP).length + 1);
    expect(chain.runtime, 'runtime has no step, so it cannot appear in the chain')
      .toBeUndefined();
  });

  it('no step points back at its own section', () => {
    for (const [view, step] of STEP_ENTRIES) {
      if (step === null) continue;
      // POSITIVE FIRST, and it is not decoration. `not.toBe` PASSES when its subject is
      // `undefined` — measured against the installed vitest 4.1.2 — so if `target.tab` were
      // ever dropped from a step, the self-link check below would go green over a step that
      // points nowhere at all. The two sides do not fail together here either: the
      // right-hand side stays a real view id. So the existence of the value is asserted
      // before its inequality.
      expect(step.target.tab, `${view} must name a section`).toBeTruthy();
      expect(step.target.tab, `${view} must not link to itself`)
        .not.toBe(MODEL_ROUTE_VIEWS[view]);
    }
  });

  it('every target names a real section, and every sub-tab its owning namespace', () => {
    for (const [view, step] of STEP_ENTRIES) {
      if (step === null) continue;
      expect(MODEL_TABS as readonly string[], view).toContain(step.target.tab);
      if (!('sub' in step.target) || step.target.sub === undefined) continue;
      const sub = step.target.sub;
      if (step.target.tab === 'evidence') expect(isEvidenceSubTabId(sub), `${view}:${sub}`).toBe(true);
      else if (step.target.tab === 'operate') expect(isOpsSubTabId(sub), `${view}:${sub}`).toBe(true);
      else expect(EVAL_SUB_TABS as readonly string[], `${view}:${sub}`).toContain(sub);
    }
  });

  it('every href is a path App.tsx actually declares, with the sub-tab as a QUERY', () => {
    for (const [view, step] of STEP_ENTRIES) {
      if (step === null) continue;
      const href = nextStepHref(step);
      const [path, query] = href.split('?');
      expect(APP, `${view} -> ${path} must be a declared route`)
        .toContain(`path="${path}"`);
      // A sub-tab is a param, never a path segment: `/govern/models/evidence/changes` is
      // not a route and `MODEL_ROUTE_VIEWS` is the only source of path segments.
      if (query !== undefined) expect(query.startsWith(`${EVAL_SUB_TAB_PARAM}=`)).toBe(true);
      // AND IT CARRIES NO MODEL. `?model=` holds a canonical catalog id on the Overview and
      // the Approve chooser and a `MODELS` id on the Evaluate and Evidence pill, and three
      // of these six hops cross between those two populations. A step is a move to the next
      // stage, not a way to smuggle one population's id into the other's selector.
      expect(href, `${view} must not carry a model`).not.toContain('model=');
    }
    // The one step that carries a sub-tab, spelled out, because this is the form that
    // actually lands on the change register.
    expect(nextStepHref(NEXT_STEPS.enforce)).toBe('/govern/models/evidence?sub=changes');
    expect(nextStepHref(NEXT_STEPS.evidence)).toBe('/govern/models');
  });

  it('is mounted ONCE, on the sub-routes, and NOT on the overview landing', () => {
    // The overview was rebuilt verdict-first on 2026-11-04 (4,390px -> 1,579px) and already
    // carries an act beside each problem row. A next-step card there would be a second,
    // weaker affordance competing with real ones.
    expect(CODE.split('<NextStepLink').length - 1).toBe(1);
    expect(WORKSPACE).toContain('<NextStepLink view={view} />');
    expect(LANDING.length).toBeGreaterThan(2000);
    expect(LANDING).not.toContain('NextStepLink');
  });

  it('the explanation is in a title=, and the heading is the move', () => {
    const body = fnBody(CODE, 'NextStepLink');
    expect(body.length).toBeGreaterThan(400);
    expect(body).toContain('title={step.why}');
    expect(body).toContain('{step.label}');
    expect(body).toContain('{step.cta}');
    // No body copy: the house rule for this module, and the reason the prose ratchet reads
    // this file. `<p>` here would be the regression that ratchet exists to catch.
    expect(body).not.toMatch(/<p[ >]/);
    // A real link, not a handler: this is a navigation and must behave like one
    // (middle-click, copy link, back button).
    expect(body).toContain('to={nextStepHref(step)}');
  });

  it('every string a reader sees carries its weight and none of it is jargon', () => {
    // The same vocabulary ban `test_model_prose_density` applies to the module directories,
    // asserted here on the VALUES rather than on the source text.
    const JARGON = /\b(inversions?|the ladder|rungs?|population|cadence|spine|tombstones?)\b/i;
    for (const [view, step] of STEP_ENTRIES) {
      if (step === null) continue;
      expect(step.label.length, view).toBeGreaterThan(20);
      expect(step.cta.length, view).toBeGreaterThan(2);
      // The method and the "arriving does nothing" statement live here, so this is the one
      // string allowed to be long.
      expect(step.why.length, view).toBeGreaterThan(120);
      for (const s of [step.label, step.why, step.cta]) {
        expect(JARGON.test(s), `${view}: ${s.slice(0, 60)}`).toBe(false);
      }
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 5. THE TWO POPULATIONS OF `?model=`, AND THE HOP BETWEEN THEM
// ════════════════════════════════════════════════════════════════════════════════

describe('a `?model=` the pill cannot show is disclosed, not coerced away', () => {
  it('the pill says so instead of silently rendering its first entry', () => {
    const pill = section(WORKSPACE, '{showModelPill && (', "{view === 'runtime' && (");
    expect(pill.length).toBeGreaterThan(400);
    expect(pill).toContain('modelParamUnlisted && (');
    expect(pill).toContain('URL names a model not in this list');
    // The token itself reaches the tooltip, so the reader can see WHICH model was asked for.
    expect(pill).toContain('{modelFromUrl}');
  });

  it('and the condition is the mismatch itself, not a hard-coded arm', () => {
    expect(WORKSPACE)
      .toContain("modelFromUrl !== null && modelFromUrl !== '' && modelFromUrl !== selectedModelId");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// REACHABILITY — an act that exists and cannot be got to is not an act
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// MEASURED 2026-11-05 by driving the deployed build, section by section. Every number here
// came out of `main.scrollHeight` and `getComputedStyle` in the live page, not from reading
// the source — none of it was visible by inspection, and two of the three defects were
// invisible in a screenshot too:
//
//     section      scroll px   act on arrival?
//     overview         1,706   yes - 4 acts, each beside the finding that motivates it
//     inventory       12,543   row acts, in a table starting 2,317px down
//     evaluate         9,443   yes, at the top
//     approve          1,176   yes
//     operate          1,491   NO
//     enforce          1,011   yes
//     evidence         1,177   yes
//
//   1. THE INVENTORY TABLE WAS 9,215px OF ITS 12,543px SECTION — 134 rows, no pagination,
//      and BOTH the filter row and the `<thead>` were `position: static`. Scrolling for one
//      model lost every column label, including the Act column added the same day.
//   2. OPERATE HAD NO ACT ON ARRIVAL. Its only act - plan and create the end-of-life alarms
//      - was inside the `availability` sub-tab, and the default sub-tab is `monitoring`.
//   3. THE NEXT STEP WAS THE LAST ELEMENT, which is right, on sections up to 12,543px tall,
//      which is not.
//
// A NOTE ON MY OWN FIRST MEASUREMENT, because it is the kind of error that would have put a
// false finding in here: my first probe reported "no Next step on any section", because
// `innerText` returns that label UPPERCASED (the card renders it with `uppercase`) and the
// regex was mixed-case. The card was present on all seven the whole time. Measure, then
// check the measurement.
describe('every section an act lives on can be got to', () => {
  const REGISTRY = read('ModelRegistry.tsx');

  it('the 134-row table is a bounded scroll region, so its header can stick', () => {
    /**
     * WHY THE BOUNDED REGION IS LOAD-BEARING AND NOT DECORATION. `position: sticky`
     * resolves against the nearest SCROLLING ancestor. The card around this table carries
     * `overflow-hidden` for its rounded corners, and an ancestor whose overflow is not
     * `visible` becomes the sticky containing block — so a `sticky` thead added to the old
     * markup would have stuck to a box with no scrollable overflow, i.e. never stuck, while
     * looking entirely correct in the diff. Verified in the browser before the fix: the
     * chain is table -> div.overflow-x-auto (computed overflow-y `auto`, because a
     * `visible` axis beside a non-visible one computes to `auto`) -> ... -> main.
     */
    expect(REGISTRY).toContain('max-h-[70vh] overflow-auto');
    expect(REGISTRY).toContain('<thead className="sticky top-0 z-10">');
    // The region must be INSIDE the overflow-hidden card, not instead of it: the card still
    // clips the corners and the inner div is what scrolls.
    const cardAt = REGISTRY.indexOf('shadow-sm overflow-hidden mb-6');
    const regionAt = REGISTRY.indexOf('max-h-[70vh] overflow-auto');
    expect(cardAt).toBeGreaterThan(-1);
    expect(regionAt).toBeGreaterThan(cardAt);
  });

  it('the sticky header is opaque, or rows scroll through it', () => {
    // A sticky header with a transparent background shows the rows passing underneath it.
    // The background therefore has to be on the `th` cells - a `thead` or `tr` background
    // is not painted in a sticky table header in every engine. The old markup had
    // `bg-slate-50/50` on the `tr`, which is both the wrong element AND semi-transparent.
    expect(REGISTRY).not.toContain('uppercase tracking-wide bg-slate-50/50');
    const headerCells = REGISTRY.match(/<th scope="col"[^>]*bg-slate-50 border-b border-slate-200/g) ?? [];
    // Every column needs its own opaque cell. Counted, because one `toContain` would be
    // satisfied by a single column while the others stayed see-through.
    //
    // LOWERED 10 -> 7 on 2026-11-17, and the property is unchanged: three columns were
    // DELETED, not made transparent. Risk, MRM Frameworks and Revalidation each read
    // `MODEL_DETAILS[m.id]`, so they populated for at most five of the 135 rows and showed
    // an em dash for the rest -- with no badge, and with "Overdue" as a fabricated
    // compliance verdict against a named model. The seven that remain (Model, Owner, Tier,
    // Eval, Usage, Approval, Acts) all read the measured spine.
    //
    // A LOWERED COUNT NEEDS THE STRONGER ARGUMENT because it is the direction that would
    // hide a column quietly losing its background. That is why the surviving seven are
    // named above rather than just counted.
    expect(headerCells.length).toBe(7);
  });

  it('bounding the region did not cap the rows - all of them still render', () => {
    // The distinction this whole table was rebuilt around in November: a rendering cap
    // published as an estate. The fix above changes what is SCROLLED, never what is
    // rendered, so the `.slice()` ban still holds and the count line still reads from the
    // full population.
    expect(REGISTRY).not.toMatch(/filtered\.slice\(/);
    expect(REGISTRY).not.toMatch(/unifiedModels\.slice\(/);
    expect(REGISTRY).toContain('Showing {filtered.length} of {unifiedModels.length} models');
  });

  it('Operate carries its act ABOVE the sub-tab strip, so arrival has one', () => {
    const operate = fnBody(CODE, 'OperateTab');
    expect(operate).toContain('<ModelDeprecationExposure />');
    const actAt = operate.indexOf('<ModelDeprecationExposure />');
    const stripAt = operate.indexOf('<SubTabList label="Operate sections">');
    expect(actAt).toBeGreaterThan(-1);
    expect(stripAt).toBeGreaterThan(-1);
    // ORDER is the assertion. Inside the strip it belongs to one sub-tab; above it, it
    // belongs to the section, and the section is what the reader arrived at.
    expect(actAt).toBeLessThan(stripAt);
  });

  it('and it is mounted ONCE, not copied into a sub-tab as well', () => {
    // Two copies would each own a `/lifecycle-exposure` read and would disagree the moment
    // one went stale - the same surface contradicting itself one scroll apart.
    const mounts = CODE.match(/<ModelDeprecationExposure \/>/g) ?? [];
    expect(mounts.length).toBe(1);
    // Specifically NOT back inside the availability view, which is where it used to be.
    expect(fnBody(CODE, 'AvailabilityRoutingTab')).not.toContain('<ModelDeprecationExposure />');
  });

  it('the next step rides the viewport on a long section', () => {
    const card = fnBody(CODE, 'NextStepLink');
    expect(card).toContain('sticky bottom-4');
    // `sticky`, never `fixed`: it stays in the section's own flow, so it cannot float over
    // another route and it ends where the content ends.
    expect(card).not.toContain('fixed bottom');
    // It is still the LAST element of the section - reading the next step before doing the
    // thing is the wrong order, and this only changes where it is drawn.
    const workspace = fnBody(CODE, 'ModelWorkspace');
    const bodyAt = workspace.indexOf('<ViewBody');
    const stepAt = workspace.indexOf('<NextStepLink');
    expect(bodyAt).toBeGreaterThan(-1);
    expect(stepAt).toBeGreaterThan(bodyAt);
  });
});
