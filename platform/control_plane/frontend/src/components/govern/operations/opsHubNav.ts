/**
 * The AI Ops hub's navigation metadata: views, workspaces, and the view -> URL mapping.
 *
 * ## WHY THIS IS ITS OWN MODULE
 *
 * It all lived in `OperationsLanding.tsx` until 2026-12-10, and two constants imported from
 * there were dragging that entire file — and its **17 lazy `import('./operations/...')`
 * children** — into the import closure of unrelated surfaces.
 *
 * Measured: `AiOpsZone.tsx` did
 * `import { TABS as AI_OPS_TABS, hubHref, type OpsView } from './OperationsLanding'` and
 * `GovernLanding.tsx` imported `TABS`. Neither renders an Operations view. But because
 * `AiOpsZone` is reachable from the command-center shell, command-center's closure contained
 * ~70 Operations files carrying **~300 rendered paragraphs** — about 300 of the 313 that
 * `test_govern_prose_density` attributed to that module, for a page that renders 9.
 *
 * **Two constants and a type, taken for a tile count and a link, pulled in a whole surface.**
 * That is the cost of putting navigation metadata in the same module as the screen that
 * consumes it: every importer of the metadata pays for the screen.
 *
 * So this is a pure relocation, not a redesign. The single-source property that
 * `OperationsLanding`'s own docblock insists on is preserved exactly — there is still only
 * one place the view -> path mapping is written down, and `hubHref` is still the only way to
 * build a link into the hub. It simply no longer costs a chunk graph to ask for it.
 *
 * ## WHAT STILL LIVES IN `OperationsLanding.tsx`
 *
 * The React: the workspace renderer, the tab writer, the lazy children, `OpsWorkspace` and
 * the default export. It re-exports every symbol below so existing importers keep working;
 * new code should import from HERE, because importing from there reinstates the problem this
 * module exists to remove.
 */

import { type IconName } from '../icons';

export type OpsView =
  | 'changes'
  | 'capacity'
  | 'fleet'
  | 'observability'
  | 'service-map'
  | 'alerts'
  | 'incidents'
  | 'sla'
  | 'oncall'
  | 'runbooks'
  | 'compliance'
  | 'evidence'
  | 'guardrail-efficacy'
  | 'attribution'
  | 'investigations'
  | 'metrics'
  // Added 2026-10-26, re-homing the Trusted Advisor feed. It was rendered ONLY inside the
  // deleted OpsOverview, so deleting that page left `governTrustedAdvisorApi` with zero
  // consumers and 639 genuinely measured account checks with no surface anywhere.
  | 'account-posture'
  // Added 2026-10-27 with the BUILDER workspace. The per-agent roster: who exists, and
  // whether an approved use case claims them. It is the only view whose canonical home is
  // `builder`, and it is barred from the executive workspace by the latency gate (a cold
  // `fleet/exceptions` key measured 4.3-6.1s against a sub-second ceiling).
  | 'my-agents';

export type OpsWorkspaceId = 'operator' | 'assurance' | 'builder' | 'executive';

interface TabConfig {
  id: OpsView;
  label: string;
  icon: IconName;
  /** The workspace a bare `?tab=<id>` belongs to — the CANONICAL home of this view. */
  workspace: OpsWorkspaceId;
}

/**
 * The flat registry of every surface in the hub. Single source of truth for three things:
 * `?tab=` validation, the derived surface count printed by `GovernLanding` and `AiOpsZone`,
 * and the view -> workspace routing used by every deep link into this module.
 *
 * `workspace` is the view's CANONICAL home, which matters because THREE views are mounted in
 * two workspaces each: `oncall` and `changes` appear in the executive workspace as well as
 * the operator one, and `attribution` appears in the builder workspace as well as the
 * assurance one. A bare `/govern/operations?tab=oncall` has to resolve to exactly one place,
 * and for an operational on-call read that place is the operator workspace. `attribution`
 * keeps `assurance` for the same reason: a bare deep link to it is an evidence question, and
 * the builder reaches it from inside their own workspace.
 *
 * It holds 18 entries. It was 16, then 14 — `overview` is retired (see the docblock) and
 * `agentic-endpoints` became its own route at /govern/euc, because Citizen Developer AI
 * governs employee endpoints rather than fleet agents and was never an AI Ops surface — then
 * 16 again with `guardrail-efficacy` and `attribution`, two ASSURANCE surfaces whose backend
 * measurements already existed and had no renderer anywhere in the app, then 17 with
 * `account-posture`, and 18 with `my-agents` (2026-10-27) when the builder workspace was
 * built. Reaching 16 twice by different routes was a coincidence, not a revert: none of the
 * four views involved is the same view.
 */
export const TABS: TabConfig[] = [
  // Operator — Change
  { id: 'changes', label: 'Changes', icon: 'arrow-path', workspace: 'operator' },
  { id: 'capacity', label: 'Capacity', icon: 'chart-bar', workspace: 'operator' },
  // Operator — Run
  { id: 'fleet', label: 'Fleet Health', icon: 'server-stack', workspace: 'operator' },
  { id: 'observability', label: 'Agent Telemetry', icon: 'signal', workspace: 'operator' },
  // Was `Traces (X-Ray)`: the AWS service, not the question. It draws a service graph.
  { id: 'service-map', label: 'Service Map', icon: 'share', workspace: 'operator' },
  // Operator — Detect
  { id: 'alerts', label: 'Alerts', icon: 'bell-alert', workspace: 'operator' },
  { id: 'incidents', label: 'Incidents', icon: 'fire', workspace: 'operator' },
  { id: 'sla', label: 'SLAs', icon: 'clipboard-document-check', workspace: 'operator' },
  // Operator — Respond
  { id: 'oncall', label: 'On-Call', icon: 'phone', workspace: 'operator' },
  { id: 'runbooks', label: 'Runbooks', icon: 'book-open', workspace: 'operator' },
  // Assurance
  { id: 'compliance', label: 'Compliance', icon: 'shield-check', workspace: 'assurance' },
  { id: 'evidence', label: 'Evidence', icon: 'document-text', workspace: 'assurance' },
  // "Does the control ACT" and "is the agent attributable" — both are evidence questions,
  // both already measured server-side, and neither had any renderer before 2026-10-26.
  {
    id: 'guardrail-efficacy',
    label: 'Guardrail Efficacy',
    icon: 'beaker',
    workspace: 'assurance',
  },
  { id: 'attribution', label: 'Attribution', icon: 'tag', workspace: 'assurance' },
  {
    id: 'investigations',
    label: 'Investigations',
    icon: 'magnifying-glass',
    workspace: 'assurance',
  },
  // Builder — the only view whose canonical home is this workspace. `attribution` is also
  // mounted there but keeps `assurance` as its canonical home (see the registry docblock).
  //
  // The icon is `cube`, a real member of `IconName`. Spelling matters more than it looks:
  // `Icon` renders `PATHS[name]` with NO fallback, so a plausible-but-wrong name emits an
  // EMPTY <svg> and the tab ships a blank box. This hub has already lost one glyph that way
  // (`presentation-chart-line`) and three group headers elsewhere went blank on `'cpu'`,
  // `'chart'` and `'currency'`, which are `cpu-chip`, `chart-bar` and `currency-dollar`.
  { id: 'my-agents', label: 'My Agents', icon: 'cube', workspace: 'builder' },
  // Executive
  //
  // The icon was `presentation-chart-line`, which is NOT a member of `IconName`. The old
  // `TabConfig` typed `icon` as a bare `string` and the renderer cast it (`tab.icon as any`),
  // so `PATHS[name]` resolved to `undefined` and `Icon` emitted an EMPTY <svg> — the Metrics
  // tab shipped a blank 4x4 box where its glyph belonged, and nothing could report it.
  // Typing this field as `IconName` is what surfaced it; `chart-bar-square` is the union's
  // analytics/metrics glyph.
  { id: 'metrics', label: 'Metrics', icon: 'chart-bar-square', workspace: 'executive' },
  // Trusted Advisor -> ASSURANCE, and the placement was decided by a measurement, not by
  // taste. It was briefed for the executive workspace and put there first; that was wrong
  // on this workspace's one hard rule.
  //
  // MEASURED: `/api/v1/govern/trusted-advisor/summary` answers in **6234 ms**
  // (frontend/sweep_api.results.json, status 200, live:true, 639 checks). The executive
  // workspace is "sub-second reads only" and its latency gate exists because a slow read
  // anywhere in a workspace poisons every later click in it via threadpool saturation. A
  // 6.2s read is six times the 1.0s ceiling that already disqualified `sla` from the
  // leadership workspace, so it cannot go there.
  //
  // Assurance is the right home on content as well as latency: these are AWS's own checks
  // across cost, security, fault tolerance, performance, service limits and operational
  // excellence - account posture evidence. It is NOT an operator surface, because the feed
  // carries no owner, no severity and no resolution time, so there is nothing to work from.
  {
    id: 'account-posture',
    label: 'Account Posture',
    icon: 'clipboard-document-check',
    workspace: 'assurance',
  },
];

export const BY_ID = new Map<string, TabConfig>(TABS.map((t) => [t.id, t]));

interface ViewGroup {
  /** `null` renders the row without a group label — used where the user's target is flat. */
  label: string | null;
  views: OpsView[];
}

interface WorkspaceConfig {
  id: OpsWorkspaceId;
  label: string;
  /** Who this page is for, in the first person. Shown on the chooser. */
  persona: string;
  /** One line under the title. Replaces the old module-wide paragraph, which was three. */
  blurb: string;
  icon: IconName;
  groups: ViewGroup[];
  /**
   * Active-tab classes, written out in full.
   *
   * Tailwind scans source text, so a constructed `border-${accent}-600` would never be
   * emitted. These are literals for that reason, and they are config rather than a
   * conditional in the renderer so the accent is a stated property of the workspace — a
   * verification harness can read the expected class off this array instead of assuming one.
   *
   * The pre-existing vocabulary is preserved where it transfers: operator keeps the Ops
   * indigo and assurance keeps the GRC emerald. Executive took blue and builder took sky,
   * both DELIBERATELY distinct rather than reused: leadership is not the triage persona and
   * not the evidence one, the builder is neither of those nor leadership, and reusing any
   * existing accent would erase the distinction the split exists to make. The one view this
   * recolours is `metrics`, which was an emerald GRC tab and is now a blue executive tab.
   *
   * ACCENTS ARE NAMED HERE, NEVER COUNTED OR NUMBERED. This comment used to call blue "a
   * DELIBERATE third accent" and enumerate the two personas it was distinguishing from —
   * both went stale the moment `builder` was added, silently, because an ordinal is not
   * something a type or a test can check. The same mistake was made in SIX places in
   * `AuditIncidents.tsx`, which describes this module's accents from the outside. So: name
   * the workspace, and do not state how many there are.
   */
  activeClass: string;
  /** Chooser card accent, also written out in full for the same reason. */
  cardIconClass: string;
  /**
   * First view on arrival. In every workspace this is the CHEAPEST measured read available
   * to that persona, which is why no workspace lands on a multi-second fetch.
   */
  defaultView: OpsView;
}

export const WORKSPACES: WorkspaceConfig[] = [
  {
    id: 'operator',
    label: 'Operator',
    persona: 'I run the fleet.',
    blurb:
      'Grouped by lifecycle — plan a change, watch it run, catch what breaks, respond to it.',
    icon: 'wrench-screwdriver',
    groups: [
      // The lifecycle order is the reading order, and it is also cheapest-first by accident
      // rather than by design: `changes` is 0.35s, and the 24s-70s reads sit in Run, Detect
      // and the capacity view, all of which are a deliberate click away.
      { label: 'Change', views: ['changes', 'capacity'] },
      { label: 'Run', views: ['fleet', 'observability', 'service-map'] },
      // `sla` is placed here rather than under Assurance. An SLA breach is a DETECTED
      // condition an operator acts on, and it is the view the `/govern/sla` redirect and the
      // Command Center's SLA tile both arrive from — both operational contexts. Assurance is
      // the regulator-evidence workspace; a service-level target is not regulatory evidence.
      // It is also 1.0s, which is AT the executive ceiling rather than under it, so it does
      // not qualify for the leadership workspace.
      { label: 'Detect', views: ['alerts', 'incidents', 'sla'] },
      { label: 'Respond', views: ['oncall', 'runbooks'] },
    ],
    activeClass: 'border-indigo-600 text-indigo-600',
    cardIconClass: 'bg-indigo-50 border-indigo-100 text-indigo-600',
    defaultView: 'changes',
  },
  {
    id: 'assurance',
    label: 'Assurance',
    persona: 'I have to evidence it.',
    blurb:
      'Control coverage, the evidence behind it, and the queue of things still being looked into.',
    icon: 'shield-check',
    // Flat on purpose: five views is not a structure that needs sub-headings, and a label
    // row here would cost header height for nothing.
    //
    // `guardrail-efficacy` and `attribution` sit between the control-coverage views and the
    // investigation queue because that is the reading order of the evidence argument: the
    // control exists (compliance), here is its evidence (evidence), it actually fires
    // (guardrail-efficacy), the agents are attributable (attribution), and these are the
    // ones still being looked into (investigations).
    groups: [
      {
        label: null,
        // `account-posture` sits after `evidence` and before the AVA-specific evidence
        // views: it is third-party evidence about the ACCOUNT the fleet runs in, which is
        // the widest frame in the argument, and it reads naturally straight after AVA's own
        // control evidence. See its TabConfig entry for why it is not on the executive
        // workspace (measured at 6234 ms against a sub-second ceiling).
        views: [
          'compliance',
          'evidence',
          'account-posture',
          'guardrail-efficacy',
          'attribution',
          'investigations',
        ],
      },
    ],
    activeClass: 'border-emerald-600 text-emerald-600',
    cardIconClass: 'bg-emerald-50 border-emerald-100 text-emerald-600',
    defaultView: 'compliance',
  },
  {
    id: 'builder',
    label: 'My Agents',
    persona: 'I built one of these.',
    blurb:
      'Which agents exist, and whether an approved use case claims them. Resource-level attribution only — no per-agent traffic figures.',
    icon: 'cube',
    // Flat: two views, and a group label over two tabs costs header height for nothing.
    //
    // `my-agents` first because it is both the reading order (who exists) and the cheapest
    // read (~0.03s warm against `attribution`'s 8.12s). `attribution` second because it is
    // the level BELOW: it answers why a given agent is not attributable, reading a cheaper
    // AWS API that measures fewer agents — which is why `my-agents` prints the
    // `inventory_method` guard explaining that the two counts legitimately differ.
    //
    // Agent Telemetry is deliberately NOT here. See the file docblock: the telemetry it
    // renders is fleet-wide, and mounting it under a workspace called "My Agents" would
    // imply per-agent telemetry that this account does not have.
    groups: [{ label: null, views: ['my-agents', 'attribution'] }],
    // A FOURTH accent, for the same reason executive took a third: the builder is neither
    // the triage persona, the audit one, nor leadership, and reusing any of their colours
    // would erase the distinction the split exists to make. Sky, written out in full
    // because Tailwind scans source text and a constructed class is never emitted.
    activeClass: 'border-sky-600 text-sky-600',
    cardIconClass: 'bg-sky-50 border-sky-100 text-sky-600',
    defaultView: 'my-agents',
  },
  {
    id: 'executive',
    label: 'Executive',
    persona: 'I need the state of it.',
    blurb:
      'Sub-second reads only. The slow fleet, alert, incident and quota surfaces are not reachable from here.',
    icon: 'chart-bar-square',
    groups: [{ label: null, views: ['metrics', 'oncall', 'changes'] }],
    activeClass: 'border-blue-600 text-blue-600',
    cardIconClass: 'bg-blue-50 border-blue-100 text-blue-600',
    defaultView: 'metrics',
  },
];

export const WORKSPACE_BY_ID = new Map<OpsWorkspaceId, WorkspaceConfig>(
  WORKSPACES.map((w) => [w.id, w])
);

/** Flat list of the views a workspace mounts, in render order. */
export function viewsOf(workspace: OpsWorkspaceId): OpsView[] {
  return (WORKSPACE_BY_ID.get(workspace)?.groups ?? []).flatMap((g) => g.views);
}

/** Is `view` one of the known surfaces? Narrow, so callers can trust the cast. */
export function isOpsView(value: string | null | undefined): value is OpsView {
  return value !== null && value !== undefined && BY_ID.has(value);
}

/**
 * The canonical URL for a view.
 *
 * Every deep link into this module goes through here — the six legacy `/govern/*` redirects,
 * the six Command Center tiles in `AiOpsZone`, and the hub's own tab writer. That is the
 * point: moving a view between workspaces then cannot silently strand a link, because there
 * is no second place where the view -> path mapping is written down.
 */
export function hubHref(view: OpsView): string {
  const t = BY_ID.get(view);
  // `t` is non-null for every `OpsView` by construction; the fallback keeps this total
  // rather than throwing inside a render path.
  return t === undefined
    ? '/govern/operations'
    : `/govern/operations/${t.workspace}?tab=${t.id}`;
}
