/**
 * IncidentManagement - Full incident lifecycle management for AI/ML agent operations
 *
 * Features:
 * - KPI row with open incidents, MTTR, MTTA, and other metrics
 * - Kanban board and table views over the operations incident store
 * - Create Incident modal, tagging real AgentCore runtimes and real owner tag values
 * - Incident Detail drawer with timeline, owner assignment, and the real SSM runbook catalog
 * - Actions: Acknowledge, Escalate, Assign, Comment, Record runbook, Resolve, Record postmortem
 *
 * Data sources, each gated on ITS OWN payload's `live` flag — never on request success and
 * never on an OR across sources:
 * - useIncidents()          → GET /govern/operations/incidents      (list; empty-but-real)
 * - useOpsMetrics()         → GET /govern/operations/metrics/summary (MTTR only)
 * - useAgentRuntimeNames()  → GET /govern/agentcore/agent-metrics    (runtime names)
 * - useOwnerTags()          → GET /governance/resource-tags          (owner tag values)
 * - useRunbooks()           → GET /operations/ssm/runbooks           (SSM document catalog)
 *
 * NOTHING ON THIS SCREEN IS INVENTED ANY MORE. Three hardcoded lists used to supply the
 * pick-lists an operator tags an incident WITH — ten agent names, six owners, nine runbook
 * ids — none of which existed in any fleet, directory or catalog. See the block below.
 *
 * HONESTY GATING
 * --------------
 * Every surface here states its provenance through the shared badge components in
 * DataSourceIndicator (`LiveDataBadge` / `MockDataBadge` / `PendingDataBadge`), never a
 * hand-rolled pill. This file used to render its own green animated "Live" dot from
 * `isLive`, which bypassed `LiveDataBadge`'s `live={false}` fall-through — the one thing
 * that guarantees a non-live payload degrades to a Demo badge instead of showing green
 * because someone wrote green.
 *
 * Distinctions this screen has to keep straight:
 *  - A COUNT over a LIVE list is measured even at zero (a live-but-empty incident store
 *    honestly has no incidents). A count over a list that never arrived is not a count:
 *    it renders as an em dash in a muted card, not as 0.
 *  - An AVERAGE (MTTR, MTTA) over an empty set does not exist. `null` is rendered as
 *    an em-dash in a muted colour, never as 0 and never in success green: "we have
 *    resolved nothing" and "we resolve everything instantly" are opposite readings.
 *  - A WRITE THAT DID NOT PERSIST is rolled back and reported. `useIncidentMutations` is
 *    given `refreshIncidents` as its reconcile callback, and `mutationError` is rendered
 *    as a banner. An unsaved incident must never sit in the board under a Live badge.
 */

import { useState, useEffect, useMemo, useCallback, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons';
import StatCard from '../StatCard';
import Drawer from '../Drawer';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { FloorCountBadge } from '../RegionCoverageBadge';
import { displayIncidentTitle, incidentProvenance, isSeededIncident } from './incidentProvenance';
// The EU AI Act Article 73 serious-incident reporting obligation. Every fact comes from
// this module — verified against the authentic text — and NOTHING about the Regulation is
// restated in this file. The 2/10/15-day clocks are already restated by six surfaces here,
// two of which contradict the Regulation; see ART_73_KNOWN_MISSTATEMENTS.
import {
  ART_73_APPLIES_FROM,
  ART_73_DAY_UNIT_UNVERIFIED,
  ART_73_DEADLINES,
  ART_73_LIMB_LABELS,
  ART_73_OPEN_INTERPRETIVE_QUESTION,
  // The tag that stops the clock. Imported, never written out as a literal: it is also
  // read by `article73Reported`/`article73Clock` in that module, and a hand-typed copy
  // here that drifted by one character would set a tag the clock does not recognise -
  // which fails SILENTLY, leaving the countdown running after a filing was recorded.
  ART_73_REPORTED_TAG,
  ART_73_SCOPE_CONDITIONS,
  ART_73_TAG_LIMBS,
  article73Clock,
  article73Coverage,
  article73Tag,
  type Article73Limb,
} from '../euAiActArticle73';
import { EU_AI_ACT_CELEX, EU_AI_ACT_ELI_URL } from '../euAiActProvenance';
import {
  useIncidents,
  useIncidentMutations,
  useOpsMetrics,
  useAgentRuntimeNames,
  useOwnerTags,
  type Incident,
  type IncidentSeverity,
  type IncidentStatus,
} from './useIncidents';
// `useRunbooks` MUST come from useOpsLiveData, not from anywhere else in this directory.
// Fourteen hook names collide across five files here with opposite contracts; the REAL
// runbook hook is this one — it calls governOperationsApi.ssmRunbooks() and reports the
// payload's own `live` flag over 250 actual SSM documents. (Most of useOpsLiveData's other
// exports ARE stubs that sleep and set empty; this one is not. Verified by reading it.)
import { useRunbooks } from './useOpsLiveData';
import type { IncidentTimelineEntry, SsmRunbookDoc } from '../../../api/client';

// ============================================================================
// Local Type Aliases (for backward compatibility with existing components)
// ============================================================================

type Severity = IncidentSeverity;

// ============================================================================
// Removed: the three hardcoded reference lists
//
// This file used to define AGENTS (10 invented names: 'trading-order-agent',
// 'kyc-verification-agent', …), OWNERS (6 invented people: 'John Smith', 'Sarah Chen',
// …) and RUNBOOKS (9 invented ids: 'RB-TRADING-001', 'RB-KYC-002', …). They were
// presented as the pick-lists an operator tags an incident WITH, which makes them worse
// than a decorative mock:
//
//  - A runbook id that exists in no catalog records a remediation that cannot be run.
//  - An agent name that exists in no fleet poisons the affected-agents column of the one
//    store on this account that can still accumulate real content.
//  - The six owners reached the table's Owner filter completely UNBADGED, so they read
//    as a directory. Two of them appeared as the default `owner` on every new incident.
//
// All three are now read from real sources, each gated on its own payload's `live` flag:
//   agents   → useAgentRuntimeNames()  → GET /govern/agentcore/agent-metrics (29 runtimes)
//   owners   → useOwnerTags()          → GET /governance/resource-tags (owner tag values)
//   runbooks → useRunbooks()           → GET /operations/ssm/runbooks (250 SSM documents)
//
// Nothing substitutes for them when a source is not live. An empty pick-list that says
// why it is empty is honest; a populated one that was written here is not.
// ============================================================================

/** Sentinel for "this incident carries no owner tag". Never a guessed team. */
const NO_OWNER = '__no_owner__';
const NO_OWNER_LABEL = 'no owner tag';

// ============================================================================
// Styling Constants
// ============================================================================

const SEVERITY_CONFIG: Record<Severity, { bg: string; text: string; border: string; icon: IconName }> = {
  Critical: { bg: 'bg-red-100', text: 'text-red-700', border: 'border-red-300', icon: 'exclamation-circle' },
  High: { bg: 'bg-orange-100', text: 'text-orange-700', border: 'border-orange-300', icon: 'exclamation-triangle' },
  Medium: { bg: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-300', icon: 'bell-alert' },
  Low: { bg: 'bg-blue-100', text: 'text-blue-700', border: 'border-blue-300', icon: 'information-circle' },
};

const STATUS_CONFIG: Record<IncidentStatus, { bg: string; text: string; border: string }> = {
  New: { bg: 'bg-slate-100', text: 'text-slate-700', border: 'border-slate-300' },
  Triaging: { bg: 'bg-purple-100', text: 'text-purple-700', border: 'border-purple-300' },
  Investigating: { bg: 'bg-blue-100', text: 'text-blue-700', border: 'border-blue-300' },
  Identified: { bg: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-300' },
  Monitoring: { bg: 'bg-cyan-100', text: 'text-cyan-700', border: 'border-cyan-300' },
  Resolved: { bg: 'bg-emerald-100', text: 'text-emerald-700', border: 'border-emerald-300' },
};

const KANBAN_COLUMNS: IncidentStatus[] = ['New', 'Triaging', 'Investigating', 'Identified', 'Monitoring', 'Resolved'];

// Fallback styles for unknown severity/status keys (e.g. from a live API that
// returns a value not present in the config maps). Prevents runtime crashes
// from reading properties off an undefined lookup.
const DEFAULT_SEVERITY_CONFIG: { bg: string; text: string; border: string; icon: IconName } = {
  bg: 'bg-slate-100', text: 'text-slate-700', border: 'border-slate-300', icon: 'information-circle',
};
const DEFAULT_STATUS_CONFIG: { bg: string; text: string; border: string } = {
  bg: 'bg-slate-100', text: 'text-slate-700', border: 'border-slate-300',
};

// ============================================================================
// Utility Functions
// ============================================================================

function formatDuration(start: string, end?: string): string {
  const startDate = new Date(start);
  const endDate = end ? new Date(end) : new Date();
  const diffMs = endDate.getTime() - startDate.getTime();
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));

  if (hours > 24) {
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h`;
  }
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function formatTimestamp(ts: string): string {
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// ============================================================================
// Sub-components
// ============================================================================

/**
 * Sub-line for a KPI that states where its number came from.
 *
 * Mirrors OpsOverview's `KpiSource`: the caption and the provenance badge travel
 * together, so a card cannot gain a number without also stating its source.
 */
function KpiSub({ caption, badge }: { caption: string; badge: ReactNode }) {
  return (
    <span className="flex flex-col gap-0.5">
      <span>{caption}</span>
      <span className="inline-flex">{badge}</span>
    </span>
  );
}

function KPIRow({ incidents, isLive, source }: { incidents: Incident[]; isLive: boolean; source: string }) {
  // Use the ops metrics hook for KPIs - pass incidents for local computation fallback
  const { metrics, loading: metricsLoading } = useOpsMetrics(incidents);

  /* Counts derived from the incident list. A live-but-empty store is a MEASURED zero, so
   * these stay Live at zero; a non-live list degrades to Demo through LiveDataBadge's
   * live={false} fall-through rather than any local branch here.
   *
   * D4: `live` is now `provenance.badgeLive`, NOT `isLive`. `isLive` is the backend's
   * answer about the TABLE — reachable, answered — and on this account every one of the six
   * rows it answered with is a demo row written by scripts/demo/seed_ai_ops_demo.py. A
   * green "Live (dynamodb)" over a list of plants is true about the transport and false
   * about the data, and the badge is read as a claim about the data. */
  const provenance = incidentProvenance(incidents, isLive, source);
  const listBadge = (
    <LiveDataBadge
      live={provenance.badgeLive}
      source={source}
      detail={provenance.detail}
    />
  );

  // MTTR/MTTA are averages, not counts: null means there was no sample to average,
  // which is the opposite reading from a measured 0.
  const mttrMeasured = metrics.mttrMinutes !== null;
  const mttaMeasured = metrics.mttaMinutes !== null;

  // A count over a LIVE list is measured even at zero. A count over a list that never
  // arrived is not a count at all, so it renders as an em dash rather than "0" — "the
  // store holds no incidents" and "we could not reach the store" are opposite readings
  // and 0 is only honest for the first.
  const countsMeasured = !metricsLoading && isLive;
  const count = (n: number): ReactNode => (countsMeasured ? n : NOT_MEASURED);

  return (
    <div className="grid grid-cols-5 gap-4">
      <StatCard
        label="Open Incidents"
        value={count(metrics.openIncidents)}
        variant={
          !countsMeasured
            ? 'muted'
            : metrics.bySeverity.critical > 0
              ? 'danger'
              : metrics.bySeverity.high > 0
                ? 'warning'
                : 'default'
        }
        sub={
          <KpiSub
            caption={
              metricsLoading
                ? 'Loading'
                : countsMeasured
                  ? `${metrics.bySeverity.critical} Crit · ${metrics.bySeverity.high} High · ${metrics.bySeverity.medium} Med`
                  : 'Incident store not reachable — no count taken'
            }
            badge={listBadge}
          />
        }
        icon={<Icon name="bell-alert" className="w-5 h-5 text-slate-400" />}
      />
      {/*
        MTTR. `metrics.mttr` is already "—" when unmeasured; the variant has to follow
        it, because the previous unconditional `variant="default"` presented an
        unmeasured value with exactly the same weight as a real measurement.
      */}
      <StatCard
        label="MTTR"
        value={metricsLoading ? NOT_MEASURED : metrics.mttr}
        variant={metricsLoading || mttrMeasured ? 'default' : 'muted'}
        sub={
          <KpiSub
            caption={
              metricsLoading || mttrMeasured
                ? 'Mean Time to Resolve'
                : 'Not measured — no incident resolved yet'
            }
            badge={
              // Three distinct states, and the middle one is why NotMeasuredChip exists:
              // the live summary ANSWERED and reported mttr_minutes: null. That is a source
              // carrying no value for this metric, not a missing source — a Demo badge would
              // be the wrong label and a Live badge over an em dash would be worse.
              metrics.mttrFromLiveSummary && !mttrMeasured ? (
                <NotMeasuredChip title="/govern/operations/metrics/summary answered and reported mttr_minutes: null. No incident has been resolved in the window, so there is no resolution time to average." />
              ) : (
                <LiveDataBadge
                  live={metrics.mttrFromLiveSummary}
                  source="Operations metrics summary"
                  detail={
                    metrics.mttrFromLiveSummary
                      ? 'mttr_minutes from /govern/operations/metrics/summary'
                      : 'Derived in the browser from the incident list — the operations metrics summary is not live'
                  }
                />
              )
            }
          />
        }
        icon={<Icon name="clock" className="w-5 h-5 text-slate-400" />}
      />
      {/*
        MTTA is always browser-derived: `acknowledgedAt` only ever exists on the local
        optimistic update (the operations incident store has no acknowledgement field),
        so there is no live path to gate and this is a flat Demo badge.
      */}
      <StatCard
        label="MTTA"
        value={metricsLoading ? NOT_MEASURED : metrics.mtta}
        variant={metricsLoading || mttaMeasured ? 'default' : 'muted'}
        sub={
          <KpiSub
            caption={
              metricsLoading || mttaMeasured
                ? 'Mean Time to Acknowledge'
                : 'Not measured — nothing acknowledged yet'
            }
            badge={<MockDataBadge integration="Acknowledgement timestamps (not persisted by the operations incident store)" />}
          />
        }
        icon={<Icon name="bolt" className="w-5 h-5 text-slate-400" />}
      />
      <StatCard
        label="This Month"
        value={count(metrics.thisMonth)}
        variant={countsMeasured ? 'default' : 'muted'}
        sub={
          <KpiSub
            caption={countsMeasured ? 'Incidents created' : 'Incident store not reachable — no count taken'}
            badge={listBadge}
          />
        }
        icon={<Icon name="calendar" className="w-5 h-5 text-slate-400" />}
      />
      {/*
        Postmortems outstanding.

        Two things this card must not claim. First, `success` was once reached whenever the
        count hit zero — including the state where nothing has ever been resolved, so a
        green "0 pending" asserted completed follow-up work that never existed. Second, the
        count itself is not a backlog measurement: the operations store has no postmortem
        column (adaptOpsIncident hardcodes postmortemId to undefined) and nothing mints one
        client-side any more, so EVERY resolved incident counts as outstanding by
        construction. It is badged to the missing postmortem store, not to the live list.
      */}
      <StatCard
        label="Postmortems"
        value={count(metrics.postmortemsPending)}
        variant={
          !countsMeasured
            ? 'muted'
            : metrics.postmortemsPending > 0
              ? 'warning'
              : metrics.resolvedIncidents > 0
                ? 'success'
                : 'muted'
        }
        sub={
          <KpiSub
            caption={
              !countsMeasured
                ? 'Incident store not reachable — no count taken'
                : metrics.resolvedIncidents > 0
                  ? 'Resolved with no postmortem attached'
                  : 'No resolved incident to write up'
            }
            badge={
              <MockDataBadge integration="Postmortem store — nothing records a completed postmortem, so every resolved incident counts as outstanding" />
            }
          />
        }
        icon={<Icon name="document-text" className="w-5 h-5 text-slate-400" />}
      />
    </div>
  );
}

/**
 * What to show when the board and table have nothing to show.
 *
 * Two completely different states, and the whole point of this component is that they do
 * not share a rendering. The operations incident store on this account is reachable and
 * holds zero rows: that is a MEASUREMENT, and saying so plainly is more useful than a grey
 * "No data" panel that reads as a broken screen. An unreachable store is the opposite — no
 * measurement at all — and has to say that instead of implying there are no incidents.
 */
function IncidentStoreEmptyState({
  isLive,
  source,
  error,
  onRetry,
}: {
  isLive: boolean;
  source: string;
  error: string | null;
  onRetry: () => void;
}) {
  if (!isLive) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8">
        <div className="flex items-start gap-3">
          <Icon name="exclamation-triangle" className="w-6 h-6 text-amber-500 flex-shrink-0" />
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Incident store unreachable</h3>
              <LiveDataBadge live={false} source={source} detail={`Not live: ${source}`} />
            </div>
            <p className="text-sm text-slate-600 max-w-2xl">
              The last read of <span className="font-mono text-xs">/govern/operations/incidents</span> did
              not return. There is no count to show here — not zero incidents, no measurement at all.
              That is why the cards above read {NOT_MEASURED} instead of 0.
            </p>
            {error && (
              <p className="text-xs text-slate-500 font-mono break-all max-w-2xl">{error}</p>
            )}
            <button
              onClick={onRetry}
              className="text-xs px-3 py-1.5 rounded bg-slate-100 text-slate-700 hover:bg-slate-200 font-medium"
            >
              <Icon name="arrow-path" className="w-3 h-3 inline mr-1" />
              Retry the read
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8">
      <div className="flex items-start gap-3">
        <Icon name="check-circle" className="w-6 h-6 text-slate-400 flex-shrink-0" />
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-900">No incidents recorded</h3>
            <LiveDataBadge live source={source} detail={`Read from ${source}: 0 rows`} />
          </div>
          <p className="text-sm text-slate-600 max-w-2xl">
            The operations incident store answered and holds 0 rows. That is a measured zero, not a
            failed read — nothing is being withheld from this board.
          </p>
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-slate-700">What would put rows here:</p>
            <ul className="space-y-1 text-xs text-slate-600">
              <li className="flex items-start gap-2">
                <Icon name="plus" className="w-3 h-3 mt-0.5 text-slate-400 flex-shrink-0" />
                <span>An operator filing one with <span className="font-medium">Create Incident</span> — that writes straight to the operations store.</span>
              </li>
              <li className="flex items-start gap-2">
                <Icon name="bell-alert" className="w-3 h-3 mt-0.5 text-slate-400 flex-shrink-0" />
                <span>An alert rule set to open an incident automatically. No alert-to-incident automation is wired on this account, so nothing opens one on its own.</span>
              </li>
              <li className="flex items-start gap-2">
                <Icon name="arrow-path" className="w-3 h-3 mt-0.5 text-slate-400 flex-shrink-0" />
                <span>An imported history from an incident-management system. No PagerDuty or ServiceNow incident connector is configured.</span>
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}

function IncidentCard({ incident, onClick }: { incident: Incident; onClick: () => void }) {
  const sev = SEVERITY_CONFIG[incident.severity] ?? DEFAULT_SEVERITY_CONFIG;
  const duration = formatDuration(incident.createdAt, incident.resolvedAt);

  return (
    <button
      onClick={onClick}
      className={`w-full text-left p-3 rounded-xl border bg-white/80 backdrop-blur-sm shadow-sm hover:shadow-md transition-shadow ${sev.border}`}
    >
      <div className="flex items-start justify-between gap-2 mb-2">
        <span className="text-[10px] font-mono text-slate-500">{incident.id}</span>
        <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${sev.bg} ${sev.text}`}>
          {incident.severity}
        </span>
      </div>
      {/* D4. The `[DEMO] ` prefix moves out of the title string and becomes a Demo pill.
          Six characters at the head of a two-line clamp are easy to miss and easier still
          to lose to truncation; a pill is not. The STORED title keeps its prefix — the
          teardown script matches on it — only the display drops it, and only for a row
          this classifies as seeded (see displayIncidentTitle). */}
      <div className="flex items-start gap-1.5 mb-2">
        {isSeededIncident(incident) && (
          <span className="flex-shrink-0 mt-[1px]">
            <MockDataBadge integration="Seeded demo incident — written by scripts/demo/seed_ai_ops_demo.py, not an event on this estate" />
          </span>
        )}
        <div className="text-xs font-medium text-slate-800 line-clamp-2">{displayIncidentTitle(incident)}</div>
      </div>
      <div className="flex items-center gap-2 text-[10px] text-slate-500">
        <Icon name="clock" className="w-3 h-3" />
        <span>{duration}</span>
      </div>
      {/*
        The store returns '' for an incident with no owner (adaptOpsIncident does that
        deliberately rather than inventing a name). An empty string rendered as an empty
        line looked like a layout bug; it is a real absence and says so.
      */}
      <div className="flex items-center gap-2 text-[10px] text-slate-500 mt-1">
        <Icon name="user" className="w-3 h-3" />
        {incident.owner ? (
          <span className="truncate">{incident.owner}</span>
        ) : (
          <span className="truncate italic text-slate-400">{NO_OWNER_LABEL}</span>
        )}
      </div>
      {incident.affectedAgents.length > 0 && (
        <div className="flex items-center gap-1 mt-2 flex-wrap">
          {incident.affectedAgents.slice(0, 2).map(agent => (
            <span key={agent} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 truncate max-w-[100px]">
              {agent.replace('-agent', '')}
            </span>
          ))}
          {incident.affectedAgents.length > 2 && (
            <span className="text-[9px] text-slate-400">+{incident.affectedAgents.length - 2}</span>
          )}
        </div>
      )}
    </button>
  );
}

function KanbanBoard({ incidents, onSelectIncident, loading }: { incidents: Incident[]; onSelectIncident: (i: Incident) => void; loading?: boolean }) {
  const groupedIncidents = useMemo(() => {
    const groups: Record<IncidentStatus, Incident[]> = {
      New: [],
      Triaging: [],
      Investigating: [],
      Identified: [],
      Monitoring: [],
      Resolved: [],
    };
    incidents.forEach(i => groups[i.status]?.push(i));
    return groups;
  }, [incidents]);

  return (
    <div className="grid grid-cols-6 gap-4">
      {KANBAN_COLUMNS.map(status => {
        const config = STATUS_CONFIG[status];
        const columnIncidents = groupedIncidents[status];
        return (
          <div key={status} className="flex flex-col">
            <div className={`flex items-center justify-between px-3 py-2 rounded-t-lg ${config.bg}`}>
              <span className={`text-xs font-semibold ${config.text}`}>{status}</span>
              <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${config.bg} ${config.text} font-medium`}>
                {loading ? '-' : columnIncidents.length}
              </span>
            </div>
            <div className="flex-1 bg-slate-50 rounded-b-lg p-2 space-y-2 min-h-[300px]">
              {loading ? (
                <div className="flex items-center justify-center py-8">
                  <div className="animate-pulse flex flex-col items-center gap-2">
                    <div className="w-8 h-8 rounded-full bg-slate-200" />
                    <div className="w-16 h-2 rounded bg-slate-200" />
                  </div>
                </div>
              ) : (
                <>
                  {columnIncidents.map(incident => (
                    <IncidentCard key={incident.id} incident={incident} onClick={() => onSelectIncident(incident)} />
                  ))}
                  {columnIncidents.length === 0 && (
                    <div className="text-center text-[10px] text-slate-400 py-8">No incidents</div>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface IncidentTableProps {
  incidents: Incident[];
  onSelectIncident: (i: Incident) => void;
  filters: {
    status: IncidentStatus | 'all';
    severity: Severity | 'all';
    owner: string | 'all';
    dateRange: 'today' | '7d' | '30d' | 'all';
  };
  setFilters: (f: IncidentTableProps['filters']) => void;
  sortBy: keyof Incident | 'duration';
  sortDir: 'asc' | 'desc';
  setSortBy: (key: keyof Incident | 'duration') => void;
  setSortDir: (dir: 'asc' | 'desc') => void;
  loading?: boolean;
}

function IncidentTable({ incidents, onSelectIncident, filters, setFilters, sortBy, sortDir, setSortBy, setSortDir, loading }: IncidentTableProps) {
  // Owner tag values actually present on the AI estate. Replaces the six invented names
  // this filter used to offer completely unbadged. Gated on the payload's own live flag,
  // and a FLOOR: the tag scan samples at most 100 resources.
  const ownerTags = useOwnerTags();

  // Owners that are actually on the loaded incidents. Distinct from the estate tags: these
  // are the only values that can match a row, so they are listed separately rather than
  // merged — a filter option that cannot match anything reads as a broken filter.
  const ownersOnList = useMemo(() => {
    const unique = new Set<string>();
    incidents.forEach(i => { if (i.owner) unique.add(i.owner); });
    return [...unique].sort((a, b) => a.localeCompare(b));
  }, [incidents]);

  const untaggedOnList = useMemo(() => incidents.filter(i => !i.owner).length, [incidents]);

  const filteredAndSorted = useMemo(() => {
    let result = [...incidents];

    // Apply filters
    if (filters.status !== 'all') {
      result = result.filter(i => i.status === filters.status);
    }
    if (filters.severity !== 'all') {
      result = result.filter(i => i.severity === filters.severity);
    }
    if (filters.owner === NO_OWNER) {
      // Untagged rows are selectable, not hidden, and they never leave the denominator.
      result = result.filter(i => !i.owner);
    } else if (filters.owner !== 'all') {
      result = result.filter(i => i.owner === filters.owner);
    }
    if (filters.dateRange !== 'all') {
      const now = new Date();
      const cutoff = new Date();
      if (filters.dateRange === 'today') cutoff.setHours(0, 0, 0, 0);
      else if (filters.dateRange === '7d') cutoff.setDate(now.getDate() - 7);
      else if (filters.dateRange === '30d') cutoff.setDate(now.getDate() - 30);
      result = result.filter(i => new Date(i.createdAt) >= cutoff);
    }

    // Apply sorting
    result.sort((a, b) => {
      let aVal: string | number, bVal: string | number;
      if (sortBy === 'duration') {
        aVal = new Date(a.resolvedAt || new Date()).getTime() - new Date(a.createdAt).getTime();
        bVal = new Date(b.resolvedAt || new Date()).getTime() - new Date(b.createdAt).getTime();
      } else if (sortBy === 'severity') {
        const order = { Critical: 0, High: 1, Medium: 2, Low: 3 };
        aVal = order[a.severity];
        bVal = order[b.severity];
      } else {
        aVal = a[sortBy] as string;
        bVal = b[sortBy] as string;
      }
      if (aVal < bVal) return sortDir === 'asc' ? -1 : 1;
      if (aVal > bVal) return sortDir === 'asc' ? 1 : -1;
      return 0;
    });

    return result;
  }, [incidents, filters, sortBy, sortDir]);

  const handleSort = (key: keyof Incident | 'duration') => {
    if (sortBy === key) {
      setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(key);
      setSortDir('asc');
    }
  };

  const renderSortIcon = (column: keyof Incident | 'duration') => (
    sortBy === column ? (
      <Icon name={sortDir === 'asc' ? 'chevron-up' : 'chevron-down'} className="w-3 h-3" />
    ) : null
  );

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm">
      {/* Filters. flex-wrap because the Owner control now carries its own provenance badges. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 p-4 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Status:</span>
          <select
            value={filters.status}
            onChange={e => setFilters({ ...filters, status: e.target.value as IncidentStatus | 'all' })}
            className="text-xs border border-slate-200 rounded px-2 py-1"
          >
            <option value="all">All</option>
            {KANBAN_COLUMNS.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Severity:</span>
          <select
            value={filters.severity}
            onChange={e => setFilters({ ...filters, severity: e.target.value as Severity | 'all' })}
            className="text-xs border border-slate-200 rounded px-2 py-1"
          >
            <option value="all">All</option>
            <option value="Critical">Critical</option>
            <option value="High">High</option>
            <option value="Medium">Medium</option>
            <option value="Low">Low</option>
          </select>
        </div>
        {/*
          Owner filter. Every option below comes from a real source and carries its own
          provenance; none is a person this file made up. Two groups, deliberately kept
          apart: the first can match a row, the second tells you who owns things in the AI
          estate. Never infer an owner from a resource or incident name — an incident with
          no owner is offered as "no owner tag" and stays in the count.
        */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Owner:</span>
          <select
            value={filters.owner}
            onChange={e => setFilters({ ...filters, owner: e.target.value })}
            className="text-xs border border-slate-200 rounded px-2 py-1 max-w-[200px]"
          >
            <option value="all">All</option>
            {untaggedOnList > 0 && (
              <option value={NO_OWNER}>{NO_OWNER_LABEL} ({untaggedOnList})</option>
            )}
            {ownersOnList.length > 0 && (
              <optgroup label="On these incidents">
                {ownersOnList.map(o => <option key={o} value={o}>{o}</option>)}
              </optgroup>
            )}
            {ownerTags.owners.length > 0 && (
              <optgroup label={`Owner tags in the AI estate (${ownerTags.owners.length})`}>
                {ownerTags.owners.map(o => <option key={`tag:${o}`} value={o}>{o}</option>)}
              </optgroup>
            )}
          </select>
          {ownerTags.loading ? (
            <PendingDataBadge api="GET /governance/resource-tags" />
          ) : (
            <LiveDataBadge
              live={ownerTags.live}
              source={ownerTags.source}
              detail={
                ownerTags.live
                  ? `${ownerTags.owners.length} distinct owner tag values across ${ownerTags.sampled} of ${ownerTags.totalAiResources} AI-estate resources sampled (${ownerTags.withOwner} carry an owner tag)`
                  : `Not live: ${ownerTags.note || ownerTags.source}. No owner directory is substituted.`
              }
            />
          )}
          <FloorCountBadge
            truncated={ownerTags.truncated}
            scanned={ownerTags.sampled}
            noun="AI-estate resources sampled for tags"
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Date:</span>
          <select
            value={filters.dateRange}
            onChange={e => setFilters({ ...filters, dateRange: e.target.value as 'today' | '7d' | '30d' | 'all' })}
            className="text-xs border border-slate-200 rounded px-2 py-1"
          >
            <option value="all">All Time</option>
            <option value="today">Today</option>
            <option value="7d">Last 7 Days</option>
            <option value="30d">Last 30 Days</option>
          </select>
        </div>
        <div className="flex-1" />
        <span className="text-xs text-slate-500">{filteredAndSorted.length} incidents</span>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead className="bg-slate-50">
            <tr>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase cursor-pointer hover:bg-slate-100" onClick={() => handleSort('id')}>
                <div className="flex items-center gap-1">ID {renderSortIcon('id')}</div>
              </th>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase cursor-pointer hover:bg-slate-100" onClick={() => handleSort('title')}>
                <div className="flex items-center gap-1">Title {renderSortIcon('title')}</div>
              </th>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase cursor-pointer hover:bg-slate-100" onClick={() => handleSort('severity')}>
                <div className="flex items-center gap-1">Severity {renderSortIcon('severity')}</div>
              </th>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase cursor-pointer hover:bg-slate-100" onClick={() => handleSort('status')}>
                <div className="flex items-center gap-1">Status {renderSortIcon('status')}</div>
              </th>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase cursor-pointer hover:bg-slate-100" onClick={() => handleSort('owner')}>
                <div className="flex items-center gap-1">Owner {renderSortIcon('owner')}</div>
              </th>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase cursor-pointer hover:bg-slate-100" onClick={() => handleSort('duration')}>
                <div className="flex items-center gap-1">Duration {renderSortIcon('duration')}</div>
              </th>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase">Affected Agents</th>
              <th className="text-left px-4 py-2 text-[10px] font-semibold text-slate-600 uppercase">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              // Loading skeleton rows
              Array.from({ length: 5 }).map((_, i) => (
                <tr key={`skeleton-${i}`} className="border-t border-slate-100">
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-20 bg-slate-200 rounded" /></td>
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-48 bg-slate-200 rounded" /></td>
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-16 bg-slate-200 rounded" /></td>
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-20 bg-slate-200 rounded" /></td>
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-24 bg-slate-200 rounded" /></td>
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-12 bg-slate-200 rounded" /></td>
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-28 bg-slate-200 rounded" /></td>
                  <td className="px-4 py-3"><div className="animate-pulse h-4 w-12 bg-slate-200 rounded" /></td>
                </tr>
              ))
            ) : (
              filteredAndSorted.map(incident => {
                const sev = SEVERITY_CONFIG[incident.severity] ?? DEFAULT_SEVERITY_CONFIG;
                const stat = STATUS_CONFIG[incident.status] ?? DEFAULT_STATUS_CONFIG;
                return (
                  <tr key={incident.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="px-4 py-3 text-xs font-mono text-slate-600">{incident.id}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        {isSeededIncident(incident) && (
                          <span className="flex-shrink-0">
                            <MockDataBadge integration="Seeded demo incident — written by scripts/demo/seed_ai_ops_demo.py, not an event on this estate" />
                          </span>
                        )}
                        <button
                          onClick={() => onSelectIncident(incident)}
                          className="text-xs text-slate-800 hover:text-blue-600 text-left font-medium line-clamp-1"
                        >
                          {displayIncidentTitle(incident)}
                        </button>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`text-[10px] px-2 py-0.5 rounded font-medium ${sev.bg} ${sev.text}`}>
                        {incident.severity}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`text-[10px] px-2 py-0.5 rounded font-medium ${stat.bg} ${stat.text}`}>
                        {incident.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {incident.owner || <span className="italic text-slate-400">{NO_OWNER_LABEL}</span>}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">{formatDuration(incident.createdAt, incident.resolvedAt)}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1">
                        {incident.affectedAgents.slice(0, 2).map(a => (
                          <span key={a} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                            {a.replace('-agent', '')}
                          </span>
                        ))}
                        {incident.affectedAgents.length > 2 && (
                          <span className="text-[9px] text-slate-400">+{incident.affectedAgents.length - 2}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <button
                        onClick={() => onSelectIncident(incident)}
                        className="text-[10px] px-2 py-1 rounded bg-blue-50 text-blue-600 hover:bg-blue-100 font-medium"
                      >
                        View
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
            {/*
              Filters that exclude every row are their own state, distinct from an empty
              store — the store-level empty state is rendered instead of this whole table.
            */}
            {!loading && incidents.length > 0 && filteredAndSorted.length === 0 && (
              <tr className="border-t border-slate-100">
                <td colSpan={8} className="px-4 py-8 text-center text-xs text-slate-500">
                  None of the {incidents.length} incident{incidents.length === 1 ? '' : 's'} in the store
                  match these filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface CreateIncidentModalProps {
  onClose: () => void;
  onCreate: (incident: Partial<Incident>) => void;
}

/**
 * Create Incident.
 *
 * Mounted only while open (the caller guards it), which is load-bearing: the two pick-lists
 * below each cost a real API call, and firing them on every page load to fill a closed
 * dialog would be gratuitous.
 *
 * `open` is gone from the props for the same reason — the component used to return null
 * after its hooks, so the hooks ran regardless.
 *
 * The "Link to Alert" field is gone too. The operations store has no alert-linkage column:
 * `linked_alert_id` is dropped on the way out and never comes back, so the input silently
 * discarded whatever was typed into it, and its placeholder ("e.g., ALT-4521") was itself
 * an invented alert id. A field that cannot persist is worse than no field.
 */
function CreateIncidentModal({ onClose, onCreate }: CreateIncidentModalProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [severity, setSeverity] = useState<Severity>('Medium');
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  // Unassigned by default. The default used to be OWNERS[0] — 'John Smith' — so every
  // incident anyone filed was attributed to a person who does not exist. An owner is
  // either chosen from a real tag value or left absent.
  const [owner, setOwner] = useState('');
  /**
   * The EU AI Act Article 73 determination, if the operator makes one.
   *
   * Empty string means "not assessed", and that is the DEFAULT and stays the default. The
   * tempting default is `general` — it is the Regulation's own residual limb — and it would
   * be wrong here: pre-selecting it would make every incident anyone files carry a 15-day
   * statutory reporting obligation that nobody actually determined, which is precisely the
   * failure the retired safety surface had to flag on its own audit-derived rows.
   *
   * `not-serious` is offered as an explicit option because "assessed and found not to be a
   * serious incident" is a real determination and is NOT the same state as "nobody looked".
   */
  const [art73Limb, setArt73Limb] = useState<Article73Limb | ''>('');

  // The 29 real AgentCore runtime names, and the real owner tag values on the AI estate.
  const agents = useAgentRuntimeNames();
  const ownerTags = useOwnerTags();
  const [agentFilter, setAgentFilter] = useState('');

  const visibleAgents = useMemo(() => {
    const q = agentFilter.trim().toLowerCase();
    if (!q) return agents.names;
    return agents.names.filter(n => n.toLowerCase().includes(q));
  }, [agents.names, agentFilter]);

  const handleSubmit = () => {
    onCreate({
      title,
      description,
      severity,
      affectedAgents: selectedAgents,
      owner,
      // Only when a determination was actually made. No tag at all is the record of "not
      // assessed", which is what `article73Clock` reads as `not-assessed` — so an
      // unanswered picker writes nothing rather than writing a default limb.
      tags: art73Limb ? [article73Tag(art73Limb)] : undefined,
    });
    // Reset form
    setTitle('');
    setDescription('');
    setSeverity('Medium');
    setSelectedAgents([]);
    setOwner('');
    setArt73Limb('');
    setAgentFilter('');
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm" onClick={onClose} />
      <div className="absolute top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2 w-full max-w-xl bg-white rounded-xl shadow-xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
          <h2 className="text-lg font-semibold text-slate-900">Create Incident</h2>
          <button onClick={onClose} className="p-1 hover:bg-slate-100 rounded">
            <Icon name="x-mark" className="w-5 h-5 text-slate-400" />
          </button>
        </div>
        <div className="p-6 space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Title</label>
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="Brief description of the incident"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Description</label>
            <textarea
              value={description}
              onChange={e => setDescription(e.target.value)}
              rows={3}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="Detailed description of the issue and impact"
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Severity</label>
              <select
                value={severity}
                onChange={e => setSeverity(e.target.value as Severity)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="Critical">Critical</option>
                <option value="High">High</option>
                <option value="Medium">Medium</option>
                <option value="Low">Low</option>
              </select>
            </div>
            <div>
              <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 mb-1">
                Owner
                {ownerTags.loading ? (
                  <PendingDataBadge api="GET /governance/resource-tags" />
                ) : (
                  <LiveDataBadge
                    live={ownerTags.live}
                    source={ownerTags.source}
                    detail={
                      ownerTags.live
                        ? `Owner tag values read from ${ownerTags.sampled} of ${ownerTags.totalAiResources} AI-estate resources`
                        : `Not live: ${ownerTags.note || ownerTags.source}. No owner directory is substituted, so the only option is Unassigned.`
                    }
                  />
                )}
                <FloorCountBadge
                  truncated={ownerTags.truncated}
                  scanned={ownerTags.sampled}
                  noun="AI-estate resources sampled for tags"
                />
              </label>
              <select
                value={owner}
                onChange={e => setOwner(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="">Unassigned — {NO_OWNER_LABEL}</option>
                {ownerTags.owners.map(o => <option key={o} value={o}>{o}</option>)}
              </select>
              {!ownerTags.loading && ownerTags.live && ownerTags.owners.length === 0 && (
                <p className="mt-1 text-[10px] text-slate-500">
                  The tag scan found no owner tag on any AI-estate resource, so there is nobody to
                  offer. Tag resources with <span className="font-mono">Owner</span> (or{' '}
                  <span className="font-mono">Team</span>, <span className="font-mono">Contact</span>,{' '}
                  <span className="font-mono">agentcore:created-by</span>) and they will appear here.
                </p>
              )}
            </div>
          </div>
          {/*
            EU AI Act Article 73 determination.

            This is the one field on this form that creates a REGULATORY record, so it is
            separated from the operational fields above it. It is also the only reason the
            Article 73 clocks on this page can ever run: the store has no Art. 73 column,
            but it does persist `tags`, so the determination is written as
            `eu-ai-act-73:<limb>` and read back structurally — the same way
            incidentProvenance tells a seeded row from a measured one.

            Deliberately NOT derived from the Severity field three lines up. Art. 3(49) is a
            test about an incident's consequences and severity is an operational judgement;
            a sev1 outage of an internal batch agent is not a serious incident, and a sev4
            fairness finding in a credit-scoring system may be one under point (c).
          */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3" data-testid="create-incident-art73">
            <label
              htmlFor="art73-limb"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              EU AI Act Article 73 determination
            </label>
            <select
              id="art73-limb"
              value={art73Limb}
              onChange={e => setArt73Limb(e.target.value as Article73Limb | '')}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">Not assessed — no reporting clock</option>
              {ART_73_TAG_LIMBS.map(limb => {
                const d = ART_73_DEADLINES.find(x => x.limb === limb);
                return (
                  <option key={limb} value={limb}>
                    {ART_73_LIMB_LABELS[limb]}
                    {d && d.days !== null ? ` — ${d.label} (${d.paragraph})` : ' — no period runs'}
                  </option>
                );
              })}
            </select>
            <p className="mt-1.5 text-[10px] text-slate-500">
              Leave this unassessed unless the Art. 3(49) determination has actually been made.
              Recording a limb starts a statutory reporting period in this product;{' '}
              <span className="font-medium text-slate-600">
                a period still needs an awareness time to count from
              </span>
              , and this form does not capture one, so a determination made here shows as
              classified-without-a-clock until an onset is recorded against the incident.
            </p>
          </div>
          <div>
            <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 mb-1">
              Affected Agents
              {agents.loading ? (
                <PendingDataBadge api="GET /govern/agentcore/agent-metrics" />
              ) : (
                <LiveDataBadge
                  live={agents.live}
                  source={agents.source}
                  detail={
                    agents.live
                      ? `${agents.names.length} distinct AgentCore runtimes, de-duplicated from ${agents.seriesReturned} CloudWatch series`
                      : `Not live: ${agents.note || agents.source}. No agent names are substituted.`
                  }
                />
              )}
              {!agents.loading && agents.live && (
                <span className="text-[10px] text-slate-500">{agents.names.length} runtimes</span>
              )}
            </label>
            {agents.live && agents.names.length > 8 && (
              <input
                type="text"
                value={agentFilter}
                onChange={e => setAgentFilter(e.target.value)}
                className="w-full mb-2 px-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder={`Filter ${agents.names.length} runtime names...`}
              />
            )}
            <div className="flex flex-wrap gap-2 p-2 border border-slate-200 rounded-lg min-h-[60px] max-h-[160px] overflow-y-auto">
              {agents.loading && (
                <span className="text-[10px] text-slate-400">Reading the AgentCore runtime list...</span>
              )}
              {!agents.loading && !agents.live && (
                <span className="text-[10px] text-slate-500">
                  The AgentCore runtime metrics collector is not live, so there is no runtime list to
                  choose from. This used to offer ten invented agent names; an incident tagged with an
                  agent that does not exist is worse than an untagged one.
                </span>
              )}
              {!agents.loading && agents.live && agents.names.length === 0 && (
                <span className="text-[10px] text-slate-500">
                  The collector answered and reported no AgentCore runtimes. Nothing to tag.
                </span>
              )}
              {!agents.loading && agents.live && agents.names.length > 0 && visibleAgents.length === 0 && (
                <span className="text-[10px] text-slate-500">No runtime name matches "{agentFilter}".</span>
              )}
              {visibleAgents.map(agent => (
                <button
                  key={agent}
                  onClick={() => {
                    if (selectedAgents.includes(agent)) {
                      setSelectedAgents(selectedAgents.filter(a => a !== agent));
                    } else {
                      setSelectedAgents([...selectedAgents, agent]);
                    }
                  }}
                  className={`text-[10px] px-2 py-1 rounded transition-colors font-mono ${
                    selectedAgents.includes(agent)
                      ? 'bg-blue-100 text-blue-700 border border-blue-300'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                  title={agent}
                >
                  {agent}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 rounded-lg"
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={!title || !description}
            className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Create Incident
          </button>
        </div>
      </div>
    </div>
  );
}


interface IncidentActionProps {
  incident: Incident;
  onAction: (action: string, incidentId: string, data?: Record<string, string>) => void;
}

/**
 * Assign an owner from the AI estate's real owner tag values.
 *
 * Owner IS a column on the operations store, so this PATCHes it — unlike the old "Assign"
 * button, which emitted an action nothing handled. The options are the same owner tag
 * values the table filter offers; nothing is inferred from a resource or incident name, and
 * "unassigned" is an explicit choice rather than a name stood in for a blank.
 *
 * Its own component so `useOwnerTags` only fires while a drawer is open.
 */
function AssignOwnerControl({ incident, onAction }: IncidentActionProps) {
  const ownerTags = useOwnerTags();
  const [pendingOwner, setPendingOwner] = useState(incident.owner);

  const changed = pendingOwner !== incident.owner;

  return (
    <div>
      <div className="flex items-center gap-2 mb-2">
        <h3 className="text-sm font-semibold text-slate-900">Owner</h3>
        {ownerTags.loading ? (
          <PendingDataBadge api="GET /governance/resource-tags" />
        ) : (
          <LiveDataBadge
            live={ownerTags.live}
            source={ownerTags.source}
            detail={
              ownerTags.live
                ? `${ownerTags.owners.length} distinct owner tag values across ${ownerTags.sampled} of ${ownerTags.totalAiResources} AI-estate resources sampled`
                : `Not live: ${ownerTags.note || ownerTags.source}. No owner directory is substituted.`
            }
          />
        )}
        <FloorCountBadge
          truncated={ownerTags.truncated}
          scanned={ownerTags.sampled}
          noun="AI-estate resources sampled for tags"
        />
      </div>
      <div className="flex items-center gap-2">
        <select
          value={pendingOwner}
          onChange={e => setPendingOwner(e.target.value)}
          className="flex-1 text-xs border border-slate-200 rounded px-3 py-2"
        >
          <option value="">Unassigned — {NO_OWNER_LABEL}</option>
          {/*
            The incident's current owner may have been set before it was tagged anywhere, or
            by a source outside this estate scan. It is listed as-is rather than dropped, so
            opening the drawer cannot silently propose clearing it.
          */}
          {incident.owner && !ownerTags.owners.includes(incident.owner) && (
            <option value={incident.owner}>{incident.owner} (current)</option>
          )}
          {ownerTags.owners.map(o => <option key={o} value={o}>{o}</option>)}
        </select>
        <button
          onClick={() => onAction('assign', incident.id, { owner: pendingOwner })}
          disabled={!changed}
          className="text-xs px-3 py-2 rounded bg-blue-100 text-blue-700 hover:bg-blue-200 font-medium disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Icon name="user" className="w-3 h-3 inline mr-1" />
          {pendingOwner ? 'Assign' : 'Unassign'}
        </button>
      </div>
      {!ownerTags.loading && ownerTags.live && ownerTags.owners.length === 0 && (
        <p className="mt-1 text-[10px] text-slate-500">
          The tag scan found no owner tag on any AI-estate resource, so there is nobody to offer.
          Tag resources with <span className="font-mono">Owner</span> (or{' '}
          <span className="font-mono">Team</span>, <span className="font-mono">Contact</span>,{' '}
          <span className="font-mono">agentcore:created-by</span>) and they will appear here.
        </p>
      )}
    </div>
  );
}

/**
 * Record a runbook against the incident, chosen from the REAL SSM document catalog.
 *
 * Two separate honesty statements here, and they must not be collapsed into one badge:
 *
 *  1. THE CATALOG IS LIVE. These are actual Systems Manager documents (250 on this
 *     account: Command and Automation), read through `useRunbooks` from useOpsLiveData →
 *     GET /operations/ssm/runbooks, gated on that payload's own `live` flag. It replaces
 *     nine ids this file invented ('RB-TRADING-001' …) that existed in no catalog, so an
 *     incident could record a remediation that could not be performed.
 *
 *  2. NOTHING IS EXECUTED. There is no execution route behind this: SendCommand and
 *     StartAutomationExecution are never called. The button appends a timeline event
 *     naming the document, which is why it says "Record", not "Run".
 *
 * `runbooksExecuted` is deliberately not rendered: it is not a store column, so the chips
 * it used to draw vanished on the next 30s poll. The timeline above is the durable record.
 */
function RunbookRecorder({ incident, onAction }: IncidentActionProps) {
  const runbooks = useRunbooks();
  const [selected, setSelected] = useState('');
  const [filter, setFilter] = useState('');

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const matches = (doc: SsmRunbookDoc) => !q || doc.name.toLowerCase().includes(q);
    const command: SsmRunbookDoc[] = [];
    const automation: SsmRunbookDoc[] = [];
    const other: SsmRunbookDoc[] = [];
    runbooks.runbooks.filter(matches).forEach(doc => {
      const type = (doc.document_type || '').toLowerCase();
      if (type === 'command') command.push(doc);
      else if (type === 'automation') automation.push(doc);
      else other.push(doc);
    });
    const byName = (a: SsmRunbookDoc, b: SsmRunbookDoc) => a.name.localeCompare(b.name);
    return {
      command: command.sort(byName),
      automation: automation.sort(byName),
      other: other.sort(byName),
      total: command.length + automation.length + other.length,
    };
  }, [runbooks.runbooks, filter]);

  return (
    <div>
      <div className="flex items-center gap-2 mb-2">
        <h3 className="text-sm font-semibold text-slate-900">Record a runbook</h3>
        {runbooks.loading ? (
          <PendingDataBadge api="GET /operations/ssm/runbooks" />
        ) : (
          <LiveDataBadge
            live={runbooks.live}
            source={runbooks.source}
            detail={
              runbooks.live
                ? `${runbooks.total} Systems Manager documents (${runbooks.commandCount} Command, ${runbooks.automationCount} Automation)`
                : `Not live: ${runbooks.note || runbooks.source}. No runbook ids are substituted.`
            }
          />
        )}
        <MockDataBadge integration="Runbook execution — recording a runbook appends a timeline event; SSM SendCommand / StartAutomationExecution are never called from here" />
      </div>

      {runbooks.loading && (
        <p className="text-[10px] text-slate-400">Reading the Systems Manager document catalog...</p>
      )}

      {!runbooks.loading && !runbooks.live && (
        <p className="text-xs text-slate-500">
          The Systems Manager document catalog is not readable, so there is no runbook to name.
          {runbooks.note ? ` ${runbooks.note}` : ''} Nothing is substituted — a runbook id this
          screen invented would record a remediation that does not exist.
        </p>
      )}

      {!runbooks.loading && runbooks.live && runbooks.total === 0 && (
        <p className="text-xs text-slate-500">
          Systems Manager answered and holds no Command or Automation documents in this region, so
          there is no runbook to record. Publishing an SSM document, or enabling an AWS-owned
          automation, will populate this list.
        </p>
      )}

      {!runbooks.loading && runbooks.live && runbooks.total > 0 && (
        <>
          {runbooks.total > 10 && (
            <input
              type="text"
              value={filter}
              onChange={e => setFilter(e.target.value)}
              className="w-full mb-2 px-3 py-1.5 text-xs border border-slate-200 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder={`Filter ${runbooks.total} SSM documents...`}
            />
          )}
          <div className="flex items-center gap-2">
            <select
              value={selected}
              onChange={e => setSelected(e.target.value)}
              className="flex-1 text-xs border border-slate-200 rounded px-3 py-2 font-mono"
            >
              <option value="">Select a Systems Manager document...</option>
              {grouped.command.length > 0 && (
                <optgroup label={`Command (${grouped.command.length})`}>
                  {grouped.command.map(doc => <option key={doc.name} value={doc.name}>{doc.name}</option>)}
                </optgroup>
              )}
              {grouped.automation.length > 0 && (
                <optgroup label={`Automation (${grouped.automation.length})`}>
                  {grouped.automation.map(doc => <option key={doc.name} value={doc.name}>{doc.name}</option>)}
                </optgroup>
              )}
              {grouped.other.length > 0 && (
                <optgroup label={`Other (${grouped.other.length})`}>
                  {grouped.other.map(doc => <option key={doc.name} value={doc.name}>{doc.name}</option>)}
                </optgroup>
              )}
            </select>
            <button
              onClick={() => {
                if (selected) {
                  onAction('run_runbook', incident.id, { runbookId: selected });
                  setSelected('');
                  setFilter('');
                }
              }}
              disabled={!selected}
              className="text-xs px-3 py-2 rounded bg-violet-100 text-violet-700 hover:bg-violet-200 font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Icon name="document-text" className="w-3 h-3 inline mr-1" />
              Record
            </button>
          </div>
          {grouped.total === 0 && (
            <p className="mt-1 text-[10px] text-slate-500">
              None of the {runbooks.total} documents match "{filter}".
            </p>
          )}
        </>
      )}
    </div>
  );
}

interface IncidentDetailDrawerProps {
  incident: Incident | null;
  onClose: () => void;
  onAction: (action: string, incidentId: string, data?: Record<string, string>) => void;
}

function IncidentDetailDrawer({ incident, onClose, onAction }: IncidentDetailDrawerProps) {
  const [newComment, setNewComment] = useState('');

  // Reset the draft comment when the drawer is pointed at a different incident. Without
  // this, clicking a second incident without closing the drawer first keeps the half-typed
  // text and the Add button then posts it to the NEW incident's timeline.
  const incidentId = incident?.id ?? null;
  useEffect(() => { setNewComment(''); }, [incidentId]);

  if (!incident) return null;

  const sev = SEVERITY_CONFIG[incident.severity] ?? DEFAULT_SEVERITY_CONFIG;
  const stat = STATUS_CONFIG[incident.status] ?? DEFAULT_STATUS_CONFIG;

  const TIMELINE_ICONS: Record<IncidentTimelineEntry['type'], { icon: IconName; color: string }> = {
    status_change: { icon: 'arrow-path', color: 'text-blue-500' },
    comment: { icon: 'chat-bubble', color: 'text-slate-500' },
    action: { icon: 'bolt', color: 'text-amber-500' },
    alert: { icon: 'bell-alert', color: 'text-red-500' },
    communication: { icon: 'megaphone', color: 'text-purple-500' },
  };

  const CHANNEL_ICONS: Record<string, IconName> = {
    slack: 'chat-bubble',
    pagerduty: 'bell-alert',
    email: 'envelope',
  };

  return (
    <Drawer
      open={!!incident}
      onClose={onClose}
      title={incident.id}
      subtitle={displayIncidentTitle(incident)}
      width="xl"
    >
      <div className="space-y-6">
        {/* The drawer is the one place an operator reads the whole incident, so the
            disclosure is a full sentence here rather than a pill. It replaces the `[DEMO] `
            prefix that used to be in the subtitle. */}
        {isSeededIncident(incident) && (
          <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3">
            <div className="flex items-start gap-2.5">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-amber-900">Seeded demo incident</div>
                <p className="text-[11px] text-amber-800 leading-relaxed mt-1">
                  This row was written into the operations table by
                  {' '}<code className="font-mono">scripts/demo/seed_ai_ops_demo.py</code>. It is not an
                  event that occurred on this estate. Its timeline, severity and status are part of
                  the seed, so nothing below is a measurement — including any duration or MTTR it
                  contributes to.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Header Info */}
        <div className="flex items-center gap-3">
          <span className={`text-xs px-2 py-1 rounded font-medium ${sev.bg} ${sev.text}`}>
            <Icon name={sev.icon} className="w-3 h-3 inline mr-1" />
            {incident.severity}
          </span>
          <span className={`text-xs px-2 py-1 rounded font-medium ${stat.bg} ${stat.text}`}>
            {incident.status}
          </span>
          <span className="text-xs text-slate-500">
            <Icon name="user" className="w-3 h-3 inline mr-1" />
            {incident.owner}
          </span>
          <span className="text-xs text-slate-500">
            <Icon name="clock" className="w-3 h-3 inline mr-1" />
            {formatDuration(incident.createdAt, incident.resolvedAt)}
          </span>
        </div>

        {/* Description */}
        <div>
          <h3 className="text-sm font-semibold text-slate-900 mb-2">Description</h3>
          <p className="text-sm text-slate-600">{incident.description}</p>
        </div>

        {/* Actions */}
        <div>
          <h3 className="text-sm font-semibold text-slate-900 mb-2">Actions</h3>
          <div className="flex flex-wrap gap-2">
            {incident.status !== 'Resolved' && !incident.acknowledgedAt && (
              <button
                onClick={() => onAction('acknowledge', incident.id)}
                className="text-xs px-3 py-1.5 rounded bg-emerald-100 text-emerald-700 hover:bg-emerald-200 font-medium"
              >
                <Icon name="check" className="w-3 h-3 inline mr-1" />
                Acknowledge
              </button>
            )}
            {incident.status !== 'Resolved' && (
              <>
                {/*
                  Escalate carries the current severity through, because escalation now
                  PATCHes severity on the store instead of bumping it in local state only
                  (which the 30s poll silently reverted).
                */}
                <button
                  onClick={() => onAction('escalate', incident.id, { severity: incident.severity })}
                  disabled={incident.severity === 'Critical'}
                  title={
                    incident.severity === 'Critical'
                      ? 'Already at Critical — there is no higher severity to escalate to'
                      : `Escalate to the next severity above ${incident.severity}`
                  }
                  className="text-xs px-3 py-1.5 rounded bg-orange-100 text-orange-700 hover:bg-orange-200 font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Icon name="arrow-trending-up" className="w-3 h-3 inline mr-1" />
                  Escalate
                </button>
                {/*
                  The "Assign" button used to live here and did nothing at all: it emitted
                  onAction('assign', …), which fell through handleAction's switch to
                  `console.warn('Unknown action: assign')`. Owner IS a real column on the
                  operations store, so assignment moved to the Owner block below where it
                  can offer real owner tag values and actually PATCH one.
                */}
                <button
                  onClick={() => onAction('resolve', incident.id)}
                  className="text-xs px-3 py-1.5 rounded bg-emerald-100 text-emerald-700 hover:bg-emerald-200 font-medium"
                >
                  <Icon name="check-circle" className="w-3 h-3 inline mr-1" />
                  Resolve
                </button>
              </>
            )}
            {/*
              This said "Create Postmortem" and minted `PM-2024-<random>` into the incident,
              which then rendered as a document reference resolving to nothing. There is no
              postmortem store on this account. What the button really does — the only thing
              it ever did — is append a timeline event, so it now says that, and it no longer
              hides itself afterwards on the strength of an id it invented.
            */}
            {incident.status === 'Resolved' && (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => onAction('create_postmortem', incident.id)}
                  className="text-xs px-3 py-1.5 rounded bg-purple-100 text-purple-700 hover:bg-purple-200 font-medium"
                >
                  <Icon name="document-text" className="w-3 h-3 inline mr-1" />
                  Record postmortem required
                </button>
                <MockDataBadge integration="Postmortem store — this records a timeline note on the incident; no postmortem document is created anywhere" />
              </div>
            )}
          </div>
        </div>

        {/* Owner */}
        <AssignOwnerControl key={incident.id} incident={incident} onAction={onAction} />

        {/* Record a runbook against this incident */}
        {incident.status !== 'Resolved' && <RunbookRecorder key={incident.id} incident={incident} onAction={onAction} />}

        {/* Affected Agents */}
        <div>
          <h3 className="text-sm font-semibold text-slate-900 mb-2">Affected Agents</h3>
          <div className="flex flex-wrap gap-2">
            {incident.affectedAgents.map(agent => (
              <div key={agent} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
                <Icon name="cpu-chip" className="w-4 h-4 text-slate-400" />
                <span className="text-xs text-slate-700">{agent}</span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">Impacted</span>
              </div>
            ))}
          </div>
        </div>

        {/* Related Alerts.

            The section is ALWAYS rendered, and that is the fix. It used to be
            `relatedAlerts.length > 0 && (...)`, so on every incident in this store the
            whole block vanished - making "AVA cannot record an alert linkage at all"
            visually identical to "this incident was triaged and no alert was related to
            it". The first is a missing capability; the second is a triage finding. A
            disappearing section silently asserts the second.

            `relatedAlerts` is hardcoded `[]` in `adaptOpsIncident` (api/client.ts) because
            the operations store has NO alert-linkage column: verified 2026-10-26 against
            `IncidentBase`/`Incident` in models/govern_operations.py, which carry no
            alert_id / linked_alert_id / related_alerts / correlation_id field, and against
            the persisted item shape in create_incident, which writes only
            pk/sk/id/scope attrs plus the record as a JSON `data` blob. `linked_alert_id`
            IS accepted by the client's create request and then dropped before the wire.
            So the empty array is not a measurement of zero related alerts - it is the
            absence of the field. */}
        <div>
          <h3 className="text-sm font-semibold text-slate-900 mb-2">Related Alerts</h3>
          {incident.relatedAlerts.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {incident.relatedAlerts.map(alert => (
                <span key={alert} className="text-xs px-2 py-1 rounded bg-red-50 text-red-600 font-mono">
                  {alert}
                </span>
              ))}
            </div>
          ) : (
            <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-3">
              <div className="flex items-start gap-2">
                <Icon name="link-slash" className="w-4 h-4 text-slate-400 mt-0.5 flex-shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-700">
                    Not recorded — this is not &ldquo;no related alerts&rdquo;
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">
                    The operations store has no alert-linkage field, so no incident in it
                    can carry one. Nothing creates an incident from a live signal either:
                    the only writer is the operator-triggered <span className="font-mono">POST /incidents</span>,
                    and the per-alert &ldquo;Create Incident&rdquo; action on the Alert
                    Center is deliberately inert. Treat this as an absent capability, not
                    as a triage result for this incident.
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Timeline */}
        <div>
          <h3 className="text-sm font-semibold text-slate-900 mb-2">Timeline</h3>
          <div className="space-y-3">
            {incident.timeline.map((entry) => {
              const config = TIMELINE_ICONS[entry.type];
              return (
                <div key={entry.id} className="flex gap-3">
                  <div className={`w-6 h-6 rounded-full bg-white border-2 border-slate-200 flex items-center justify-center flex-shrink-0 ${config.color}`}>
                    <Icon name={config.icon} className="w-3 h-3" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs text-slate-800">{entry.description}</div>
                    <div className="flex items-center gap-2 mt-0.5">
                      <span className="text-[10px] text-slate-500">{entry.actor}</span>
                      <span className="text-[10px] text-slate-400">{formatTimestamp(entry.timestamp)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Add Comment */}
        {incident.status !== 'Resolved' && (
          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">Add Comment</h3>
            <div className="flex gap-2">
              <input
                type="text"
                value={newComment}
                onChange={e => setNewComment(e.target.value)}
                className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="Add a comment..."
              />
              <button
                onClick={() => {
                  if (newComment) {
                    onAction('add_comment', incident.id, { comment: newComment });
                    setNewComment('');
                  }
                }}
                disabled={!newComment}
                className="px-3 py-2 text-xs bg-slate-100 text-slate-700 rounded-lg hover:bg-slate-200 disabled:opacity-50"
              >
                Add
              </button>
            </div>
          </div>
        )}

        {/* Communication Log */}
        {incident.communicationLog.length > 0 && (
          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">Communication Log</h3>
            <div className="space-y-2">
              {incident.communicationLog.map((log, idx) => (
                <div key={idx} className="flex items-start gap-2 p-2 rounded-lg bg-slate-50">
                  <Icon name={CHANNEL_ICONS[log.channel]} className="w-4 h-4 text-slate-400 mt-0.5" />
                  <div className="flex-1">
                    <div className="text-xs text-slate-700">{log.message}</div>
                    <div className="text-[10px] text-slate-400 mt-0.5">
                      {log.channel} - {formatTimestamp(log.timestamp)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Resolution Notes */}
        {incident.resolutionNotes && (
          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">Resolution Notes</h3>
            <p className="text-sm text-slate-600 p-3 rounded-lg bg-emerald-50 border border-emerald-200">
              {incident.resolutionNotes}
            </p>
          </div>
        )}

        {/*
          Removed: the "Postmortem: PM-2024-nnn" panel.

          The id it printed was minted client-side by useIncidentMutations.createPostmortem
          from Math.random(), in the shape of a document reference an auditor would go
          looking for. It was badged, but a badge next to a fabricated identifier still
          leaves the identifier on the page — and `postmortemId` is not a column the
          operations store carries, so nothing can ever legitimately populate this. The
          record of a postmortem being required is now just the timeline event, which is
          real and persisted.
        */}
      </div>
    </Drawer>
  );
}

// ============================================================================
// EU AI Act Article 73 — serious-incident reporting
// ============================================================================

/**
 * The Article 73 obligation, and the coverage of it over the incidents actually in the store.
 *
 * MIGRATED HERE from `safety/IncidentManagement.tsx`, which has been retired. That surface
 * carried the obligation over a fixture list in which the determination, the limb and the
 * deadline were all authored values, so every clock on it was drawn from data written to
 * make a clock appear. The obligation is real; the clocks were not.
 *
 * WHAT THIS PANEL WILL AND WILL NOT DRAW
 * --------------------------------------
 * The three statutory periods are FACTS about the Regulation and are always shown — they do
 * not depend on our data, and a reader needs them to interpret everything else.
 *
 * A COUNTDOWN is different. It is a claim about a specific incident, and a countdown is
 * exactly the shape that reads as authoritative, so it is drawn only where both inputs were
 * actually recorded: a determination of which limb applies, and an awareness time the store
 * says somebody supplied. On the reference account neither exists on any row, so this panel
 * draws ZERO countdowns and says why. That is the honest reading of the data, not a
 * degraded rendering of it — and it is also why the obligation is not merely decorative
 * here: the Create Incident form can record a determination, and the store persists it.
 *
 * Three buckets, never two: `assessed + unassessed === total`, with `total` the number of
 * rows examined so a partial page reads as a floor.
 */
function Article73Panel({
  incidents,
  isLive,
  source,
  loading,
  onRecordReported,
  recording,
}: {
  incidents: Incident[];
  isLive: boolean;
  source: string;
  loading: boolean;
  /**
   * Record that the Art. 73 report was filed, which is what STOPS the countdown.
   *
   * `reportedOn` is the operator-supplied filing date, or null when they did not supply
   * one. Null must stay null all the way down: defaulting it to "now" is the defect that
   * made MTTD permanently unmeasurable for the six pre-existing incidents, and here it
   * would additionally fabricate the date of a regulatory filing.
   */
  onRecordReported: (incident: Incident, reportedOn: string | null) => Promise<void>;
  recording: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  /** Which row has its date prompt open, and what the operator has typed so far. */
  const [reportingFor, setReportingFor] = useState<string | null>(null);
  const [reportedOn, setReportedOn] = useState('');

  const coverage = useMemo(() => article73Coverage(incidents), [incidents]);

  // Same gate as KPIRow's `countsMeasured`, for the same reason and with the same words.
  // A live store holding zero determinations is a MEASURED zero and renders 0; a store we
  // could not reach has no count at all and renders an em dash. Those are opposite
  // readings and only the first is honestly 0.
  const countsMeasured = !loading && isLive;

  // Rows that DO carry a determination, so the table below is over something real rather
  // than over every row with "pending" in each cell.
  const clockRows = useMemo(
    () =>
      incidents
        .map(incident => ({ incident, clock: article73Clock(incident) }))
        .filter(row => row.clock.limb !== null),
    [incidents],
  );

  const listProvenance = incidentProvenance(incidents, isLive, source);

  return (
    <div
      className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden"
      data-testid="article73-panel"
    >
      <div className="flex items-center gap-2 px-5 py-3 border-b border-slate-100">
        <Icon name="clipboard-document-check" className="w-4 h-4 text-slate-400" />
        <h3 className="text-sm font-semibold text-slate-900">
          EU AI Act Article 73 — serious-incident reporting
        </h3>
        {/* The obligation's own application date, imported. Labelled "applies from" rather
            than "in force": the Regulation has been in force since 2024 and four tranches
            apply on four different dates — see euAiActProvenance. */}
        <span className="text-[10px] text-slate-500 font-medium">
          applies from {ART_73_APPLIES_FROM}
        </span>
        <a
          href={EU_AI_ACT_ELI_URL}
          target="_blank"
          rel="noreferrer"
          className="text-[10px] text-blue-600 hover:text-blue-700 underline decoration-blue-300"
          title={`The authentic text in the Official Journal. CELEX ${EU_AI_ACT_CELEX}.`}
        >
          authentic text
        </a>
        <button
          onClick={() => setExpanded(v => !v)}
          className="ml-auto text-[10px] text-slate-500 hover:text-slate-700 underline decoration-slate-300"
        >
          {expanded ? 'Hide the obligation' : 'What does it bind?'}
        </button>
      </div>

      <div className="px-5 py-4 space-y-4">
        {/* ── The three statutory periods. Facts about the Regulation, from the one module
            that holds them. Deliberately NOT badged Live or Demo: a badge answers "where
            did this number come from in MY estate", and these are not measurements of
            anything — they are the law. ── */}
        <div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* `not-serious` carries days: null and is not a period, so it is filtered out
                rather than rendered as a fourth clock. */}
            {ART_73_DEADLINES.filter(d => d.days !== null && d.limb !== 'widespread-infringement').map(d => (
              <div
                key={d.limb}
                className={`rounded-lg border p-3 ${
                  d.days === 2
                    ? 'border-rose-200 bg-rose-50/50'
                    : d.days === 10
                      ? 'border-orange-200 bg-orange-50/50'
                      : 'border-amber-200 bg-amber-50/50'
                }`}
                title={d.quote}
              >
                <div
                  className={`text-2xl font-semibold ${
                    d.days === 2 ? 'text-rose-700' : d.days === 10 ? 'text-orange-700' : 'text-amber-700'
                  }`}
                >
                  {d.label}
                </div>
                <div className="text-[10px] font-medium text-slate-500 mt-0.5">{d.paragraph}</div>
                <div className="text-[11px] text-slate-600 mt-1">{d.trigger}</div>
              </div>
            ))}
          </div>
          {/* The 2-day limb has TWO independent triggers and the card above shows one. The
              second is stated rather than dropped, because an incident can hit the 2-day
              clock through it without touching critical infrastructure at all. */}
          <p className="mt-2 text-[11px] text-slate-500">
            <span className="font-medium text-slate-600">Art. 73(3) has a second trigger:</span>{' '}
            {ART_73_DEADLINES.find(d => d.limb === 'widespread-infringement')?.trigger}
          </p>
          <p className="mt-1 flex items-start gap-1.5 text-[10px] text-slate-500">
            <Icon name="information-circle" className="w-3 h-3 text-slate-400 flex-shrink-0 mt-px" />
            <span>{ART_73_DAY_UNIT_UNVERIFIED}</span>
          </p>
        </div>

        {/* ── Coverage over the real list. This is the measured part, and it is badged. ── */}
        <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-[11px] font-semibold text-slate-700">
              Article 73 determinations in the incident store
            </span>
            {loading ? (
              <PendingDataBadge api="GET /govern/operations/incidents" />
            ) : (
              <LiveDataBadge
                live={listProvenance.badgeLive}
                source={source}
                detail={listProvenance.detail}
              />
            )}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3" data-testid="article73-coverage">
            {[
              {
                label: 'Assessed',
                value: coverage.assessed,
                caption: 'an Art. 73 determination is recorded',
              },
              {
                label: 'Not assessed',
                value: coverage.unassessed,
                caption: 'no determination recorded',
              },
              {
                label: 'Reporting clock running',
                value: coverage.clocked,
                caption: 'determination AND awareness time recorded',
              },
              {
                label: 'Past the deadline',
                value: coverage.overdue,
                caption: 'of the clocks that are running',
              },
            ].map(tile => (
              <div key={tile.label} className="rounded-lg border border-slate-200 bg-white/70 p-2.5">
                <div className="text-[10px] text-slate-500">{tile.label}</div>
                {/* The whole distinction, in one expression. A reachable store that holds
                    zero determinations prints 0; an unreachable one prints an em dash,
                    because there is no count to show — not zero, no measurement at all. */}
                <div
                  className={`text-xl font-semibold ${countsMeasured ? 'text-slate-900' : 'text-slate-300'}`}
                >
                  {countsMeasured ? tile.value : NOT_MEASURED}
                </div>
                <div className="text-[10px] text-slate-400">
                  {countsMeasured ? tile.caption : 'no count taken'}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-slate-600">
            {!countsMeasured ? (
              <>
                The incident store was not reachable, so no determination count was taken. There is
                no count to show here — not zero assessed incidents, no measurement at all. That is
                why the tiles above read {NOT_MEASURED} instead of 0.
              </>
            ) : coverage.total === 0 ? (
              <>
                The store was read and holds no incidents, so there is nothing to assess. A measured
                zero.
              </>
            ) : coverage.clocked === 0 ? (
              <>
                {coverage.assessed} of {coverage.total} incident
                {coverage.total === 1 ? '' : 's'} carry an Article 73 determination, and{' '}
                <span className="font-medium text-slate-800">no reporting clock is running</span>. A
                countdown needs two recorded inputs — which limb of Art. 3(49) applies, and when
                the provider or deployer became aware — and nothing in an operations incident
                record supplies either. A severity band is an operational judgement, not the legal
                test in Art. 3(49), so it is not read as one.
              </>
            ) : (
              <>
                {coverage.clocked} of {coverage.total} incident
                {coverage.total === 1 ? '' : 's'}{' '}
                {/* Agreement follows the SUBJECT, which is `clocked`, not `total` —
                    "1 of 6 incidents has", "2 of 6 incidents have". The live verification
                    caught "1 of 1 incident have" here. */}
                {coverage.clocked === 1 ? 'has' : 'have'} a reporting clock running,{' '}
                {coverage.measuredClocks} of which rest on an externally observed awareness time;
                the remaining {coverage.clocked - coverage.measuredClocks} rest on an
                operator-asserted one and say so. {coverage.unassessed} row
                {coverage.unassessed === 1 ? ' carries' : 's carry'} no determination and therefore
                no clock.
              </>
            )}
          </p>
        </div>

        {/* ── Per-incident clocks. Only rows that carry a determination appear. ── */}
        {clockRows.length > 0 && (
          <div className="overflow-x-auto" data-testid="article73-clock-table">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
                  <th scope="col" className="px-3 py-2 text-left font-medium">Incident</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Limb</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Period</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Due</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Remaining</th>
                  {/* The column that makes the clock stoppable. Without a writer for
                      `eu-ai-act-73-reported` the countdown could only ever run out, so a
                      correctly-reported incident became "overdue" on screen. */}
                  <th scope="col" className="px-3 py-2 text-left font-medium">Report filed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {clockRows.map(({ incident, clock }) => (
                  <tr key={incident.id} className="align-top">
                    <td className="px-3 py-2">
                      <div className="text-[12px] font-medium text-slate-800 line-clamp-1">
                        {displayIncidentTitle(incident)}
                      </div>
                      <div className="text-[10px] font-mono text-slate-400">{incident.id}</div>
                    </td>
                    <td className="px-3 py-2 text-[11px] text-slate-600">
                      {clock.limb ? ART_73_LIMB_LABELS[clock.limb] : null}
                    </td>
                    <td className="px-3 py-2 text-[11px] text-slate-600 whitespace-nowrap">
                      {clock.deadline?.label} <span className="text-slate-400">{clock.deadline?.paragraph}</span>
                    </td>
                    <td className="px-3 py-2 text-[11px] font-mono whitespace-nowrap">
                      {/* No deadline is an em dash with a reason in the title, never a
                          plausible date. */}
                      {clock.dueAt ?? <span className="text-slate-300" title={clock.detail}>{NOT_MEASURED}</span>}
                    </td>
                    <td className="px-3 py-2 text-[11px] whitespace-nowrap">
                      {/*
                        The countdown gate. `renderCountdown` is false whenever either input
                        is missing, and the fall-through below lands on neither a reassuring
                        nor an alarming verdict — it states which input is absent.

                        Note the explicit null check before any comparison: `null < 0` is
                        false but `null <= 7` is TRUE in JS, so a relational test alone would
                        band an uncomputed clock as "due soon".
                      */}
                      {clock.renderCountdown && clock.daysRemaining !== null ? (
                        <span
                          className={`inline-flex items-center gap-1 font-semibold ${
                            clock.daysRemaining < 0
                              ? 'text-rose-600'
                              : clock.daysRemaining <= 2
                                ? 'text-orange-600'
                                : 'text-slate-700'
                          }`}
                          title={clock.detail}
                        >
                          {clock.daysRemaining < 0
                            ? `${Math.abs(clock.daysRemaining)}d overdue`
                            : `${clock.daysRemaining}d`}
                          {clock.awarenessSource === 'asserted' && (
                            <span
                              className="text-[8px] font-medium uppercase tracking-wide px-1 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200"
                              title="The awareness time this period is counted from was supplied by an operator, not by a named external source. The deadline is therefore as reliable as that entry."
                            >
                              asserted
                            </span>
                          )}
                        </span>
                      ) : (
                        /*
                          Each unclocked state gets its OWN words. `reported` in
                          particular must not share a rendering with "no awareness
                          time": one says the obligation was met and the other says we
                          cannot tell, and collapsing them would be the reassuring
                          fall-through in one direction and the alarming one in the other.
                        */
                        <span
                          className={`text-[10px] rounded px-1.5 py-0.5 ${
                            clock.unclocked === 'reported'
                              ? 'text-emerald-700 bg-emerald-50 border border-emerald-200'
                              : 'text-slate-400 border border-dashed border-slate-300'
                          }`}
                          title={clock.detail}
                        >
                          {clock.unclocked === 'reported'
                            ? 'reported'
                            : clock.unclocked === 'assessed-not-serious'
                              ? 'no period runs'
                              : 'no awareness time'}
                        </span>
                      )}
                    </td>
                    {/* ── Report filed. The writer for `eu-ai-act-73-reported`. ──
                        Three states, and the middle one is the whole point:
                          already reported -> state it, offer nothing (the tag is terminal;
                                              Art. 73(5) sets no deadline for the complete
                                              report that follows the initial one)
                          no period runs   -> nothing to file, so no control at all
                          otherwise        -> an explicit operator action
                        The date is OPTIONAL and is never defaulted. */}
                    <td className="px-3 py-2 text-[11px] whitespace-nowrap">
                      {clock.unclocked === 'reported' ? (
                        <span className="text-[10px] text-emerald-700" title={clock.detail}>
                          recorded as filed
                        </span>
                      ) : clock.unclocked === 'assessed-not-serious' ? (
                        <span className="text-[10px] text-slate-400">not reportable</span>
                      ) : reportingFor === incident.id ? (
                        <div className="flex items-center gap-1.5">
                          <label className="sr-only" htmlFor={`art73-reported-on-${incident.id}`}>
                            Date the report was filed (optional)
                          </label>
                          <input
                            id={`art73-reported-on-${incident.id}`}
                            type="date"
                            value={reportedOn}
                            onChange={e => setReportedOn(e.target.value)}
                            /* No `max`/`defaultValue` of today. An empty field must stay
                               empty - a pre-filled date is a fabricated filing date that an
                               operator would accept by simply clicking Save. */
                            className="text-[10px] border border-slate-200 rounded px-1 py-0.5"
                            title="Optional. Leave blank if the filing date is not known - the UI will say the date is unrecorded rather than assume today."
                          />
                          <button
                            type="button"
                            disabled={recording === incident.id}
                            onClick={async () => {
                              // `|| null`, deliberately, on a STRING from an empty input:
                              // '' is the no-entry sentinel here, and '' is falsy, so this
                              // maps "left blank" to null. This is the one place `|| null`
                              // is correct - there is no meaningful empty-string date the
                              // way there is a meaningful 0.
                              await onRecordReported(incident, reportedOn || null);
                              setReportingFor(null);
                              setReportedOn('');
                            }}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-white disabled:opacity-50"
                          >
                            {recording === incident.id ? 'Saving…' : 'Save'}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setReportingFor(null); setReportedOn(''); }}
                            className="text-[10px] px-1 py-0.5 text-slate-500 hover:text-slate-700"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => { setReportingFor(incident.id); setReportedOn(''); }}
                          className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50"
                          title="Record that the Art. 73 initial report was submitted to the market surveillance authority. This stops the countdown. It does NOT assess whether the incident is serious under Art. 3(49) - that determination is the limb tag."
                        >
                          <Icon name="paper-airplane" className="w-3 h-3" />
                          Record filed
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* ── What the obligation actually binds. Collapsed, because it is reference
            material — but reachable, because every condition here is one an operations
            incident record cannot answer, and that is the reason the clocks are dark. ── */}
        {expanded && (
          <div className="space-y-3 rounded-lg border border-blue-100 bg-blue-50/50 p-3" data-testid="article73-scope">
            <p className="text-[11px] text-blue-900">
              <span className="font-semibold">Article 73 is narrow.</span> All of the following must
              hold before any reporting period runs, and an operations incident record answers none
              of them:
            </p>
            <ul className="space-y-1.5">
              {ART_73_SCOPE_CONDITIONS.map(c => (
                <li key={c.id} className="text-[11px] text-slate-700">
                  <span className="font-medium text-slate-900">{c.label}.</span> {c.detail}
                </li>
              ))}
            </ul>
            <p className="text-[10px] text-slate-600 border-t border-blue-100 pt-2">
              {ART_73_OPEN_INTERPRETIVE_QUESTION}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Main Component
// ============================================================================

export default function IncidentManagement() {
  const [viewMode, setViewMode] = useState<'board' | 'table'>('board');
  const [selectedIncident, setSelectedIncident] = useState<Incident | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);

  // Table filters and sorting
  const [filters, setFilters] = useState<{
    status: IncidentStatus | 'all';
    severity: Severity | 'all';
    owner: string | 'all';
    dateRange: 'today' | '7d' | '30d' | 'all';
  }>({
    status: 'all',
    severity: 'all',
    owner: 'all',
    dateRange: 'all',
  });
  const [sortBy, setSortBy] = useState<keyof Incident | 'duration'>('createdAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // ─── Live Data Hooks ───────────────────────────────────────────────────────
  const {
    incidents,
    loading: incidentsLoading,
    error: listError,
    isLive,
    source,
    setIncidents,
    refresh: refreshIncidents,
  } = useIncidents();

  // Mutation hooks. `refreshIncidents` is the SECOND argument on purpose: it is the
  // rollback. After a failed write the hook re-reads the store, so whatever survives on
  // screen is what the store actually holds — never an optimistic row that persisted
  // nowhere. `mutationError` is rendered below; a silent rollback would be almost as
  // misleading as no rollback.
  const {
    createIncident,
    updateIncident,
    acknowledge,
    escalate,
    resolve,
    addTimelineEvent,
    runRunbook,
    createPostmortem,
    creating,
    updating,
    error: mutationError,
    clearError: clearMutationError,
  } = useIncidentMutations(setIncidents, refreshIncidents);

  // ─── Handlers ──────────────────────────────────────────────────────────────

  /** Which incident's Art. 73 filing is being written, so only that row shows "Saving…". */
  const [recordingReported, setRecordingReported] = useState<string | null>(null);

  /**
   * Record that the Art. 73 initial report was filed. THE WRITER THAT DID NOT EXIST.
   *
   * `ART_73_REPORTED_TAG` and the whole stop-the-clock branch of `article73Clock` were
   * already written and tested, and the tag is persisted by the backend on
   * `IncidentBase.tags` - but nothing in the product could SET it. So the false-overdue the
   * branch exists to prevent was still reachable: an incident filed on day 3 of a 15-day
   * period renders "overdue" from day 16, because the clock had no way to learn it had
   * been reported. An alarming verdict by fall-through, on a regulatory surface, about a
   * filing that did happen.
   *
   * THREE THINGS THIS DELIBERATELY DOES NOT DO
   *
   * 1. It does not fabricate a filing date. `reportedOn` is null when the operator left the
   *    field blank, and in that case NO date is written anywhere - not into the tag, not
   *    into the timeline text. The operations store has no `reported_at` column and inventing
   *    one in a tag would be a schema this module made up; a stamped-at-save "now" would be
   *    worse still, because it is indistinguishable from an observed date. The timeline
   *    entry says the date is unrecorded instead.
   * 2. It does not infer the Art. 3(49) serious-incident test from severity. The LIMB is a
   *    recorded determination (the `eu-ai-act-73:<limb>` tag); filing is a separate fact.
   *    A Critical incident is not thereby a serious incident, and this writer never reads
   *    `incident.severity`.
   * 3. It does not restate a day count. Every period comes from `ART_73_DEADLINES` in
   *    `euAiActArticle73.ts`, which is the single source for them - the module whose local
   *    shadowing copy (including a 14-day follow-up deadline that is not in the Regulation
   *    at all) was just removed from IncidentPlaybooks.tsx. Nothing here hardcodes 2, 10 or
   *    15.
   *
   * Tags are sent as existing + new because the backend REPLACES the array wholesale; see
   * `IncidentUpdateRequest.tags`. Dropping the spread would erase the limb tag the clock is
   * computed from and the `AVA-DEMO-SEED:<slug>` marker teardown keys on.
   */
  const handleRecordArticle73Reported = useCallback(
    async (incident: Incident, reportedOn: string | null) => {
      setRecordingReported(incident.id);
      try {
        const existing = incident.tags ?? [];
        // Idempotent: re-recording must not append a duplicate tag. `article73Reported`
        // already does this comparison case-insensitively, so the guard matches the reader.
        if (!existing.some(t => t.trim().toLowerCase() === ART_73_REPORTED_TAG)) {
          const updated = await updateIncident(incident.id, {
            tags: [...existing, ART_73_REPORTED_TAG],
          });
          // Only write the audit trail if the tag actually PERSISTED. useIncidentMutations
          // rolls back and returns null on a failed write, and a timeline entry claiming a
          // regulatory filing was recorded, beside an incident that still shows a running
          // clock, is worse than no entry.
          if (updated === null) return;
        }
        // The filing itself goes in the timeline, which is a real stored audit record with
        // an actor - not a field this module invented. This is also where the date lives,
        // and where its ABSENCE is stated rather than filled.
        await addTimelineEvent(incident.id, {
          type: 'action',
          description:
            'EU AI Act Article 73 initial report recorded as submitted to the market '
            + 'surveillance authority. '
            + (reportedOn
              ? `Filing date supplied by the operator: ${reportedOn}. `
              : 'Filing date NOT recorded - no date was supplied, and none has been '
                + 'assumed. The reporting period is treated as met from this record, not '
                + 'from a date. ')
            + 'This records the Art. 73(5) initial report only; the Regulation sets no '
            + 'deadline for the complete report that follows it. It is not an assessment '
            + 'that the incident is serious under Art. 3(49) - that is the limb tag.',
        });
      } finally {
        setRecordingReported(null);
      }
    },
    [updateIncident, addTimelineEvent],
  );

  const handleCreateIncident = useCallback(async (data: Partial<Incident>) => {
    await createIncident({
      title: data.title || '',
      description: data.description || '',
      severity: data.severity || 'Medium',
      // '' when unassigned. This used to default to OWNERS[0] — 'John Smith' — which
      // stamped an invented person onto every incident anyone filed.
      owner: data.owner ?? '',
      affectedAgents: data.affectedAgents,
    });
  }, [createIncident]);

  const handleAction = useCallback(async (action: string, incidentId: string, data?: Record<string, string>) => {
    switch (action) {
      case 'acknowledge':
        await acknowledge(incidentId);
        break;
      case 'escalate':
        // The drawer passes the row's current severity; escalation PATCHes one step up.
        if (data?.severity) {
          await escalate(incidentId, data.severity as IncidentSeverity);
        }
        break;
      case 'assign':
        // Owner is a real store column, so this persists. `data.owner` may be '' — that is
        // an explicit unassign, not a missing value, hence the `!== undefined` test.
        if (data?.owner !== undefined) {
          await updateIncident(incidentId, { owner: data.owner });
        }
        break;
      case 'resolve':
        await resolve(incidentId);
        break;
      case 'add_comment':
        if (data?.comment) {
          await addTimelineEvent(incidentId, {
            type: 'comment',
            description: data.comment,
            actor: 'Current User',
          });
        }
        break;
      case 'run_runbook':
        if (data?.runbookId) {
          await runRunbook(incidentId, data.runbookId);
        }
        break;
      case 'create_postmortem':
        await createPostmortem(incidentId);
        break;
      default:
        console.warn(`Unknown action: ${action}`);
    }
  }, [acknowledge, escalate, updateIncident, resolve, addTimelineEvent, runRunbook, createPostmortem]);

  // Keep the drawer pointed at the list's copy of the row.
  //
  // This is now the ONLY path that updates the open drawer, and it has to be: handleAction
  // used to also copy `incidents.find(...)` into local state after awaiting the mutation,
  // reading the `incidents` array captured in that render — i.e. the list as it was BEFORE
  // the optimistic patch — and pinning the stale row into state. Deriving it here instead
  // means a rolled-back write disappears from the drawer too, not just from the board.
  const currentSelectedIncident = useMemo(() => {
    if (!selectedIncident) return null;
    // Fall back to null, not to the stale copy: if the row is gone from the store (rolled
    // back, or deleted by someone else) the drawer must not keep showing it.
    return incidents.find(i => i.id === selectedIncident.id) ?? null;
  }, [selectedIncident, incidents]);

  // The store answered and holds nothing, or did not answer at all. Either way there is no
  // board to draw, and the two cases need different words — see IncidentStoreEmptyState.
  const storeIsEmpty = !incidentsLoading && incidents.length === 0;

  // Row provenance for the page header badge. Cheap (one pass over at most a page of rows)
  // and deliberately not memoised against `incidents` identity alone, because the hook
  // replaces the array on every poll anyway.
  const headerProvenance = incidentProvenance(incidents, isLive, source);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Incident Management</h2>
          {/*
            Provenance for the incident list. This was a hand-rolled emerald dot keyed
            off `isLive`, the only surface in operations/ that skipped the shared badge
            components — and therefore the only one where a non-live payload could not
            degrade automatically. `LiveDataBadge` renders a Demo badge on live={false},
            so green is now a consequence of the payload rather than of the markup.
          */}
          <div className="flex items-center gap-2">
            <p className="text-sm text-slate-500">
              Full incident lifecycle management for AI agent operations
            </p>
            {/* Same correction as KPIRow's listBadge: bound to row provenance, not to the
                store's reachability. See incidentProvenance. */}
            <LiveDataBadge
              live={headerProvenance.badgeLive}
              source={source}
              detail={headerProvenance.detail}
            />
            {!isLive && source && (
              <span className="text-[10px] text-amber-600">{source}</span>
            )}
            {/* The count, stated in text rather than left to a tooltip. Three buckets:
                seeded + not-marked === total. */}
            {isLive && headerProvenance.seeded > 0 && (
              <span className="text-[10px] text-amber-700">
                {headerProvenance.seeded} of {headerProvenance.total} rows are seeded demo data
                {headerProvenance.measured > 0 && `, ${headerProvenance.measured} not marked`}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-3">
          {/* Refresh button */}
          <button
            onClick={refreshIncidents}
            disabled={incidentsLoading}
            className="p-2 text-slate-500 hover:text-slate-700 hover:bg-slate-100 rounded-lg disabled:opacity-50"
            title="Refresh incidents"
          >
            <Icon name="arrow-path" className={`w-4 h-4 ${incidentsLoading ? 'animate-spin' : ''}`} />
          </button>
          <div className="flex items-center bg-slate-100 rounded-lg p-1">
            <button
              onClick={() => setViewMode('board')}
              className={`px-3 py-1.5 text-xs font-medium rounded ${
                viewMode === 'board' ? 'bg-white shadow text-slate-800' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <Icon name="squares-2x2" className="w-4 h-4 inline mr-1" />
              Board
            </button>
            <button
              onClick={() => setViewMode('table')}
              className={`px-3 py-1.5 text-xs font-medium rounded ${
                viewMode === 'table' ? 'bg-white shadow text-slate-800' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              <Icon name="queue-list" className="w-4 h-4 inline mr-1" />
              Table
            </button>
          </div>
          <button
            onClick={() => setCreateModalOpen(true)}
            disabled={creating}
            className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-medium flex items-center gap-2 disabled:opacity-50"
          >
            {creating ? (
              <Icon name="arrow-path" className="w-4 h-4 animate-spin" />
            ) : (
              <Icon name="plus" className="w-4 h-4" />
            )}
            Create Incident
          </button>
        </div>
      </div>

      {/*
        FAILED WRITE BANNER.

        Nothing rendered `mutationError` before, so a write the operations store rejected
        produced exactly one visible effect: the change appearing on screen and staying
        there. The message always states whether anything was saved, and it is dismissible
        rather than auto-clearing, because the operator needs to be able to read it after
        the row underneath has already snapped back to the store's version.
      */}
      {mutationError && (
        <div className="flex items-start gap-3 p-4 rounded-xl border border-red-200 bg-red-50">
          <Icon name="x-circle" className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-red-800">Write not saved</p>
            <p className="text-xs text-red-700 mt-0.5 break-words">{mutationError}</p>
            <p className="text-[10px] text-red-600 mt-1">
              The board and table below have been re-read from the operations store, so what you
              see there is what the store holds.
            </p>
          </div>
          <button
            onClick={clearMutationError}
            className="p-1 rounded hover:bg-red-100 flex-shrink-0"
            title="Dismiss"
          >
            <Icon name="x-mark" className="w-4 h-4 text-red-500" />
          </button>
        </div>
      )}

      {/* KPI Row */}
      <KPIRow incidents={incidents} isLive={isLive} source={source} />

      {/*
        EU AI Act Article 73. Migrated from the retired safety/IncidentManagement surface.

        Mounted here rather than behind a tab because the obligation is a property of the
        incidents on this screen, and the one thing it has to communicate — that no clock is
        running and why — is invisible if it is a click away. It makes no API call of its
        own: it reads the list this page already fetched, so it cannot contribute to the
        43.6s load this view is measured at.
      */}
      <Article73Panel
        incidents={incidents}
        isLive={isLive}
        source={source}
        loading={incidentsLoading}
        onRecordReported={handleRecordArticle73Reported}
        recording={recordingReported}
      />

      {/* View */}
      {storeIsEmpty ? (
        <IncidentStoreEmptyState
          isLive={isLive}
          source={source}
          error={listError}
          onRetry={refreshIncidents}
        />
      ) : viewMode === 'board' ? (
        <KanbanBoard
          incidents={incidents}
          onSelectIncident={setSelectedIncident}
          loading={incidentsLoading}
        />
      ) : (
        <IncidentTable
          incidents={incidents}
          onSelectIncident={setSelectedIncident}
          filters={filters}
          setFilters={setFilters}
          sortBy={sortBy}
          sortDir={sortDir}
          setSortBy={setSortBy}
          setSortDir={setSortDir}
          loading={incidentsLoading}
        />
      )}

      {/*
        Modals & Drawers. The create modal is mounted only while open: it now reads two live
        pick-lists (AgentCore runtimes, AI-estate owner tags) and firing both on every page
        load to populate a closed dialog would be wasted calls.
      */}
      {createModalOpen && (
        <CreateIncidentModal
          onClose={() => setCreateModalOpen(false)}
          onCreate={handleCreateIncident}
        />
      )}
      <IncidentDetailDrawer
        incident={currentSelectedIncident}
        onClose={() => setSelectedIncident(null)}
        onAction={handleAction}
      />

      {/* Updating indicator */}
      {updating && (
        <div className="fixed bottom-4 right-4 flex items-center gap-2 px-3 py-2 bg-blue-600 text-white text-xs rounded-lg shadow-lg">
          <Icon name="arrow-path" className="w-3 h-3 animate-spin" />
          Saving to the operations store...
        </div>
      )}
    </div>
  );
}
