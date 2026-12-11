/**
 * ServiceMap - Live X-Ray service map & distributed traces for Govern Operations
 *
 * SCOPE, STATED ONCE SO NO COPY BELOW HAS TO IMPLY IT: this is the AWS X-Ray service
 * graph for whatever is instrumented in the configured region. On this account that is
 * the AWS One Observability Workshop "PetAdoptions" SAMPLE STACK - measured live:
 * PetSite, PetSearch, petlistadoptions, SimpleSystemsManagement and a load-balancer
 * host. AgentCore runtimes do NOT emit X-Ray segments and never appear here, so nothing
 * on this surface is agent-fleet coverage and this graph is never merged with the fleet.
 *
 * WHY THAT SCOPE NOTE WAS NOT ENOUGH. It lived only in this comment, so the rendered
 * page led with a plausible distributed-trace topology of services the customer does
 * not run, under a live badge, on a governance surface. A code comment does not reach
 * the reader. The surface now LEADS with `FleetCoveragePanel`, a measured answer to the
 * governance question, and the graph section carries an on-screen disclosure driven by
 * the measured node/agent intersection rather than by a hardcoded claim.
 *
 * MEASURED ON THIS ACCOUNT (us-east-1), via GET /govern/xray/fleet-coverage:
 *   - 0 of 38 agents (31 AgentCore + 7 classic Bedrock) appear in the service graph.
 *   - 5 of 5 graph nodes are NOT governed agents.
 *   - xray:GetTraceSegmentDestination reports CloudWatchLogs, not XRay - so an empty
 *     graph would be expected here even for an instrumented service. That one call is
 *     what makes the zero attributable instead of merely alarming.
 *   - 35 per-agent span log groups exist under /aws/bedrock-agentcore/runtimes/,
 *     27 with retained data. That is where the agent telemetry actually lands.
 * The zero is a legitimate, valuable measurement and is styled as a structural fact,
 * never as a fault.
 *
 * Renders two live views backed by `governXRayApi`, above a third measured panel:
 *  1. Service graph  - each node's name, type, avg response time, FAULT rate (5xx) and
 *     ERROR rate (4xx) reported separately, throughput, and its downstream edges.
 *  2. Trace summaries - a filterable table of recent traces (shortened id, duration,
 *     HTTP method/status, annotations, fault/error/throttle/partial flags, service
 *     count). Clicking a row loads `getTraceDetails([id])` into a side drawer that
 *     renders the segment timing tree as a lightweight Gantt.
 *
 * Data honesty:
 *  - The header COUNTS live sources ("n of 2 X-Ray reads live") instead of ORing them.
 *    The OR that used to be here let one reachable endpoint badge the whole surface.
 *  - `fault_rate` and `error_rate` are independently nullable. Node tone is
 *    `max(fault, error)` with a fault outranking an error at an equal rate, and a null
 *    NEVER reaches a threshold comparison - `null >= 5` is false but `null <= 30` is
 *    true, and that asymmetry is how an unmeasured node ends up coloured green.
 *    Measured-ness is `typeof x === 'number'`, so a genuinely measured 0% stays emerald.
 *  - "showing n of m" uses TracesProcessedCount, the traces X-Ray actually scanned. It
 *    used to divide by `total`, which the backend clamps at its fetch cap, so a
 *    truncated window always read "showing 100 of 100". Truncation is a FloorCountBadge.
 *  - Annotations are rendered as TEXT. They are free-form labels the emitting service
 *    chose; this surface never parses one into a status or a colour.
 *  - Live-but-empty windows name the filter that matched nothing, never a bare
 *    "no traces", and say what would populate the table.
 *
 * Units note (from the backend): `error_rate`/`fault_rate` are already percentages and
 * `response_time_avg_ms` is already in milliseconds, while trace-summary
 * `duration`/`response_time` are X-Ray seconds and segment `duration_ms` is ms.
 */

import { useState, useEffect, useMemo } from 'react';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
// Shared honesty primitives. NOT_MEASURED is the repo's em dash for "no value exists";
// NotMeasuredChip is the slate qualifier that says why.
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { FloorCountBadge } from '../RegionCoverageBadge';
import { MiniStatCard, type StatCardVariant } from '../StatCard';
import LiveHeader from '../LiveHeader';
import {
  governXRayApi,
  type XRayServiceGraphResponse,
  type XRayServiceNode,
  type XRayTraceSummaryResponse,
  type XRayTraceSummary,
  type XRayTraceDetail,
  type XRayTraceSegment,
} from '../../../api/client';
// The shared axios instance (default export of client.ts) carries the baseURL and the
// auth interceptors. It is imported directly because `governXRayApi` has no
// fleet-coverage method yet and client.ts is owned by a concurrent change; the typed
// wrapper belongs there and will be folded in. Calling `client.get` here is identical
// in behaviour to every other governXRayApi call - same instance, same interceptors.
import client from '../../../api/client';

// ─────────────────────────── Wire types ───────────────────────────

/**
 * GET /api/v1/govern/xray/fleet-coverage
 *
 * Declared locally for the same reason the `client` import above exists: this belongs
 * in client.ts beside `governXRayApi`, which a concurrent change owns.
 *
 * EVERY COUNT IS `number | null` ON PURPOSE. `null` means that read FAILED and the
 * value is UNKNOWN; `0` means the read succeeded and measured zero. Collapsing the two
 * is how a failed fleet read renders as "0 agents" and an outage reads as a clean bill
 * of health. Nothing in this file may default a null to 0.
 */
interface FleetXRayCoverage {
  region: string;
  agentcore_runtimes: number | null;
  bedrock_agents: number | null;
  /** null unless BOTH halves of the fleet read answered - a partial denominator would overstate coverage. */
  agents_total: number | null;
  agents_emitting_segments: number | null;
  graph_nodes: number | null;
  unmatched_graph_nodes: number | null;
  /** 'XRay' | 'CloudWatchLogs' - the one-call attribution for an empty graph. */
  segment_destination: string | null;
  segment_destination_status: string | null;
  span_log_groups: number | null;
  span_log_groups_with_data: number | null;
  reads_measured: number;
  reads_attempted: number;
  live: boolean;
  source: string;
  note: string | null;
}

/* The local `XRayServiceNode` / `XRayTraceSummaryResponse` aliases that stood here
 * are GONE: `fault_rate` and the trace-count provenance block now live on `XRayServiceNode` and
 * `XRayTraceSummaryResponse` in client.ts, where they belong. The aliases were the right call
 * while client.ts was owned by a concurrent change; keeping them would have left the canonical
 * type lying about the payload. */

// ─────────────────────────── Constants ───────────────────────────

const HOURS_OPTIONS = [1, 3, 6] as const;
type HoursOption = (typeof HOURS_OPTIONS)[number];

/** The backend caches X-Ray for 2 min, so this poll costs at most one AWS call per
 *  window per 2 min. It exists so an open tab cannot silently go stale. */
const POLL_MS = 60_000;

interface TraceFlag {
  key: 'has_fault' | 'has_error' | 'has_throttle';
  label: string;
  icon: IconName;
  color: string;
  bg: string;
}

const TRACE_FLAGS: TraceFlag[] = [
  { key: 'has_fault', label: 'Fault', icon: 'fire', color: 'text-rose-700', bg: 'bg-rose-100' },
  { key: 'has_error', label: 'Error', icon: 'exclamation-triangle', color: 'text-amber-700', bg: 'bg-amber-100' },
  { key: 'has_throttle', label: 'Throttle', icon: 'no-symbol', color: 'text-orange-700', bg: 'bg-orange-100' },
];

interface TraceFilter {
  id: string;
  label: string;
  icon: IconName;
  /** X-Ray filter expression, sent verbatim as `filter_expression`. */
  expression: string;
}

/** Server-side filters. These reach GetTraceSummaries; nothing here filters client-side,
 *  so a filtered count is a real count for that filter and not a subset of the first 100. */
const TRACE_FILTERS: TraceFilter[] = [
  { id: 'faults', label: 'Faults only', icon: 'fire', expression: 'fault = true' },
  { id: 'errors', label: 'Errors only', icon: 'exclamation-triangle', expression: 'error = true' },
  { id: 'slow', label: 'Slow > 5s', icon: 'clock', expression: 'responsetime > 5' },
];

/**
 * Annotations the ADOT / OpenTelemetry X-Ray exporter attaches to spans.
 *
 * Rendered as TEXT and nothing else. An annotation is a free-form label the emitting
 * service chose - deriving a status, a colour, or a health verdict from one would be
 * this UI inventing a judgement that no AWS API made.
 */
const ANNOTATION_FIELDS: { key: string; label: string }[] = [
  { key: 'aws.local.service', label: 'Local service' },
  { key: 'aws.local.operation', label: 'Local operation' },
  { key: 'span.kind', label: 'Span kind' },
  { key: 'span.name', label: 'Span name' },
];

// ─────────────────────────── Helpers ───────────────────────────

/** Format a millisecond value (used for X-Ray SummaryStatistics avg response time). */
function formatMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number') return NOT_MEASURED;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
}

/** Format a duration expressed in seconds (X-Ray trace/response time is seconds). */
function formatSeconds(sec: number | null | undefined): string {
  if (typeof sec !== 'number') return NOT_MEASURED;
  if (sec < 1) return `${Math.round(sec * 1000)} ms`;
  return `${sec.toFixed(2)} s`;
}

/** fault_rate / error_rate arrive as percentages already. Null renders as the em dash,
 *  never as 0.0% - a fabricated 0% is the exact bug this surface shipped. */
function formatRate(pct: number | null | undefined): string {
  return typeof pct === 'number' ? `${pct.toFixed(1)}%` : NOT_MEASURED;
}

function formatCount(n: number | null | undefined): string {
  return typeof n === 'number' ? n.toLocaleString() : NOT_MEASURED;
}

/** Shorten an X-Ray trace id (1-<8hex>-<24hex>) while keeping it recognizable. */
function shortTraceId(id: string): string {
  if (id.length <= 18) return id;
  return `${id.slice(0, 12)}…${id.slice(-6)}`;
}

function httpStatusStyle(status: number | null | undefined): string {
  if (typeof status !== 'number') return 'text-slate-500 bg-slate-100';
  if (status >= 500) return 'text-rose-700 bg-rose-100';
  if (status >= 400) return 'text-amber-700 bg-amber-100';
  if (status >= 200 && status < 300) return 'text-emerald-700 bg-emerald-100';
  return 'text-slate-600 bg-slate-100';
}

type NodeFailure = { rate: number; kind: 'faults' | 'errors' };

/**
 * A node's worst MEASURED failure rate, or null when neither bucket was measured.
 *
 * `max(fault_rate, error_rate)`, with a FAULT outranking an ERROR at an equal rate: a
 * 5xx means the service broke, a 4xx means its caller did, so the service's own failure
 * is the more severe reading. Before this existed the card read ErrorStatistics alone,
 * so a node with OkCount 0 and 364 faults - a total outage - rendered "0.0%" in emerald.
 */
function worstFailure(node: XRayServiceNode): NodeFailure | null {
  const fault = typeof node.fault_rate === 'number' ? node.fault_rate : null;
  const error = typeof node.error_rate === 'number' ? node.error_rate : null;
  if (fault === null && error === null) return null;
  if (fault !== null && (error === null || fault >= error)) return { rate: fault, kind: 'faults' };
  return { rate: error as number, kind: 'errors' };
}

/** Chip styling for a failure rate. Unmeasured never gets a colour that judges it. */
function failureChipTone(failure: NodeFailure): string {
  if (failure.rate === 0) return 'bg-emerald-50 text-emerald-700 border-emerald-200';
  // Any non-zero fault is rose: the service itself returned 5xx.
  if (failure.kind === 'faults') return 'bg-rose-100 text-rose-700 border-rose-200';
  return failure.rate >= 5
    ? 'bg-rose-100 text-rose-700 border-rose-200'
    : 'bg-amber-100 text-amber-700 border-amber-200';
}

/**
 * MiniStatCard variant for one nullable rate.
 *
 * `muted` when unmeasured - never `success`, which would read as "healthy" on a node
 * nobody measured, and never `danger`, which would raise an alarm on the same nothing.
 */
function rateVariant(pct: number | null | undefined, kind: 'faults' | 'errors'): StatCardVariant {
  if (typeof pct !== 'number') return 'muted';
  if (pct === 0) return 'success';
  if (kind === 'faults') return 'danger';
  return pct >= 5 ? 'danger' : 'warning';
}

/** Read one annotation as text. Blank and non-string values read as absent. */
function annotationText(
  annotations: Record<string, string> | undefined | null,
  key: string,
): string | null {
  const v = annotations?.[key];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** Flatten a recursive segment tree into rows with depth for the Gantt view. */
interface FlatSegment {
  seg: XRayTraceSegment;
  depth: number;
}

function flattenSegments(segments: XRayTraceSegment[], depth = 0, acc: FlatSegment[] = []): FlatSegment[] {
  for (const seg of segments) {
    acc.push({ seg, depth });
    if (seg.subsegments && seg.subsegments.length > 0) {
      flattenSegments(seg.subsegments, depth + 1, acc);
    }
  }
  return acc;
}

/** Resolve a segment's end time in epoch seconds (fall back to start + duration). */
function segmentEnd(seg: XRayTraceSegment): number {
  if (seg.end_time !== null && seg.end_time !== undefined) return seg.end_time;
  if (seg.duration_ms !== null && seg.duration_ms !== undefined) return seg.start_time + seg.duration_ms / 1000;
  return seg.start_time;
}

// ─────────────────────────── Component ───────────────────────────

interface ServiceMapProps {
  /** When embedded in another surface, the large page heading is suppressed. */
  embedded?: boolean;
}

export default function ServiceMap({ embedded = false }: ServiceMapProps) {
  const [hours, setHours] = useState<HoursOption>(1);
  const [filterId, setFilterId] = useState<string | null>(null);
  const [serviceFilter, setServiceFilter] = useState<string>('');
  const [graph, setGraph] = useState<XRayServiceGraphResponse | null>(null);
  const [traces, setTraces] = useState<XRayTraceSummaryResponse | null>(null);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [tracesError, setTracesError] = useState<string | null>(null);
  const [coverage, setCoverage] = useState<FleetXRayCoverage | null>(null);
  const [coverageError, setCoverageError] = useState<string | null>(null);
  const [showClients, setShowClients] = useState(false);
  /** Bumped by the 60s poll; a dependency of both fetch effects. */
  const [tick, setTick] = useState(0);

  // Trace detail drawer
  const [selectedTrace, setSelectedTrace] = useState<XRayTraceSummary | null>(null);
  const [traceDetail, setTraceDetail] = useState<XRayTraceDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const activeFilter = TRACE_FILTERS.find((f) => f.id === filterId) ?? null;

  /** The combined X-Ray filter expression, or undefined for an unfiltered window. */
  const filterExpression = useMemo(() => {
    const parts: string[] = [];
    if (activeFilter) parts.push(activeFilter.expression);
    // Escape quotes: a service name containing one would otherwise close the string
    // early and X-Ray would reject the whole expression as malformed.
    if (serviceFilter) parts.push(`service("${serviceFilter.replace(/"/g, '\\"')}")`);
    return parts.length > 0 ? parts.join(' AND ') : undefined;
  }, [activeFilter, serviceFilter]);

  /** What is filtering, in words, for the empty state. Never "no traces" on its own. */
  const filterLabel = useMemo(() => {
    const parts: string[] = [];
    if (activeFilter) parts.push(activeFilter.label);
    if (serviceFilter) parts.push(`service "${serviceFilter}"`);
    return parts.length > 0 ? parts.join(' + ') : 'any filter';
  }, [activeFilter, serviceFilter]);

  // 60s poll. Only bumps a counter; the fetch effects below do the work.
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), POLL_MS);
    return () => window.clearInterval(id);
  }, []);

  // A window or filter change invalidates what is on screen, so drop it: showing the
  // previous window's rows under the new window's label is a stale-data lie. A poll
  // tick deliberately does NOT clear, so refreshes don't flash an empty table.
  useEffect(() => {
    setGraph(null);
    setGraphError(null);
  }, [hours]);

  useEffect(() => {
    setTraces(null);
    setTracesError(null);
  }, [hours, filterExpression]);

  // Service graph. Deliberately NOT keyed on the filter: X-Ray GetServiceGraph accepts
  // no filter expression, so refetching it on a chip click would re-render identical data.
  useEffect(() => {
    let cancelled = false;
    governXRayApi
      .getServiceGraph(hours)
      .then((res) => {
        if (cancelled) return;
        setGraph(res);
        setGraphError(null);
      })
      .catch(() => {
        if (cancelled) return;
        setGraph(null);
        setGraphError('Unable to reach X-Ray GetServiceGraph - check credentials and permissions.');
      });
    return () => {
      cancelled = true;
    };
  }, [hours, tick]);

  // Trace summaries. `filterExpression` is the whole point of the chips: the API and the
  // client method have always accepted it, but this call passed `hours` alone, so every
  // filter was silently dropped on the floor.
  useEffect(() => {
    let cancelled = false;
    governXRayApi
      .getTraceSummaries(hours, filterExpression)
      .then((res) => {
        if (cancelled) return;
        setTraces(res as XRayTraceSummaryResponse);
        setTracesError(null);
      })
      .catch(() => {
        if (cancelled) return;
        setTraces(null);
        setTracesError('Unable to reach X-Ray GetTraceSummaries - check credentials and permissions.');
      });
    return () => {
      cancelled = true;
    };
  }, [hours, filterExpression, tick]);

  // Fleet X-Ray coverage. Deliberately NOT keyed on `hours`: the backend measures a
  // fixed 6h window (the widest GetServiceGraph accepts), so re-fetching on a window
  // change would re-render identical data under a different label. Keyed on `tick` so
  // an open tab cannot go stale.
  useEffect(() => {
    let cancelled = false;
    client
      .get<FleetXRayCoverage>('/api/v1/govern/xray/fleet-coverage')
      .then((res) => {
        if (cancelled) return;
        setCoverage(res.data);
        setCoverageError(null);
      })
      .catch(() => {
        if (cancelled) return;
        // null, not a zeroed object: an unreachable read must never render as
        // "0 agents instrumented", which would be a measurement nobody took.
        setCoverage(null);
        setCoverageError(
          'Unable to reach the fleet X-Ray coverage read - fleet instrumentation is UNKNOWN, not zero.',
        );
      });
    return () => {
      cancelled = true;
    };
  }, [tick]);

  // Load segment detail when a trace row is selected.
  useEffect(() => {
    if (!selectedTrace) {
      setTraceDetail(null);
      setDetailError(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    setTraceDetail(null);

    governXRayApi
      .getTraceDetails([selectedTrace.trace_id])
      .then((details) => {
        if (cancelled) return;
        setTraceDetail(details && details.length > 0 ? details[0] : null);
        setDetailLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setDetailError('Unable to load trace segments.');
        setDetailLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedTrace]);

  // Each badge is gated on its OWN payload flag. The header counts them rather than
  // ORing: `graphLive || tracesLive` let one reachable read badge both panels as live.
  const graphLive = graph?.live ?? false;
  const tracesLive = traces?.live ?? false;
  // The coverage payload's own `live` is itself a floor across five AWS reads; the
  // panel shows reads_measured/reads_attempted so this header bit cannot overclaim.
  const coverageLive = coverage?.live ?? false;
  const liveCount = [graphLive, tracesLive, coverageLive].filter(Boolean).length;

  // "Still in flight" is simply "no payload and no error yet" - no extra loading flag to
  // fall out of sync with, and a poll can never show a spinner over data we already have.
  const graphPending = graph === null && graphError === null;
  const tracesPending = traces === null && tracesError === null;
  // Same "no payload and no error yet" rule. NOT a bare `loading` flag: the gate for
  // every panel on this surface is "pending means nothing has answered", so a poll
  // refresh can never blank data already on screen.
  const coveragePending = coverage === null && coverageError === null;

  const allNodes = (graph?.services ?? []) as XRayServiceNode[];
  // X-Ray emits a `client` pseudo-node for the caller side of every root segment. It
  // carries no SummaryStatistics and usually no meaningful name, so these rendered as
  // blank duplicate cards beside the real service. Folded out of the grid and counted.
  const clientNodes = allNodes.filter((n) => n.type === 'client');
  const services = allNodes.filter((n) => n.type !== 'client');
  const serviceNames = useMemo(
    () => Array.from(new Set(services.map((n) => n.name).filter(Boolean))).sort(),
    [services],
  );

  const traceRows = traces?.traces ?? [];
  const scanned =
    typeof traces?.traces_processed_count === 'number' ? traces.traces_processed_count : null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          {!embedded && (
            <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Service Map &amp; Traces</h1>
          )}
          <p className="text-slate-500 mt-1 max-w-2xl">
            Distributed tracing for the services instrumented with AWS X-Ray in this region.
            AgentCore runtimes do not emit X-Ray segments, so they do not appear in this
            graph &mdash; the panel below measures exactly how much of the agent fleet does.
          </p>
          <div className="mt-2">
            {/* Counted, not ORed. And while the calls are still out it says so:
                "0 of 3 live" would be a measurement we have not taken yet. */}
            <LiveHeader
              live={liveCount === 3}
              label={
                graphPending && tracesPending && coveragePending
                  ? 'Checking X-Ray reachability…'
                  : `${liveCount} of 3 X-Ray reads live`
              }
              caption="GetServiceGraph + GetTraceSummaries + fleet coverage"
              autoRefresh
            />
          </div>
        </div>

        {/* Time window selector */}
        <div className="flex items-center gap-2">
          <Icon name="clock" className="w-4 h-4 text-slate-400" strokeWidth={2} />
          <span className="text-xs text-slate-500">Window:</span>
          <div className="flex items-center border border-slate-200 rounded-lg overflow-hidden">
            {HOURS_OPTIONS.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => setHours(h)}
                className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                  hours === h ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                {h}h
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Summary strip - each tile is gated on the flag of the response it reads, so a
          dead GetServiceGraph cannot be covered by a live GetTraceSummaries. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <MiniStatCard
          label="Instrumented services"
          value={graphLive ? formatCount(services.length) : NOT_MEASURED}
          variant={graphLive ? 'default' : 'muted'}
          sub={
            graphLive
              ? clientNodes.length > 0
                ? `${clientNodes.length} client pseudo-node${clientNodes.length === 1 ? '' : 's'} excluded`
                : 'no client pseudo-nodes'
              : 'GetServiceGraph did not report live data'
          }
          title="Nodes in the X-Ray service graph for the selected window, excluding the client pseudo-nodes X-Ray emits for the caller side of a root segment."
        />
        <MiniStatCard
          label="Traces returned"
          value={tracesLive ? formatCount(traceRows.length) : NOT_MEASURED}
          variant={tracesLive ? 'default' : 'muted'}
          sub={
            !tracesLive
              ? 'GetTraceSummaries did not report live data'
              : scanned !== null
                ? `${scanned.toLocaleString()} scanned by X-Ray`
                : 'X-Ray did not report a scanned count'
          }
          title="Traces in this response. The backend caps the fetch, so this is what was returned, not what exists in the window."
        />
        <MiniStatCard
          label="With faults"
          value={tracesLive ? formatCount(traces?.has_faults) : NOT_MEASURED}
          variant={!tracesLive ? 'muted' : (traces?.has_faults ?? 0) > 0 ? 'danger' : 'success'}
          sub={tracesLive ? 'of the traces returned' : undefined}
          title="Traces flagged HasFault (5xx) by X-Ray, among the traces returned above."
        />
        <MiniStatCard
          label="With errors"
          value={tracesLive ? formatCount(traces?.has_errors) : NOT_MEASURED}
          variant={!tracesLive ? 'muted' : (traces?.has_errors ?? 0) > 0 ? 'warning' : 'success'}
          sub={tracesLive ? 'of the traces returned' : undefined}
          title="Traces flagged HasError (4xx) by X-Ray, among the traces returned above."
        />
      </div>

      {/* Both reads failed - the network, not the data. */}
      {graphError && tracesError && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          <Icon name="exclamation-circle" className="w-4 h-4 flex-shrink-0 mt-0.5" strokeWidth={2} />
          <span>Unable to reach X-Ray - check credentials and permissions.</span>
        </div>
      )}

      {/* ─────────── Fleet coverage ───────────
          Leads the surface deliberately. Everything below this panel describes whatever
          is instrumented in the region, which on this account is NOT the agent fleet -
          so the governance question has to be answered before the topology is shown,
          or the reader assumes the topology IS the answer. */}
      <FleetCoveragePanel
        coverage={coverage}
        pending={coveragePending}
        error={coverageError}
      />

      {/* ─────────── Service Graph ─────────── */}
      <section className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Icon name="share" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <span className="text-sm font-semibold text-slate-900">
              Service Graph &mdash; X-Ray instrumented services, not the agent fleet
            </span>
            {graphLive && services.length > 0 && (
              <span className="text-[11px] text-slate-500">
                {services.length} service{services.length === 1 ? '' : 's'}
              </span>
            )}
          </div>
          {graphLive ? (
            <LiveDataBadge source="X-Ray GetServiceGraph" detail={graph?.note || undefined} live={graphLive} />
          ) : (
            <MockDataBadge integration={graph?.note || 'Connect AWS X-Ray (GetServiceGraph)'} />
          )}
        </div>

        {/* On-screen disclosure, driven by the MEASURED intersection rather than by a
            hardcoded claim. The nodes below are real, live X-Ray data, but they are not
            the governed estate, and a reader who is not told that will assume they are.
            Rendered only when the coverage read actually measured a mismatch. */}
        {typeof coverage?.unmatched_graph_nodes === 'number' &&
          coverage.unmatched_graph_nodes > 0 && (
            <div className="flex items-start gap-2 px-4 py-2.5 bg-amber-50 border-b border-amber-200 text-[11px] text-amber-800">
              <Icon
                name="exclamation-triangle"
                className="w-3.5 h-3.5 flex-shrink-0 mt-0.5"
                strokeWidth={2}
              />
              <span>
                <span className="font-semibold">
                  {coverage.unmatched_graph_nodes} of{' '}
                  {typeof coverage.graph_nodes === 'number'
                    ? coverage.graph_nodes
                    : NOT_MEASURED}{' '}
                  node{coverage.unmatched_graph_nodes === 1 ? '' : 's'} below{' '}
                  {coverage.unmatched_graph_nodes === 1 ? 'is' : 'are'} not a governed agent.
                </span>{' '}
                These are the other X-Ray instrumented services in {coverage.region}. They
                are measured, live AWS data about this account, but they are not part of
                the AI agent fleet and nothing here should be read as fleet coverage.
              </span>
            </div>
          )}

        {graphPending ? (
          <div className="px-4 py-8 text-sm text-slate-400">Loading service graph...</div>
        ) : !graphLive ? (
          <div className="px-4 py-8 text-sm text-slate-500">
            {graphError || graph?.note || 'X-Ray service graph is unavailable - check credentials and permissions.'}
          </div>
        ) : services.length === 0 ? (
          <div className="px-4 py-8">
            <div className="text-sm text-slate-500">
              No service reported a segment to X-Ray in the last {hours}h
            </div>
            <div className="mt-1 text-xs text-slate-400 max-w-2xl">
              A service appears here once it emits X-Ray segments. AgentCore runtimes do not emit
              them, so this graph only ever covers the X-Ray instrumented services in this region.
            </div>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 p-4">
              {services.map((node) => (
                <ServiceNodeCard key={`${node.name}-${node.type}`} node={node} />
              ))}
            </div>

            {/* Folded client pseudo-nodes, named rather than rendered as blank cards. */}
            {clientNodes.length > 0 && (
              <div className="px-4 pb-4">
                <button
                  type="button"
                  onClick={() => setShowClients((v) => !v)}
                  className="flex items-center gap-1.5 text-[11px] text-slate-500 hover:text-slate-700 transition-colors"
                >
                  <Icon
                    name={showClients ? 'chevron-up' : 'chevron-down'}
                    className="w-3.5 h-3.5"
                    strokeWidth={2}
                  />
                  {clientNodes.length} client pseudo-node{clientNodes.length === 1 ? '' : 's'} folded
                </button>
                <div className="mt-1 text-[10px] text-slate-400 max-w-2xl">
                  X-Ray records the caller side of every root segment as a node of type
                  &quot;client&quot;. It carries no SummaryStatistics and usually no service name,
                  so it is not a service and is kept out of the grid and the service count.
                </div>
                {showClients && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {clientNodes.map((node, i) => (
                      <span
                        key={`${node.name}-${i}`}
                        className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-slate-50 text-slate-500 border border-slate-200"
                        title={`type: ${node.type}`}
                      >
                        <Icon name="user-circle" className="w-3 h-3" strokeWidth={2} />
                        {node.name || 'unnamed client'}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {/* ─────────── Trace Summaries ─────────── */}
      <section className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
          <div className="flex items-center gap-2 flex-wrap">
            <Icon name="signal" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <span className="text-sm font-semibold text-slate-900">Recent Traces</span>
            {tracesLive && traceRows.length > 0 && (
              <span className="text-[11px] text-slate-500">
                {scanned !== null
                  ? `showing ${traceRows.length} of ${scanned.toLocaleString()} scanned`
                  : `${traceRows.length} returned`}
              </span>
            )}
            {/* The backend hit its own fetch cap, so the row count is a floor. */}
            <FloorCountBadge
              truncated={traces?.truncated ?? false}
              scanned={traces?.max_traces ?? null}
              noun="traces fetched"
            />
          </div>
          {tracesLive ? (
            <LiveDataBadge source="X-Ray GetTraceSummaries" detail={traces?.note || undefined} live={tracesLive} />
          ) : (
            <MockDataBadge integration={traces?.note || 'Connect AWS X-Ray (GetTraceSummaries)'} />
          )}
        </div>

        {/* Filter chips. Each sets `filter_expression` on GetTraceSummaries - the service
            graph above is intentionally unaffected, because GetServiceGraph takes no filter. */}
        <div className="px-4 py-2.5 border-b border-slate-100 flex flex-wrap items-center gap-2">
          <Icon name="funnel" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" strokeWidth={2} />
          <FilterChip active={filterId === null} onClick={() => setFilterId(null)} label="All traces" icon="queue-list" />
          {TRACE_FILTERS.map((f) => (
            <FilterChip
              key={f.id}
              active={filterId === f.id}
              onClick={() => setFilterId(filterId === f.id ? null : f.id)}
              label={f.label}
              icon={f.icon}
              title={`X-Ray filter expression: ${f.expression}`}
            />
          ))}
          {serviceNames.length > 0 && (
            <select
              value={serviceFilter}
              onChange={(e) => setServiceFilter(e.target.value)}
              className="text-xs border border-slate-200 rounded-lg px-2 py-1 text-slate-600 bg-white hover:bg-slate-50"
              title="Restrict to one service from the graph above"
            >
              <option value="">All services</option>
              {serviceNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
          {filterExpression && (
            <code
              className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-mono"
              title="Sent to GetTraceSummaries as filter_expression"
            >
              {filterExpression}
            </code>
          )}
        </div>

        {tracesPending ? (
          <div className="px-4 py-8 text-sm text-slate-400">Loading traces...</div>
        ) : !tracesLive ? (
          <div className="px-4 py-8 text-sm text-slate-500">
            {tracesError || traces?.note || 'X-Ray traces are unavailable - check credentials and permissions.'}
          </div>
        ) : traceRows.length === 0 ? (
          <div className="px-4 py-8">
            <div className="text-sm text-slate-500">
              No trace matched {filterLabel} in the last {hours}h
            </div>
            <div className="mt-1 text-xs text-slate-400 max-w-2xl">
              Traces appear here for the services instrumented with AWS X-Ray in this region.
              AgentCore runtimes do not emit X-Ray segments, so agent invocations never land in
              this table however wide the window.
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Trace ID</th>
                  <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Service / Operation</th>
                  <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Duration</th>
                  <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Method</th>
                  <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Status</th>
                  <th className="text-left py-2.5 px-4 font-semibold text-slate-700">Flags</th>
                  <th className="text-center py-2.5 px-4 font-semibold text-slate-700">Services</th>
                  <th className="text-right py-2.5 px-4 font-semibold text-slate-700"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {traceRows.map((trace) => {
                  const isSelected = selectedTrace?.trace_id === trace.trace_id;
                  return (
                    <tr
                      key={trace.trace_id}
                      onClick={() => setSelectedTrace(trace)}
                      className={`cursor-pointer transition-colors ${isSelected ? 'bg-indigo-50' : 'hover:bg-slate-50/50'}`}
                    >
                      <td className="py-2.5 px-4">
                        <span className="font-mono text-slate-700" title={trace.trace_id}>
                          {shortTraceId(trace.trace_id)}
                        </span>
                        {trace.is_partial && (
                          <span
                            className="ml-2 inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium bg-slate-100 text-slate-500"
                            title="Trace is still being collected (partial)"
                          >
                            <Icon name="information-circle" className="w-3 h-3" strokeWidth={2} />
                            Partial
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 max-w-[14rem]">
                        <AnnotationCell annotations={trace.annotations} />
                      </td>
                      <td className="py-2.5 px-4 text-slate-600">{formatSeconds(trace.duration)}</td>
                      <td className="py-2.5 px-4 text-slate-600">{trace.http_method || NOT_MEASURED}</td>
                      <td className="py-2.5 px-4">
                        {typeof trace.http_status === 'number' ? (
                          <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${httpStatusStyle(trace.http_status)}`}>
                            {trace.http_status}
                          </span>
                        ) : (
                          <span className="text-slate-400">{NOT_MEASURED}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-1">
                          {TRACE_FLAGS.filter((f) => trace[f.key]).map((f) => (
                            <span
                              key={f.key}
                              className={`inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium ${f.bg} ${f.color}`}
                            >
                              <Icon name={f.icon} className="w-3 h-3" strokeWidth={2} />
                              {f.label}
                            </span>
                          ))}
                          {!trace.has_fault && !trace.has_error && !trace.has_throttle && (
                            <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium bg-emerald-100 text-emerald-700">
                              <Icon name="check" className="w-3 h-3" strokeWidth={2} />
                              OK
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-center">
                        <span
                          className="text-slate-600"
                          title={trace.service_ids.length > 0 ? trace.service_ids.join('\n') : 'No services on this trace'}
                        >
                          {trace.service_ids.length}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <Icon name="chevron-right" className="w-4 h-4 text-slate-300 inline" strokeWidth={2} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ─────────── Trace Detail Drawer ─────────── */}
      {selectedTrace && (
        <TraceDetailDrawer
          trace={selectedTrace}
          detail={traceDetail}
          loading={detailLoading}
          error={detailError}
          onClose={() => setSelectedTrace(null)}
        />
      )}
    </div>
  );
}

// ─────────────────────────── Filter chip ───────────────────────────

/* ───────── Fleet X-Ray coverage ─────────
 *
 * The governance question this surface exists to answer, rendered as a measured
 * answer rather than left to inference from a topology.
 *
 * A ZERO HERE IS A LEGITIMATE RESULT, NOT A FAILURE, and the tone must say so:
 * AgentCore runtimes do not emit X-Ray segments at all, so "0 of 38" is correct
 * by construction. It is styled slate/amber as a structural fact, never rose as
 * a fault, and the panel names where the telemetry actually lands so the zero is
 * attributable instead of alarming.
 *
 * Null handling: every count arrives as `number | null`. `null` means the read
 * FAILED and renders as NOT_MEASURED with a NotMeasuredChip saying why; `0`
 * means the read succeeded and measured zero. There is no arm that turns a null
 * into a 0, and no arm that falls through to a reassuring verdict.
 */
function FleetCoveragePanel({
  coverage,
  pending,
  error,
}: {
  coverage: FleetXRayCoverage | null;
  pending: boolean;
  error: string | null;
}) {
  // Pending is its own arm. Without it, `coverage === null` before the response
  // exists would render the read-failed arm over a request that is still in flight.
  if (pending) {
    return (
      <section className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Icon name="server-stack" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <span className="text-sm font-semibold text-slate-900">Fleet X-Ray coverage</span>
          </div>
          <PendingDataBadge api="GET /govern/xray/fleet-coverage" />
        </div>
        <div className="px-4 py-6 text-sm text-slate-400">
          Measuring how much of the agent fleet emits X-Ray segments&hellip;
        </div>
      </section>
    );
  }

  if (!coverage) {
    return (
      <section className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Icon name="server-stack" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <span className="text-sm font-semibold text-slate-900">Fleet X-Ray coverage</span>
          </div>
          <MockDataBadge integration="GET /govern/xray/fleet-coverage unreachable" />
        </div>
        <div className="px-4 py-5 text-sm text-slate-500">
          {error || 'Fleet X-Ray coverage could not be read.'}
          <div className="mt-1 text-xs text-slate-400">
            Fleet instrumentation is UNKNOWN for this window. It is not zero, and it is not
            clean &mdash; no measurement was taken.
          </div>
        </div>
      </section>
    );
  }

  const total = coverage.agents_total;
  const emitting = coverage.agents_emitting_segments;
  // Measured-ness is an explicit typeof check on BOTH sides. `null >= 0` is true in
  // JS, so a comparison-based gate would quietly treat an unread value as measured.
  const ratioMeasured = typeof total === 'number' && typeof emitting === 'number';
  const partialReads = coverage.reads_measured < coverage.reads_attempted;

  return (
    <section className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <Icon name="server-stack" className="w-4 h-4 text-slate-500" strokeWidth={2} />
          <span className="text-sm font-semibold text-slate-900">Fleet X-Ray coverage</span>
          <span className="text-[11px] text-slate-500">{coverage.region}</span>
          {/* The `live` flag on this payload is a FLOOR - it is true when any ONE of the
              five AWS reads answered - so the measured/attempted pair is shown beside it
              rather than letting a single successful read badge the panel as complete.
              Deliberately NOT a FloorCountBadge: that primitive's tooltip says "scan
              limit reached", and these reads did not hit a cap, they FAILED. Borrowing
              it would describe truncation where the real cause is an error. */}
          {partialReads && (
            <span
              className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-300 cursor-help"
              title={`${coverage.reads_measured} of ${coverage.reads_attempted} AWS reads answered. The counts below are incomplete: whichever read failed leaves its value unknown, not zero.`}
            >
              <Icon name="exclamation-triangle" className="w-2.5 h-2.5" strokeWidth={2} />
              {coverage.reads_measured}/{coverage.reads_attempted} reads
            </span>
          )}
        </div>
        {coverage.live ? (
          <LiveDataBadge source={coverage.source} detail={coverage.note || undefined} live={coverage.live} />
        ) : (
          <MockDataBadge integration={coverage.note || 'No fleet coverage read answered'} />
        )}
      </div>

      {/* The measured answer, stated first and in words. */}
      <div className="px-4 py-4">
        {ratioMeasured ? (
          total === 0 ? (
            // Zero DENOMINATOR. Not a coverage figure at all - there is nothing to
            // cover - and a "0 of 0" ratio would read as a 0% failure. Said in words.
            <div className="flex items-start gap-2">
              <Icon
                name="information-circle"
                className="w-5 h-5 text-slate-400 flex-shrink-0 mt-0.5"
                strokeWidth={2}
              />
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  No agent is deployed in {coverage.region}
                </div>
                <div className="text-xs text-slate-500 mt-0.5 max-w-3xl">
                  Coverage is undefined rather than zero: there is no denominator. Every node
                  in the service graph below is therefore something other than a governed
                  agent.
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-3 flex-wrap">
              <div
                className={`text-3xl font-semibold tabular-nums ${
                  emitting === 0 ? 'text-slate-700' : 'text-emerald-600'
                }`}
              >
                {emitting}
                <span className="text-base font-normal text-slate-400"> of {total}</span>
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-slate-900">
                  {emitting === 0
                    ? 'No fleet agent emits X-Ray segments'
                    : `${emitting} fleet agent${emitting === 1 ? '' : 's'} emit X-Ray segments`}
                </div>
                <div className="text-xs text-slate-500 mt-0.5 max-w-3xl">
                  {emitting === 0 ? (
                    <>
                      This is expected by construction and is <strong>not</strong> a gap to
                      remediate in X-Ray. AgentCore runtimes do not emit X-Ray segments; their
                      OpenTelemetry spans go to per-agent CloudWatch log groups under{' '}
                      <code className="font-mono text-[10px] bg-slate-100 px-1 py-0.5 rounded">
                        /aws/bedrock-agentcore/runtimes/
                      </code>
                      .
                    </>
                  ) : (
                    <>
                      Matched by service name against the region&apos;s X-Ray service graph.
                      The match is deliberately permissive, so this figure is a ceiling.
                    </>
                  )}
                </div>
              </div>
            </div>
          )
        ) : (
          // NOT ASSESSED. An explicit third arm - neither "0 of N" nor a pass. A
          // ternary chain that fell through to either of those would publish a verdict
          // over a measurement that was never taken.
          <div className="flex items-start gap-2">
            <Icon
              name="eye-slash"
              className="w-5 h-5 text-slate-400 flex-shrink-0 mt-0.5"
              strokeWidth={2}
            />
            <div>
              <div className="text-sm font-semibold text-slate-700">
                Fleet X-Ray coverage NOT ASSESSED
              </div>
              <div className="text-xs text-slate-500 mt-0.5 max-w-3xl">
                {typeof total !== 'number'
                  ? 'The fleet inventory read did not answer, so there is no denominator.'
                  : 'The service graph read did not answer, so there is no numerator.'}{' '}
                This is unknown, not zero.
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Supporting measurements. Each tile is independently nullable. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 px-4 pb-4">
        <MiniStatCard
          label="AgentCore runtimes"
          value={
            typeof coverage.agentcore_runtimes === 'number'
              ? formatCount(coverage.agentcore_runtimes)
              : NOT_MEASURED
          }
          variant={typeof coverage.agentcore_runtimes === 'number' ? 'default' : 'muted'}
          sub={
            typeof coverage.agentcore_runtimes === 'number'
              ? `in ${coverage.region}`
              : 'ListAgentRuntimes did not answer'
          }
          title="bedrock-agentcore-control:ListAgentRuntimes. These emit no X-Ray segments by design."
        />
        <MiniStatCard
          label="Classic Bedrock agents"
          value={
            typeof coverage.bedrock_agents === 'number'
              ? formatCount(coverage.bedrock_agents)
              : NOT_MEASURED
          }
          variant={typeof coverage.bedrock_agents === 'number' ? 'default' : 'muted'}
          sub={
            typeof coverage.bedrock_agents === 'number'
              ? `in ${coverage.region}`
              : 'ListAgents did not answer'
          }
          title="bedrock-agent:ListAgents."
        />
        <MiniStatCard
          label="Segment destination"
          value={coverage.segment_destination ?? NOT_MEASURED}
          variant={coverage.segment_destination ? 'default' : 'muted'}
          sub={
            coverage.segment_destination
              ? coverage.segment_destination === 'XRay'
                ? `${coverage.segment_destination_status ?? ''} - the graph is the full picture`.trim()
                : 'segments bypass X-Ray, so an empty graph is expected'
              : 'GetTraceSegmentDestination did not answer'
          }
          title="xray:GetTraceSegmentDestination. When this is CloudWatchLogs, an empty or partial service graph is expected and is NOT evidence of missing instrumentation."
        />
        <MiniStatCard
          label="Agent span log groups"
          value={
            typeof coverage.span_log_groups === 'number'
              ? formatCount(coverage.span_log_groups)
              : NOT_MEASURED
          }
          variant={typeof coverage.span_log_groups === 'number' ? 'default' : 'muted'}
          sub={
            typeof coverage.span_log_groups === 'number'
              ? typeof coverage.span_log_groups_with_data === 'number'
                ? `${coverage.span_log_groups_with_data} with retained data`
                : 'retained volume not reported'
              : 'DescribeLogGroups did not answer'
          }
          title="logs:DescribeLogGroups under /aws/bedrock-agentcore/runtimes/ - where AgentCore spans actually land. 'With retained data' is storedBytes > 0, which is RETAINED volume: a zero does not distinguish 'never written' from 'expired by retentionInDays'."
        />
      </div>

      {/* The backend's own prose. Shown verbatim rather than re-derived, so the UI
          cannot drift from what was actually measured. */}
      {coverage.note && (
        <div className="px-4 pb-4">
          <div className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 max-w-none">
            {coverage.note}
          </div>
        </div>
      )}
    </section>
  );
}

function FilterChip({
  active,
  onClick,
  label,
  icon,
  title,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  icon: IconName;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors ${
        active
          ? 'bg-indigo-600 text-white border-indigo-600'
          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
      }`}
    >
      <Icon name={icon} className="w-3 h-3" strokeWidth={2} />
      {label}
    </button>
  );
}

// ─────────────────────────── Annotations (text only) ───────────────────────────

/** `aws.local.service` / `aws.local.operation` printed as text, nothing inferred. */
function AnnotationCell({ annotations }: { annotations: Record<string, string> }) {
  const service = annotationText(annotations, 'aws.local.service');
  const operation =
    annotationText(annotations, 'aws.local.operation') ?? annotationText(annotations, 'span.name');

  if (!service && !operation) {
    return <span className="text-slate-400" title="This trace carries no aws.local.* annotations.">{NOT_MEASURED}</span>;
  }
  return (
    <div className="min-w-0">
      {service && (
        <div className="truncate text-slate-700" title={service}>
          {service}
        </div>
      )}
      {operation && (
        <div className="truncate text-[10px] text-slate-400" title={operation}>
          {operation}
        </div>
      )}
    </div>
  );
}

/** Every annotation on the trace, as text. The four exporter keys first, then the rest. */
function AnnotationList({ annotations }: { annotations: Record<string, string> }) {
  const named = ANNOTATION_FIELDS.map((f) => ({ ...f, value: annotationText(annotations, f.key) })).filter(
    (f): f is { key: string; label: string; value: string } => f.value !== null,
  );
  const extras = Object.keys(annotations ?? {})
    .filter((k) => !ANNOTATION_FIELDS.some((f) => f.key === k) && annotationText(annotations, k) !== null)
    .sort()
    .map((k) => ({ key: k, label: k, value: annotationText(annotations, k) as string }));
  const rows = [...named, ...extras];

  return (
    <div className="px-5 py-3 border-b border-slate-100">
      <div className="text-[10px] text-slate-400 mb-1.5">Annotations</div>
      {rows.length === 0 ? (
        <div className="text-[11px] text-slate-500">
          This trace carries no annotations. X-Ray records them only when the emitting service
          adds them - the OpenTelemetry exporter sets aws.local.service, aws.local.operation,
          span.kind and span.name.
        </div>
      ) : (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
          {rows.map((row) => (
            <div key={row.key} className="min-w-0">
              <dt className="text-[10px] text-slate-400 truncate" title={row.key}>
                {row.label}
              </dt>
              <dd className="text-[11px] font-medium text-slate-700 break-words">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

// ─────────────────────────── Service Node Card ───────────────────────────

function ServiceNodeCard({ node }: { node: XRayServiceNode }) {
  const failure = worstFailure(node);

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex items-start justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-slate-100 flex items-center justify-center flex-shrink-0">
            <Icon name="cpu-chip" className="w-4 h-4 text-slate-600" strokeWidth={2} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-900 truncate" title={node.name}>
              {node.name}
            </div>
            <div className="text-[10px] text-slate-400 truncate">{node.type || 'unknown'}</div>
          </div>
        </div>
        {/* Worst measured rate, faults outranking errors. Unmeasured gets the slate chip,
            never a colour: this is the spot that used to read "0.0%" in emerald on a node
            with zero successful calls. */}
        {failure === null ? (
          <NotMeasuredChip title="X-Ray reported neither FaultStatistics nor ErrorStatistics for this node in the selected window, so there is no failure rate to show." />
        ) : (
          <span
            className={`inline-flex items-center gap-1 flex-shrink-0 text-[9px] px-1.5 py-0.5 rounded font-medium border ${failureChipTone(failure)}`}
            title={
              failure.kind === 'faults'
                ? 'Worst measured rate is FaultStatistics (5xx) - the service itself failed. Faults outrank errors at an equal rate.'
                : 'Worst measured rate is ErrorStatistics (4xx) - the caller sent something the service rejected.'
            }
          >
            <Icon
              name={failure.rate === 0 ? 'check' : failure.kind === 'faults' ? 'fire' : 'exclamation-triangle'}
              className="w-3 h-3"
              strokeWidth={2}
            />
            {failure.rate.toFixed(1)}% {failure.kind}
          </span>
        )}
      </div>

      {/* Literal grid classes on purpose: StatCardGrid interpolates its column count into
          a class name Tailwind does not safelist, so it ships an unstyled grid. */}
      <div className="grid grid-cols-2 gap-2 mb-3">
        <MiniStatCard
          label="Avg RT"
          value={formatMs(node.response_time_avg_ms)}
          variant={typeof node.response_time_avg_ms === 'number' ? 'default' : 'muted'}
          title="TotalResponseTime / TotalCount from X-Ray SummaryStatistics."
        />
        <MiniStatCard
          label="Faults"
          value={formatRate(node.fault_rate)}
          variant={rateVariant(node.fault_rate, 'faults')}
          title="SummaryStatistics.FaultStatistics (5xx) as a percent of TotalCount. An em dash means X-Ray did not report the bucket."
        />
        <MiniStatCard
          label="Errors"
          value={formatRate(node.error_rate)}
          variant={rateVariant(node.error_rate, 'errors')}
          title="SummaryStatistics.ErrorStatistics (4xx) as a percent of TotalCount. An em dash means X-Ray did not report the bucket."
        />
        <MiniStatCard
          label="Throughput"
          value={formatCount(node.throughput)}
          variant={typeof node.throughput === 'number' ? 'default' : 'muted'}
          title="SummaryStatistics.TotalCount for the selected window."
        />
      </div>

      <div>
        <div className="flex items-center gap-1.5 text-[10px] font-medium text-slate-500 mb-1.5">
          <Icon name="arrows-right-left" className="w-3.5 h-3.5" strokeWidth={2} />
          Downstream ({node.edges.length})
        </div>
        {node.edges.length === 0 ? (
          <div className="text-[10px] text-slate-400 italic">No downstream dependencies</div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {node.edges.map((edge) => (
              <span
                key={edge}
                className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-100"
                title={edge}
              >
                <Icon name="arrow-right" className="w-3 h-3" strokeWidth={2} />
                <span className="max-w-[10rem] truncate">{edge}</span>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ─────────────────────────── Trace Detail Drawer ───────────────────────────

interface TraceDetailDrawerProps {
  trace: XRayTraceSummary;
  detail: XRayTraceDetail | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}

function TraceDetailDrawer({ trace, detail, loading, error, onClose }: TraceDetailDrawerProps) {
  const flat = detail ? flattenSegments(detail.segments) : [];

  // Compute the trace window for the Gantt bars from real segment timings.
  let traceStart = Number.POSITIVE_INFINITY;
  let traceEnd = Number.NEGATIVE_INFINITY;
  for (const { seg } of flat) {
    traceStart = Math.min(traceStart, seg.start_time);
    traceEnd = Math.max(traceEnd, segmentEnd(seg));
  }
  const span = traceEnd - traceStart;
  const hasSpan = Number.isFinite(span) && span > 0;

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-slate-900/20 backdrop-blur-[1px]" onClick={onClose} />

      {/* Panel */}
      <div className="relative w-full max-w-2xl h-full bg-white shadow-2xl border-l border-slate-200 flex flex-col">
        {/* Header */}
        <div className="flex items-start justify-between px-5 py-4 border-b border-slate-200">
          <div className="min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <Icon name="signal" className="w-4 h-4 text-indigo-500" strokeWidth={2} />
              <span className="text-sm font-semibold text-slate-900">Trace Detail</span>
              {detail?.live && <LiveDataBadge source="X-Ray BatchGetTraces" detail={detail?.note || undefined} live={detail.live} />}
            </div>
            <div className="font-mono text-[11px] text-slate-500 break-all" title={trace.trace_id}>
              {trace.trace_id}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors flex-shrink-0"
            title="Close"
          >
            <Icon name="x-mark" className="w-5 h-5" strokeWidth={2} />
          </button>
        </div>

        {/* Meta */}
        <div className="px-5 py-3 border-b border-slate-100 grid grid-cols-2 gap-3 text-xs">
          <div>
            <div className="text-[10px] text-slate-400">Total Duration</div>
            <div className="font-medium text-slate-700">
              {typeof detail?.duration_ms === 'number'
                ? formatMs(detail.duration_ms)
                : formatSeconds(trace.duration)}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">HTTP</div>
            <div className="font-medium text-slate-700">
              {[trace.http_method, trace.http_status].filter((v) => v !== null && v !== undefined && v !== '').join(' ') || NOT_MEASURED}
            </div>
          </div>
          {trace.http_url && (
            <div className="col-span-2">
              <div className="text-[10px] text-slate-400">URL</div>
              <div className="font-medium text-slate-700 break-all">{trace.http_url}</div>
            </div>
          )}
          {trace.users.length > 0 && (
            <div className="col-span-2">
              <div className="text-[10px] text-slate-400">Users</div>
              <div className="font-medium text-slate-700">{trace.users.join(', ')}</div>
            </div>
          )}
        </div>

        {/* Annotations - text only. Never read as a status; see ANNOTATION_FIELDS. */}
        <AnnotationList annotations={trace.annotations} />

        {/* Flags */}
        <div className="px-5 py-2 border-b border-slate-100 flex items-center gap-2">
          {TRACE_FLAGS.filter((f) => trace[f.key]).map((f) => (
            <span key={f.key} className={`inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium ${f.bg} ${f.color}`}>
              <Icon name={f.icon} className="w-3 h-3" strokeWidth={2} />
              {f.label}
            </span>
          ))}
          {!trace.has_fault && !trace.has_error && !trace.has_throttle && (
            <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium bg-emerald-100 text-emerald-700">
              <Icon name="check" className="w-3 h-3" strokeWidth={2} />
              OK
            </span>
          )}
          {trace.is_partial && (
            <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium bg-slate-100 text-slate-500">
              <Icon name="information-circle" className="w-3 h-3" strokeWidth={2} />
              Partial
            </span>
          )}
        </div>

        {/* Segments */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="text-xs font-semibold text-slate-700 mb-3">Segment Timeline</div>
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-slate-400">
              <Icon name="spinner" className="w-4 h-4 animate-spin" strokeWidth={2} />
              Loading segments...
            </div>
          ) : error ? (
            <div className="flex items-start gap-2 text-sm text-rose-600">
              <Icon name="exclamation-circle" className="w-4 h-4 flex-shrink-0 mt-0.5" strokeWidth={2} />
              {error}
            </div>
          ) : !detail || flat.length === 0 ? (
            <div className="text-sm text-slate-500">
              {detail?.note || 'No segment data available for this trace.'}
            </div>
          ) : (
            <div className="space-y-1.5">
              {flat.map(({ seg, depth }) => {
                const offsetPct = hasSpan ? ((seg.start_time - traceStart) / span) * 100 : 0;
                const widthPct = hasSpan ? Math.max((segmentEnd(seg) - seg.start_time) / span * 100, 0.5) : 100;
                const barColor = seg.fault ? 'bg-rose-500' : seg.error ? 'bg-amber-500' : 'bg-indigo-400';
                return (
                  <div key={seg.id} className="text-[11px]">
                    <div className="flex items-center justify-between mb-0.5" style={{ paddingLeft: `${depth * 14}px` }}>
                      <span className="flex items-center gap-1 text-slate-700 min-w-0">
                        {depth > 0 && <Icon name="arrow-right" className="w-3 h-3 text-slate-300 flex-shrink-0" strokeWidth={2} />}
                        <span className="truncate" title={seg.name}>{seg.name}</span>
                        {seg.fault && <Icon name="fire" className="w-3 h-3 text-rose-500 flex-shrink-0" strokeWidth={2} />}
                        {seg.error && !seg.fault && (
                          <Icon name="exclamation-triangle" className="w-3 h-3 text-amber-500 flex-shrink-0" strokeWidth={2} />
                        )}
                      </span>
                      <span className="text-slate-400 flex-shrink-0 ml-2">{formatMs(seg.duration_ms)}</span>
                    </div>
                    <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden" style={{ marginLeft: `${depth * 14}px` }}>
                      <div
                        className={`h-full ${barColor} rounded-full`}
                        style={{ marginLeft: `${offsetPct}%`, width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
