/**
 * FleetHealth - Deep-dive fleet monitoring view for SREs
 *
 * Features:
 * - KPI summary row (Total Agents, Healthy %, Degraded/Down counts, Avg Latency, Error Rate)
 * - Grid/Table view toggle for agent display
 * - Multi-dimensional filtering (status, provider, search, sort)
 * - Agent detail drawer with full metrics, incidents, SLAs, and runbook access
 * - Bulk actions (pause, restart, diagnostic) with selection
 * - Mini sparklines for health visualization
 * - Live data from CloudWatch when available, with mock fallback
 *
 * ## Honesty rules this file enforces
 *
 * `FleetAgent.latencyP99`, `.errorRate` and `.cost24h` are `number | null`, and null is the
 * NORMAL case: every AgentCore runtime on this account reports zero invocations, so there
 * is no denominator for a latency or an error rate. Three consequences, all load-bearing:
 *
 * 1. Rendering goes through `metricText` / `metricTone`. A null prints `NOT_MEASURED` and
 *    takes slate — never emerald, never rose. The drawer's Error Rate tile used to end its
 *    grade in `: 'text-emerald-600'`, so 29 agents claimed "0.00%" in success green
 *    directly under a banner reading "No traffic".
 * 2. A null never reaches a threshold comparison, and never reaches the sort subtraction
 *    (`null - 5` is -5, which made unmeasured agents sort as the fastest in the fleet).
 * 3. Measured-ness is `typeof x === 'number'`, never truthiness — a real 0ms or 0.0% is
 *    falsy and must still render as a number.
 *
 * Badge attribution is split on purpose: the header badge names
 * `/govern/fleet/summary` (governance posture), and CloudWatch is claimed only on the two
 * KPI cards and the agent list it genuinely measured.
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import { Icon } from '../icons';
import StatCard from '../StatCard';
import Drawer from '../Drawer';
import { MockDataBadge, LiveDataBadge } from '../DataSourceIndicator';
// Shared provenance vocabulary — the em dash and the slate "Not measured" chip. Reused
// rather than re-spelled so this tab and the Command Center cannot drift on what an
// unmeasured value looks like.
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
// EXPLICIT FILE, deliberately. `useFleetStatus` and `useFleetAgents` also exist in
// ./useOperationsApi with different contracts (that pair reads /operations/fleet/*). The
// pair below reads /govern/fleet/summary + /govern/agentcore/agent-metrics, and its
// `useFleetStatus` returns GOVERNANCE buckets under health-sounding field names — which is
// why the KPI row labels them from `kpiSemantics` instead of from the field name.
import {
  useFleetStatus,
  useFleetAgents,
  type FleetAgent,
  type AgentStatus,
  type CloudProvider,
  type HealthMetric,
} from '../useFleetHealth';

// ============================================================================
// Types
// ============================================================================

type SortField = 'name' | 'status' | 'latency' | 'errorRate' | 'invocations';


// ============================================================================
// Helper Components
// ============================================================================

const PROVIDER_COLORS: Record<CloudProvider, { bg: string; text: string; border: string }> = {
  AWS: { bg: 'bg-orange-50', text: 'text-orange-700', border: 'border-orange-200' },
  Azure: { bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200' },
  GCP: { bg: 'bg-red-50', text: 'text-red-700', border: 'border-red-200' },
};

const STATUS_CONFIG: Record<
  AgentStatus,
  { dot: string; bg: string; text: string; label: string; pulse: boolean; spark: string }
> = {
  healthy: { dot: 'bg-emerald-500', bg: 'bg-emerald-50', text: 'text-emerald-700', label: 'Healthy', pulse: false, spark: '#10b981' },
  degraded: { dot: 'bg-amber-500', bg: 'bg-amber-50', text: 'text-amber-700', label: 'Degraded', pulse: true, spark: '#f59e0b' },
  down: { dot: 'bg-rose-500', bg: 'bg-rose-50', text: 'text-rose-700', label: 'Down', pulse: true, spark: '#ef4444' },
  // Slate and still — deliberately NOT rose and NOT pulsing. An agent nothing has
  // invoked has no measured latency or error rate, so there is no health reading to
  // show. This previously fell into `down`, rendering every idle AgentCore runtime
  // as an outage.
  //
  // `pulse: false` is the honesty gate, not a style choice: a pulsing dot asserts a live
  // reading of something, and StatusDot used to pulse for every status except `healthy`,
  // so all 36 discovered agents — every one of which resolves to UNKNOWN because the
  // CloudWatch health probe returns no datapoints — animated as if being watched.
  // OpsOverview.tsx applies the same rule to its unmeasured fleet-health dot.
  unknown: { dot: 'bg-slate-300', bg: 'bg-slate-50', text: 'text-slate-600', label: 'No traffic', pulse: false, spark: '#94a3b8' },
};

function MiniSparkline({ data, status }: { data: HealthMetric[]; status: AgentStatus }) {
  // No series, no chart. Live agents carry `healthHistory: []` (the runtime payload has no
  // hourly breakdown), and this component previously still rendered a 60x24 <svg> with an
  // empty <polyline> and, for anything not `healthy`, a RED stroke colour chosen for it —
  // an invisible chart holding a tone about an agent nobody measured. Say so instead.
  if (data.length === 0) {
    return (
      <span
        className="text-[9px] text-slate-400 w-[60px] flex-shrink-0"
        title="No health history: the CloudWatch runtime feed reports current invocations, latency, errors and sessions, not an hourly series."
      >
        {NOT_MEASURED} no history
      </span>
    );
  }

  const values = data.map(d => d.value);
  const max = Math.max(...values, 100);
  const min = Math.min(...values, 0);
  const range = max - min || 1;

  const points = values.map((v, i) => {
    const x = (i / (values.length - 1)) * 60;
    const y = 20 - ((v - min) / range) * 18;
    return `${x},${y}`;
  }).join(' ');

  // Colour comes from the status table so `unknown` gets slate, not the red the old
  // ternary fell through to.
  const color = STATUS_CONFIG[status].spark;

  return (
    <svg width="60" height="24" className="flex-shrink-0">
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ProviderBadge({ provider }: { provider: CloudProvider }) {
  const colors = PROVIDER_COLORS[provider];
  return (
    <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${colors.bg} ${colors.text} ${colors.border}`}>
      {provider}
    </span>
  );
}

function StatusDot({ status }: { status: AgentStatus }) {
  const config = STATUS_CONFIG[status];
  // Pulse is driven by the table's `pulse` flag, not by `status !== 'healthy'`. See the
  // note on STATUS_CONFIG.unknown: an unmeasured agent gets a still slate dot.
  return (
    <span className={`w-2 h-2 rounded-full ${config.dot} ${config.pulse ? 'animate-pulse' : ''}`} />
  );
}

// ============================================================================
// Nullable metric formatters
// ============================================================================

/**
 * Text for a nullable metric. `typeof x === 'number'` and never truthiness: a measured
 * 0ms or 0.0% must still print as a number.
 */
function metricText(value: number | null, format: (v: number) => string): string {
  return typeof value === 'number' ? format(value) : NOT_MEASURED;
}

/**
 * Tailwind text colour for a nullable metric.
 *
 * A null NEVER reaches `grade`. That is the whole point of this helper: `null > 2` is
 * `false` but `null <= 30` is `true`, so any threshold expression touching a null is one
 * refactor away from painting an unmeasured value as good news. Unmeasured is slate.
 */
function metricTone(value: number | null, grade: (v: number) => string): string {
  return typeof value === 'number' ? grade(value) : 'text-slate-400';
}

/**
 * Comparator for a pair where at least one side is unmeasured.
 *
 * Returns the measured side first ALWAYS — the caller returns this directly instead of
 * running it through the ascending/descending flip, so an unmeasured agent stays at the
 * bottom of the list in both directions. An agent nobody called is not a finding and must
 * never outrank a real degradation in a risk-ordered list.
 */
function unmeasuredLast(a: number | null, b: number | null): number {
  const aMeasured = typeof a === 'number';
  const bMeasured = typeof b === 'number';
  if (aMeasured === bMeasured) return 0;
  return aMeasured ? -1 : 1;
}

/** Why this agent has no measured latency / error rate, for a tooltip. */
const NO_TRAFFIC_TITLE =
  'Not measured: this runtime reports zero invocations in the window, so there is no ' +
  'denominator for a latency or error rate. 0 here would read as perfect reliability.';

// ============================================================================
// Agent Card (Grid View)
// ============================================================================

interface AgentCardProps {
  agent: FleetAgent;
  selected: boolean;
  onSelect: (id: string) => void;
  onClick: (agent: FleetAgent) => void;
}

function AgentCard({ agent, selected, onSelect, onClick }: AgentCardProps) {
  const statusConfig = STATUS_CONFIG[agent.status];

  return (
    <div
      className={`bg-white/80 backdrop-blur-sm rounded-xl border p-4 cursor-pointer transition-all hover:shadow-md ${
        selected ? 'border-blue-400 ring-2 ring-blue-200' : 'border-slate-200/60'
      }`}
    >
      {/* Header */}
      <div className="flex items-start justify-between mb-3">
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={selected}
            onChange={(e) => {
              e.stopPropagation();
              onSelect(agent.id);
            }}
            className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
          />
          <StatusDot status={agent.status} />
          <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${statusConfig.bg} ${statusConfig.text}`}>
            {statusConfig.label}
          </span>
          {agent.isLive && (
            <span className="text-[8px] px-1 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium" title="Live CloudWatch metrics">
              LIVE
            </span>
          )}
        </div>
        <ProviderBadge provider={agent.provider} />
      </div>

      {/* Name & Click Area */}
      <div onClick={() => onClick(agent)} className="space-y-3">
        <div>
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-slate-900 truncate">{agent.name}</span>
          </div>
          <div className="text-[10px] text-slate-500">{agent.owner}</div>
        </div>

        {/* Sparkline */}
        <div className="flex items-center justify-between">
          <MiniSparkline data={agent.healthHistory} status={agent.status} />
          <div className="text-right">
            {/* Em dash, not "0ms". `agent.latencyP99` is null whenever this runtime had no
                invocations to time. */}
            <div
              className={`text-xs font-semibold ${metricTone(agent.latencyP99, () => 'text-slate-700')}`}
              title={typeof agent.latencyP99 === 'number' ? undefined : NO_TRAFFIC_TITLE}
            >
              {metricText(agent.latencyP99, v => `${v}ms`)}
            </div>
            {/* "p99" only where a p99 exists. `AwsAgentRuntimeMetric` exposes
                `avg_latency_ms` and nothing else, so for a live agent this number is an
                AVERAGE and calling it a p99 overstates the tail by definition. */}
            <div className="text-[9px] text-slate-400">{agent.isLive ? 'avg latency' : 'p99 latency'}</div>
          </div>
        </div>

        {/* Key Metrics */}
        <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100">
          <div>
            {/* Never a tone on a null: an unmeasured error rate is neither the slate-700 of
                a good reading nor the rose of a bad one. */}
            <div
              className={`text-xs font-semibold ${metricTone(agent.errorRate, v =>
                v > 2 ? 'text-rose-600' : v > 1 ? 'text-amber-600' : 'text-slate-700',
              )}`}
              title={typeof agent.errorRate === 'number' ? undefined : NO_TRAFFIC_TITLE}
            >
              {metricText(agent.errorRate, v => `${v.toFixed(1)}%`)}
            </div>
            <div className="text-[9px] text-slate-400">Error Rate</div>
          </div>
          <div>
            <div className="text-xs font-semibold text-slate-700">
              {metricText(agent.invocations24h, (v) => v.toLocaleString())}
            </div>
            <div className="text-[9px] text-slate-400">24h Invocations</div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Agent Table Row
// ============================================================================

interface AgentRowProps {
  agent: FleetAgent;
  selected: boolean;
  onSelect: (id: string) => void;
  onClick: (agent: FleetAgent) => void;
}

function AgentRow({ agent, selected, onSelect, onClick }: AgentRowProps) {
  const statusConfig = STATUS_CONFIG[agent.status];

  return (
    <tr
      className={`border-t border-slate-100 cursor-pointer hover:bg-slate-50/50 transition-colors ${
        selected ? 'bg-blue-50/50' : ''
      }`}
      onClick={() => onClick(agent)}
    >
      <td className="py-3 px-4" onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onSelect(agent.id)}
          className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
        />
      </td>
      <td className="py-3 px-4">
        <div className="flex items-center gap-2">
          <StatusDot status={agent.status} />
          <span className="text-sm font-medium text-slate-900">{agent.name}</span>
          {agent.isLive && (
            <span className="text-[8px] px-1 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium" title="Live CloudWatch metrics">
              LIVE
            </span>
          )}
        </div>
      </td>
      <td className="py-3 px-4">
        <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${statusConfig.bg} ${statusConfig.text}`}>
          {statusConfig.label}
        </span>
      </td>
      <td className="py-3 px-4">
        <ProviderBadge provider={agent.provider} />
      </td>
      {/* Both cells are em dashes for an agent with no invocations. They previously read
          "0ms" and "0.0%", and the error-rate cell took the slate-700 "fine" branch, so a
          row whose own Status column said "No traffic" still reported two clean numbers. */}
      <td
        className={`py-3 px-4 text-sm tabular-nums ${metricTone(agent.latencyP99, () => 'text-slate-700')}`}
        title={typeof agent.latencyP99 === 'number' ? undefined : NO_TRAFFIC_TITLE}
      >
        {metricText(agent.latencyP99, v => `${v}ms`)}
      </td>
      <td
        className={`py-3 px-4 text-sm tabular-nums ${metricTone(agent.errorRate, v =>
          v > 2 ? 'text-rose-600' : v > 1 ? 'text-amber-600' : 'text-slate-700',
        )}`}
        title={typeof agent.errorRate === 'number' ? undefined : NO_TRAFFIC_TITLE}
      >
        {metricText(agent.errorRate, v => `${v.toFixed(1)}%`)}
      </td>
      <td className="py-3 px-4 text-sm tabular-nums text-slate-700">
        {metricText(agent.invocations24h, (v) => v.toLocaleString())}
      </td>
      <td className="py-3 px-4 text-xs text-slate-500">{agent.lastIncident || '-'}</td>
      <td className="py-3 px-4 text-xs text-slate-500">{agent.owner}</td>
    </tr>
  );
}

// ============================================================================
// Agent Detail Drawer
// ============================================================================

interface AgentDrawerProps {
  agent: FleetAgent | null;
  /** ISO instant the runtime-metrics payload was read, or null when nothing live backs
   *  this agent. See `UseFleetAgentsResult.fetchedAt`. */
  fetchedAt: string | null;
  onClose: () => void;
}

function AgentDetailDrawer({ agent, fetchedAt, onClose }: AgentDrawerProps) {
  // Deterministic 24-hour series derived from a HASH OF THE AGENT ID. It is not
  // telemetry - there is no hourly history behind it. Rendered only for seeded
  // (non-live) agents; for a live CloudWatch agent the charts are suppressed instead,
  // matching the treatment this drawer already applies to 24h Cost below.
  //
  // Why this matters: `AwsAgentRuntimeMetric` carries only runtime_name, invocations,
  // avg_latency_ms, errors and sessions - no hourly breakdown exists to plot. The bars
  // previously rendered for live agents with exact-value tooltips ("14:00: 431ms"),
  // which reads as measured history.
  // Note: must be before early return to satisfy Rules of Hooks.
  const seed = agent?.id.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) ?? 0;
  const chartData = useMemo(() => Array.from({ length: 24 }, (_, i) => ({
    hour: `${i}:00`,
    latency: 200 + ((seed * (i + 1) * 17) % 300),
    errors: ((seed * (i + 1) * 13) % 200) / 100,
    invocations: 1000 + ((seed * (i + 1) * 23) % 3000),
  })), [seed]);

  if (!agent) return null;

  const statusConfig = STATUS_CONFIG[agent.status];

  return (
    <Drawer
      open={!!agent}
      onClose={onClose}
      title={agent.name}
      // Only render the parts that actually exist. For a live CloudWatch agent these
      // are all empty (the runtime payload has no framework/version/region), so the
      // subtitle collapses to the provider rather than printing "  v  - ".
      subtitle={[
        agent.framework,
        agent.version ? `v${agent.version}` : '',
        agent.region,
      ].filter(Boolean).join(' ') || `${agent.provider} runtime metrics`}
      width="xl"
    >
      <div className="space-y-6">
        {/* Status Banner */}
        <div className={`flex items-center justify-between p-3 rounded-lg ${statusConfig.bg} border ${statusConfig.bg.replace('bg-', 'border-').replace('-50', '-200')}`}>
          <div className="flex items-center gap-3">
            <StatusDot status={agent.status} />
            <div>
              <span className={`text-sm font-semibold ${statusConfig.text}`}>{statusConfig.label}</span>
              {/* "Last updated: just now" was hardcoded here and therefore said "just now"
                  forever, for seeded agents as much as live ones. The runtime-metrics
                  payload carries no timestamp, so the only defensible statement is when
                  THIS page read it — said in those words, and omitted entirely when no
                  live response backs the agent. */}
              {agent.isLive && fetchedAt && (
                <span
                  className="text-slate-500 text-xs ml-2"
                  title={`Runtime metrics response received at ${new Date(fetchedAt).toLocaleString()}. This is the read time, not an AWS observation time — the payload carries no timestamp.`}
                >
                  Metrics read at {new Date(fetchedAt).toLocaleTimeString()}
                </span>
              )}
            </div>
          </div>
          <ProviderBadge provider={agent.provider} />
        </div>

        {/* Metrics Grid */}
        <div>
          <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Key Metrics</div>
          <div className="grid grid-cols-4 gap-3">
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
              {/* Average, not a percentile, for a live runtime — see the note in AgentCard. */}
              <div className="text-[10px] text-slate-400 uppercase">{agent.isLive ? 'Avg Latency' : 'Latency p99'}</div>
              <div
                className={`text-lg font-bold ${metricTone(agent.latencyP99, v =>
                  v > 1000 ? 'text-rose-600' : v > 500 ? 'text-amber-600' : 'text-slate-900',
                )}`}
              >
                {metricText(agent.latencyP99, v => `${v}ms`)}
              </div>
              {typeof agent.latencyP99 !== 'number' && (
                <div className="mt-1"><NotMeasuredChip title={NO_TRAFFIC_TITLE} /></div>
              )}
            </div>
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
              <div className="text-[10px] text-slate-400 uppercase">Error Rate</div>
              {/* THE WORST TILE IN THIS FILE, now fixed. The old grade ended in
                  `: 'text-emerald-600'`, so a zero error rate was painted SUCCESS GREEN —
                  and every one of the 29 AgentCore runtimes on this account has zero
                  invocations, so all 29 drawers claimed "0.00%" in emerald two lines under
                  a banner reading "No traffic". Green is reserved for a measured reading;
                  an unmeasured one is slate with a "Not measured" chip saying why. */}
              <div
                className={`text-lg font-bold ${metricTone(agent.errorRate, v =>
                  v > 2 ? 'text-rose-600' : v > 1 ? 'text-amber-600' : 'text-emerald-600',
                )}`}
              >
                {metricText(agent.errorRate, v => `${v.toFixed(2)}%`)}
              </div>
              {typeof agent.errorRate !== 'number' && (
                <div className="mt-1"><NotMeasuredChip title={NO_TRAFFIC_TITLE} /></div>
              )}
            </div>
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
              <div className="text-[10px] text-slate-400 uppercase">24h Invocations</div>
              {/* A measured 0 IS kept as 0 — invocations are counted, not derived, so "the runtime
                  was queried and had no calls" is a real finding. But the field is nullable now:
                  CloudWatch can answer the series with no datapoints at all, and that is NOT a
                  count of zero. All 29 runtimes on this account are in exactly that state, so the
                  earlier version of this tile asserted 29 measured zeros. */}
              <div
                className={`text-lg font-bold ${
                  typeof agent.invocations24h === 'number' ? 'text-slate-900' : 'text-slate-400'
                }`}
              >
                {metricText(agent.invocations24h, (v) => v.toLocaleString())}
              </div>
            </div>
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
              <div className="text-[10px] text-slate-400 uppercase">24h Cost</div>
              {/* Gated on measured-ness rather than on `isLive`. Same outcome today (cost is
                  always null on the live path) but it is the rule that matters: if a seeded
                  agent ever loses its cost the tile must not print "$0.00". */}
              <div className={`text-lg font-bold ${metricTone(agent.cost24h, () => 'text-slate-900')}`}>
                {metricText(agent.cost24h, v => `$${v.toFixed(2)}`)}
              </div>
              {typeof agent.cost24h !== 'number' && (
                <div className="mt-1">
                  <NotMeasuredChip title="Not measured: CloudWatch runtime metrics carry no cost. Per-agent spend needs Cost Explorer GetCostAndUsageWithResources with a cost-allocation tag on the runtime." />
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 24-Hour Charts. Suppressed for live agents - see the note on `seed`. */}
        <div>
          <div className="flex items-center gap-2 mb-3">
            <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide">24-Hour Trends</div>
            {!agent.isLive && <MockDataBadge integration="Hourly latency and error history" />}
          </div>
          {agent.isLive ? (
            <div className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
              Hourly history is not available from live CloudWatch runtime metrics. The
              runtime feed reports current invocations, average latency, errors and
              sessions &mdash; not an hourly breakdown, so there is no 24-hour series to plot.
            </div>
          ) : (
          <div className="grid grid-cols-2 gap-4">
            {/* Latency Chart */}
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
              <div className="text-[10px] text-slate-500 mb-2">Latency (ms)</div>
              <div className="h-20 flex items-end gap-0.5">
                {chartData.map((d, i) => (
                  <div
                    key={i}
                    className="flex-1 bg-blue-400 rounded-t"
                    style={{ height: `${(d.latency / 500) * 100}%` }}
                    title={`${d.hour}: ${d.latency.toFixed(0)}ms`}
                  />
                ))}
              </div>
            </div>
            {/* Error Rate Chart */}
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
              <div className="text-[10px] text-slate-500 mb-2">Error Rate (%)</div>
              <div className="h-20 flex items-end gap-0.5">
                {chartData.map((d, i) => (
                  <div
                    key={i}
                    className={`flex-1 rounded-t ${d.errors > 1.5 ? 'bg-rose-400' : d.errors > 0.5 ? 'bg-amber-400' : 'bg-emerald-400'}`}
                    style={{ height: `${(d.errors / 2) * 100}%` }}
                    title={`${d.hour}: ${d.errors.toFixed(2)}%`}
                  />
                ))}
              </div>
            </div>
          </div>
          )}
        </div>

        {/* SLA Status */}
        <div>
          <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">SLA Compliance</div>
          {/* The header used to render over nothing. Live agents carry `slas: []` and the
              SLA target store on this account holds 0 rows, so this section was a title
              with a blank space under it — which reads as a failed fetch. Name what would
              populate it instead. */}
          {agent.slas.length === 0 ? (
            <div className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
              No SLA target covers this agent. Targets are created on the SLAs tab.
            </div>
          ) : (
          <div className="space-y-2">
            {agent.slas.map((sla, i) => {
              const statusColors = {
                met: { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200' },
                'at-risk': { bg: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200' },
                breached: { bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200' },
              };
              const colors = statusColors[sla.status];
              return (
                <div key={i} className={`flex items-center justify-between p-3 rounded-lg border ${colors.bg} ${colors.border}`}>
                  <div>
                    <div className="text-sm font-medium text-slate-800">{sla.name}</div>
                    <div className="text-[10px] text-slate-500">Target: {sla.target}{sla.name.includes('%') || sla.name.includes('Rate') ? '%' : ''}</div>
                  </div>
                  <div className="text-right">
                    <div className={`text-lg font-bold ${colors.text}`}>
                      {sla.current.toFixed(sla.current < 10 ? 2 : 1)}{sla.name.includes('%') || sla.name.includes('Availability') ? '%' : 'ms'}
                    </div>
                    <div className={`text-[10px] font-semibold uppercase ${colors.text}`}>{sla.status}</div>
                  </div>
                </div>
              );
            })}
          </div>
          )}
        </div>

        {/* Recent Incidents */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Recent Incidents</div>
            {/* "0 open" is suppressed when there are no incidents at all: a count of zero
                open out of zero total is not an all-clear, and printing it beside an empty
                list invited the reader to treat "no rows" as "nothing wrong". */}
            {agent.incidents.length > 0 && (
              <span className="text-[10px] text-slate-400">{agent.incidents.filter(i => !i.resolved).length} open</span>
            )}
          </div>
          {/* Same as SLAs above: an empty header read as a broken fetch. The incident store
              on this account answers and holds 0 rows, so this is the normal state. */}
          {agent.incidents.length === 0 ? (
            <div className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
              No incident references this agent in the last 30 days.
            </div>
          ) : (
          <div className="space-y-2 max-h-48 overflow-y-auto">
            {agent.incidents.slice(0, 5).map((incident) => {
              const severityColors = {
                critical: 'bg-rose-100 text-rose-700',
                high: 'bg-orange-100 text-orange-700',
                medium: 'bg-amber-100 text-amber-700',
                low: 'bg-slate-100 text-slate-600',
              };
              return (
                <div key={incident.id} className={`flex items-center justify-between p-2.5 rounded-lg border ${incident.resolved ? 'bg-slate-50 border-slate-100' : 'bg-white border-slate-200'}`}>
                  <div className="flex items-center gap-2">
                    <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded uppercase ${severityColors[incident.severity]}`}>
                      {incident.severity}
                    </span>
                    <span className={`text-xs ${incident.resolved ? 'text-slate-500' : 'text-slate-800'}`}>{incident.title}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-slate-400">{new Date(incident.timestamp).toLocaleDateString()}</span>
                    {incident.resolved ? (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium">Resolved</span>
                    ) : (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-medium">Open</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          )}
        </div>

        {/* Runbook Quick Launch */}
        {/* Hidden entirely when there is no runbook. Live agents now carry an empty
            runbookUrl (the runtime payload has no such field), and an <a href=""> renders
            a fully-styled "Open Runbook" button that silently reloads the page - a dead
            control that looks operational. */}
        {agent.runbookUrl ? (
        <div className="flex items-center justify-between p-4 rounded-lg bg-blue-50 border border-blue-200">
          <div>
            <div className="text-sm font-semibold text-blue-900">Runbook</div>
            <div className="text-[10px] text-blue-700">Quick access to operational procedures</div>
          </div>
          <a
            href={agent.runbookUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors flex items-center gap-1.5"
          >
            <Icon name="book-open" className="w-4 h-4" />
            Open Runbook
          </a>
        </div>
        ) : (
          <div className="flex items-center justify-between p-4 rounded-lg bg-slate-50 border border-slate-200">
            <div>
              <div className="text-sm font-semibold text-slate-700">Runbook</div>
              <div className="text-[10px] text-slate-500">No runbook is linked for this agent</div>
            </div>
          </div>
        )}

        {/* Actions — demo controls, not yet wired to a backend */}
        <div className="pt-4 border-t border-slate-200">
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled
              title="Demo — pause is not yet wired to a backend"
              className="flex-1 px-4 py-2 text-sm font-medium text-white bg-amber-500 rounded-lg opacity-50 cursor-not-allowed flex items-center justify-center gap-2"
            >
              <Icon name="pause-circle" className="w-4 h-4" />
              Pause Agent
            </button>
            <button
              type="button"
              disabled
              title="Demo — restart is not yet wired to a backend"
              className="flex-1 px-4 py-2 text-sm font-medium text-white bg-emerald-600 rounded-lg opacity-50 cursor-not-allowed flex items-center justify-center gap-2"
            >
              <Icon name="arrow-path" className="w-4 h-4" />
              Restart
            </button>
            <button
              type="button"
              disabled
              title="Demo — diagnostics are not yet wired to a backend"
              className="flex-1 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 rounded-lg opacity-50 cursor-not-allowed flex items-center justify-center gap-2"
            >
              <Icon name="beaker" className="w-4 h-4" />
              Run Diagnostic
            </button>
          </div>
          <div className="mt-2 text-[10px] text-slate-400 italic">
            Agent lifecycle actions are a demo preview and are not yet connected.
          </div>
        </div>
      </div>
    </Drawer>
  );
}

// ============================================================================
// Loading Skeletons
// ============================================================================

function KpiSkeleton() {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 animate-pulse">
      <div className="h-3 w-16 bg-slate-200 rounded mb-2" />
      <div className="h-6 w-12 bg-slate-200 rounded" />
    </div>
  );
}

function AgentCardSkeleton() {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 animate-pulse">
      <div className="flex items-start justify-between mb-3">
        <div className="flex items-center gap-2">
          <div className="w-4 h-4 bg-slate-200 rounded" />
          <div className="w-2 h-2 bg-slate-200 rounded-full" />
          <div className="h-4 w-16 bg-slate-200 rounded" />
        </div>
        <div className="h-4 w-10 bg-slate-200 rounded" />
      </div>
      <div className="space-y-3">
        <div>
          <div className="h-4 w-32 bg-slate-200 rounded mb-1" />
          <div className="h-3 w-20 bg-slate-200 rounded" />
        </div>
        <div className="flex items-center justify-between">
          <div className="w-16 h-6 bg-slate-200 rounded" />
          <div className="text-right">
            <div className="h-4 w-12 bg-slate-200 rounded mb-1" />
            <div className="h-2 w-16 bg-slate-200 rounded" />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100">
          <div>
            <div className="h-4 w-10 bg-slate-200 rounded mb-1" />
            <div className="h-2 w-14 bg-slate-200 rounded" />
          </div>
          <div>
            <div className="h-4 w-14 bg-slate-200 rounded mb-1" />
            <div className="h-2 w-16 bg-slate-200 rounded" />
          </div>
        </div>
      </div>
    </div>
  );
}

function AgentRowSkeleton() {
  return (
    <tr className="border-t border-slate-100 animate-pulse">
      <td className="py-3 px-4"><div className="w-4 h-4 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-32 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-16 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-10 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-14 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-12 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-16 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-20 bg-slate-200 rounded" /></td>
      <td className="py-3 px-4"><div className="h-4 w-20 bg-slate-200 rounded" /></td>
    </tr>
  );
}

// ============================================================================
// Empty state
// ============================================================================

/**
 * Shown when the filters match nothing.
 *
 * The grid view previously had NO empty state at all — an unmatched filter rendered a
 * blank page with a "0 agents" counter, indistinguishable from a failed fetch. And the
 * table's copy ("Try adjusting your search or filter criteria") did not name the actual
 * reason: on this account every discovered agent resolves to UNKNOWN, so any of the three
 * health filters legitimately matches zero rows.
 */
function NoAgentsMatch({ statusFilter }: { statusFilter: AgentStatus | 'all' }) {
  // Narrowed in the conditional so `STATUS_CONFIG` is never indexed with 'all'.
  const healthLabel =
    statusFilter === 'healthy' || statusFilter === 'degraded' || statusFilter === 'down'
      ? STATUS_CONFIG[statusFilter].label
      : null;
  return (
    <div className="text-center py-12 text-slate-500">
      <Icon name="search" className="w-12 h-12 mx-auto mb-3 text-slate-300" />
      <div className="text-sm font-medium">No agents match these filters</div>
      <div className="text-xs max-w-md mx-auto mt-1">
        {healthLabel
          ? `No agent has a measured "${healthLabel}" status. An agent with no traffic has no health reading at all — choose "Unknown / no traffic" to list those.`
          : 'Try adjusting your search or filter criteria.'}
      </div>
    </div>
  );
}

// ============================================================================
// Main Component
// ============================================================================

export default function FleetHealth() {
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid');
  const [statusFilter, setStatusFilter] = useState<AgentStatus | 'all'>('all');
  const [providerFilter, setProviderFilter] = useState<CloudProvider | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState<SortField>('status');
  const [sortAsc, setSortAsc] = useState(true);
  const [selectedAgents, setSelectedAgents] = useState<Set<string>>(new Set());
  const [detailAgent, setDetailAgent] = useState<FleetAgent | null>(null);

  // Live data hooks
  const { kpis, loading: kpisLoading, source: kpisSource, refresh: refreshKpis } = useFleetStatus();
  const {
    agents: rawAgents,
    loading: agentsLoading,
    liveCount,
    demoCount,
    source: agentsSource,
    fetchedAt,
    refresh: refreshAgents,
  } = useFleetAgents({
    status: statusFilter,
    provider: providerFilter,
    search: searchQuery,
  });

  // Refetch on filter changes
  useEffect(() => {
    refreshAgents();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, providerFilter, searchQuery]);

  // Sort filtered agents (hooks handle filtering, we just sort)
  const filteredAgents = useMemo(() => {
    let result = [...rawAgents];

    // Sort
    result = result.sort((a, b) => {
      let cmp = 0;
      switch (sortField) {
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'status': {
          // Unknown sorts last: an unmeasured agent is not a finding, so it must not
          // outrank a real degradation in a risk-ordered list.
          const statusOrder: Record<AgentStatus, number> = { down: 0, degraded: 1, healthy: 2, unknown: 3 };
          cmp = statusOrder[a.status] - statusOrder[b.status];
          break;
        }
        // Unmeasured metrics sort LAST in both directions, and never enter the subtraction.
        // `null - 5` is -5 and `5 - null` is 5, so the old comparators silently treated an
        // unmeasured agent as the fastest and the most reliable in the fleet — it topped an
        // ascending latency sort and an ascending error-rate sort alike.
        case 'latency': {
          const al = a.latencyP99;
          const bl = b.latencyP99;
          if (typeof al !== 'number' || typeof bl !== 'number') return unmeasuredLast(al, bl);
          cmp = al - bl;
          break;
        }
        case 'errorRate': {
          const ae = a.errorRate;
          const be = b.errorRate;
          if (typeof ae !== 'number' || typeof be !== 'number') return unmeasuredLast(ae, be);
          cmp = ae - be;
          break;
        }
        case 'invocations': {
          // Unmeasured rows sort LAST in both directions, deliberately. `null - null === 0` and
          // `5 - null === 5`, so the raw subtraction ranked runtimes nobody measured as if they
          // were measured zeros — and reversing the sort then promoted them to the top as the
          // "quietest" agents. You cannot rank what was never measured.
          const av = a.invocations24h;
          const bv = b.invocations24h;
          const am = typeof av === 'number';
          const bm = typeof bv === 'number';
          if (!am && !bm) cmp = 0;
          else if (!am) return 1;
          else if (!bm) return -1;
          else cmp = av - bv;
          break;
        }
      }
      return sortAsc ? cmp : -cmp;
    });

    return result;
  }, [rawAgents, sortField, sortAsc]);

  // Determine overall data source for badge
  const dataSource = kpisSource === 'live' && agentsSource === 'live' ? 'live' :
    kpisSource === 'demo' && agentsSource === 'demo' ? 'demo' : 'mixed';

  // Selection handlers
  const toggleSelection = useCallback((id: string) => {
    setSelectedAgents(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    if (selectedAgents.size === filteredAgents.length) {
      setSelectedAgents(new Set());
    } else {
      setSelectedAgents(new Set(filteredAgents.map(a => a.id)));
    }
  }, [filteredAgents, selectedAgents.size]);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortAsc(!sortAsc);
    } else {
      setSortField(field);
      setSortAsc(true);
    }
  };

  // Refresh handler
  const handleRefresh = useCallback(() => {
    refreshKpis();
    refreshAgents();
  }, [refreshKpis, refreshAgents]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Fleet Health</h2>
            {/* SOURCE STRING CORRECTED. This said `source="CloudWatch"` with the detail
                "Live metrics from AWS CloudWatch", but the KPI row it sits over is
                predominantly `/govern/fleet/summary` — governance buckets (compliant /
                review_needed / blocked) relabelled by `kpiSemantics`, which CloudWatch has
                nothing to do with. Only the two right-hand cards and the agent list below
                come from CloudWatch, and those now carry their own CloudWatch badge. */}
            {dataSource === 'live' ? (
              <LiveDataBadge
                live={dataSource === 'live'}
                source="AVA fleet governance summary"
                detail="Live from /govern/fleet/summary (governance posture) plus /govern/agentcore/agent-metrics (CloudWatch AgentCore). The agent list below is badged separately."
              />
            ) : dataSource === 'mixed' ? (
              <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-600 border border-sky-200 cursor-help" title={`${liveCount} live agents, ${demoCount} demo agents`}>
                <span className="w-1 h-1 rounded-full bg-sky-500" />
                Mixed ({liveCount} live)
              </span>
            ) : (
              <MockDataBadge integration="CloudWatch / provider metrics" />
            )}
          </div>
          <p className="text-[11px] text-slate-500">
            Deep-dive fleet monitoring for SREs. Real-time health, metrics, and incident tracking across all agents.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleRefresh}
            disabled={kpisLoading || agentsLoading}
            className={`p-2 rounded-lg transition-colors bg-slate-100 text-slate-500 hover:bg-slate-200 disabled:opacity-50`}
            title="Refresh data"
          >
            <Icon name="arrow-path" className={`w-4 h-4 ${(kpisLoading || agentsLoading) ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={() => setViewMode('grid')}
            className={`p-2 rounded-lg transition-colors ${viewMode === 'grid' ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'}`}
            title="Grid View"
          >
            <Icon name="squares-2x2" className="w-4 h-4" />
          </button>
          <button
            onClick={() => setViewMode('table')}
            className={`p-2 rounded-lg transition-colors ${viewMode === 'table' ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'}`}
            title="Table View"
          >
            <Icon name="queue-list" className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* KPI Summary Row */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {kpisLoading ? (
          <>
            <KpiSkeleton />
            <KpiSkeleton />
            <KpiSkeleton />
            <KpiSkeleton />
            <KpiSkeleton />
            <KpiSkeleton />
          </>
        ) : (
          <>
            <StatCard label="Total Agents" value={kpis.total} />
            {/* Labels follow kpiSemantics. On the live path these buckets come from
                fleet/summary's GOVERNANCE tallies (compliant / review_needed /
                blocked) and say nothing about whether an agent is up — labelling them
                "Healthy %" and "Degraded" was a category error that reported 7 fake
                degradations, all of them agents flagged only because the backend
                hardcodes has_policy=False for classic Bedrock agents. */}
            {/* A null percentage is NOT graded. With `total === 0` the hook used to return
                0 and this ternary fell through to `danger`, so a fleet in which nothing was
                discovered rendered a rose "0%" — an outage claim manufactured out of an
                empty denominator. `null >= 90` and `null >= 70` are both false, which is
                exactly why the null must be caught before the comparison rather than
                relying on it. */}
            <StatCard
              label={kpis.kpiSemantics === 'governance' ? 'Policy compliant %' : 'Healthy %'}
              value={kpis.healthyPct === null ? NOT_MEASURED : `${kpis.healthyPct}%`}
              variant={
                kpis.healthyPct === null
                  ? 'muted'
                  : kpis.healthyPct >= 90
                    ? 'success'
                    : kpis.healthyPct >= 70
                      ? 'warning'
                      : 'danger'
              }
              sub={
                kpis.healthyPct === null
                  ? 'No agents discovered — no denominator'
                  : kpis.kpiSemantics === 'governance'
                    ? 'Governance posture, not runtime health'
                    : undefined
              }
            />
            <StatCard
              label={kpis.kpiSemantics === 'governance' ? 'Review needed' : 'Degraded'}
              value={kpis.degraded}
              variant={kpis.degraded > 0 ? 'warning' : 'default'}
            />
            {/* `success` when zero is wrong on the governance path: 0 blocked agents is
                not an all-clear, it is simply nothing blocked. Reserve green for a
                measured health reading. */}
            <StatCard
              label={kpis.kpiSemantics === 'governance' ? 'Blocked' : 'Down'}
              value={kpis.down}
              variant={
                kpis.down > 0
                  ? 'danger'
                  : kpis.kpiSemantics === 'governance'
                    ? 'default'
                    : 'success'
              }
            />
            {/* null means NOTHING was invoked, so there is no latency or error rate to
                average. These rendered "0ms" and "0.00%" — the error rate in SUCCESS
                GREEN — which read as perfect reliability for a fleet nothing has ever
                called. Unmeasured is neither good news nor bad: muted, em-dash. */}
            {/* These two ARE the CloudWatch cards — the only ones in this row. Their sub
                line names the feed so the corrected header badge ("AVA fleet governance
                summary") is not read as covering them. */}
            {/* "Avg Latency", not "Avg Latency p99". On the live path this is the mean of
                CloudWatch's `avg_latency_ms` across the agents that had invocations — there
                is no percentile anywhere in the runtime feed to average. */}
            <StatCard
              label="Avg Latency"
              value={kpis.avgLatency === null ? NOT_MEASURED : `${kpis.avgLatency}ms`}
              variant={kpis.avgLatency === null ? 'muted' : 'default'}
              sub={kpis.avgLatency === null ? 'Not measured — no agent was invoked' : 'Mean of per-runtime averages, 24h'}
            />
            <StatCard
              label="Avg Error Rate"
              value={kpis.avgErrorRate === null ? NOT_MEASURED : `${kpis.avgErrorRate}%`}
              variant={
                kpis.avgErrorRate === null
                  ? 'muted'
                  : parseFloat(kpis.avgErrorRate) > 2
                    ? 'danger'
                    : parseFloat(kpis.avgErrorRate) > 1
                      ? 'warning'
                      : 'success'
              }
              sub={kpis.avgErrorRate === null ? 'No invocations — no denominator' : 'CloudWatch AgentCore, 24h'}
            />
          </>
        )}
      </div>

      {/* Filters & Bulk Actions */}
      <div className="flex flex-wrap items-center gap-3">
        {/* Status Filter */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Status:</span>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as AgentStatus | 'all')}
            className="px-2 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
          >
            <option value="all">All</option>
            <option value="healthy">Healthy</option>
            <option value="degraded">Degraded</option>
            <option value="down">Down</option>
            {/* The `unknown` status has existed in the data since idle runtimes stopped
                being reported as outages, but it was missing from this list — so every one
                of the 36 discovered agents (all UNKNOWN, because the CloudWatch health
                probe returns no datapoints) was unreachable by filter, and picking any of
                the three options above emptied the grid in a way that reads as a broken
                fetch rather than as "none of them has a measured health status". */}
            <option value="unknown">Unknown / no traffic</option>
          </select>
        </div>

        {/* Provider Filter */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Provider:</span>
          <select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value as CloudProvider | 'all')}
            className="px-2 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
          >
            <option value="all">All</option>
            <option value="AWS">AWS</option>
            <option value="Azure">Azure</option>
            <option value="GCP">GCP</option>
          </select>
        </div>

        {/* Search */}
        <div className="flex items-center gap-2 flex-1 max-w-xs">
          <Icon name="search" className="w-4 h-4 text-slate-400" />
          <input
            type="text"
            placeholder="Search by name or owner..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="flex-1 px-2 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
          />
        </div>

        {/* Sort */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Sort:</span>
          <select
            value={sortField}
            onChange={(e) => handleSort(e.target.value as SortField)}
            className="px-2 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
          >
            <option value="status">Status</option>
            <option value="name">Name</option>
            <option value="latency">Latency</option>
            <option value="errorRate">Error Rate</option>
            <option value="invocations">Invocations</option>
          </select>
          <button
            onClick={() => setSortAsc(!sortAsc)}
            className="p-1.5 text-slate-500 hover:bg-slate-100 rounded transition-colors"
            title={sortAsc ? 'Ascending' : 'Descending'}
          >
            <Icon name={sortAsc ? 'chevron-up' : 'chevron-down'} className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1" />

        {/* Bulk Actions — demo controls, not yet wired to a backend */}
        {selectedAgents.size > 0 && (
          <div className="flex items-center gap-2 px-3 py-1.5 bg-blue-50 border border-blue-200 rounded-lg">
            <span className="text-xs font-medium text-blue-700">{selectedAgents.size} selected</span>
            <div className="w-px h-4 bg-blue-200" />
            <button
              type="button"
              disabled
              title="Demo — bulk pause is not yet wired to a backend"
              className="px-2 py-1 text-[10px] font-medium text-amber-700 bg-amber-100 rounded flex items-center gap-1 opacity-50 cursor-not-allowed"
            >
              <Icon name="pause-circle" className="w-3 h-3" />
              Pause
            </button>
            <button
              type="button"
              disabled
              title="Demo — bulk restart is not yet wired to a backend"
              className="px-2 py-1 text-[10px] font-medium text-emerald-700 bg-emerald-100 rounded flex items-center gap-1 opacity-50 cursor-not-allowed"
            >
              <Icon name="arrow-path" className="w-3 h-3" />
              Restart
            </button>
            <button
              type="button"
              disabled
              title="Demo — bulk diagnostics are not yet wired to a backend"
              className="px-2 py-1 text-[10px] font-medium text-blue-700 bg-blue-100 rounded flex items-center gap-1 opacity-50 cursor-not-allowed"
            >
              <Icon name="beaker" className="w-3 h-3" />
              Diagnostic
            </button>
            <span className="text-[9px] text-slate-400 italic">Demo</span>
            <button
              type="button"
              onClick={() => setSelectedAgents(new Set())}
              className="p-1 text-slate-500 hover:bg-slate-100 rounded transition-colors"
              title="Clear selection"
            >
              <Icon name="x-mark" className="w-3 h-3" />
            </button>
          </div>
        )}

        <span className="text-xs text-slate-500 flex items-center gap-1.5">
          {agentsLoading ? 'Loading...' : `${filteredAgents.length} agents`}
          {!agentsLoading && liveCount > 0 && (
            <>
              <span className="text-emerald-600">({liveCount} live)</span>
              {/* The CloudWatch attribution lives HERE, on the list it actually describes.
                  The header badge above covers the governance summary; these rows are
                  per-runtime CloudWatch AgentCore metrics and nothing else. */}
              <LiveDataBadge
                /* `agentsSource`, NOT the combined `dataSource`: this badge describes the
                   CloudWatch agent rows only. The header badge above owns the governance
                   summary. Borrowing one payload's flag for another is the defect class
                   this whole pass is about. */
                live={agentsSource === 'live'}
                source="CloudWatch AgentCore"
                detail={`${liveCount} runtimes from /govern/agentcore/agent-metrics (AWS/Bedrock-AgentCore, 24h). Per-agent latency and error rate are shown only where the runtime had invocations to measure.`}
              />
            </>
          )}
        </span>
      </div>

      {/* Agent Display */}
      {viewMode === 'grid' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {agentsLoading ? (
            <>
              <AgentCardSkeleton />
              <AgentCardSkeleton />
              <AgentCardSkeleton />
              <AgentCardSkeleton />
              <AgentCardSkeleton />
              <AgentCardSkeleton />
              <AgentCardSkeleton />
              <AgentCardSkeleton />
            </>
          ) : filteredAgents.length === 0 ? (
            // col-span-full so the message centres across the grid instead of sitting in
            // the first cell. The grid view had no empty state before this.
            <div className="col-span-full">
              <NoAgentsMatch statusFilter={statusFilter} />
            </div>
          ) : (
            filteredAgents.map((agent) => (
              <AgentCard
                key={agent.id}
                agent={agent}
                selected={selectedAgents.has(agent.id)}
                onSelect={toggleSelection}
                onClick={setDetailAgent}
              />
            ))
          )}
        </div>
      ) : (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 overflow-hidden">
          <table className="w-full">
            <thead>
              <tr className="bg-slate-50/50 text-[10px] text-slate-500 uppercase tracking-wide">
                <th className="py-3 px-4 text-left">
                  <input
                    type="checkbox"
                    checked={selectedAgents.size === filteredAgents.length && filteredAgents.length > 0}
                    onChange={selectAll}
                    disabled={agentsLoading}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                </th>
                <th className="py-3 px-4 text-left font-medium cursor-pointer hover:text-slate-700" onClick={() => handleSort('name')}>
                  Name {sortField === 'name' && (sortAsc ? '↑' : '↓')}
                </th>
                <th className="py-3 px-4 text-left font-medium cursor-pointer hover:text-slate-700" onClick={() => handleSort('status')}>
                  Status {sortField === 'status' && (sortAsc ? '↑' : '↓')}
                </th>
                <th className="py-3 px-4 text-left font-medium">Provider</th>
                {/* Not "Latency p99": one column serves both sources and only the seeded
                    agents carry a percentile. The tooltip says which is which. */}
                <th
                  className="py-3 px-4 text-left font-medium cursor-pointer hover:text-slate-700"
                  onClick={() => handleSort('latency')}
                  title="Average latency for live CloudWatch AgentCore runtimes (the runtime feed exposes only avg_latency_ms); p99 for seeded demo agents."
                >
                  Latency {sortField === 'latency' && (sortAsc ? '↑' : '↓')}
                </th>
                <th className="py-3 px-4 text-left font-medium cursor-pointer hover:text-slate-700" onClick={() => handleSort('errorRate')}>
                  Error Rate {sortField === 'errorRate' && (sortAsc ? '↑' : '↓')}
                </th>
                <th className="py-3 px-4 text-left font-medium cursor-pointer hover:text-slate-700" onClick={() => handleSort('invocations')}>
                  24h Invocations {sortField === 'invocations' && (sortAsc ? '↑' : '↓')}
                </th>
                <th className="py-3 px-4 text-left font-medium">Last Incident</th>
                <th className="py-3 px-4 text-left font-medium">Owner</th>
              </tr>
            </thead>
            <tbody>
              {agentsLoading ? (
                <>
                  <AgentRowSkeleton />
                  <AgentRowSkeleton />
                  <AgentRowSkeleton />
                  <AgentRowSkeleton />
                  <AgentRowSkeleton />
                </>
              ) : (
                filteredAgents.map((agent) => (
                  <AgentRow
                    key={agent.id}
                    agent={agent}
                    selected={selectedAgents.has(agent.id)}
                    onSelect={toggleSelection}
                    onClick={setDetailAgent}
                  />
                ))
              )}
            </tbody>
          </table>
          {!agentsLoading && filteredAgents.length === 0 && (
            <NoAgentsMatch statusFilter={statusFilter} />
          )}
        </div>
      )}

      {/* Agent Detail Drawer */}
      <AgentDetailDrawer agent={detailAgent} fetchedAt={fetchedAt} onClose={() => setDetailAgent(null)} />
    </div>
  );
}
