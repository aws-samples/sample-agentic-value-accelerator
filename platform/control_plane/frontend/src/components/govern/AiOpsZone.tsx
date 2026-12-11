/**
 * AiOpsZone — the Command Center's AI Ops zone.
 *
 * ## Why this exists as its own component
 *
 * The zone was renamed "Operations" -> "AI Ops" without its content changing, so it
 * rendered a Plan/Build/Secure inventory strip (use cases, agent catalogue, guardrails,
 * deployments) under an Ops heading, and not one link in it reached `/govern/operations`.
 * An executive seeing no alarm concluded there were no incidents, when in fact the zone
 * had no incident, alert, on-call or SLA signal at all — its one operational element was
 * a critical-incident pill gated on `summary.criticalIncidents`, which the aggregator sets
 * to `null` unconditionally. Honest, and permanently invisible.
 *
 * This answers five questions, and only five: is the fleet up, is anything firing, is any
 * incident open, does a page reach a human tonight, is any service level defined or
 * breached. Everything else is a deep link — the hub owns its tabs, and a Command
 * Center that mirrors them is a table of contents, not an answer.
 *
 * It is a child component so its six hooks are isolated from the parent's ~40s aggregator
 * warm: a parent re-render does not remount them.
 *
 * ## The import hazard — read before changing the imports
 *
 * Every hook here comes from `./operations/useOperationsApi`, named explicitly. Fourteen
 * hook names COLLIDE across five files in that directory with opposite honesty contracts:
 * `useSLAs` in `useSLAData.ts` fabricates eight SLAs claiming 99.97% compliance,
 * `useFleetStatus` in `useFleetHealth.ts` returns governance buckets under health field
 * names, `useOpsMetrics` in `useIncidents.ts` counts ten hardcoded mock incidents, and 13
 * hooks in `useOpsLiveData.ts` are stubs that sleep and set an empty array without ever
 * calling the API. THE IMPORT SPECIFIER, NOT THE HOOK NAME, DECIDES WHETHER THIS ZONE
 * TELLS THE TRUTH.
 *
 * ## Honesty contract
 *
 * All arithmetic lives in `aiOpsDerive.ts` so it can be property-tested; vitest here has
 * no jsdom, so a component test is impossible and logic left inline would be unverifiable.
 * Nothing in this file compares a nullable to a threshold — `null <= 30` is `true` in JS.
 * Measured-ness is always `typeof x === 'number'`, never truthiness, because a real
 * measured `0` is falsy.
 */
import type { ReactNode } from 'react';
import { Icon } from './icons';
import { MiniStatCard } from './StatCard';
import LiveHeader from './LiveHeader';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from './DataSourceIndicator';
import { FloorCountBadge } from './RegionCoverageBadge';
// D13. Derived, not hardcoded: the tooltip below said 15 while the hub's TABS held 16.
//
// `hubHref` is imported for the same reason the count is. The AI Ops hub is now three
// persona workspaces (`/govern/operations/{operator,assurance,executive}`) rather than 16
// tabs on one URL, so a tile's destination is no longer "the hub plus ?tab=" — it depends on
// which workspace owns that view. Asking the hub's own registry means these six tiles cannot
// be stranded by a future move of a view between workspaces, which a local `?tab=` template
// would do silently.
import { TABS as AI_OPS_TABS, hubHref, type OpsView } from './operations/opsHubNav';
import { NOT_MEASURED, NotMeasuredChip } from './KpiProvenance';
import {
  census,
  opsAlarm,
  onCallArm,
  openIncidentRows,
  runtimeTotals,
  isMeasured,
  ledgerVerdict,
  type AiOpsPayloads,
  type LedgerVerdict,
} from './aiOpsDerive';
// The specifier is load-bearing — see "The import hazard" above.
import {
  useFleetStatus,
  useActiveAlerts,
  useIncidents,
  useOnCall,
  useSLAs,
  useOpsMetrics,
} from './operations/useOperationsApi';
import type { AwsAgentRuntimeMetricsResponse } from '../../api/client';

/** The hub's persona chooser — the right destination for a persona-neutral "View AI Ops". */
const HUB = '/govern/operations';
/**
 * A tile's deep link into the hub.
 *
 * Was `` `${HUB}?tab=${t}` ``, with `t: string`. Two changes: the path now carries the
 * workspace that owns the view, and the parameter is typed as `OpsView` so a tile naming a
 * surface the hub does not have is a compile error rather than a page that renders its
 * default panel under a URL that asked for something else.
 */
const tab = (t: OpsView) => hubHref(t);

/** Zone-1's anchor tile, matched exactly so the two bands read as siblings. */
function AnchorTile({
  label,
  href,
  measured,
  value,
  valueClass = 'text-slate-900',
  sub,
  extra,
}: {
  label: string;
  href: string;
  measured: boolean;
  value: ReactNode;
  valueClass?: string;
  sub: ReactNode;
  extra?: ReactNode;
}) {
  return (
    <a
      href={href}
      className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 hover:shadow-md hover:border-slate-300 transition-all"
    >
      <div className="flex items-center gap-1.5 mb-1">
        <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">{label}</span>
        {/* Static dot, never `animate-pulse`: a pulse asserts a reading is being taken.
            Driven by THIS tile's own measured predicate, not by any zone-wide OR. */}
        {measured && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Measured" />}
        {extra}
      </div>
      <div className={`text-2xl font-bold tabular-nums ${valueClass}`}>{value}</div>
      {/* THE SUB-LINE IS CLAMPED, AND THAT IS WHAT KEEPS THIS ROW SHORT.
          `sub` falls through to the BACKEND'S NOTE whenever a source is unmeasured, and
          those notes are full sentences -- "No SLA was evaluated, so
          avg_error_budget_remaining_pct and overall_compliance_pct are both null rather
          than ...". Unclamped, a ~200-character note inside a one-fifth-width grid cell
          wrapped to many lines, and because these five tiles share a grid ROW it
          stretched ALL FIVE to match. One unmeasured source made the whole band tall.
          Reported on the deployed command centre as "the SLA compliance section is too
          long"; SLA was simply the tile whose note happened to be longest.
          Clamped here rather than at the five call sites, so a sixth tile cannot
          reintroduce it.
          NOTHING IS LOST: the full text is on `title` when `sub` is a string. When it is
          a ReactNode the call site has already composed its own short line plus a chip
          that carries its own tooltip, so no title is synthesised -- inventing one from
          a node would mean stringifying JSX. */}
      <div
        className="text-[11px] text-slate-400 mt-0.5 leading-tight line-clamp-2"
        title={typeof sub === 'string' ? sub : undefined}
      >
        {sub}
      </div>
    </a>
  );
}

const LEDGER_ROWS: Array<{
  key: keyof AiOpsPayloads;
  label: string;
  path: string;
  prerequisite: string;
  isCount: boolean;
}> = [
  {
    key: 'fleet',
    label: 'Fleet health',
    path: '/operations/fleet/status',
    prerequisite: 'Agent health needs CloudWatch datapoints per runtime; today every discovered agent resolves to UNKNOWN.',
    isCount: false,
  },
  {
    key: 'alerts',
    label: 'CloudWatch alarms',
    path: '/operations/alerts/active',
    prerequisite: 'Measured. Severity is inferred from alarm names and the scope is account- and region-wide, not per-agent.',
    isCount: true,
  },
  {
    key: 'incidents',
    label: 'Incidents',
    path: '/operations/incidents',
    prerequisite: 'Raise an incident in AI Ops → Incidents, or wire an alert-to-incident rule.',
    isCount: true,
  },
  {
    key: 'oncall',
    label: 'On-call rotation',
    path: '/operations/oncall/current',
    prerequisite: 'Set PAGERDUTY_API_KEY, or write shift rows into the rotation store.',
    isCount: false,
  },
  {
    key: 'sla',
    label: 'SLA targets',
    path: '/operations/sla',
    prerequisite: 'Define an SLA target for at least one agent in AI Ops → SLAs.',
    isCount: false,
  },
  {
    key: 'metrics',
    label: 'Reliability metrics',
    path: '/operations/metrics/summary',
    prerequisite: 'MTTR/MTTD need a resolved incident; change failure rate needs a change record.',
    isCount: false,
  },
];

const VERDICT_CHIP: Record<LedgerVerdict, { text: string; cls: string; icon?: 'minus-circle' | 'exclamation-triangle' }> = {
  loading: { text: 'reading…', cls: 'bg-slate-100 text-slate-400 border-slate-200' },
  measured: { text: 'Measured', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  'answered-empty': { text: 'Answered, empty', cls: 'bg-teal-50 text-teal-700 border-teal-200' },
  'answered-unmeasured': { text: 'Answered, nothing measured', cls: 'bg-slate-100 text-slate-500 border-slate-200', icon: 'minus-circle' },
  'read-failed': { text: 'Read failed', cls: 'bg-rose-50 text-rose-700 border-rose-200', icon: 'exclamation-triangle' },
};

export interface AiOpsZoneProps {
  /** Already in the parent's state from the command-center aggregate — no new request. */
  liveObservability: AwsAgentRuntimeMetricsResponse | null;
  /**
   * Null means NOT MEASURED, not zero. `guardrailsApi.list()` answers `[]` both for an
   * account with no guardrail templates and for a template table that could not be read,
   * so `useGuardrailMetrics` withholds the count in the second case rather than publishing
   * a zero. Pass `guardrailsNote` with it so the tile can say which case it is in.
   */
  guardrailsActive: number | null;
  guardrailsFailed: number | null;
  /** The reason there is no count, in the backend's own words. Null when there is a count. */
  guardrailsNote?: string | null;
  guardrailsError: string | null;
  guardrailsLoading: boolean;
  guardrailsBedrockLive: boolean;
  deploymentsActive: number;
  deploymentsFailed: number;
  aggLoading: boolean;
}

export default function AiOpsZone({
  liveObservability,
  guardrailsActive,
  guardrailsFailed,
  guardrailsNote,
  guardrailsError,
  guardrailsLoading,
  guardrailsBedrockLive,
  deploymentsActive,
  deploymentsFailed,
  aggLoading,
}: AiOpsZoneProps) {
  // Six reads, each exactly once per mount. `refreshInterval` is deliberately omitted on
  // all of them: nothing here polls, so the zone costs six requests and then nothing.
  // `useIncidents()` is called with NO filter argument on purpose — its deps key is
  // `JSON.stringify(filters)`, and a filter the backend may not honour would silently
  // change the denominator behind the open-incident count.
  const fleet = useFleetStatus();
  const alerts = useActiveAlerts();
  const incidents = useIncidents();
  const oncall = useOnCall();
  const sla = useSLAs();
  const metrics = useOpsMetrics();

  const payloads: AiOpsPayloads = {
    fleet: fleet.data ?? null,
    alerts: alerts.data ?? null,
    incidents: incidents.data ?? null,
    oncall: oncall.data ?? null,
    sla: sla.data ?? null,
    metrics: metrics.data ?? null,
  };
  const loadingByKey: Record<keyof AiOpsPayloads, boolean> = {
    fleet: fleet.loading,
    alerts: alerts.loading,
    incidents: incidents.loading,
    oncall: oncall.loading,
    sla: sla.loading,
    metrics: metrics.loading,
  };
  const errorByKey: Record<keyof AiOpsPayloads, unknown> = {
    fleet: fleet.error,
    alerts: alerts.error,
    incidents: incidents.error,
    oncall: oncall.error,
    sla: sla.error,
    metrics: metrics.error,
  };
  const allLoading = Object.values(loadingByKey).every(Boolean);

  const c = census(payloads, allLoading);
  const alarm = opsAlarm(payloads);
  const arm = onCallArm(payloads.oncall);

  const censusTitle =
    `${c.reachableCount} of ${c.total} operations sources answered; ${c.measuredCount} of ${c.total} carry a measured value. ` +
    'Tiles whose source answered with nothing to measure show an em dash and a Not-measured chip; ' +
    'tiles whose source did not answer show an em dash and name the missing service. ' +
    `This counts the ${c.total} sources this zone reads, not all ${AI_OPS_TABS.length} AI Ops hub capabilities.`;

  const measuredLabels = LEDGER_ROWS.filter((r) => c.measured[r.key]).map((r) => r.label);

  // ── Tile values ──────────────────────────────────────────────────────────────
  const fleetSummary = payloads.fleet?.summary;
  const openRows = openIncidentRows(payloads.incidents);
  const openCritical = openRows.filter((i) => i.severity === 'Critical').length;
  const openHigh = openRows.filter((i) => i.severity === 'High').length;
  const rt = runtimeTotals(liveObservability?.by_agent);
  const window = liveObservability?.window_days;
  // A rate needs BOTH totals measured and a non-zero denominator. Computed once so the tile's
  // value, title and sub-line cannot disagree about whether it exists.
  const errorRatePct =
    isMeasured(rt.errors) && isMeasured(rt.invocations) && rt.invocations > 0
      ? Math.round((rt.errors / rt.invocations) * 100)
      : null;

  const m = payloads.metrics?.summary;
  const metricsLive = payloads.metrics?.live === true;
  const noReliabilityMeasured = !m || ![m.mttr_minutes, m.mttd_minutes, m.cfr_pct].some(isMeasured);

  // Guardrail / deployment values, nullable so an outage is never a coloured zero. The
  // old code used `guardrailError ? 0 : count`, which painted an API failure as
  // "Active 0" emerald, "Failed 0" rose — a clean bill of health produced by an outage.
  // `n` is already nullable: the hook withholds a count whose store it could not read, and
  // `?? 0` here would put that zero straight back on the tile.
  const g = (n: number | null): number | null => (guardrailsError || guardrailsLoading ? null : n);
  const dv = (n: number): number | null => (aggLoading ? null : n);
  /** One sentence for both guardrail tiles, so they cannot disagree about why. */
  const gWhy = guardrailsLoading
    ? 'The guardrail read has not returned yet. Not yet read is not zero.'
    : guardrailsError
      ? `The guardrail read failed: ${guardrailsError}. That is unknown, not zero.`
      : guardrailsNote ?? 'The guardrail read did not answer. That is unknown, not zero.';
  const gActive = g(guardrailsActive);
  const gFailed = g(guardrailsFailed);
  const dActive = dv(deploymentsActive);
  const dFailed = dv(deploymentsFailed);

  return (
    <>
      {/* ── Block 1: header row with the counted source census ──────────────── */}
      <div className="flex items-center justify-end gap-2 -mt-2">
        {c.arm === 'pending' && <PendingDataBadge api="AI Ops operations APIs" />}
        {c.arm === 'live' && <LiveDataBadge live source="Operations APIs" detail={censusTitle} />}
        {c.arm === 'mixed' && (
          <span
            className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 cursor-help"
            title={censusTitle}
          >
            <Icon name="minus-circle" className="w-2.5 h-2.5" />
            Mixed ({c.measuredCount} of {c.total} measured)
          </span>
        )}
        {c.arm === 'connected-unmeasured' && (
          <span
            className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200 cursor-help"
            title={censusTitle}
          >
            <Icon name="minus-circle" className="w-2.5 h-2.5" />
            Connected · 0 of {c.total} measured
          </span>
        )}
        {c.arm === 'mock' && <MockDataBadge integration="Connect Operations APIs" />}
        <a href={HUB} className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">
          View AI Ops &rarr;
        </a>
      </div>

      {/* ── Block 2: attention strip. Structurally cannot fire off an unmeasured
             value — every clause requires its own payload's `live` plus a strictly
             positive integer. See opsAlarm() in aiOpsDerive.ts. ─────────────── */}
      {alarm.firing && alarm.tab && (
        <a
          href={tab(alarm.tab)}
          className={`flex items-center justify-between px-4 py-2 rounded-lg border transition-colors ${
            alarm.critical
              ? 'bg-rose-50 border-rose-200 hover:bg-rose-100'
              : 'bg-amber-50 border-amber-200 hover:bg-amber-100'
          }`}
        >
          <span className="flex items-center gap-2">
            <Icon
              name="exclamation-triangle"
              className={`w-4 h-4 ${alarm.critical ? 'text-rose-500' : 'text-amber-500'}`}
            />
            <span className={`text-sm font-medium ${alarm.critical ? 'text-rose-800' : 'text-amber-800'}`}>
              {[
                alarm.criticalAlerts > 0 &&
                  `${alarm.criticalAlerts} CloudWatch alarm${alarm.criticalAlerts === 1 ? '' : 's'} in ALARM at critical severity`,
                alarm.criticalOpenIncidents > 0 &&
                  `${alarm.criticalOpenIncidents} critical incident${alarm.criticalOpenIncidents === 1 ? '' : 's'} open`,
                alarm.agentsDown > 0 && `${alarm.agentsDown} agent${alarm.agentsDown === 1 ? '' : 's'} down`,
                alarm.coverageGap && 'shifts are defined but nobody covers this hour',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
          <span className={`text-[10px] font-medium ${alarm.critical ? 'text-rose-600' : 'text-amber-600'}`}>
            View details &rarr;
          </span>
        </a>
      )}

      {/* ── Block 3 + 4: run-state band and its measurement ledger ──────────── */}
      <div className="rounded-2xl border border-slate-200/60 bg-white/60 p-4 shadow-sm">
        {/* Neutral chrome, never Zone 1's emerald gradient: a band that is 4-of-6
            measured must not borrow the visual language of a fully live one. */}
        <LiveHeader
          live={c.measuredCount > 0}
          label={c.measuredCount > 0 ? 'Live · operations APIs' : 'Operations APIs not answering'}
          caption={
            c.measuredCount > 0
              ? `${measuredLabels.join(' · ')} · ${c.measuredCount} of ${c.total} sources carry a measured value`
              : 'No operations source carries a measured value — connect CloudWatch alarms, an incident store, an on-call rotation, or define an SLA target'
          }
        />

        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          {/* 3a — Fleet health. pct_healthy is null when every agent is UNKNOWN; 0%
                 there would read as a total outage of a fleet nobody measured. */}
          <AnchorTile
            label="Fleet health"
            href={tab('fleet')}
            measured={c.measured.fleet}
            value={
              c.measured.fleet && isMeasured(fleetSummary?.pct_healthy)
                ? `${Math.round(fleetSummary!.pct_healthy!)}%`
                : NOT_MEASURED
            }
            valueClass={
              c.measured.fleet && isMeasured(fleetSummary?.pct_healthy)
                ? fleetSummary!.pct_healthy! >= 99
                  ? 'text-emerald-600'
                  : fleetSummary!.pct_healthy! >= 90
                    ? 'text-amber-600'
                    : 'text-rose-600'
                : 'text-slate-400'
            }
            sub={
              c.measured.fleet
                ? `${fleetSummary!.healthy} of ${fleetSummary!.total} agents healthy`
                : payloads.fleet?.live === true
                  ? <span className="flex flex-col gap-0.5">
                      <span>
                        {fleetSummary && fleetSummary.total > 0
                          ? `${fleetSummary.unknown} of ${fleetSummary.total} agents report unknown health`
                          : 'No agents discovered'}
                      </span>
                      <NotMeasuredChip
                        title={`The fleet feed answered, but every one of the ${fleetSummary?.total ?? 0} discovered agents has an UNKNOWN health status — the CloudWatch health probe found no datapoints. 0% here would read as a total outage; nothing was measured.`}
                      />
                    </span>
                  : (payloads.fleet?.note ?? 'Fleet feed unavailable')
            }
          />

          {/* 3b — Open alarms. A describe_alarms count of 0 IS a measurement, so this
                 tile has no unmeasured-but-live arm. */}
          <AnchorTile
            label="Open alarms"
            href={tab('alerts')}
            measured={c.measured.alerts}
            value={payloads.alerts?.live === true ? String(payloads.alerts.total) : NOT_MEASURED}
            valueClass={
              payloads.alerts?.live !== true
                ? 'text-slate-400'
                : payloads.alerts.critical_count > 0
                  ? 'text-rose-600'
                  : payloads.alerts.total > 0
                    ? 'text-amber-600'
                    : 'text-emerald-600'
            }
            extra={
              payloads.alerts?.live === true ? (
                <FloorCountBadge truncated={payloads.alerts.total === 100} scanned={payloads.alerts.total} noun="alarms" />
              ) : undefined
            }
            sub={
              payloads.alerts?.live === true
                ? payloads.alerts.total > 0
                  ? `${payloads.alerts.critical_count} critical · ${payloads.alerts.high_count} high`
                  : 'no alarm in ALARM state'
                : (payloads.alerts?.note ?? 'CloudWatch alarms unavailable')
            }
          />

          {/* 3c — Open incidents. A measured zero, but NEVER emerald: a store that was
                 never written to is indistinguishable here from a clean estate. */}
          <AnchorTile
            label="Open incidents"
            href={tab('incidents')}
            measured={c.measured.incidents}
            value={payloads.incidents?.live === true ? String(openRows.length) : NOT_MEASURED}
            valueClass={
              payloads.incidents?.live !== true
                ? 'text-slate-400'
                : openCritical > 0
                  ? 'text-rose-600'
                  : openRows.length > 0
                    ? 'text-amber-600'
                    : 'text-slate-900'
            }
            extra={
              payloads.incidents?.live === true ? (
                <FloorCountBadge
                  truncated={payloads.incidents.incidents.length < payloads.incidents.total}
                  scanned={payloads.incidents.incidents.length}
                  noun="incidents"
                />
              ) : undefined
            }
            sub={
              payloads.incidents?.live === true
                ? openRows.length > 0
                  ? `${openCritical} critical · ${openHigh} high`
                  : 'none open · the store answered and holds no open incident rows'
                : (payloads.incidents?.note ?? 'Operations store unavailable')
            }
          />

          {/* 3d — On-call. Four arms read off `shifts_defined`, never off `primary`
                 alone: an empty-but-reachable rota satisfies `!primary`, and gating the
                 alarm on that paged "we have a hole in the rota right now" at a rotation
                 nobody ever configured. */}
          <AnchorTile
            label="On-call now"
            href={tab('oncall')}
            measured={c.measured.oncall}
            value={
              arm === 'covered'
                ? (payloads.oncall?.primary?.name ?? payloads.oncall?.secondary?.name ?? NOT_MEASURED)
                : arm === 'gap'
                  ? 'Nobody'
                  : arm === 'never-configured'
                    ? 'Not configured'
                    : NOT_MEASURED
            }
            valueClass={
              arm === 'gap'
                ? 'text-rose-600'
                : arm === 'covered'
                  ? 'text-slate-900 text-xl'
                  : arm === 'never-configured'
                    ? 'text-slate-600 text-xl'
                    : 'text-slate-400'
            }
            sub={
              arm === 'covered'
                ? `primary · ${payloads.oncall?.schedule_name ?? 'rotation'}`
                : arm === 'gap'
                  ? `${payloads.oncall!.shifts_defined} shifts defined · none covers this hour`
                  : arm === 'never-configured'
                    ? 'no rotation has ever been defined — a measured zero, not a paging incident'
                    : arm === 'uncountable'
                      ? <span className="flex flex-col gap-0.5">
                          <span>the source cannot report a shift count</span>
                          <NotMeasuredChip
                            title={
                              payloads.oncall?.note ??
                              'The source answered for the current shift only and cannot report how many shifts are defined, so this is either a rotation that was never configured or a real gap in an existing one — there is no way to tell from here.'
                            }
                          />
                        </span>
                      : (payloads.oncall?.note ?? 'Rotation source unavailable')
            }
          />

          {/* 3e — SLA compliance. null when no target is defined: 0% is the most
                 alarming value in the range and 100% the most flattering, and both
                 would be wrong for "there is nothing to comply with". */}
          <AnchorTile
            label="SLA compliance"
            href={tab('sla')}
            measured={c.measured.sla}
            value={
              c.measured.sla && isMeasured(payloads.sla?.overall_compliance_pct)
                ? `${Math.round(payloads.sla!.overall_compliance_pct!)}%`
                : NOT_MEASURED
            }
            valueClass={
              c.measured.sla && isMeasured(payloads.sla?.overall_compliance_pct)
                ? payloads.sla!.overall_compliance_pct! >= 99
                  ? 'text-emerald-600'
                  : payloads.sla!.overall_compliance_pct! >= 95
                    ? 'text-amber-600'
                    : 'text-rose-600'
                : 'text-slate-400'
            }
            sub={
              c.measured.sla
                ? `${payloads.sla!.breached_count} breached · ${payloads.sla!.at_risk_count} at risk of ${payloads.sla!.total} targets`
                : payloads.sla?.live === true
                  ? <span className="flex flex-col gap-0.5">
                      <span>no SLA target is defined — nothing to measure</span>
                      <NotMeasuredChip title="No SLA target is defined for any agent, so there is nothing to comply with. 0% is the most alarming value in this range and 100% the most flattering; both would be wrong." />
                    </span>
                  : (payloads.sla?.note ?? 'SLA store unavailable')
            }
          />
        </div>

        {/* Block 4 — measurement-coverage ledger. ALWAYS renders all six rows, in
            every state of the world. The zone's commonest state is reachable-and-empty,
            and a block that goes quiet there tells the reader there is nothing to
            report. A count, never a percentage, never an OR. */}
        <div className="mt-3 pt-3 border-t border-slate-200/60 space-y-0.5">
          <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">
            Measurement coverage · {c.measuredCount} of {c.total}
          </div>
          {LEDGER_ROWS.map((row) => {
            const p = payloads[row.key];
            const count = row.key === 'alerts'
              ? (payloads.alerts?.total ?? null)
              : row.key === 'incidents'
                ? (payloads.incidents?.total ?? null)
                : null;
            const verdict = ledgerVerdict({
              loading: loadingByKey[row.key],
              error: errorByKey[row.key],
              live: p?.live === true,
              measured: c.measured[row.key],
              isCount: row.isCount,
              count,
            });
            const chip = VERDICT_CHIP[verdict];
            return (
              /* ONE LINE PER ROW, and the height this reclaims is the whole point.
                 This block previously let the backend's note wrap freely, and those
                 notes are full sentences -- "No violation recorder is wired to this
                 endpoint. core.path_jail enforces at its call site but does not
                 publish..." -- so six rows became roughly twenty lines of 10px prose
                 and made this the tallest block in the zone while every other block
                 is tiled.

                 NOTHING IS HIDDEN: the note is truncated for LAYOUT and carried in
                 full on `title`, together with the endpoint path. `items-center` and
                 `min-w-0` are both load-bearing -- a flex child will not truncate
                 without `min-w-0`, it overflows the row instead. */
              <div
                key={row.key}
                className="flex items-center gap-2 text-[10px] leading-snug"
                title={`${row.path}\n\n${p?.note ? p.note : row.prerequisite}`}
              >
                <span className="text-slate-600 font-medium w-32 shrink-0">{row.label}</span>
                <span className="text-[9px] font-mono text-slate-400 w-48 shrink-0 truncate">
                  {row.path}
                </span>
                <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border shrink-0 ${chip.cls}`}>
                  {chip.icon && <Icon name={chip.icon} className="w-2.5 h-2.5" />}
                  {chip.text}
                </span>
                <span className="text-slate-400 truncate min-w-0">
                  {/* The backend note VERBATIM when it sent one; a note is never invented. */}
                  {p?.note ? p.note : row.prerequisite}
                  {verdict === 'read-failed' && ' That is unknown, not zero.'}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* ── Block 5: reliability & guardrail posture ────────────────────────── */}
      <div className="grid grid-cols-2 gap-4">
        {/* 5a — Reliability & change. Only the four fields the summary's ORed `live`
               flag actually covers. fleet_health_pct duplicates pct_healthy (tile 3a),
               alert_count_24h is not covered by that OR (tile 3b owns it), and
               sla_compliance_pct likewise (tile 3e owns it). */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Icon name="chart-bar" className="w-4 h-4 text-blue-600" />
              <span className="text-sm font-semibold text-slate-800">Reliability &amp; change</span>
              <LiveDataBadge
                live={metricsLive}
                source="Operations metrics summary"
                detail="GET /govern/operations/metrics/summary — incident and change store reads"
              />
            </div>
            <a href={tab('metrics')} className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">
              View &rarr;
            </a>
          </div>
          <div className="grid grid-cols-4 gap-2">
            {/* MTTR/MTTD are NOT graded: no target for either exists anywhere in the
                platform, and inventing a threshold band is a fabricated judgment. */}
            <MiniStatCard
              label="MTTR"
              value={metricsLive && isMeasured(m?.mttr_minutes) ? `${Math.round(m!.mttr_minutes!)}m` : NOT_MEASURED}
              variant={metricsLive && isMeasured(m?.mttr_minutes) ? 'default' : 'muted'}
              title="Mean time to resolve, over incidents resolved in the measurement window. Not graded: no MTTR target is defined anywhere in the platform."
            />
            <MiniStatCard
              label="MTTD"
              value={metricsLive && isMeasured(m?.mttd_minutes) ? `${Math.round(m!.mttd_minutes!)}m` : NOT_MEASURED}
              variant={metricsLive && isMeasured(m?.mttd_minutes) ? 'default' : 'muted'}
              title="Mean time to detect. Not graded, for the same reason as MTTR."
            />
            <MiniStatCard
              label="Change failure rate"
              value={metricsLive && isMeasured(m?.cfr_pct) ? `${Math.round(m!.cfr_pct!)}%` : NOT_MEASURED}
              variant={metricsLive && isMeasured(m?.cfr_pct) ? 'default' : 'muted'}
              title="Share of change records that failed. Null until at least one change record exists."
            />
            {/* A real count, so 0 is true at every value — never emerald ("no changes,
                great") and never rose (reads as an outage). Window from the payload. */}
            <MiniStatCard
              label={`Changes (${m?.measurement_period_days ?? 30}d)`}
              value={metricsLive && m ? String(m.change_count_30d) : NOT_MEASURED}
              variant={metricsLive && m ? 'default' : 'muted'}
              title="Change records in the window. A zero here is a measured zero: the store was read and holds nothing."
            />
          </div>
          {/* Anti-vanishing footer: without this, the commonest state of this card is
              four em dashes and no explanation. */}
          {noReliabilityMeasured && (
            <div className="mt-3 pt-2 border-t border-slate-200/60 text-[10px] text-slate-500 leading-snug">
              None of MTTR, MTTD or change failure rate is measured yet. MTTR and MTTD need a resolved
              incident; change failure rate needs a change record. The change count beside them is a
              measured zero — the store was read and holds nothing.
              {payloads.metrics?.note ? ` ${payloads.metrics.note}` : ''}
            </div>
          )}
        </div>

        {/* 5b — Guardrail & deployment posture. Survivor of the old zone, with the
               `guardrailError ? 0 : count` coercion killed and the dual provenance
               finally disclosed. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Icon name="shield-check" className="w-4 h-4 text-emerald-600" />
              <span className="text-sm font-semibold text-slate-800">
                {guardrailsBedrockLive ? 'Guardrails' : 'Guardrail templates'}
              </span>
              {guardrailsBedrockLive ? (
                <LiveDataBadge source="Bedrock ListGuardrails" detail="Live guardrail statuses from AWS Bedrock" />
              ) : (
                <MockDataBadge integration="Bedrock guardrails — counts shown are control-plane templates, not deployed guardrails" />
              )}
            </div>
            <a href="/secure/guardrails" className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">
              View &rarr;
            </a>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <MiniStatCard
              label="Active"
              value={gActive ?? NOT_MEASURED}
              variant={gActive === null ? 'muted' : gActive > 0 ? 'success' : 'muted'}
              title={
                gActive === null
                  ? gWhy
                  : 'Zero active guardrails is not good news, so a zero here is muted rather than green.'
              }
            />
            <MiniStatCard
              label="Failed"
              value={gFailed ?? NOT_MEASURED}
              variant={gFailed === null ? 'muted' : gFailed > 0 ? 'danger' : 'success'}
              title={gFailed === null ? gWhy : undefined}
            />
          </div>
          <div className="pt-2 mt-2 border-t border-slate-200/60">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[9px] text-slate-500 uppercase tracking-wide font-medium">Deployments</span>
              <a href="/deployments" className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">
                View &rarr;
              </a>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <MiniStatCard
                label="Active"
                value={dActive ?? NOT_MEASURED}
                variant={dActive === null ? 'muted' : 'info'}
                title={dActive === null ? 'Still loading. A zero during a cold load is not a measurement.' : undefined}
              />
              <MiniStatCard
                label="Failed"
                value={dFailed ?? NOT_MEASURED}
                variant={dFailed === null ? 'muted' : dFailed > 0 ? 'danger' : 'success'}
              />
            </div>
            {/* No badge is faked for deployments: these are control-plane records, and
                there is no per-source liveness flag to gate one on. */}
            <div className="text-[9px] text-slate-400 mt-1.5">control-plane deployment records</div>
          </div>
        </div>
      </div>

      {/* ── Block 6: AgentCore runtimes. The mount gate is gone — the container
             always renders, so a CloudWatch permission failure is visible instead of
             silently collapsing the only runtime signal in the zone. ──────────── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <Icon name="chart-bar" className="w-4 h-4 text-indigo-600" />
            {/* Named for its namespace. Zone 1's tile is Bedrock MODEL metrics; these
                are AgentCore RUNTIME metrics. Two invocation totals on one page, so
                each must say which it is. */}
            <span className="text-sm font-semibold text-slate-800">AgentCore runtimes</span>
            {liveObservability?.live === true ? (
              <LiveDataBadge
                live
                source="CloudWatch AWS/Bedrock-AgentCore"
                detail={`Per-runtime AgentCore metrics over the last ${window ?? 7} days`}
              />
            ) : (
              <MockDataBadge integration="AgentCore runtime metrics (CloudWatch AWS/Bedrock-AgentCore)" />
            )}
          </div>
          <a href="/govern/fleet/observability" className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">
            Full Dashboard &rarr;
          </a>
        </div>
        {liveObservability?.live === true && rt.totalCount > 0 ? (
          <div className="grid grid-cols-5 gap-3">
            {/* Every total is nullable: the collector returns null for a series CloudWatch
                answered with no datapoints, and `sumMeasured` propagates that rather than
                reporting an unmeasured fleet as a confident 0. `.toLocaleString()` on a null
                would throw, so the guard is required, not defensive. */}
            <MiniStatCard
              label="Runtime invocations"
              value={isMeasured(rt.invocations) ? rt.invocations.toLocaleString() : NOT_MEASURED}
              variant={isMeasured(rt.invocations) ? 'default' : 'muted'}
              title={
                isMeasured(rt.invocations)
                  ? `Summed over the ${rt.measuredRows.invocations} of ${rt.totalCount} runtimes that reported a measured count.`
                  : 'No runtime reported a measured invocation count. That is unknown, not zero.'
              }
              sub={
                isMeasured(rt.invocations) && rt.measuredRows.invocations < rt.totalCount
                  ? `${rt.measuredRows.invocations} of ${rt.totalCount} measured`
                  : undefined
              }
            />
            <MiniStatCard
              label="Active runtimes"
              value={rt.activeCount}
              variant={rt.activeCount === 0 ? 'muted' : 'success'}
              title={`${rt.activeCount} of ${rt.totalCount} runtimes reported a measured, positive invocation count in the last ${window ?? 7}d. A zero means nothing ran or nothing was measured, not that all is well.`}
              sub={`of ${rt.totalCount}`}
            />
            {/* Invocation-weighted over the invoked set. The unweighted mean divided by
                every row including idle ones, which dragged the figure toward zero. */}
            <MiniStatCard
              label="Avg latency"
              value={rt.avgLatencyMs === null ? NOT_MEASURED : `${rt.avgLatencyMs}ms`}
              variant={
                rt.avgLatencyMs === null
                  ? 'muted'
                  : rt.avgLatencyMs > 5000
                    ? 'danger'
                    : rt.avgLatencyMs > 2000
                      ? 'warning'
                      : 'success'
              }
              title={`Invocation-weighted across ${rt.activeCount} runtime(s) with traffic in the last ${window ?? 7}d. Amber above 2000ms, red above 5000ms.`}
            />
            {/* An unmeasured error count must NEVER render success-green: "0 errors" is the most
                reassuring possible reading of "nothing was measured". The rate needs BOTH totals
                measured and a non-zero denominator. */}
            <MiniStatCard
              label={`Runtime errors (${window ?? 7}d)`}
              value={isMeasured(rt.errors) ? rt.errors : NOT_MEASURED}
              variant={!isMeasured(rt.errors) ? 'muted' : rt.errors > 0 ? 'danger' : 'success'}
              title={
                !isMeasured(rt.errors)
                  ? 'No runtime reported a measured error count. That is unknown, not zero.'
                  : errorRatePct !== null
                    ? `${rt.errors} of ${rt.invocations} invocations failed (${errorRatePct}%). Every failure here is counted from CloudWatch Errors; the platform-versus-caller split is on the Agent Telemetry tab.`
                    : `${rt.errors} errors, but no measured invocation count to form a rate.`
              }
              sub={errorRatePct !== null ? `${errorRatePct}% of invocations` : undefined}
            />
            <MiniStatCard
              label="Sessions"
              value={isMeasured(rt.sessions) ? rt.sessions : NOT_MEASURED}
              variant="muted"
            />
          </div>
        ) : (
          <>
            <div className="grid grid-cols-5 gap-3">
              {['Runtime invocations', 'Active runtimes', 'Avg latency', 'Runtime errors', 'Sessions'].map((l) => (
                <MiniStatCard key={l} label={l} value={NOT_MEASURED} variant="muted" />
              ))}
            </div>
            {/* The note is what finally distinguishes source="no-data" from
                source="unavailable-fallback" — two states that rendered identically
                (as nothing at all) before the mount gate was removed. */}
            <div className="mt-3 pt-2 border-t border-slate-200/60 flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <span className="text-[10px] text-amber-600 leading-snug">
                {liveObservability?.note ??
                  'No per-runtime AgentCore metrics were returned. Only invoked runtimes emit them, and a CloudWatch permission failure looks the same from here — the note above is the only way to tell.'}
              </span>
            </div>
          </>
        )}
      </div>
    </>
  );
}
