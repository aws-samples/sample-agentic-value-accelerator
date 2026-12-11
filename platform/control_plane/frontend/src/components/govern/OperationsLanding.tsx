/**
 * AI Ops — four PERSONA workspaces over one set of operational surfaces.
 *
 * WHAT CHANGED AND WHY
 * --------------------
 * This file used to render 16 tabs on one URL, grouped `Ops` / `GRC`. The grouping was by
 * AWS DATA SOURCE, not by the question a reader arrived with, and the symptoms were visible
 * in the markup:
 *
 *   - One tab was literally named `Traces (X-Ray)` — the service it reads, not the question
 *     it answers. It is now `Service Map`, which is what it draws.
 *   - Two adjacent tabs carried a printed reader-guard explaining that they are not the same
 *     graph. A disclaimer that two tabs are easy to confuse is evidence the names were wrong.
 *     Renaming one of them is the fix; the guard stays because the statement is still TRUE
 *     (two separate systems, two separate graphs) and deleting a true caveat is not an IA
 *     improvement.
 *   - `OpsOverview` claimed "Real-time visibility for Ops, SRE, and GRC leadership" — one
 *     page for every persona named in its own strapline, each of whom wanted a different
 *     first screen. (The count is deliberately not restated: it belonged to that page's
 *     claim, not to this hub, and a number here would read as the current workspace count.)
 *
 * So the hub is now four URLs, one per persona who actually reads it:
 *
 *   /govern/operations/operator    the SRE / platform engineer, grouped by LIFECYCLE
 *   /govern/operations/assurance   the auditor / GRC analyst
 *   /govern/operations/builder     the agent builder — "show me my agent"
 *   /govern/operations/executive   leadership, and ONLY sub-second reads
 *
 * and `/govern/operations` is a persona chooser that fetches nothing OF ITS OWN (the page
 * still pays the shared Govern shell's reads — see the chooser's own docblock at the foot of
 * this file, where the stronger "zero API calls" claim was measured and corrected), and it
 * is KEPT: the workspace
 * toggle in the header below makes every workspace reachable from inside the full UI, and
 * the chooser is still the landing page because it is the cheapest possible arrival (see
 * the latency section) and because a reader who does not yet know which persona they are
 * needs the four cards, not a tab row.
 *
 * THE FOURTH PERSONA — BUILT 2026-10-27, AND WHY THE DECISION CHANGED
 * ------------------------------------------------------------------
 * This section used to say the builder workspace was deliberately NOT built, on two grounds:
 * that no invocation was attributable to a named agent, and that no writer of the use-case
 * tag existed — concluding that the page could only render nothing. HALF of that was false.
 * It is corrected HERE, in the file, rather than only in a commit message, because a
 * correction that lands anywhere else gets re-introduced by the next author reading this
 * file. The old sentences are described below, not reproduced, for the same reason: a
 * verbatim copy of a false claim is the thing the next author finds and restates.
 *
 *   WAS FALSE — the claim about the tag having no writer, and it is still false. A writer
 *   for `ava:use-case-id` demonstrably exists: tagged runtimes were read on 2026-10-27, the
 *   gap was a READ GRANT, and the cost-allocation tag was activated 2026-10-26.
 *   `GET /govern/fleet/summary` returns `use_case_resolution_measured: true`, so the read
 *   works. The page therefore does not render nothing — it renders a roster of whatever the
 *   fleet read returns, which is sized from the response and never from a figure typed here.
 *
 *   THE COVERAGE FIGURE THIS PARAGRAPH USED TO CARRY IS WITHDRAWN, and per this file's own
 *   rule above it is named rather than reproduced in its original sentence: the paragraph
 *   stated a 30-of-38 tag coverage and a 38-row roster, measured 2026-10-27. Re-measured in
 *   us-east-1 on 2026-11-29 by paginating `ListAgentRuntimes` and calling
 *   `ListTagsForResource` on each runtime: 55 runtimes, 0 carrying the tag, 0 tag reads
 *   denied or errored — a measured zero, so the counts are not a floor. The runtimes were
 *   recreated between the two reads. The figure is named here only so a reader meeting it on
 *   another surface recognises it as superseded; it is NOT evidence against the paragraph's
 *   actual claim, which is about a writer existing and not about how many resources carry
 *   the tag on any given day. This file states no current count on purpose — see the
 *   STILL TRUE paragraph below for why a second copy of a number goes stale here.
 *
 *   STILL TRUE — invocation-level attribution is poor. The `my-agents` view therefore
 *   renders NO per-agent traffic figure and says so as a finding, and it quotes the
 *   backend's own `AGENT_ATTRIBUTION_NOTE` verbatim off the wire rather than restating any
 *   figure here. The note is the single source of those numbers; this file deliberately
 *   does not carry a second copy of them to go stale.
 *
 * `MyAgents` is the only panel this hub added for the builder. Agent Telemetry is NOT
 * mounted in that workspace even though "how is my agent running" is the builder's second
 * question: the AgentCore telemetry it renders is FLEET-WIDE, and putting it under a
 * workspace titled "My Agents" would imply per-agent telemetry that does not exist. The
 * builder gets `attribution` as its second view instead, which is the one surface that
 * explains why a given agent is not attributable.
 *
 * FinOps is NOT pulled in. `capacity` stays here because quota headroom is a change-planning
 * input for an operator; the cost surface is `/govern/finops` and the chooser links to it,
 * because the measured failure was a FinOps analyst reading a capacity sub-tab two levels
 * deep instead of the module built for them.
 *
 * THE LATENCY BUDGET IS PART OF THE LAYOUT
 * ----------------------------------------
 * Measured on the deployed stack: `capacity/quotas` 70.8s, `incidents` 43.6s, `fleet/agents`
 * 34.3s, `alerts/active` 27.5s, `fleet/status` 24.2s (14.9s even on a re-hit). Against that,
 * `oncall/current` 0.04s, `metrics/summary` 0.05s, `changes/pending` 0.29s, `changes` 0.35s.
 *
 * Three consequences, all load-bearing:
 *
 * 1. `/govern/operations` fetches NOTHING. It previously defaulted to `OpsOverview`, which
 *    issues ~55 API calls; during that window `oncall/current` — a 0.04s endpoint — was
 *    measured at 42.5s, because threadpool saturation, not endpoint cost, dominates here.
 *    Whatever the reader clicked next inherited that queue. A chooser costs zero calls and
 *    removes the single most expensive landing path in the module.
 * 2. Each workspace's DEFAULT view is the cheapest read in it, which for the operator happens
 *    to coincide with the first step of the lifecycle (`changes`, 0.35s). No workspace lands
 *    on a 24s+ read.
 * 3. The executive workspace mounts only panels whose reads are sub-second. `capacity`,
 *    `incidents`, `fleet`, `alerts` and `my-agents` are NOT reachable from it at any depth —
 *    promoting a slow read to a leadership tile makes the layout strictly worse than what it
 *    replaced.
 *
 * ONLY THE ACTIVE WORKSPACE IS MOUNTED, AND THAT IS WHY THE TOGGLE IS A LINK
 * -------------------------------------------------------------------------
 * The workspace toggle navigates. It does NOT render every workspace and hide all but the
 * active one with CSS, and it must never be changed to: a hidden-but-mounted panel runs its data
 * hooks, so every workspace would pay every workspace's reads, and a slow read in one
 * poisons every later click in ALL of them via threadpool saturation. The whole latency
 * budget above is only enforceable because exactly one workspace's panels exist at a time.
 *
 * MEASURED, not inspected (Playwright against host Vite, 1440x1000, 2026-10-27): landing on
 * `/govern/operations/executive` fired the executive reads; clicking the toggle to Operator
 * then fired ONLY `operations/changes/pending` and `operations/changes?days=*`, and clicking
 * on to Assurance fired ONLY `compliance-evidence/*`. Neither hop re-fired the other
 * workspaces' reads, and the Builder hop fired only its own three. `ViewBody`'s single
 * `switch` is what guarantees it — one view id can render exactly one body.
 *
 * `my-agents` LATENCY, AND THE TIER IT CHOSE (measured 2026-10-27, host curl)
 * -------------------------------------------------------------------------
 *   govern/fleet/summary          0.038s / 0.048s warm, 4.365s on a TTL-120 miss
 *   govern/fleet/exceptions?100   0.023s - 0.051s warm, 4.30s / 5.69s / 6.10s on a cold key
 *   govern/models/invocations     2.702s first, then 0.022s cached
 *   govern/inventory-gate/status  8.120s   (the `attribution` view)
 *
 * Both fleet reads are in the prewarm plan at TTL 120 (`core/cache_prewarm.py:166, 214`) and
 * `exceptions` is prewarmed at the DEFAULT limit, which is the one the client sends — so a
 * hit is the common case. But a MISS is 4.3-6.1s, and that is the number the tier decision
 * has to use: the executive workspace's ceiling is sub-second, and a 6,234 ms endpoint was
 * refused that workspace on exactly this rule the night before. 6.10s is the same magnitude.
 * So `my-agents` is NOT on the executive workspace and gets its own, where its cheapest read
 * is also its default — `my-agents` (~0.03s warm) rather than `attribution` (8.12s).
 *
 * NO NEW AGGREGATE, ANYWHERE
 * --------------------------
 * The executive workspace is deliberately a set of EXISTING panels, not a new tile deck. A
 * tile that rolled three reads into one number would need three liveness flags and a
 * measured/attempted count to be honest, and over this account's data — alarms that last
 * fired months ago, a handful of seeded incidents, no evaluatable SLAs — any single verdict
 * it computed would fall through to "all clear". So this file computes NO number, derives NO
 * aggregate and renders NO liveness badge of its own. Every panel keeps badging its own
 * sources, which is the only place liveness can be stated accurately.
 *
 * `OpsOverview` is no longer mounted. It is the page this change exists to replace, and the
 * approved target does not place it in any workspace. The file is left on disk: its source
 * gates (`test_ops_hub_defect_gates`) and its zero-unwired-badge entry in
 * `test_ops_live_badges_are_wired` both read it from the filesystem, so they still hold, and
 * deleting 2,578 lines is a separate decision from re-homing the hub.
 */

import { useState, Suspense, lazy } from 'react';
import { useSearchParams, Link, Navigate } from 'react-router-dom';
import { Icon } from './icons';

// Lazy load panel components for performance. Every panel below stays behind `lazy()`:
// the heaviest are FleetHealth (3,098 lines) and AlertCenter (2,627), and the hub shell
// must not pull either into the entry chunk.
const FleetHealth = lazy(() => import('./operations/FleetHealth'));
const IncidentManagement = lazy(() => import('./operations/IncidentManagement'));
const OnCallCenter = lazy(() => import('./operations/OnCallCenter'));
const ChangeManagement = lazy(() => import('./operations/ChangeManagement'));
const AlertCenter = lazy(() => import('./operations/AlertCenter'));
const SLACenter = lazy(() => import('./operations/SLACenter'));
const RunbookCenter = lazy(() => import('./operations/RunbookCenter'));
const ServiceMap = lazy(() => import('./operations/ServiceMap'));
const CapacityPlanning = lazy(() => import('./operations/CapacityPlanning'));
// Agent Telemetry mounts the EMBEDDABLE named export of AgentCoreObservability, not its
// default export: the default wraps the same content in GovernPageLayout (its own page
// title, description and badge), which would render a second page header inside a tab.
// The standalone route /govern/fleet/observability still renders that default export and
// is deliberately left intact — this is a second mount point, not a move.
const AgentCoreObservabilityContent = lazy(() =>
  import('./AgentCoreObservability').then((m) => ({ default: m.AgentCoreObservabilityContent }))
);
// AWS Health feed. Its own live/source/note triple and its own honesty gate live inside
// the component, so mounting it here cannot accidentally strip the framing that keeps
// AWS's events about AWS out of AVA's incident and MTTR numbers.
const HealthEvents = lazy(() => import('./operations/HealthEvents'));
const OpsCompliance = lazy(() => import('./operations/OpsCompliance'));
const AuditEvidence = lazy(() => import('./operations/AuditEvidence'));
const OpsMetrics = lazy(() => import('./operations/OpsMetrics'));
// Investigation Queue is re-homed here from the standalone /govern/investigations
// route so all ops/GRC workflows live under one hub. Rendered with embedded so it
// drops its own page header and fits as a tab.
const InvestigationQueue = lazy(() => import('./InvestigationQueue'));
// Two ASSURANCE surfaces whose measurements already existed and had no consumer at all.
//
// `GuardrailEfficacy` reads the stored `ApplyGuardrail` probe run — "does the control
// actually ACT", which is the question one level below the Compliance tab's "is the control
// present". It keeps the MECHANISM verdict (a statement about AWS, taken against a
// disposable guardrail) visually and structurally apart from the FLEET verdict (a statement
// about this estate); the two have the same shape and only one is evidence.
//
// `AgentAttribution` reads the inventory gate: which agents are attributable to an approved
// use case, in three buckets, where the third — unreadable — is explicitly not an absence.
const GuardrailEfficacy = lazy(() => import('./operations/GuardrailEfficacy'));
const AgentAttribution = lazy(() => import('./operations/AgentAttribution'));
const TrustedAdvisorPosture = lazy(() => import('./operations/TrustedAdvisorPosture'));
// The BUILDER workspace's own surface, added 2026-10-27. It reads `fleet/summary` and
// `fleet/exceptions` and deliberately NOT `operations/fleet/agents`, whose per-agent metrics
// are non-optional server-side and emit `success_rate_pct: 100.0` for an agent that was
// never invoked. See `operations/myAgentsDerive.ts` for that file:line trail.
const MyAgents = lazy(() => import('./operations/MyAgents'));

// Citizen Developer AI (`operations/AgenticEndpoints`) is NOT mounted here any more. It
// governs a different population — employee laptops, VDI and phones, not fleet agents — and
// it is now its own page at /govern/euc. See `EucLanding.tsx`.

/**
 * The hub's navigation metadata moved to `./operations/opsHubNav` on 2026-12-10, and the
 * reason is worth keeping here where its old home was.
 *
 * `AiOpsZone.tsx` imported two constants and a type from this file, and `GovernLanding.tsx`
 * imported one. Neither renders an Operations view — but this module holds 17 lazy
 * `import('./operations/...')` children, so importing a constant from it pulled ~70
 * Operations files carrying ~300 rendered paragraphs into those surfaces' import closures.
 * Command-center's prose ceiling read 313 for a page that renders 9.
 *
 * The symbols are re-exported below so existing importers keep working. NEW CODE SHOULD
 * IMPORT FROM `./operations/opsHubNav` — importing them from here reinstates exactly the
 * problem the move removed, and nothing in the type system will tell you.
 */
import {
  BY_ID,
  TABS,
  WORKSPACES,
  WORKSPACE_BY_ID,
  hubHref,
  isOpsView,
  viewsOf,
  type OpsView,
  type OpsWorkspaceId,
} from './operations/opsHubNav';

export { TABS, WORKSPACES, hubHref, isOpsView, viewsOf } from './operations/opsHubNav';
export type { OpsView, OpsWorkspaceId } from './operations/opsHubNav';

function TabSkeleton() {
  return (
    <div className="animate-pulse space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4">
        {[...Array(6)].map((_, i) => (
          <div key={i} className="h-24 bg-slate-200 rounded-xl" />
        ))}
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="h-64 bg-slate-200 rounded-xl" />
        <div className="h-64 bg-slate-200 rounded-xl" />
      </div>
    </div>
  );
}

/**
 * AgentTelemetryTab — the framing around the embedded AgentCore observability content.
 *
 * Deliberately renders NO aggregate liveness badge. `AgentCoreObservabilityContent`
 * offers an `onLiveChange` callback, but it reports "any section is live" — an OR across
 * five independent endpoints. One live section would light a green pill over four that are
 * not, which is the exact failure the per-section badges inside that component already
 * avoid. So liveness is stated per panel, where it can be stated accurately, and this
 * wrapper says so instead of inventing an aggregate.
 *
 * The caveats below are reader guards, not decoration: each describes how a number on this
 * tab can be misread, and none is visible from inside the panels themselves.
 */
function AgentTelemetryTab() {
  return (
    <div className="space-y-6">
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-start gap-2.5 mb-3">
          <div className="p-1.5 rounded-lg bg-indigo-50 border border-indigo-100">
            <Icon name="signal" className="w-4 h-4 text-indigo-600" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Agent-native telemetry — Bedrock AgentCore
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Runtime invocations, latency, errors, resource usage, gateway and memory-store
              operations, and agent traces, read from the CloudWatch AgentCore namespace.
              Each panel below badges its own source, because these are five independent
              endpoints and a single badge here would over-claim or under-claim most of them.
            </p>
          </div>
        </div>

        <div className="space-y-2">
          {/* Traces: the collector is off, which is a configuration statement, not a
              measurement of the fleet. Without this line an empty trace list reads as
              "nothing is happening", which is the opposite of what is true. */}
          <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-50/70 border border-amber-200">
            <Icon
              name="exclamation-triangle"
              className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0"
            />
            <p className="text-[11px] text-amber-900 leading-relaxed">
              AgentCore Transaction Search is not enabled, so no spans are collected. This is
              an unconfigured collector, not a quiet fleet.
            </p>
          </div>

          {/* Two different graphs. The sibling `Service Map` view renders the PetSite demo
              service graph; this one renders the agent fleet's own AgentCore telemetry. They
              are never the same picture and must never be merged into one.

              This guard used to name the sibling `Traces (X-Ray)`, which is most of why it
              was needed: two tabs named after tracing, one graph each. The sibling is now
              `Service Map` and the two names no longer collide — but the caveat stays,
              because the underlying statement is still true and a reader who lands here from
              a trace-shaped question still needs it. */}
          <div className="flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon
              name="information-circle"
              className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0"
            />
            <p className="text-[11px] text-slate-600 leading-relaxed">
              Not the same graph as the <span className="font-medium">Service Map</span> view.
              That view shows the PetSite demo service graph; this one shows the agent fleet's
              AgentCore telemetry. They are two separate graphs of two separate systems.
            </p>
          </div>

          {/* Known collector defect, stated without quoting a corrected figure: this
              wrapper does not compute the metrics and must not assert a total the panels
              below do not render. */}
          <div className="flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="calculator" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
            <p className="text-[11px] text-slate-600 leading-relaxed">
              <span className="font-medium">Invocation and error totals are an upper bound.</span>{' '}
              CloudWatch publishes AgentCore runtime metrics under two overlapping dimension
              sets, and both are summed by the collector, so each invocation can be counted
              twice. The per-runtime breakdown and the error <em>rate</em> are the reliable
              parts; the absolute totals are not yet.
            </p>
          </div>

          {/* Error-rate interpretation guard. Caller-side failures are not a platform
              availability signal, and 1 - errors/invocations is not an SLA. */}
          <div className="flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="scale" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
            <p className="text-[11px] text-slate-600 leading-relaxed">
              Errors here are <span className="font-medium">caller-side</span>:
              AgentCore reports them split into user errors and system errors, and on this
              account the system-error series is a measured zero. So an error rate on this
              tab is not platform availability, and 1 − errors ÷ invocations must not be
              published as an SLA figure.
            </p>
          </div>
        </div>
      </div>

      {/* The embedded page content. `days` left at its default (7d) to match the
          standalone route, so the two mounts never disagree about the window. */}
      <AgentCoreObservabilityContent />

      {/* AWS Health, as its own clearly separated feed — see the component's own docblock
          for why it is never folded into an incident count. It is here rather than on
          Incidents or Changes because it is the only other live, non-empty AWS-sourced
          operational feed on this account, and this is the view about reading AWS directly. */}
      <div className="pt-2 border-t border-slate-200/70">
        <HealthEvents />
      </div>
    </div>
  );
}

/** The panel for a view. One switch, so a view id can only ever render one body. */
function ViewBody({ view }: { view: OpsView }) {
  switch (view) {
    case 'changes':
      return <ChangeManagement />;
    case 'capacity':
      return <CapacityPlanning />;
    case 'fleet':
      return <FleetHealth />;
    case 'observability':
      return <AgentTelemetryTab />;
    case 'service-map':
      return <ServiceMap />;
    case 'alerts':
      return <AlertCenter />;
    case 'incidents':
      return <IncidentManagement />;
    case 'sla':
      return <SLACenter />;
    case 'oncall':
      return <OnCallCenter />;
    case 'runbooks':
      return <RunbookCenter />;
    case 'compliance':
      return <OpsCompliance />;
    case 'evidence':
      return <AuditEvidence />;
    case 'guardrail-efficacy':
      return <GuardrailEfficacy />;
    case 'attribution':
      return <AgentAttribution />;
    case 'investigations':
      return <InvestigationQueue embedded />;
    case 'metrics':
      return <OpsMetrics />;
    case 'account-posture':
      return <TrustedAdvisorPosture />;
    case 'my-agents':
      return <MyAgents />;
  }
}

/** Shared header chrome: the kill-switch link and the refresh control. */
function HeaderActions({
  lastRefresh,
  onRefresh,
}: {
  lastRefresh: Date;
  onRefresh: () => void;
}) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs text-slate-400 hidden lg:inline">
        Last refresh: {lastRefresh.toLocaleTimeString()}
      </span>
      <button
        type="button"
        onClick={onRefresh}
        className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
        title="Refresh — reloads the active view's data"
      >
        <Icon name="arrow-path" className="w-4 h-4" />
      </button>
      <div className="h-6 w-px bg-slate-200" />
      {/* Deliberately a LINK, not a wired button. The control must not be one click from an
          ops dashboard: its blast radius is an IAM execution role, and roles are SHARED —
          denying for one named agent stops every agent on that role. The dry run that
          measures the real reach lives with the control, and that is where the decision
          belongs. It also costs nothing: no fetch, no liveness probe, which matters on a
          header that every workspace renders. */}
      <Link
        to="/govern/fleet#fleet-emergency-controls"
        title="Opens Fleet Controls on the Fleet Overview page, where the agent kill switch lives. Dry run by default. Its blast radius is an IAM execution role, which is shared across agents, so the dry run reports how many agents a deny for one named agent actually reaches."
        className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200 rounded-lg transition-colors"
      >
        <Icon name="exclamation-triangle" className="w-3.5 h-3.5" />
        Kill Switch
        <Icon name="arrow-right" className="w-3 h-3" />
      </Link>
    </div>
  );
}

/**
 * One persona workspace.
 *
 * Header height is the reason the chrome is laid out the way it is. The old header measured
 * 217px at both 1280 and 1440 and forced the 16 tabs onto FOUR rows, which is half of what
 * this change is for. Two things buy that back: the module-wide three-line description is
 * replaced by a one-line per-workspace blurb (a persona page can say something specific in
 * less space), and the workspace switcher shares a single wrapping flex row with the view
 * tabs instead of taking a row of its own.
 */
export function OpsWorkspace({ workspace }: { workspace: OpsWorkspaceId }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [lastRefresh, setLastRefresh] = useState(new Date());
  const [refreshNonce, setRefreshNonce] = useState(0);

  const config = WORKSPACE_BY_ID.get(workspace);
  const tabParam = searchParams.get('tab');
  const allowed = viewsOf(workspace);

  const handleViewChange = (view: OpsView) => {
    // The URL is the only writer. `replace` so a run of tab clicks does not become a run of
    // history entries the back button has to walk out of, matching ReportsLanding.
    setSearchParams({ tab: view }, { replace: true });
  };

  // Refresh actually remounts the active view (via the keyed wrapper below) so its data
  // hooks re-run, then stamps the time. An earlier version only bumped a clock without
  // refetching anything, which implied data had refreshed when it had not.
  const handleRefresh = () => {
    setRefreshNonce((n) => n + 1);
    setLastRefresh(new Date());
  };

  if (config === undefined) return <Navigate to="/govern/operations" replace />;

  // A `?tab=` naming a real view that lives in ANOTHER workspace is sent to that workspace
  // rather than silently falling back to this one's default. Without this,
  // `/govern/operations/executive?tab=fleet` would quietly render Metrics — a wrong panel
  // under a URL that asked for a specific one. It also makes every legacy `?tab=` URL
  // self-correcting on any workspace path.
  if (isOpsView(tabParam) && !allowed.includes(tabParam)) {
    return <Navigate to={hubHref(tabParam)} replace />;
  }

  /**
   * The active view is DERIVED from the URL. It is deliberately not state.
   *
   * It was `useState(initial)` plus a `[tabParam]` effect to re-sync — the pattern
   * `ReportsLanding` uses and the one this file carried before the split. Measured with
   * Playwright, that pattern is BROKEN by the workspace routes, and the failure is silent:
   *
   *   /govern/operations/executive?tab=fleet
   *     -> the cross-workspace guard above redirects to /govern/operations/operator?tab=fleet
   *     -> React reuses the same `OpsWorkspace` instance, because it is the same component
   *        type in the same position, so `useState(initial)` never re-runs
   *     -> `tabParam` never CHANGED ('fleet' before and after), so the `[tabParam]` effect
   *        never fires either
   *     -> rendered: the executive default panel (Metrics) under an operator tab row with
   *        NO tab highlighted, at a URL that says `?tab=fleet`
   *
   * Observed exactly that: wrapper "metrics", tab row the operator's ten, active tab none.
   * Adding `workspace` to the effect deps would patch this instance of the bug; deriving
   * removes the class of it, because there is no longer a second copy of the answer that can
   * disagree with the URL. A `?tab=` that does not name a view this workspace mounts falls
   * back to the workspace's own default — never to a hardcoded panel id.
   */
  const activeView: OpsView =
    isOpsView(tabParam) && allowed.includes(tabParam) ? tabParam : config.defaultView;

  return (
    <div className="min-h-[calc(100dvh-4rem)]">
      {/* Header */}
      <div className="border-b border-slate-200/60 bg-white/60 backdrop-blur-sm sticky top-0 z-20">
        <div className="max-w-[1600px] mx-auto px-6 py-3">
          <div className="flex items-start justify-between gap-4 mb-2.5">
            <div className="flex items-center gap-3 min-w-0">
              <Link
                to="/govern/operations"
                title="All AI Ops workspaces"
                className="text-slate-400 hover:text-slate-600 transition-colors shrink-0"
              >
                <Icon name="arrow-left" className="w-4 h-4" />
              </Link>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-lg font-semibold text-slate-900">
                    AI Ops
                    <span className="text-slate-300 font-normal mx-1.5">/</span>
                    {config.label}
                  </h1>
                  {/* No workspace-level data badge, deliberately.
                   *
                   * A single badge spanning this workspace's views cannot be truthful in
                   * either direction: Live would over-claim the seeded views, Demo would
                   * under-claim the measured ones. Each view already badges its own sources.
                   * So liveness is stated where it can be stated accurately — per view — and
                   * the header says so rather than inventing an aggregate. */}
                  <span
                    className="text-[10px] text-slate-500 px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200"
                    title="Data provenance is reported per view, because these surfaces read different AWS services and are independently live or seeded. A single badge here would over-claim or under-claim most of them."
                  >
                    Source varies by view
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5 truncate">{config.blurb}</p>
              </div>
            </div>
            <HeaderActions lastRefresh={lastRefresh} onRefresh={handleRefresh} />
          </div>

          {/* Workspace switcher and view tabs share ONE wrapping row, to keep the sticky
              header short. `flex-wrap` is load-bearing: without it the row overflows the
              sticky header and the last controls become unreachable rather than wrapping.

              EVERY WORKSPACE IS REACHABLE FROM HERE, which is the point of this control: the
              chooser is the landing page, not the only way to switch. It is measured as
              always-visible and above the fold — Playwright at 1440x1000 puts all four
              segments at y=66 with `aria-current="page"` on the active one (2026-10-27).

              These are LINKS, not buttons over hidden panels, and that is load-bearing
              rather than stylistic. Navigating unmounts the previous workspace's panels, so
              only the active workspace's reads ever fire. Rendering all four and hiding
              three with CSS would make every workspace pay every read, and one slow read
              poisons every later click in the hub via threadpool saturation — see the
              latency section in this file's docblock. Do not convert this to local state.

              The `?tab=` is deliberately dropped on the hop, so a switch lands on the
              target workspace's own default view, which is by construction its CHEAPEST
              read. Carrying a tab across would either 404 into the cross-workspace guard
              below or land the reader on an expensive panel they did not ask for. */}
          <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
            <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider shrink-0">
              Workspace
            </span>
            <div
              className="flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-100/80 border border-slate-200/70 shrink-0"
              role="tablist"
              aria-label="AI Ops workspace"
            >
              {WORKSPACES.map((w) => (
                <Link
                  key={w.id}
                  to={`/govern/operations/${w.id}`}
                  data-ops-workspace={w.id}
                  aria-current={w.id === workspace ? 'page' : undefined}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                    w.id === workspace
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                  title={`${w.persona} — ${w.blurb}`}
                >
                  {/* `w.icon` is typed `IconName`, so a misspelling is a compile error
                      rather than a blank 4x4 box. Never cast this. */}
                  <Icon name={w.icon} className="w-3.5 h-3.5" />
                  {w.label}
                </Link>
              ))}
            </div>

            <div className="h-5 w-px bg-slate-200 shrink-0" />

            {config.groups.map((group, gi) => (
              <div key={group.label ?? `g${gi}`} className="flex items-center gap-0.5 flex-wrap">
                {group.label !== null && (
                  <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mr-1.5">
                    {group.label}
                  </span>
                )}
                {group.views.map((view) => {
                  const t = BY_ID.get(view);
                  if (t === undefined) return null;
                  const isActive = activeView === view;
                  return (
                    <button
                      key={view}
                      type="button"
                      onClick={() => handleViewChange(view)}
                      data-ops-view={view}
                      aria-current={isActive ? 'page' : undefined}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-sm font-medium border-b-2 transition-colors ${
                        isActive
                          ? config.activeClass
                          : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
                      }`}
                    >
                      <Icon name={t.icon} className="w-4 h-4" />
                      {t.label}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="max-w-[1600px] mx-auto px-6 py-6">
        <Suspense fallback={<TabSkeleton />}>
          {/* Keyed by refreshNonce so an explicit Refresh remounts the active view and
              re-runs its data hooks (a real refetch, not just a clock bump). */}
          <div key={`${activeView}-${refreshNonce}`} data-ops-active-view={activeView}>
            <ViewBody view={activeView} />
          </div>
        </Suspense>
      </div>
    </div>
  );
}

/**
 * `/govern/operations` — the persona chooser.
 *
 * THIS COMPONENT issues zero API calls, which is the whole point of it — but the PAGE is
 * not zero-fetch, and the distinction matters because the stronger claim used to be written
 * here and is false. Measured 2026-10-27 at `/govern/operations`: 10-15 `/api/v1/govern/*`
 * requests fire on arrival (`risk-posture/security-hub`, `guardrails/telemetry`,
 * `models/catalog`, `trail/ai-callers`, `agentcore/agents`, `cost/summary`,
 * `models/runtime-metrics`, `posture/config-compliance`, `cost/by-model`, `evals/jobs`,
 * `data-sources/status`, `deployments`). NONE of them is issued by this file — every one is
 * also fired on the three other Govern routes measured alongside it, so they belong to the
 * shared Govern shell (`GovernWrapper` and the sidebar's data-source indicator), not to the
 * chooser. Fixing that is a `GovernWrapper` change and is deliberately NOT done here.
 *
 * What this component still buys is real and is what the sentence was reaching for: it
 * replaces a default that mounted `OpsOverview` and its ~55 requests on every arrival at the hub, including
 * arrivals from the sidebar, the Govern landing card and the `/govern/ai-ops` alias — none
 * of which know which persona is reading. Threadpool saturation, not endpoint cost, is what
 * makes this module slow, so the cheapest possible landing is also the one that makes the
 * next click fast.
 *
 * It renders no number and no liveness badge, so there is nothing here that could fall
 * through to a reassuring verdict.
 */
export default function OperationsLanding() {
  return (
    <div className="min-h-[calc(100dvh-4rem)]">
      <div className="border-b border-slate-200/60 bg-white/60 backdrop-blur-sm">
        <div className="max-w-[1600px] mx-auto px-6 py-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <Link
                to="/govern"
                className="text-slate-400 hover:text-slate-600 transition-colors"
              >
                <Icon name="arrow-left" className="w-4 h-4" />
              </Link>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-xl font-semibold text-slate-900">AI Ops</h1>
                </div>
                <p className="text-sm text-slate-500 mt-0.5">
                  {TABS.length} operational surfaces, split by who reads them. Pick a
                  workspace.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-[1600px] mx-auto px-6 py-6 space-y-6">
        {/* Four cards, so the breakpoints step 1 -> 2 -> 4 rather than 1 -> 3 and leaving a
            lone card on its own row at `lg`. */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-5">
          {WORKSPACES.map((w) => (
            <Link
              key={w.id}
              to={`/govern/operations/${w.id}`}
              data-ops-workspace-card={w.id}
              className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 hover:shadow-md hover:border-slate-300 transition-all flex flex-col"
            >
              <div className="flex items-center gap-2.5 mb-2">
                <div className={`p-1.5 rounded-lg border ${w.cardIconClass}`}>
                  <Icon name={w.icon} className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">{w.label}</h2>
                  <p className="text-[11px] text-slate-400">{w.persona}</p>
                </div>
              </div>
              <p className="text-xs text-slate-500 leading-relaxed mb-3">{w.blurb}</p>
              <div className="mt-auto space-y-1.5">
                {w.groups.map((group, gi) => (
                  <div key={group.label ?? `g${gi}`} className="flex items-baseline gap-2">
                    {group.label !== null && (
                      <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider w-16 shrink-0">
                        {group.label}
                      </span>
                    )}
                    <span className="text-[11px] text-slate-600">
                      {group.views
                        .map((v) => BY_ID.get(v)?.label)
                        .filter((l): l is string => l !== undefined)
                        .join(' · ')}
                    </span>
                  </div>
                ))}
              </div>
            </Link>
          ))}
        </div>

        {/* Where the OTHER personas go.
         *
         * Two of these are measured mis-routings this split exists to end: a FinOps analyst
         * was reading the operator's capacity view two levels deep instead of the module
         * built for them, and Citizen Developer AI was a tab of this hub despite governing
         * employee laptops rather than fleet agents. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
          <h2 className="text-sm font-semibold text-slate-900 mb-1">Not in this hub</h2>
          <p className="text-xs text-slate-500 mb-3">
            Adjacent surfaces that are frequently looked for here, and the one measurement
            that is still missing.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <Link
              to="/govern/finops"
              className="p-3 rounded-lg border border-slate-200 hover:border-slate-300 hover:bg-slate-50/70 transition-colors"
            >
              <div className="flex items-center gap-2 mb-0.5">
                <Icon name="banknotes" className="w-3.5 h-3.5 text-amber-600" />
                <span className="text-xs font-medium text-slate-900">Cost &amp; FinOps</span>
                <Icon name="arrow-right" className="w-3 h-3 text-slate-400" />
              </div>
              <p className="text-[11px] text-slate-500 leading-snug">
                Spend, budgets and unit economics. The operator&rsquo;s Capacity view covers
                quota headroom only.
              </p>
            </Link>
            <Link
              to="/govern/euc"
              className="p-3 rounded-lg border border-slate-200 hover:border-slate-300 hover:bg-slate-50/70 transition-colors"
            >
              <div className="flex items-center gap-2 mb-0.5">
                <Icon name="computer-desktop" className="w-3.5 h-3.5 text-violet-600" />
                <span className="text-xs font-medium text-slate-900">
                  Citizen Developer AI
                </span>
                <Icon name="arrow-right" className="w-3 h-3 text-slate-400" />
              </div>
              <p className="text-[11px] text-slate-500 leading-snug">
                Agentic tooling on employee endpoints — laptops, VDI, phones. A different
                population from the agent fleet, so it is its own page.
              </p>
            </Link>
            {/* WAS a stated absence claiming the builder workspace could not be built, on
                the ground that the use-case tag had no writer. That was false — a writer
                exists and tagged runtimes were read — and the workspace is now the fourth
                card above. The old sentence is not reproduced here; see this file's docblock
                for why a verbatim copy of a retracted claim is what gets restated next.

                Replaced rather than deleted, because the card named a real remaining gap and
                deleting it would lose the true half of the old claim: resource-level
                attribution is READABLE and invocation-level attribution is still POOR.

                TWO CORRECTIONS LANDED HERE ON 2026-11-29, both to this comment rather than
                to anything rendered. First, this comment carried the figure "30 of 38 agents
                already carried it" four lines above its own closing sentence "No figure is
                quoted here" — a self-contradiction, and the quoted figure is the superseded
                one (re-measured 2026-11-29: 55 runtimes, 0 tagged, 0 tag reads denied or
                errored). The figure is gone and the claim it supported is restated without
                it, which is what the closing sentence always asked for. Second, the true
                half read "attribution is good at the RESOURCE level"; against a measured
                zero, "good" overstates it. What survives measurement is that the resource
                read WORKS and distinguishes an untagged agent from an unreadable one, which
                is "readable", not "good" — and that is the half this card depends on.

                No figure is quoted here. This page measures nothing, and the authoritative
                note is fetched and rendered verbatim inside the My Agents workspace itself. */}
            <div className="p-3 rounded-lg border border-dashed border-slate-300 bg-slate-50/50">
              <div className="flex items-center gap-2 mb-0.5">
                <Icon name="calculator" className="w-3.5 h-3.5 text-slate-400" />
                <span className="text-xs font-medium text-slate-600">
                  Per-agent invocation counts
                </span>
              </div>
              <p className="text-[11px] text-slate-500 leading-snug">
                Still not available anywhere in this hub. My Agents answers which agents
                exist and who owns them; it reports no per-agent traffic, and states that as
                a finding rather than leaving it to be inferred from an empty column.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
