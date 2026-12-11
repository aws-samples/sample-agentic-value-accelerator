/**
 * AgentCoreObservability — comprehensive AgentCore observability dashboard
 *
 * Provides 4 tabs of live monitoring data for AWS AgentCore deployments:
 * - Runtime: agent invocations, latency, errors, resource usage
 * - Gateway: API Gateway metrics per gateway/endpoint
 * - Memory: memory store operations and performance
 * - Traces: distributed trace list with filtering
 *
 * Uses live AWS CloudWatch + X-Ray data with auto-refresh.
 */

import { useState, useEffect, useMemo } from 'react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from 'recharts';
import type { Formatter, ValueType, NameType } from 'recharts/types/component/DefaultTooltipContent';
import { governAgentCoreApi } from '../../api/client';
import type {
  AwsAgentRuntimeMetricsResponse,
  AwsResourceUsageResponse,
  AwsGatewayMetricsResponse,
  AwsMemoryMetricsResponse,
  AwsAgentTracesResponse,
} from '../../api/client';
import { Icon } from './icons';
import { LiveDataBadge } from './DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from './KpiProvenance';
import GovernPageLayout from './GovernPageLayout';
import StatCard from './StatCard';
import { usePollingKey } from './usePollingKey';
import { useDataSources } from './DataSourceContext';
import ObservabilitySetupPanel from './ObservabilitySetupPanel';

type TabId = 'runtime' | 'gateway' | 'memory' | 'traces' | 'llm';

interface Tab {
  id: TabId;
  label: string;
  icon: string;
}

const TABS: Tab[] = [
  { id: 'runtime', label: 'Runtime', icon: 'cpu-chip' },
  { id: 'gateway', label: 'Gateway', icon: 'arrow-right-on-rectangle' },
  { id: 'memory', label: 'Memory', icon: 'circle-stack' },
  { id: 'traces', label: 'Traces', icon: 'chart-line' },
  { id: 'llm', label: 'LLM Calls', icon: 'sparkles' },
];

const compact = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : `${n}`;
const pct = (n: number) => `${n.toFixed(1)}%`;
const ms = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`;

/**
 * Per-agent runtime metrics are `number | null` BY DESIGN (see `AwsAgentRuntimeMetric`):
 * `null` means "the CloudWatch series was queried and answered with no datapoints", `0`
 * means "measured, and it is zero". `|| 0` collapsed the two, so an unmeasured runtime
 * rendered an authoritative "0" — and for `errors` a reassuring one. These helpers keep
 * the distinction: a measured `0` still renders as `0`.
 */
const measuredNum = (n: number | null | undefined) =>
  typeof n === 'number' ? n.toLocaleString() : NOT_MEASURED;
const measuredMs = (n: number | null | undefined) =>
  typeof n === 'number' ? ms(n) : NOT_MEASURED;

/**
 * Sums only the contributors that actually answered, and reports the split so the caller
 * can publish the figure as a FLOOR (`≥`) rather than as a complete total. Never silently
 * treats a missing contributor as a zero one.
 */
function sumMeasured(values: (number | null | undefined)[]) {
  let total = 0;
  let measured = 0;
  for (const v of values) {
    if (typeof v === 'number') { total += v; measured += 1; }
  }
  return { total, measured, missing: values.length - measured, any: measured > 0 };
}

/** Floor-aware headline: `—` when nothing answered, `≥N` when only part of the fleet did. */
const floorValue = (s: ReturnType<typeof sumMeasured>) =>
  s.any ? `${s.missing > 0 ? '≥' : ''}${compact(s.total)}` : NOT_MEASURED;

/** `N of M agents measured` — the denominator disclosure this repo puts beside a floor. */
const coverageSub = (s: ReturnType<typeof sumMeasured>) =>
  s.missing > 0
    ? `${s.measured} of ${s.measured + s.missing} agents measured · ${s.missing} unmeasured`
    : `${s.measured} of ${s.measured} agents measured`;

/**
 * Unweighted mean over ONLY the contributors that published a datapoint, plus the
 * measured/total split so the caller can disclose the denominator.
 *
 * This is the `sumMeasured` sibling for averages, and it exists because
 * `reduce((s, x) => s + (x.field || 0), 0) / arr.length` is the dangerous form: a
 * contributor that measured nothing adds 0 to the numerator and a full unit to the
 * denominator, so a latency average renders FASTER than reality by exactly the amount
 * nobody measured. Excluded from both, not defaulted into one.
 *
 * The test is `typeof === 'number'`, never truthiness, so a MEASURED 0 is in the
 * population and still averages in as 0.
 */
export function avgMeasured(values: (number | null | undefined)[]) {
  const pop = values.filter((v): v is number => typeof v === 'number');
  return {
    /**
     * `number | null`, and the null is the point: no contributor published this series, so
     * no average exists. Returning 0 here would claim the best latency physically possible.
     */
    value: pop.length > 0 ? pop.reduce((sum, v) => sum + v, 0) / pop.length : null,
    measured: pop.length,
    total: values.length,
    missing: values.length - pop.length,
  };
}

/**
 * `N of M <unit> measured` beside a partial average — the three-bucket disclosure
 * (`measured + unmeasured == total`) so a mean over a subset never reads as a fleet mean.
 */
export const avgCoverageSub = (a: ReturnType<typeof avgMeasured>, unit: string) =>
  a.missing > 0
    ? `${a.measured} of ${a.total} ${unit} measured · ${a.missing} unmeasured`
    : `${a.measured} of ${a.total} ${unit} measured`;

/**
 * `client.ts` still types `ResourceUsageMetric.cpu_vcpu_hours` / `memory_gb_hours` as a
 * non-nullable `number`, but the backend now emits `null` for a family CloudWatch
 * published no datapoint for (see `ResourceUsageMetric` in models/govern_agentcore.py).
 * The declaration is the stale half of the contract; the WIRE is what renders. Reading
 * through this lens keeps the runtime null visible to code tsc has been told cannot see
 * it — and crucially `0 + null === 0` in JavaScript, so every arithmetic path over these
 * fields silently converts "not measured" into "measured idle" unless the null is caught
 * first.
 */
export const nullableNum = (v: number | null | undefined): number | null =>
  typeof v === 'number' ? v : null;

/** One Resource Usage chart row. Null CPU/memory draws NO bar, which is the honest mark. */
export interface ResourceChartRow {
  name: string;
  cpu: number | null;
  memory: number | null;
}

/**
 * `parseFloat((r.cpu_vcpu_hours || 0).toFixed(2))` rendered a 0-height bar for a resource
 * whose vCPU-hours series published nothing, inside a card badged
 * `LiveDataBadge source="CloudWatch"` — a measured claim of zero consumption over a read
 * that measured nothing. Recharts omits the bar entirely for `null`, and the captions
 * publish the measured/total split so a short chart cannot be read as a quiet fleet.
 * A MEASURED 0 still produces a real `0` and still sits in the coverage numerator.
 */
export function toResourceChartRow(r: {
  name?: string | null;
  resource?: string | null;
  cpu_vcpu_hours?: number | null;
  memory_gb_hours?: number | null;
}): ResourceChartRow {
  const displayName = r.name || r.resource || 'Unknown';
  const round2 = (v: number | null) => (v === null ? null : parseFloat(v.toFixed(2)));
  return {
    name: displayName.length > 20 ? displayName.substring(0, 20) + '...' : displayName,
    cpu: round2(nullableNum(r.cpu_vcpu_hours)),
    memory: round2(nullableNum(r.memory_gb_hours)),
  };
}

interface AgentCoreObservabilityContentProps {
  days?: number;
  /** Reports aggregate liveness (any section .live) up to the page layout badge. */
  onLiveChange?: (live: boolean) => void;
}

export function AgentCoreObservabilityContent({ days = 7, onLiveChange }: AgentCoreObservabilityContentProps) {
  const [activeTab, setActiveTab] = useState<TabId>('runtime');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Data states
  const [runtimeData, setRuntimeData] = useState<AwsAgentRuntimeMetricsResponse | null>(null);
  const [resourceData, setResourceData] = useState<AwsResourceUsageResponse | null>(null);
  const [gatewayData, setGatewayData] = useState<AwsGatewayMetricsResponse | null>(null);
  const [memoryData, setMemoryData] = useState<AwsMemoryMetricsResponse | null>(null);
  const [tracesData, setTracesData] = useState<AwsAgentTracesResponse | null>(null);
  // `total_count` is the real window total (Logs Insights count); `invocations` is the
  // capped detail list. `total_count_is_window` is false when the backend could not
  // establish the window total — then total_count is only the fetched-sample size.
  const [llmData, setLlmData] = useState<{
    invocations: any[];
    total_count: number;
    returned_count?: number;
    total_count_is_window?: boolean;
    live: boolean;
  } | null>(null);

  // Trace filters
  const [traceFilter, setTraceFilter] = useState({
    operation: '',
    agent: '',
    errorOnly: false,
  });
  const [expandedTrace, setExpandedTrace] = useState<string | null>(null);

  const pollingKey = usePollingKey(60_000); // Auto-refresh every 60s
  const { updateSource } = useDataSources();

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    setError(null);

    Promise.all([
      governAgentCoreApi.agentMetrics(days),
      governAgentCoreApi.resourceUsage(days),
      governAgentCoreApi.gatewayMetrics(days),
      governAgentCoreApi.memoryMetrics(days),
      governAgentCoreApi.traces(days, 100),
      governAgentCoreApi.modelInvocations(days * 24, 50),
    ])
      .then(([runtime, resource, gateway, memory, traces, llm]) => {
        if (!mounted) return;
        setRuntimeData(runtime);
        setResourceData(resource);
        setGatewayData(gateway);
        setMemoryData(memory);
        setTracesData(traces);
        setLlmData(llm);

        // Honesty gate: the page-level badge must reflect real liveness, not claim
        // "Live" unconditionally. Surface true only when a section actually returned live data.
        onLiveChange?.(Boolean(
          runtime?.live || gateway?.live || memory?.live || traces?.live || resource?.live || llm?.live
        ));

        // Register data sources as connected
        updateSource('aws-agentcore-metrics', {
          name: 'AgentCore Runtime Metrics',
          provider: 'aws',
          status: runtime?.live ? 'live' : 'demo',
          lastFetch: Date.now(),
          description: 'CloudWatch AWS/Bedrock-AgentCore metrics',
        });
        updateSource('aws-agentcore-gateway', {
          name: 'AgentCore Gateway Metrics',
          provider: 'aws',
          status: gateway?.live ? 'live' : 'demo',
          lastFetch: Date.now(),
          description: 'API Gateway invocation metrics',
        });
        updateSource('aws-agentcore-memory', {
          name: 'AgentCore Memory Metrics',
          provider: 'aws',
          status: memory?.live ? 'live' : 'demo',
          lastFetch: Date.now(),
          description: 'Memory store operations',
        });
        updateSource('aws-agentcore-traces', {
          name: 'AgentCore Traces',
          provider: 'aws',
          status: traces?.live ? 'live' : 'demo',
          lastFetch: Date.now(),
          description: 'X-Ray / CloudWatch distributed traces',
        });
      })
      .catch(err => {
        if (!mounted) return;
        setError(err.message || 'Failed to load AgentCore observability data');
        updateSource('aws-agentcore-metrics', {
          name: 'AgentCore Runtime Metrics',
          provider: 'aws',
          status: 'error',
          error: err.message,
        });
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });

    return () => { mounted = false; };
  }, [days, pollingKey, updateSource, onLiveChange]);

  // Runtime tab KPIs
  const runtimeKPIs = useMemo(() => {
    if (!runtimeData?.by_agent) return null;
    // `+ (x || 0)` summed an unmeasured runtime in as a measured zero, which both
    // fabricated a datapoint and diluted every rate computed from the total. Sum only the
    // runtimes that answered and carry the split, so the headline reads as a floor.
    const invocations = sumMeasured(runtimeData.by_agent.map(a => a.invocations));
    const errors = sumMeasured(runtimeData.by_agent.map(a => a.errors));
    const sessions = sumMeasured(runtimeData.by_agent.map(a => a.sessions));

    // Invocation-weighted mean over the runtimes that measured BOTH a latency and a
    // weight. Before, a null latency against a measured invocation count contributed 0ms
    // to the numerator and its full weight to the denominator — dragging the fleet
    // average down by exactly the amount that was never measured.
    const latencyPop = runtimeData.by_agent.filter(
      a => typeof a.avg_latency_ms === 'number' && typeof a.invocations === 'number'
    );
    const latencyWeight = latencyPop.reduce((sum, a) => sum + (a.invocations as number), 0);
    const avgLatency = latencyWeight > 0
      ? latencyPop.reduce((sum, a) => sum + (a.avg_latency_ms as number) * (a.invocations as number), 0) / latencyWeight
      : null;

    // A rate needs numerator and denominator over the SAME population. `null` — not 0 —
    // when no runtime measured both: "no error rate was measured" is not "0% errors".
    const ratePop = runtimeData.by_agent.filter(
      a => typeof a.errors === 'number' && typeof a.invocations === 'number'
    );
    const rateDenominator = ratePop.reduce((sum, a) => sum + (a.invocations as number), 0);
    const rateNumerator = ratePop.reduce((sum, a) => sum + (a.errors as number), 0);
    const errorRate = rateDenominator > 0 ? (rateNumerator / rateDenominator) * 100 : null;

    // There is deliberately no throttleRate here. `AWS/Bedrock-AgentCore` publishes no
    // throttle dimension for agent runtimes, so no agent-level throttle figure exists to
    // report. This used to be `const throttleRate = 0` with a "placeholder" comment,
    // rendered through `pct()` as "0.0%" in a StatCard whose variant resolved to `success`
    // (because `0 > 5` is false) — a green all-clear that an operator reads as "AgentCore
    // has never throttled us". Throttles ARE measured per gateway; see gatewayKPIs.
    return { invocations, errors, sessions, avgLatency, errorRate, rateNumerator, rateDenominator };
  }, [runtimeData]);

  // Gateway tab KPIs
  const gatewayKPIs = useMemo(() => {
    if (!gatewayData?.by_gateway) return null;
    // Sum from by_gateway since totals may be null
    const totalInvocations = gatewayData.total_invocations ??
      gatewayData.by_gateway.reduce((sum, g) => sum + (g.invocations || 0), 0);
    const totalThrottles = gatewayData.by_gateway.reduce((sum, g) => sum + (g.throttles || 0), 0);
    const totalErrors = gatewayData.total_errors ??
      gatewayData.by_gateway.reduce((sum, g) => sum + (g.system_errors || 0) + (g.user_errors || 0), 0);
    // Field names: latency_avg_ms, duration_avg_ms, target_execution_time_avg_ms — and all
    // three are OPTIONAL on `AwsGatewayMetric`, because CloudWatch publishes no latency
    // datapoint for a gateway that served no traffic in the window.
    //
    // Each of these was `reduce((sum, g) => sum + (g.latency_avg_ms || 0), 0) /
    // by_gateway.length`: a gateway with no published latency contributed 0ms to the
    // numerator and its full weight to the denominator, so the fleet "Avg Latency" and
    // "Avg Target Exec" StatCards rendered FASTER than reality by exactly the amount nobody
    // measured — under a `LiveDataBadge source="CloudWatch"`, i.e. a derived number wearing
    // a Live badge. This is the same defect the Runtime tab's `latencyPop` already fixes
    // above, so it reuses the same mechanism (`avgMeasured`) rather than inventing a second
    // one, and carries the measured/total split through to the tile.
    const avgLatency = avgMeasured(gatewayData.by_gateway.map(g => g.latency_avg_ms));
    const avgDuration = avgMeasured(gatewayData.by_gateway.map(g => g.duration_avg_ms));
    const avgTargetExecution = avgMeasured(gatewayData.by_gateway.map(g => g.target_execution_time_avg_ms));
    // A rate needs a measured denominator. This was `totalInvocations > 0 ? ... : 0`, so an
    // empty window produced `0`, which the StatCard rendered as "0.0%" with
    // `errorRate > 2 ? 'danger' : 'success'` resolving to emerald `success` (because
    // `0 > 2` is false) — a green all-clear manufactured out of a read that measured
    // nothing. Exactly the pattern deleted from the Runtime tab's throttle tile above.
    // `null` means "no error rate was measured"; it does not mean "0% errors". A measured
    // 0% still computes as 0 and still renders green, which is the correct half to keep.
    const errorRate = totalInvocations > 0 ? (totalErrors / totalInvocations) * 100 : null;
    // The ONE throttle rate this file can state honestly: a measured gateway throttle count
    // over a measured gateway invocation count. `null` — not 0 — when there is no
    // denominator, because "no gateway invocations in the window" is not "0% throttled".
    // Deliberately NOT surfaced on the Runtime tab: the population is gateways, and
    // presenting it beside per-agent invocation counts would imply agent coverage it has
    // none of.
    const throttleRate = totalInvocations > 0 ? (totalThrottles / totalInvocations) * 100 : null;

    return { totalInvocations, totalThrottles, totalErrors, avgLatency, avgDuration, avgTargetExecution, errorRate, throttleRate };
  }, [gatewayData]);

  // Memory tab KPIs
  const memoryKPIs = useMemo(() => {
    if (!memoryData?.by_memory) return null;
    // Sum invocations from by_memory since total_invocations may be null
    const totalInvocations = memoryData.total_invocations ??
      memoryData.by_memory.reduce((sum, m) => sum + (m.invocations || 0), 0);
    const totalErrors = memoryData.by_memory.reduce((sum, m) => sum + (m.system_errors || 0) + (m.user_errors || 0), 0);
    const totalCreations = memoryData.by_memory.reduce((sum, m) => sum + (m.creation_count || 0), 0);
    // Field is latency_avg_ms, not avg_latency_ms — and it is OPTIONAL on `AwsMemoryMetric`.
    // This was `reduce((sum, m) => sum + (m.latency_avg_ms || 0), 0) / by_memory.length`, so
    // a memory store for which CloudWatch published no latency datapoint added 0ms to the
    // numerator and a full unit to the denominator: the "Avg Latency" tile under the
    // `LiveDataBadge source="AgentCore CloudWatch"` read faster than the measured stores
    // actually were. Same `avgMeasured` population filter as the gateway tab.
    const avgLatency = avgMeasured(memoryData.by_memory.map(m => m.latency_avg_ms));

    return { totalInvocations, totalErrors, totalCreations, avgLatency };
  }, [memoryData]);

  // LLM tab: sampled latency average.
  // This was computed inline in the StatCard as
  // `invocations.reduce((sum, i) => sum + (i.latency_ms || 0), 0) / invocations.length`,
  // which is the same dilution as the gateway and memory averages: a Bedrock invocation
  // record that carries no `latency_ms` (some model dialects omit it, and the field is
  // `any` here so a non-numeric also fell through `|| 0`) contributed 0ms to the numerator
  // and a full unit to the denominator. The sampled average therefore read FASTER than the
  // sample was, with `: 0` on the empty branch printing a literal "0ms" for a sample that
  // measured nothing at all. Average over the records that actually carry a number; a
  // record whose measured latency IS 0 stays in the population.
  const llmLatency = useMemo(() => {
    if (!llmData) return null;
    return avgMeasured(
      llmData.invocations.map(i => (typeof i.latency_ms === 'number' ? i.latency_ms : null))
    );
  }, [llmData]);

  // Resource usage chart data
  const resourceChartData = useMemo(() => {
    if (!resourceData?.by_resource) return [];
    return resourceData.by_resource.map(toResourceChartRow);
  }, [resourceData]);

  /** `N of M resources measured` per family, for the two Resource Usage chart captions. */
  const resourceCoverage = useMemo(() => {
    const rows = resourceData?.by_resource ?? [];
    return {
      total: rows.length,
      cpu: rows.filter(r => nullableNum(r.cpu_vcpu_hours) !== null).length,
      memory: rows.filter(r => nullableNum(r.memory_gb_hours) !== null).length,
    };
  }, [resourceData]);

  // Invocations by agent chart data
  const invocationChartData = useMemo(() => {
    if (!runtimeData?.by_agent) return [];
    return runtimeData.by_agent
      .filter(a => (a.invocations || 0) > 0)
      .sort((a, b) => (b.invocations || 0) - (a.invocations || 0))
      .slice(0, 10)
      .map(a => ({
        name: (a.runtime_name || 'Unknown').length > 15
          ? (a.runtime_name || 'Unknown').substring(0, 15) + '...'
          : (a.runtime_name || 'Unknown'),
        invocations: a.invocations || 0,
        errors: a.errors || 0,
        latency: Math.round(a.avg_latency_ms || 0),
      }));
  }, [runtimeData]);

  // Latency distribution chart data
  const latencyChartData = useMemo(() => {
    if (!runtimeData?.by_agent) return [];
    return runtimeData.by_agent
      .filter(a => (a.avg_latency_ms || 0) > 0)
      .sort((a, b) => (b.avg_latency_ms || 0) - (a.avg_latency_ms || 0))
      .slice(0, 10)
      .map(a => ({
        name: (a.runtime_name || 'Unknown').length > 15
          ? (a.runtime_name || 'Unknown').substring(0, 15) + '...'
          : (a.runtime_name || 'Unknown'),
        latency: Math.round(a.avg_latency_ms || 0),
      }));
  }, [runtimeData]);

  // Gateway operations chart
  const gatewayChartData = useMemo(() => {
    if (!gatewayData?.by_gateway) return [];
    return gatewayData.by_gateway
      .filter(g => (g.invocations || 0) > 0)
      .sort((a, b) => (b.invocations || 0) - (a.invocations || 0))
      .slice(0, 10)
      .map(g => ({
        name: (g.name || g.operation || 'Unknown').length > 15
          ? (g.name || g.operation || 'Unknown').substring(0, 15) + '...'
          : (g.name || g.operation || 'Unknown'),
        invocations: g.invocations || 0,
        errors: (g.system_errors || 0) + (g.user_errors || 0),
      }));
  }, [gatewayData]);

  // Filtered traces
  const filteredTraces = useMemo(() => {
    if (!tracesData) return [];
    return tracesData.traces.filter(t => {
      if (traceFilter.operation && !t.operation_name.toLowerCase().includes(traceFilter.operation.toLowerCase())) return false;
      if (traceFilter.agent && !t.agent_id.toLowerCase().includes(traceFilter.agent.toLowerCase())) return false;
      if (traceFilter.errorOnly && !t.error_type) return false;
      return true;
    });
  }, [tracesData, traceFilter]);

  // Unique operations and agents for filters
  const uniqueOperations = useMemo(() => {
    if (!tracesData) return [];
    return Array.from(new Set(tracesData.traces.map(t => t.operation_name))).sort();
  }, [tracesData]);

  const uniqueAgents = useMemo(() => {
    if (!tracesData) return [];
    return Array.from(new Set(tracesData.traces.map(t => t.agent_id))).sort();
  }, [tracesData]);

  if (loading && !runtimeData) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-slate-400">Loading observability data...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 p-4">
        <div className="flex items-start gap-2">
          <Icon name="exclamation-circle" className="w-5 h-5 text-rose-500 mt-0.5" />
          <div>
            <div className="font-medium text-rose-800">Failed to load observability data</div>
            <div className="text-sm text-rose-600 mt-1">{error}</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200">
        {TABS.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`
              flex items-center gap-2 px-4 py-2.5 text-sm font-medium transition-colors border-b-2 -mb-px
              ${activeTab === tab.id
                ? 'border-indigo-500 text-indigo-600'
                : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
              }
            `}
          >
            <Icon name={tab.icon as any} className="w-4 h-4" />
            {tab.label}
          </button>
        ))}
      </div>

      {/* Runtime Tab */}
      {activeTab === 'runtime' && (
        <div className="space-y-6">
          {/* KPI Strip.
            *
            * The strip carries its OWN badge. It used to carry none, while a
            * `LiveDataBadge source="CloudWatch AgentCore"` sat on the chart card directly
            * below it — so the five numbers read as one live block underneath a badge that
            * belonged to a different card. A strip that borrows a neighbour's provenance is
            * making a claim nobody attached to it. */}
          {runtimeKPIs && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <h3 className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
                  Runtime KPIs
                </h3>
                <LiveDataBadge source="CloudWatch AgentCore" live={Boolean(runtimeData?.live)} />
              </div>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
                <StatCard
                  label="Total Invocations"
                  value={floorValue(runtimeKPIs.invocations)}
                  sub={`${days}d window · ${coverageSub(runtimeKPIs.invocations)}`}
                  variant={runtimeKPIs.invocations.any ? 'info' : 'muted'}
                  size="sm"
                />
                <StatCard
                  label="Active Sessions"
                  value={floorValue(runtimeKPIs.sessions)}
                  sub={coverageSub(runtimeKPIs.sessions)}
                  variant={runtimeKPIs.sessions.any ? 'default' : 'muted'}
                  size="sm"
                />
                {/* Agent throttles are NOT MEASURED, and that is a different fact from zero
                  * throttles. `muted` + an em dash + the slate chip, so the tile is neither
                  * good news nor bad news. The measured gateway throttle count and rate live
                  * on the Gateway tab, over the gateway population they actually describe. */}
                <StatCard
                  label="Agent Throttles"
                  value={NOT_MEASURED}
                  sub={
                    <NotMeasuredChip
                      title={
                        'CloudWatch AWS/Bedrock-AgentCore publishes no throttle dimension for '
                        + 'agent runtimes, and GET /govern/agentcore/agent-metrics carries no '
                        + 'throttle field, so no agent-level throttle count or rate has been '
                        + 'measured. This tile previously showed a hardcoded "0.0%" in green. '
                        + 'Gateway throttles ARE measured — see the Gateway tab.'
                      }
                    />
                  }
                  variant="muted"
                  size="sm"
                />
                {/* `errorRate > 2 ? danger : success` resolved to a GREEN all-clear for a
                  * null rate, because `null > 2` is false. A rate nobody measured is
                  * neither good nor bad news — it is muted and marked. */}
                <StatCard
                  label="Error Rate"
                  value={runtimeKPIs.errorRate === null ? NOT_MEASURED : pct(runtimeKPIs.errorRate)}
                  sub={runtimeKPIs.errorRate === null
                    ? <NotMeasuredChip title="No runtime measured both an error count and an invocation count in this window, so no error rate exists to report. A green 0.0% here would be a fabricated all-clear." />
                    : `${runtimeKPIs.rateNumerator.toLocaleString()} of ${runtimeKPIs.rateDenominator.toLocaleString()} invocations${runtimeKPIs.errors.missing > 0 ? ` · ${runtimeKPIs.errors.missing} runtime(s) unmeasured` : ''}`}
                  variant={runtimeKPIs.errorRate === null ? 'muted' : runtimeKPIs.errorRate > 2 ? 'danger' : 'success'}
                  size="sm"
                />
                <StatCard
                  label="Avg Latency"
                  value={measuredMs(runtimeKPIs.avgLatency)}
                  variant={runtimeKPIs.avgLatency === null ? 'muted' : 'default'}
                  size="sm"
                />
              </div>
            </div>
          )}

          {/* Invocations & Latency Charts */}
          {invocationChartData.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-6">
              <div className="flex items-center gap-2 mb-4">
                <h3 className="text-sm font-semibold text-slate-900">Agent Performance Overview</h3>
                {runtimeData?.live && <LiveDataBadge source="CloudWatch AgentCore" />}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Invocations by Agent */}
                <div>
                  <div className="text-xs text-slate-500 mb-2 font-medium">Invocations by Agent</div>
                  <ResponsiveContainer width="100%" height={220}>
                    <BarChart data={invocationChartData} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis type="number" tick={{ fontSize: 10 }} />
                      <YAxis dataKey="name" type="category" tick={{ fontSize: 10 }} width={100} />
                      <Tooltip formatter={((value: number) => [value.toLocaleString(), 'Invocations']) as Formatter<ValueType, NameType>} />
                      <Bar dataKey="invocations" fill="#3b82f6" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>

                {/* Latency by Agent */}
                <div>
                  <div className="text-xs text-slate-500 mb-2 font-medium">Avg Latency by Agent (ms)</div>
                  <ResponsiveContainer width="100%" height={220}>
                    <BarChart data={latencyChartData} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis type="number" tick={{ fontSize: 10 }} />
                      <YAxis dataKey="name" type="category" tick={{ fontSize: 10 }} width={100} />
                      <Tooltip formatter={((value: number) => [`${value.toLocaleString()}ms`, 'Latency']) as Formatter<ValueType, NameType>} />
                      <Bar dataKey="latency" fill="#f59e0b" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          )}

          {/* Errors Breakdown */}
          {runtimeData?.by_agent && runtimeData.by_agent.some(a => (a.errors || 0) > 0) && (
            <div className="bg-white rounded-xl border border-rose-200 p-5">
              <div className="flex items-center gap-2 mb-3">
                <Icon name="exclamation-triangle" className="w-5 h-5 text-rose-500" />
                <h3 className="text-sm font-semibold text-slate-900">Agents with Errors</h3>
                <span className="text-xs text-slate-500 ml-2">Runtime initialization failures, timeouts, or invocation errors</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {runtimeData.by_agent
                  .filter(a => (a.errors || 0) > 0)
                  .sort((a, b) => (b.errors || 0) - (a.errors || 0))
                  .map((agent, idx) => {
                    // `(agent.invocations || 1)` invented a denominator of 1 for a runtime
                    // whose invocation count was never measured, so a single error became a
                    // "100.0% error rate" in a red high-severity card. No denominator means
                    // no rate — say so instead of ranking the agent worst in the fleet.
                    const invocations = typeof agent.invocations === 'number' ? agent.invocations : null;
                    const errorRate = invocations !== null && invocations > 0
                      ? ((agent.errors as number) / invocations) * 100
                      : null;
                    const severity = errorRate === null ? 'unknown'
                      : errorRate > 50 ? 'high' : errorRate > 20 ? 'medium' : 'low';
                    return (
                      <div key={idx} className={`flex items-center justify-between rounded-lg px-4 py-3 ${
                        severity === 'high' ? 'bg-rose-100 border border-rose-300' :
                        severity === 'medium' ? 'bg-amber-50 border border-amber-200' :
                        'bg-slate-50 border border-slate-200'
                      }`}>
                        <div>
                          <div className="font-medium text-slate-800 text-sm">{agent.runtime_name || 'Unknown'}</div>
                          <div className="text-xs text-slate-500">
                            {invocations === null
                              ? 'Invocation count not measured'
                              : `${invocations.toLocaleString()} total invocations`}
                          </div>
                          <div className={`text-xs font-medium ${
                            severity === 'high' ? 'text-rose-600' :
                            severity === 'medium' ? 'text-amber-600' :
                            severity === 'unknown' ? 'text-slate-400' :
                            'text-slate-600'
                          }`}>
                            {errorRate === null
                              ? 'Error rate not measured — no invocation denominator'
                              : `${errorRate.toFixed(1)}% error rate`}
                          </div>
                        </div>
                        <div className={`font-bold text-xl ${
                          severity === 'high' ? 'text-rose-600' :
                          severity === 'medium' ? 'text-amber-600' :
                          'text-slate-600'
                        }`}>{(agent.errors as number).toLocaleString()}</div>
                      </div>
                    );
                  })}
              </div>
              <div className="mt-4 p-3 bg-slate-50 rounded-lg text-xs text-slate-600">
                <div className="font-medium mb-1">Common causes:</div>
                <ul className="list-disc list-inside space-y-0.5">
                  <li><strong>Cold start timeout</strong> — Runtime initialization exceeded 30s limit</li>
                  <li><strong>Memory/CPU limits</strong> — Agent exceeded allocated resources</li>
                  <li><strong>Dependency errors</strong> — External API calls failed (LLM, tools)</li>
                  <li><strong>Code exceptions</strong> — Unhandled errors in agent logic</li>
                </ul>
                <div className="mt-2">
                  <span className="font-medium">Investigate:</span> CloudWatch Logs at <code className="bg-white px-1 rounded border">/aws/bedrock-agentcore/runtimes/[agent-id]-DEFAULT</code>
                </div>
              </div>
            </div>
          )}

          {/* Resource Usage Charts */}
          {resourceChartData.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-6">
              <div className="flex items-center gap-2 mb-4">
                <h3 className="text-sm font-semibold text-slate-900">Resource Usage</h3>
                {resourceData?.live && <LiveDataBadge source="CloudWatch" />}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* CPU Chart */}
                <div>
                  <div className="text-xs text-slate-500 mb-2 font-medium">CPU (vCPU-Hours)</div>
                  {/* The denominator travels with the chart. A resource whose vCPU-hours
                    * series published nothing now draws NO bar instead of a zero-height
                    * one, and a chart with missing bars is only honest if it says how many
                    * are missing — otherwise it reads as a measured-idle fleet. */}
                  <div className="text-[10px] text-slate-400 mb-1">
                    {resourceCoverage.cpu} of {resourceCoverage.total} resources published a vCPU-hours datapoint
                    {resourceCoverage.cpu < resourceCoverage.total
                      ? ` · ${resourceCoverage.total - resourceCoverage.cpu} not measured (no bar drawn, not zero)`
                      : ''}
                  </div>
                  <ResponsiveContainer width="100%" height={180}>
                    <BarChart data={resourceChartData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="name" tick={{ fontSize: 10 }} angle={-45} textAnchor="end" height={60} />
                      <YAxis tick={{ fontSize: 10 }} />
                      <Tooltip />
                      <Bar dataKey="cpu" fill="#6366f1" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>

                {/* Memory Chart */}
                <div>
                  <div className="text-xs text-slate-500 mb-2 font-medium">Memory (GB-Hours)</div>
                  <div className="text-[10px] text-slate-400 mb-1">
                    {resourceCoverage.memory} of {resourceCoverage.total} resources published a GB-hours datapoint
                    {resourceCoverage.memory < resourceCoverage.total
                      ? ` · ${resourceCoverage.total - resourceCoverage.memory} not measured (no bar drawn, not zero)`
                      : ''}
                  </div>
                  <ResponsiveContainer width="100%" height={180}>
                    <BarChart data={resourceChartData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="name" tick={{ fontSize: 10 }} angle={-45} textAnchor="end" height={60} />
                      <YAxis tick={{ fontSize: 10 }} />
                      <Tooltip />
                      <Bar dataKey="memory" fill="#8b5cf6" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          )}

          {/* Per-Agent Metrics Table */}
          {runtimeData && runtimeData.by_agent.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-sm font-semibold text-slate-900">Per-Agent Metrics</h3>
                {runtimeData.live && <LiveDataBadge />}
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-slate-500 text-xs uppercase tracking-wide text-left border-b border-slate-200">
                      <th className="pb-2 font-medium">Agent</th>
                      <th className="pb-2 font-medium text-right">Invocations</th>
                      <th className="pb-2 font-medium text-right">Avg Latency</th>
                      <th className="pb-2 font-medium text-right">Errors</th>
                      <th className="pb-2 font-medium text-right">Sessions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {/* Every cell here was `x || 0`, so a runtime CloudWatch answered with no
                      * datapoints rendered a full row of authoritative zeros — including a
                      * slate "0" under Errors that reads as "this agent has never failed".
                      * `—` is the repo's unmeasured marker; a measured 0 still prints as 0. */}
                    {runtimeData.by_agent.map((agent, idx) => (
                      <tr key={idx} className="border-t border-slate-100">
                        <td className="py-2.5 font-medium text-slate-800">{agent.runtime_name || 'Unknown'}</td>
                        <td className={`py-2.5 text-right tabular-nums ${agent.invocations == null ? 'text-slate-300' : ''}`}
                            title={agent.invocations == null ? 'Not measured' : undefined}>
                          {measuredNum(agent.invocations)}
                        </td>
                        <td className={`py-2.5 text-right tabular-nums ${agent.avg_latency_ms == null ? 'text-slate-300' : ''}`}
                            title={agent.avg_latency_ms == null ? 'Not measured' : undefined}>
                          {measuredMs(agent.avg_latency_ms)}
                        </td>
                        <td className={`py-2.5 text-right tabular-nums ${
                          agent.errors == null ? 'text-slate-300'
                            : agent.errors > 0 ? 'text-rose-600 font-semibold' : 'text-slate-500'
                        }`} title={agent.errors == null ? 'Not measured — not zero errors' : undefined}>
                          {measuredNum(agent.errors)}
                        </td>
                        <td className={`py-2.5 text-right tabular-nums ${agent.sessions == null ? 'text-slate-300' : ''}`}
                            title={agent.sessions == null ? 'Not measured' : undefined}>
                          {measuredNum(agent.sessions)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {(!runtimeData || runtimeData.by_agent.length === 0) && (
            <div className="bg-slate-50 rounded-xl border border-slate-200 p-6 text-center">
              <Icon name="information-circle" className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <div className="text-sm text-slate-600">No runtime metrics available for the selected time window.</div>
              <div className="text-xs text-slate-500 mt-1">Deploy AgentCore runtimes and invoke them to see metrics here.</div>
            </div>
          )}
        </div>
      )}

      {/* Gateway Tab */}
      {activeTab === 'gateway' && (
        <div className="space-y-6">
          {/* KPI Strip — own badge, same reason as the Runtime strip above. */}
          {gatewayKPIs && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <h3 className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
                  Gateway KPIs
                </h3>
                <LiveDataBadge source="CloudWatch" live={Boolean(gatewayData?.live)} />
              </div>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
                <StatCard
                  label="Total Invocations"
                  value={compact(gatewayKPIs.totalInvocations)}
                  sub={`${days}d window`}
                  variant="info"
                  size="sm"
                />
                {/* The count is the primary figure; the rate is its sub-line so the
                  * denominator travels with it and can never be read as an agent-invocation
                  * rate. When there is no denominator the sub-line says so rather than
                  * printing 0.0%.
                  *
                  * The variant used to be `totalThrottles > 10 ? 'warning' : 'success'`,
                  * which had no unmeasured arm: a window in which no gateway was invoked at
                  * all landed on emerald `success` beside a "0" — a green verdict on an
                  * empty read. There is no throttle verdict to give without a denominator,
                  * so that case is now `muted`: neither reassuring nor alarming. A MEASURED
                  * zero throttles against real invocations still renders green, which is
                  * the true all-clear. */}
                <StatCard
                  label="Gateway Throttles"
                  value={compact(gatewayKPIs.totalThrottles)}
                  sub={
                    gatewayKPIs.throttleRate === null
                      ? 'no gateway invocations in window'
                      : `${pct(gatewayKPIs.throttleRate)} of ${compact(gatewayKPIs.totalInvocations)} gateway invocations`
                  }
                  variant={gatewayKPIs.throttleRate === null
                    ? 'muted'
                    : gatewayKPIs.totalThrottles > 10 ? 'warning' : 'success'}
                  size="sm"
                />
                {/* `pct(errorRate)` over the old `: 0` fallback rendered "0.0%" in emerald
                  * `success` for a window with no gateway invocations — the green all-clear
                  * an operator reads as "no gateway has ever errored". `errorRate` is now
                  * nullable, so the unmeasured case is an em dash in `muted` with the reason
                  * on the chip, and a measured 0.0% still renders green. */}
                <StatCard
                  label="Error Rate"
                  value={gatewayKPIs.errorRate === null ? NOT_MEASURED : pct(gatewayKPIs.errorRate)}
                  sub={gatewayKPIs.errorRate === null
                    ? <NotMeasuredChip title="No gateway invocations were measured in this window, so there is no denominator and no error rate to report. A green 0.0% here would be a fabricated all-clear." />
                    : `${compact(gatewayKPIs.totalErrors)} of ${compact(gatewayKPIs.totalInvocations)} gateway invocations`}
                  variant={gatewayKPIs.errorRate === null
                    ? 'muted'
                    : gatewayKPIs.errorRate > 2 ? 'danger' : 'success'}
                  size="sm"
                />
                {/* Mean over the gateways that published a latency series, with the
                  * measured/total split in the sub-line so a partial mean cannot be read as
                  * a fleet mean. `ms(avgLatency)` over a `|| 0` numerator printed an
                  * authoritative, too-fast figure here under the strip's Live badge. */}
                <StatCard
                  label="Avg Latency"
                  value={measuredMs(gatewayKPIs.avgLatency.value)}
                  sub={gatewayKPIs.avgLatency.value === null
                    ? <NotMeasuredChip title="No gateway published a Latency datapoint to CloudWatch in this window, so no average exists. A 0ms here would claim the best latency physically possible." />
                    : avgCoverageSub(gatewayKPIs.avgLatency, 'gateways')}
                  variant={gatewayKPIs.avgLatency.value === null ? 'muted' : 'default'}
                  size="sm"
                />
                <StatCard
                  label="Avg Target Exec"
                  value={measuredMs(gatewayKPIs.avgTargetExecution.value)}
                  sub={gatewayKPIs.avgTargetExecution.value === null
                    ? <NotMeasuredChip title="No gateway published a TargetExecutionTime datapoint to CloudWatch in this window, so no average exists. A 0ms here would claim the best target execution time physically possible." />
                    : avgCoverageSub(gatewayKPIs.avgTargetExecution, 'gateways')}
                  variant={gatewayKPIs.avgTargetExecution.value === null ? 'muted' : 'default'}
                  size="sm"
                />
              </div>
            </div>
          )}

          {/* Gateway Operations Chart */}
          {gatewayChartData.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-6">
              <div className="flex items-center gap-2 mb-4">
                <h3 className="text-sm font-semibold text-slate-900">Top Operations by Invocations</h3>
                {gatewayData?.live && <LiveDataBadge source="CloudWatch" />}
              </div>
              <ResponsiveContainer width="100%" height={250}>
                <BarChart data={gatewayChartData} layout="vertical">
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis type="number" tick={{ fontSize: 10 }} />
                  <YAxis dataKey="name" type="category" tick={{ fontSize: 10 }} width={120} />
                  <Tooltip formatter={((value: number) => [value.toLocaleString(), 'Invocations']) as Formatter<ValueType, NameType>} />
                  <Legend />
                  <Bar dataKey="invocations" fill="#10b981" name="Invocations" radius={[0, 4, 4, 0]} />
                  <Bar dataKey="errors" fill="#ef4444" name="Errors" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}

          {/* Per-Gateway Table */}
          {gatewayData && gatewayData.by_gateway.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-sm font-semibold text-slate-900">Per-Gateway Metrics</h3>
                {gatewayData.live && <LiveDataBadge source="API Gateway CloudWatch" />}
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-slate-500 text-xs uppercase tracking-wide text-left border-b border-slate-200">
                      <th className="pb-2 font-medium">Gateway</th>
                      <th className="pb-2 font-medium text-right">Invocations</th>
                      <th className="pb-2 font-medium text-right">Throttles</th>
                      <th className="pb-2 font-medium text-right">Errors</th>
                      <th className="pb-2 font-medium text-right">Latency</th>
                      <th className="pb-2 font-medium text-right">Duration</th>
                      <th className="pb-2 font-medium text-right">Target Exec</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gatewayData.by_gateway.map((gw, idx) => {
                      const totalErrors = (gw.system_errors || 0) + (gw.user_errors || 0);
                      return (
                        <tr key={idx} className="border-t border-slate-100">
                          <td className="py-2.5 font-medium text-slate-800">
                            <div>{gw.name || gw.operation || 'Unknown'}</div>
                            {/* GatewayMetric carries operation/protocol/method; show operation as the secondary identifier */}
                            <div className="text-xs text-slate-400">{gw.operation || ''}</div>
                          </td>
                          <td className="py-2.5 text-right tabular-nums">{(gw.invocations || 0).toLocaleString()}</td>
                          <td className={`py-2.5 text-right tabular-nums ${(gw.throttles || 0) > 0 ? 'text-amber-600 font-semibold' : 'text-slate-500'}`}>
                            {gw.throttles || 0}
                          </td>
                          <td className={`py-2.5 text-right tabular-nums ${totalErrors > 0 ? 'text-rose-600 font-semibold' : 'text-slate-500'}`}>
                            {totalErrors}
                          </td>
                          {/* All three of these were `ms(gw.<field> || 0)`, and `ms()`
                            * renders `${Math.round(n)}ms`, so a gateway for which
                            * CloudWatch published no latency, duration or target-execution
                            * series printed the literal string "0ms" — the best latency
                            * physically possible — in a table badged
                            * `LiveDataBadge source="API Gateway CloudWatch"` above. All
                            * three fields are optional on `AwsGatewayMetric`. `measuredMs`
                            * prints the file's unmeasured marker instead and keeps a
                            * MEASURED 0 printing as "0ms". */}
                          <td className={`py-2.5 text-right tabular-nums ${gw.latency_avg_ms == null ? 'text-slate-300' : ''}`}
                              title={gw.latency_avg_ms == null ? 'Not measured — not 0ms' : undefined}>
                            {measuredMs(gw.latency_avg_ms)}
                          </td>
                          <td className={`py-2.5 text-right tabular-nums ${gw.duration_avg_ms == null ? 'text-slate-300' : ''}`}
                              title={gw.duration_avg_ms == null ? 'Not measured — not 0ms' : undefined}>
                            {measuredMs(gw.duration_avg_ms)}
                          </td>
                          <td className={`py-2.5 text-right tabular-nums ${gw.target_execution_time_avg_ms == null ? 'text-slate-300' : ''}`}
                              title={gw.target_execution_time_avg_ms == null ? 'Not measured — not 0ms' : undefined}>
                            {measuredMs(gw.target_execution_time_avg_ms)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {(!gatewayData || gatewayData.by_gateway.length === 0) && (
            <div className="bg-slate-50 rounded-xl border border-slate-200 p-6 text-center">
              <Icon name="information-circle" className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <div className="text-sm text-slate-600">No gateway metrics available for the selected time window.</div>
              <div className="text-xs text-slate-500 mt-1">Provision API Gateway endpoints for your agents to see metrics here.</div>
            </div>
          )}
        </div>
      )}

      {/* Memory Tab */}
      {activeTab === 'memory' && (
        <div className="space-y-6">
          {/* KPI Strip — own badge, same reason as the Runtime strip above: this strip used
            * to sit above a table that carried the only badge on the tab. */}
          {memoryKPIs && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <h3 className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
                  Memory KPIs
                </h3>
                <LiveDataBadge source="AgentCore CloudWatch" live={Boolean(memoryData?.live)} />
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <StatCard
                  label="Total Invocations"
                  value={compact(memoryKPIs.totalInvocations)}
                  sub={`${days}d window`}
                  variant="info"
                  size="sm"
                />
                {/* `ms(avgLatency)` over a `|| 0` numerator divided by every store in the
                  * list, so stores CloudWatch never published a latency for pulled the
                  * figure toward 0ms and the tile read faster than the measured stores
                  * actually were — under the strip's CloudWatch Live badge. Now a mean over
                  * the measured stores only, with the split disclosed, and an em dash when
                  * none of them answered. */}
                <StatCard
                  label="Avg Latency"
                  value={measuredMs(memoryKPIs.avgLatency.value)}
                  sub={memoryKPIs.avgLatency.value === null
                    ? <NotMeasuredChip title="No memory store published a Latency datapoint to CloudWatch in this window, so no average exists. A 0ms here would claim the best latency physically possible." />
                    : avgCoverageSub(memoryKPIs.avgLatency, 'stores')}
                  variant={memoryKPIs.avgLatency.value === null ? 'muted' : 'default'}
                  size="sm"
                />
                <StatCard
                  label="Errors"
                  value={compact(memoryKPIs.totalErrors)}
                  variant={memoryKPIs.totalErrors > 0 ? 'danger' : 'success'}
                  size="sm"
                />
                <StatCard
                  label="Creation Count"
                  value={compact(memoryKPIs.totalCreations)}
                  variant="default"
                  size="sm"
                />
              </div>
            </div>
          )}

          {/* Per-Memory Table */}
          {memoryData && memoryData.by_memory.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-sm font-semibold text-slate-900">Per-Memory Store Metrics</h3>
                {memoryData.live && <LiveDataBadge source="AgentCore CloudWatch" />}
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-slate-500 text-xs uppercase tracking-wide text-left border-b border-slate-200">
                      <th className="pb-2 font-medium">Memory ID</th>
                      <th className="pb-2 font-medium text-right">Invocations</th>
                      <th className="pb-2 font-medium text-right">Avg Latency</th>
                      <th className="pb-2 font-medium text-right">System Errors</th>
                      <th className="pb-2 font-medium text-right">User Errors</th>
                      <th className="pb-2 font-medium text-right">Creation Count</th>
                    </tr>
                  </thead>
                  <tbody>
                    {memoryData.by_memory.map((mem, idx) => (
                      <tr key={idx} className="border-t border-slate-100">
                        <td className="py-2.5 font-mono text-xs text-slate-700">{mem.name || 'Unknown'}</td>
                        <td className="py-2.5 text-right tabular-nums">{mem.invocations.toLocaleString()}</td>
                        {/* `ms(mem.latency_avg_ms || 0)` printed the literal "0ms" for a
                          * store with no published latency series, in a table badged
                          * `LiveDataBadge source="AgentCore CloudWatch"` — a fabricated
                          * best-possible latency. `latency_avg_ms` is optional on
                          * `AwsMemoryMetric`; a measured 0 still prints "0ms". */}
                        <td className={`py-2.5 text-right tabular-nums ${mem.latency_avg_ms == null ? 'text-slate-300' : ''}`}
                            title={mem.latency_avg_ms == null ? 'Not measured — not 0ms' : undefined}>
                          {measuredMs(mem.latency_avg_ms)}
                        </td>
                        <td className={`py-2.5 text-right tabular-nums ${mem.system_errors > 0 ? 'text-rose-600 font-semibold' : 'text-slate-500'}`}>
                          {mem.system_errors}
                        </td>
                        <td className={`py-2.5 text-right tabular-nums ${mem.user_errors > 0 ? 'text-amber-600 font-semibold' : 'text-slate-500'}`}>
                          {mem.user_errors}
                        </td>
                        <td className="py-2.5 text-right tabular-nums">{mem.creation_count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {(!memoryData || memoryData.by_memory.length === 0) && (
            <div className="bg-slate-50 rounded-xl border border-slate-200 p-6 text-center">
              <Icon name="information-circle" className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <div className="text-sm text-slate-600">No memory metrics available for the selected time window.</div>
              <div className="text-xs text-slate-500 mt-1">Configure memory stores for your agents to see metrics here.</div>
            </div>
          )}
        </div>
      )}

      {/* Traces Tab */}
      {activeTab === 'traces' && (
        <div className="space-y-6">
          {/* Filters */}
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex-1 min-w-[200px]">
                <label className="block text-xs font-medium text-slate-600 mb-1">Operation</label>
                <select
                  value={traceFilter.operation}
                  onChange={e => setTraceFilter(prev => ({ ...prev, operation: e.target.value }))}
                  className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">All operations</option>
                  {uniqueOperations.map(op => (
                    <option key={op} value={op}>{op}</option>
                  ))}
                </select>
              </div>

              <div className="flex-1 min-w-[200px]">
                <label className="block text-xs font-medium text-slate-600 mb-1">Agent</label>
                <select
                  value={traceFilter.agent}
                  onChange={e => setTraceFilter(prev => ({ ...prev, agent: e.target.value }))}
                  className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">All agents</option>
                  {uniqueAgents.map(agent => (
                    <option key={agent} value={agent}>{agent}</option>
                  ))}
                </select>
              </div>

              <label className="flex items-center gap-2 text-sm text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={traceFilter.errorOnly}
                  onChange={e => setTraceFilter(prev => ({ ...prev, errorOnly: e.target.checked }))}
                  className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-2 focus:ring-indigo-500"
                />
                Errors only
              </label>

              <button
                onClick={() => setTraceFilter({ operation: '', agent: '', errorOnly: false })}
                className="px-3 py-1.5 text-sm text-slate-600 hover:text-slate-800 border border-slate-200 rounded-lg hover:bg-slate-50"
              >
                Clear filters
              </button>
            </div>

            {/* `?? 0` made a failed trace fetch read "Showing 0 of 0 traces", which is
              * indistinguishable from a window that genuinely held none. */}
            <div className="mt-2 text-xs text-slate-500">
              Showing {filteredTraces.length} of {tracesData ? tracesData.total_count : NOT_MEASURED} traces
            </div>
          </div>

          {/* Trace List */}
          {filteredTraces.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-3">
                <h3 className="text-sm font-semibold text-slate-900">Distributed Traces</h3>
                {tracesData?.live && <LiveDataBadge source="X-Ray" />}
              </div>
              <div className="space-y-2">
                {filteredTraces.map(trace => (
                  <div
                    key={trace.trace_id}
                    className="border border-slate-200 rounded-lg overflow-hidden"
                  >
                    {/* Trace header (clickable to expand) */}
                    <button
                      onClick={() => setExpandedTrace(expandedTrace === trace.trace_id ? null : trace.trace_id)}
                      className="w-full px-4 py-2.5 flex items-center justify-between hover:bg-slate-50 text-left"
                    >
                      <div className="flex items-center gap-3 flex-1 min-w-0">
                        <div className={`w-2 h-2 rounded-full flex-shrink-0 ${trace.error_type ? 'bg-rose-500' : 'bg-emerald-500'}`} />
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium text-slate-800 truncate">{trace.operation_name}</div>
                          <div className="flex items-center gap-3 text-xs text-slate-500">
                            <span>{new Date(trace.timestamp).toLocaleString()}</span>
                            <span className="truncate">{trace.agent_id}</span>
                            <span className="tabular-nums">{ms(trace.latency_ms)}</span>
                          </div>
                        </div>
                      </div>
                      <Icon
                        name={expandedTrace === trace.trace_id ? 'chevron-up' : 'chevron-down'}
                        className="w-4 h-4 text-slate-400 flex-shrink-0"
                      />
                    </button>

                    {/* Trace details (expanded) */}
                    {expandedTrace === trace.trace_id && (
                      <div className="px-4 pb-3 pt-1 bg-slate-50 border-t border-slate-200 text-xs space-y-2">
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <span className="text-slate-500">Trace ID:</span>
                            <span className="ml-2 font-mono text-slate-700">{trace.trace_id}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Span ID:</span>
                            <span className="ml-2 font-mono text-slate-700">{trace.span_id}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Session ID:</span>
                            <span className="ml-2 font-mono text-slate-700">{trace.session_id}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Request ID:</span>
                            <span className="ml-2 font-mono text-slate-700">{trace.request_id}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Endpoint:</span>
                            <span className="ml-2 text-slate-700">{trace.endpoint_name}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Latency:</span>
                            <span className="ml-2 text-slate-700 tabular-nums">{ms(trace.latency_ms)}</span>
                          </div>
                        </div>
                        {trace.error_type && (
                          <div className="pt-2 border-t border-slate-200">
                            <span className="text-rose-600 font-medium">Error:</span>
                            <span className="ml-2 text-rose-700">{trace.error_type}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {filteredTraces.length === 0 && (
            <div className="bg-slate-50 rounded-xl border border-slate-200 p-6 text-center">
              <Icon name="information-circle" className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <div className="text-sm text-slate-600">
                {traceFilter.operation || traceFilter.agent || traceFilter.errorOnly
                  ? 'No traces match the selected filters.'
                  : 'No traces available for the selected time window.'}
              </div>
              {/* THE HARDCODED CLAIM IS GONE. This read "CloudWatch Transaction Search
                  is already enabled in this account." Measured 2026-11-01 it was TRUE
                  (CloudWatchLogs / ACTIVE) and had never been read — so it would have
                  gone on saying so after somebody turned it off. The state is now
                  measured by GET /govern/agentcore/observability-setup and rendered by
                  `ObservabilitySetupPanel`, which also offers the enable action when the
                  read says it is off — and offers nothing when the read failed, because
                  unknown is not off. */}
              <div className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                Traces are collected for AgentCore Runtimes whose log and trace delivery is
                configured. Standard Bedrock Agents use X-Ray directly. Transaction Search
                state and per-runtime delivery coverage are measured in the Observability
                setup panel below.
              </div>
            </div>
          )}

          {/* Mounted unconditionally inside the Traces tab, NOT only in the empty state:
              "why do I see no traces" and "which runtimes are not wired" are the same
              question, and a panel that appears only when the list is empty cannot be
              used to check coverage while traces ARE flowing. It is also the only
              reachable caller of enable-tracing / enable-transaction-search. */}
          <ObservabilitySetupPanel />
        </div>
      )}

      {/* LLM Calls Tab */}
      {activeTab === 'llm' && (
        <div className="space-y-6">
          {/* LLM KPIs */}
          {llmData && (
            <div className="space-y-2">
              {/* Own badge — the footnote below states the DENOMINATORS, which is a
                * different question from provenance, and the only badge on this tab used to
                * be the one on the invocation-log card further down. */}
              <div className="flex items-center gap-2">
                <h3 className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
                  LLM Call KPIs
                </h3>
                <LiveDataBadge source="Bedrock Invocation Logging" live={Boolean(llmData.live)} />
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                {/* Honest label: only call it a window total when the backend actually
                    counted the window; otherwise it is just what was fetched. */}
                <StatCard
                  label="Model Invocations"
                  value={compact(llmData.total_count)}
                  sub={llmData.total_count_is_window === false
                    ? `fetched sample · last ${days * 24}h`
                    : `Last ${days * 24}h`}
                  variant="info"
                  size="sm"
                />
                <StatCard
                  label="Guardrail Blocks"
                  value={compact(llmData.invocations.filter(i => i.guardrail_intervened).length)}
                  sub={`of ${llmData.invocations.length} sampled`}
                  variant={llmData.invocations.some(i => i.guardrail_intervened) ? 'warning' : 'success'}
                  size="sm"
                />
                {/* The average used to be inlined here as `reduce((sum, i) => sum +
                  * (i.latency_ms || 0), 0) / invocations.length`, with `: 0` on the empty
                  * branch: a record carrying no `latency_ms` added 0ms to the numerator and
                  * a full unit to the denominator, and an empty sample printed "0ms"
                  * outright. See the `llmLatency` memo. An em dash when no sampled record
                  * carried a latency; "0ms" is still shown if the measurement is genuinely
                  * zero. */}
                <StatCard
                  label="Avg Latency"
                  value={measuredMs(llmLatency?.value)}
                  sub={llmLatency && llmLatency.missing > 0
                    ? `of ${llmLatency.measured} of ${llmLatency.total} sampled with a latency`
                    : `of ${llmData.invocations.length} sampled`}
                  variant={llmLatency?.value == null ? 'muted' : 'default'}
                  size="sm"
                />
                <StatCard
                  label="Models Used"
                  value={new Set(llmData.invocations.map(i => i.model_id)).size}
                  sub={`of ${llmData.invocations.length} sampled`}
                  variant="default"
                  size="sm"
                />
              </div>
              {/* The detail list is capped, so only Model Invocations is a window total. */}
              <p className="text-[10px] text-slate-400">
                {llmData.total_count_is_window === false
                  ? `Window total unavailable — every figure above is computed from the ${llmData.invocations.length} invocation(s) in the fetched detail list.`
                  : `Model Invocations is the window total; the other three are computed from the ${llmData.invocations.length} invocation(s) in the fetched detail list.`}
              </p>
            </div>
          )}

          {/* Model Invocations List */}
          {llmData && llmData.invocations.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 p-5">
              <div className="flex items-center gap-2 mb-4">
                <h3 className="text-sm font-semibold text-slate-900">Model Invocation Logs</h3>
                {llmData.live && <LiveDataBadge source="Bedrock Invocation Logging" />}
              </div>
              <div className="space-y-3">
                {llmData.invocations.map((inv, idx) => (
                  <div
                    key={idx}
                    className={`p-4 rounded-lg border ${
                      inv.guardrail_intervened
                        ? 'bg-rose-50 border-rose-200'
                        : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="flex items-start justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-mono bg-slate-200 px-2 py-0.5 rounded">
                          {inv.model_id?.split(':')[0] || 'unknown'}
                        </span>
                        {inv.guardrail_intervened && (
                          <span className="text-xs font-medium bg-rose-500 text-white px-2 py-0.5 rounded">
                            BLOCKED
                          </span>
                        )}
                        <span className="text-xs text-slate-500">{inv.operation}</span>
                      </div>
                      <div className="text-xs text-slate-500 tabular-nums">
                        {ms(inv.latency_ms)} · {inv.timestamp?.slice(0, 19)}
                      </div>
                    </div>

                    {/* Prompt and response content.
                     *
                     * The backend deliberately no longer returns `prompt_preview` /
                     * `response_preview`. Bedrock invocation records carry raw prompt and
                     * completion bodies, confirmed to contain PII-shaped content. The service
                     * now emits a metadata allowlist and sets `content_redacted` instead.
                     *
                     * MASKING STATE, MEASURED 2026-10-23 — asymmetric, and an earlier version
                     * of this comment said "no masking is configured on either logging
                     * destination", which is now STALE. What IS true: a CloudWatch Logs data
                     * protection policy IS attached to the Bedrock invocation log group — 13
                     * managed data identifiers over TWO statements, one `Audit` and one
                     * `Deidentify` — so content in the CloudWatch copy IS masked
                     * (`GET /govern/pii/posture` → `logged_content_redaction`:
                     * `policy_present: true, deidentify: true, audit_only: false,
                     * managed_identifier_count: 13, statement_count: 2`). The `Deidentify`
                     * statement is the one that masks; an `Audit`-only statement detects and
                     * reports personal data while leaving every byte in place, which is a
                     * materially weaker control and is why `audit_only` is a nameable state
                     * rather than a flavour of "met".
                     *
                     * What is NOT true, and is the actual exposure: a data protection policy
                     * is a CLOUDWATCH LOGS feature. The same invocation logs are also
                     * delivered to S3, and that copy is masked by nothing — the posture
                     * response says so itself via
                     * `destinations_without_policy_mechanism: ["s3"]`. Macie reports 25
                     * High-severity PII findings on the invocation-log bucket, with
                     * `USA_SOCIAL_SECURITY_NUMBER` among the detected types
                     * (`GET /govern/macie/data-sensitivity`, live, source `macie2`).
                     *
                     * So the decision to return no content STANDS, and for a sharper reason
                     * than before: masking is a property of ONE destination, not of the
                     * record. Forwarding content here would re-expose, through AVA's own API,
                     * exactly what the S3 copy already leaks.
                     *
                     * This used to render `inv.prompt_preview || '(empty)'`, which after that
                     * change would assert the prompt WAS empty — a fabricated measurement.
                     * Redacted and empty are different facts, so say which one this is. */}
                    <div className="mb-2">
                      <div className="text-xs text-slate-500 mb-1">Prompt and response:</div>
                      <div className="flex items-start gap-2 bg-slate-50 rounded p-2 border border-dashed border-slate-300">
                        <Icon name="eye-slash" className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                        <div className="text-xs text-slate-600">
                          <span className="font-medium text-slate-700">Redacted by policy.</span>{' '}
                          Prompt and completion content is not returned by this endpoint and is
                          not stored by AVA. This is a redaction, not an empty prompt.
                        </div>
                      </div>
                    </div>

                    {/* Guardrail outcome — a real per-event measurement from the invocation
                     * record's stopReason, and the one content-adjacent fact we can state. */}
                    {inv.guardrail_intervened && (
                      <div className="text-xs rounded p-2 border bg-rose-50 border-rose-300 text-rose-800">
                        A guardrail intervened on this invocation. Measured per event from the
                        record&apos;s stop reason; the intervening policy and the affected content
                        are not exposed here.
                      </div>
                    )}

                    {/* Metadata */}
                    <div className="mt-2 flex gap-4 text-xs text-slate-500">
                      {/* `|| 0` here fabricated a measured zero. The service now returns null
                       * rather than 0 when a record carries no token count (some model
                       * dialects omit it), so render the absence as absence. */}
                      <span>
                        Tokens:{' '}
                        {inv.input_tokens == null ? 'not measured' : `${inv.input_tokens} in`}
                        {' / '}
                        {inv.output_tokens == null ? 'not measured' : `${inv.output_tokens} out`}
                      </span>
                      <span>Stop: {inv.stop_reason || 'not recorded'}</span>
                      {/* READS BOTH KEYS ON PURPOSE. The backend renamed this field
                          `caller_arn` -> `caller` (govern_agentcore_service.py, which now
                          returns mask_identity(...) instead of a masked ARN). This component
                          was not updated, so the Caller chip silently stopped rendering for
                          every invocation - and because `invocations` is typed `any[]` here
                          (line 145), tsc could not see it. A missing chip reads as "no caller
                          identity was captured", which is false, on the audit surface this
                          module exists to provide.

                          The `caller_arn` fallback is not legacy clutter: the backend
                          container has no source volume mount, so a frontend can legitimately
                          run against a backend that has not been rebuilt yet and still emits
                          the old key. Dropping the fallback would reintroduce the same blank
                          chip in exactly that window.

                          `.split('/').pop()` is kept and is deliberately harmless on the new
                          shape: mask_identity already reduces to the last segment, so there is
                          no '/' left and the split returns the value unchanged. It still does
                          real work on the old masked-ARN shape. */}
                      {(inv.caller || inv.caller_arn) && (
                        <span className="truncate max-w-xs" title={inv.caller || inv.caller_arn}>
                          Caller: {String(inv.caller || inv.caller_arn).split('/').pop()}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(!llmData || llmData.invocations.length === 0) && (
            <div className="bg-slate-50 rounded-xl border border-slate-200 p-6 text-center">
              <Icon name="sparkles" className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <div className="text-sm text-slate-600">No model invocations found.</div>
              <div className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                Enable Bedrock model invocation logging in the AWS Console under Bedrock → Settings → Model invocation logging
                to see detailed LLM call data including prompts, responses, and token usage.
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * AgentCoreObservability — full page version wrapped in GovernPageLayout
 */
export default function AgentCoreObservability() {
  // Honesty gate: the page badge reflects aggregate section liveness reported by the
  // content component. Until any section confirms live data, LiveDataBadge renders Demo.
  const [live, setLive] = useState(false);
  return (
    <GovernPageLayout
      title="AgentCore Observability"
      description="Comprehensive runtime monitoring for AWS AgentCore deployments: agents, gateways, memory stores, and distributed traces."
      badge={<LiveDataBadge source="CloudWatch + X-Ray" live={live} />}
    >
      <AgentCoreObservabilityContent onLiveChange={setLive} />
    </GovernPageLayout>
  );
}
