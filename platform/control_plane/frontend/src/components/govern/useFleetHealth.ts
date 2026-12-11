/**
 * useFleetHealth - Live data hooks for the FleetHealth component
 *
 * Combines data from:
 * - governFleetApi: Fleet summary, segments, exceptions
 * - governAgentCoreApi: Agent runtime metrics from CloudWatch
 * - useAgentRegistry: Agent inventory with deployment details
 *
 * Provides:
 * - useFleetStatus(): KPI summary for the fleet
 * - useFleetAgents(filters): Agent list with metrics
 * - useAgentDetail(agentId): Detailed metrics for drawer view
 *
 * NOTE ON NAME COLLISIONS: `useFleetStatus` and `useFleetAgents` also exist in
 * `./operations/useOperationsApi.ts` over `/operations/fleet/*`. These are the
 * `/govern/fleet/summary` + `/govern/agentcore/agent-metrics` pair, and this file's
 * `useFleetStatus` returns GOVERNANCE buckets under health-sounding field names — see
 * `FleetStatusKPIs.kpiSemantics`. Importers must name the file explicitly.
 *
 * EVERY PER-AGENT METRIC IS NULLABLE. `latencyP99`, `errorRate`, `cost24h` and
 * `invocations24h` are `number | null` and null is the normal case on this account: no
 * AgentCore runtime has invocations, so none of them has a denominator. Consumers must test
 * `typeof x === 'number'` (a measured 0 is falsy) and must never let a null reach a
 * threshold comparison or an arithmetic subtraction.
 *
 * WHY `invocations24h` JOINED THEM. The backend collector used to fold "CloudWatch answered
 * this series with no datapoints" into `0.0`, so a count of 0 was ambiguous: either the
 * runtime was queried and had no calls, or nothing was measured about it at all. It now
 * returns `None` for the second case, and `AwsAgentRuntimeMetric.invocations` is
 * `number | null` to match. So a 0 here is now genuinely "counted, and it was zero", and a
 * null is "not counted" — two different sentences that a `?? 0` would merge back into the
 * reassuring one.
 */

import { useState, useEffect, useMemo } from 'react';
import {
  governFleetApi,
  governAgentCoreApi,
  type FleetSummaryResponse,
  type AwsAgentRuntimeMetricsResponse,
  type AwsAgentRuntimeMetric,
  type AwsDiscoveredAgentsResponse,
} from '../../api/client';

// ============================================================================
// Types
// ============================================================================

// 'unknown' exists because zero traffic is not an outage. An AgentCore runtime that
// nothing has invoked reports invocations=0 and avg_latency_ms=0, which the old
// three-state union could only express as 'down' — turning an idle fleet into 29
// fake outages. There is no datapoint to judge such an agent by, and saying so is
// the honest answer rather than picking the most alarming of three wrong options.
export type AgentStatus = 'healthy' | 'degraded' | 'down' | 'unknown';
export type CloudProvider = 'AWS' | 'Azure' | 'GCP';

export interface HealthMetric {
  timestamp: string;
  value: number;
}

export interface Incident {
  id: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  title: string;
  timestamp: string;
  resolved: boolean;
}

export interface SLA {
  name: string;
  target: number;
  current: number;
  status: 'met' | 'at-risk' | 'breached';
}

export interface FleetAgent {
  id: string;
  name: string;
  provider: CloudProvider;
  status: AgentStatus;
  /**
   * NULLABLE, and null is the normal case on this account.
   *
   * These three are per-agent DERIVED values with an invocation denominator. An
   * AgentCore runtime nothing has called publishes invocations=0 / avg_latency_ms=0,
   * and the old `number` type forced that absence to be spelled `0` — which the UI
   * then printed as "0ms", "0.0%" and "$0.00", the error rate in SUCCESS GREEN, for
   * agents whose own status badge said "No traffic".
   *
   * Measured-ness is `typeof x === 'number'`, never truthiness: a genuinely measured
   * 0% error rate is falsy and must still render as a number.
   */
  latencyP99: number | null;
  errorRate: number | null;
  /**
   * NULLABLE. 0 and null are different statements and this field can no longer merge them.
   *
   * `0`    — CloudWatch was queried for this runtime's invocation series and the series
   *          existed with a value of zero. A real measurement; render it as "0".
   * `null` — the series came back with no datapoints. Nothing was counted, so there is no
   *          number to print; render `NOT_MEASURED` (the em dash) with `variant="muted"`,
   *          never a zero and never in a success tone. Do NOT sort or subtract on it, and
   *          do not treat it as evidence the runtime was idle.
   */
  invocations24h: number | null;
  /** null whenever cost was not attributed — always null on the live path, because
   *  CloudWatch runtime metrics carry no cost. */
  cost24h: number | null;
  healthHistory: HealthMetric[];
  lastIncident: string | null;
  owner: string;
  incidents: Incident[];
  slas: SLA[];
  runbookUrl: string;
  framework: string;
  version: string;
  region: string;
  isLive: boolean;
}

export interface FleetFilters {
  status?: AgentStatus | 'all';
  provider?: CloudProvider | 'all';
  search?: string;
}

export interface FleetStatusKPIs {
  total: number;
  /** Governance-compliant count on the live path. NOT a health reading — see the
   *  comment where these are assigned. Kept under the old field names so consumers
   *  compile, but `kpiSemantics` below tells the UI which meaning it holds. */
  healthy: number;
  degraded: number;
  down: number;
  /** null when there is no denominator at all (total === 0). Never 0: a zero
   *  denominator used to produce `healthyPct: 0`, which the KPI card graded `danger`
   *  and painted rose — an "everything is broken" reading of an empty fleet. */
  healthyPct: number | null;
  /** null when NOTHING was invoked, so there is no measured latency. Never 0. */
  avgLatency: number | null;
  /** null when the invocation denominator is zero. Never "0.00". */
  avgErrorRate: string | null;
  /**
   * The denominator behind `avgLatency` and `avgErrorRate`, so the card can say
   * "n of m measured" instead of presenting a two-runtime mean as a fleet average.
   *
   * `metricsQueriedAgents` is how many runtimes were asked. `metricsMeasuredAgents` is how
   * many of them returned a measured, positive invocation count — the set both means are
   * computed over (latency over those of that set which also carried a latency datapoint,
   * so it can be smaller still, never larger). When `metricsMeasuredAgents` is 0 both means
   * are null by construction.
   */
  metricsQueriedAgents: number;
  metricsMeasuredAgents: number;
  /** What healthy/degraded/down actually mean in this payload.
   *  'governance' — policy posture from fleet/summary (compliant / review_needed / blocked).
   *  'health'     — measured runtime health.
   *  The UI must label them accordingly; rendering governance posture as "Healthy"
   *  is the category error this field exists to prevent. */
  kpiSemantics: 'governance' | 'health';
}

// ============================================================================
// Helper Functions
// ============================================================================

function generateHealthHistory(): HealthMetric[] {
  const now = Date.now();
  return Array.from({ length: 12 }, (_, i) => ({
    timestamp: new Date(now - (11 - i) * 5 * 60 * 1000).toISOString(),
    value: 80 + Math.random() * 20 + (Math.random() > 0.85 ? -30 : 0),
  }));
}

function generateIncidents(count: number): Incident[] {
  const severities: Incident['severity'][] = ['critical', 'high', 'medium', 'low'];
  const titles = [
    'High latency detected',
    'Error rate spike',
    'Memory utilization exceeded threshold',
    'Connection timeout to downstream service',
    'Rate limit approached',
    'Model inference timeout',
    'Tool execution failure',
    'Authentication failure spike',
  ];
  return Array.from({ length: count }, (_, i) => ({
    id: `inc-${i}`,
    severity: severities[Math.floor(Math.random() * severities.length)],
    title: titles[Math.floor(Math.random() * titles.length)],
    timestamp: new Date(Date.now() - Math.random() * 7 * 24 * 60 * 60 * 1000).toISOString(),
    resolved: Math.random() > 0.3,
  }));
}

function generateSLAs(): SLA[] {
  return [
    { name: 'Availability', target: 99.9, current: 99.2 + Math.random() * 0.79, status: Math.random() > 0.2 ? 'met' : 'at-risk' },
    { name: 'Latency p99 < 500ms', target: 500, current: 200 + Math.random() * 400, status: Math.random() > 0.3 ? 'met' : 'at-risk' },
    { name: 'Error Rate < 1%', target: 1, current: Math.random() * 1.5, status: Math.random() > 0.25 ? 'met' : 'breached' },
  ];
}

/**
 * True when a value was actually measured. NEVER use truthiness for this: a measured 0 is
 * falsy, and treating it as absent moves a real datapoint into the "no data" bucket.
 *
 * Deliberately a local copy of `aiOpsDerive.isMeasured` rather than an import — this hook
 * has no other reason to depend on the Command Center's derive module, and the predicate is
 * one line.
 */
function isMeasured(v: number | null | undefined): v is number {
  return typeof v === 'number';
}

/**
 * Sum of the MEASURED values only, with the contributing row count.
 *
 * Not a plain `reduce`: `0 + null === 0` in JavaScript, so `rows.reduce((s, v) => s + v, 0)`
 * reports a set in which nothing was measured as a confident 0. `total` is null in exactly
 * that case, and `count` is the "n of m" a reader needs before trusting a partial sum.
 */
function sumMeasured(values: (number | null)[]): { total: number | null; count: number } {
  let total = 0;
  let count = 0;
  for (const v of values) {
    if (isMeasured(v)) {
      total += v;
      count += 1;
    }
  }
  return { total: count > 0 ? total : null, count };
}

/**
 * Mean of the MEASURED values only; null when nothing in the set was measured.
 *
 * `typeof v === 'number'` and not truthiness, because a measured 0 is falsy and
 * dropping it would silently change the denominator.
 */
function meanOfMeasured(values: (number | null)[]): number | null {
  const { total, count } = sumMeasured(values);
  if (total === null) return null;
  return total / count;
}

/**
 * Derive agent health status from latency and error rate thresholds.
 *
 * Both metrics are nullable, and the invocations guard below is what keeps a null out
 * of every threshold comparison: `null >= 50` is `false` and `null > 5` is `false`, but
 * `null <= 30`-style comparisons elsewhere in JS are `true`, so the rule in this repo is
 * that a null must never reach a comparison at all. An agent with no invocations returns
 * before any threshold is evaluated.
 */
function deriveStatus(
  latencyMs: number | null,
  errorRate: number | null,
  invocations: number | null,
): AgentStatus {
  // ZERO TRAFFIC IS NOT AN OUTAGE.
  //
  // This previously returned 'down' for `latencyMs === 0`, and every AgentCore
  // runtime in this account reports invocations=0 / avg_latency_ms=0 because
  // nothing has invoked them. The result was 29 agents rendered as "Down" with
  // pulsing rose dots under a green Live badge — the most alarming possible
  // reading of an idle fleet, and directly contradicted by the KPI row's own
  // "Down 0" two inches above it.
  //
  // An agent that was never called has no measured latency and no measured error
  // rate. That is unknown, not broken: there is no datapoint to judge it by.
  //
  // `invocations === null` lands here too, and must: null means CloudWatch answered the
  // invocation series with no datapoints, so the runtime was not counted at all. That is
  // even less evidence than a measured zero, so it cannot produce a stronger verdict.
  // `isMeasured` first, so the `<= 0` comparison never sees a null — `null <= 0` is `true`
  // in JS and would reach the right answer here by luck, which is not a property to rely on.
  if (!isMeasured(invocations) || invocations <= 0) return 'unknown';
  // Past this point both metrics have an invocation denominator, so they are numbers.
  // Belt-and-braces anyway: an unmeasured metric is 'unknown', never the alarming option.
  if (typeof errorRate !== 'number' || typeof latencyMs !== 'number') return 'unknown';
  // Down: the agent WAS called and more than half the calls failed.
  if (errorRate >= 50) return 'down';
  if (errorRate > 5 || latencyMs > 2000) return 'degraded';
  return 'healthy';
}

/**
 * Map a live CloudWatch agent metric to FleetAgent format
 */
function liveMetricToFleetAgent(
  metric: AwsAgentRuntimeMetric,
  index: number,
): FleetAgent {
  // THE DENOMINATOR GATE. Every derived value below exists only when the fields it is
  // derived FROM were measured. `isMeasured` and not truthiness, because a measured 0 is
  // falsy.
  //
  // All four wire fields are `number | null`, and null means "CloudWatch was queried and
  // answered this series with no datapoints" — not zero. Narrowed once here so that no
  // expression below has to re-derive it.
  //
  // What was here before: `errorRate` fell back to 0 and `latencyP99` was published
  // unconditionally, so all 29 AgentCore runtimes on this account — none of which the
  // health probe found a datapoint for — shipped "0ms" and a 0.00% error rate that the
  // drawer rendered in emerald. A perfect-reliability reading for an agent nothing called.
  const invocations = isMeasured(metric.invocations) ? metric.invocations : null;
  const errors = isMeasured(metric.errors) ? metric.errors : null;
  const avgLatencyMs = isMeasured(metric.avg_latency_ms) ? metric.avg_latency_ms : null;

  // A rate needs BOTH operands measured AND a non-zero denominator, else null. Note that a
  // MEASURED invocations=0 is a real measurement and still not a denominator: dividing by it
  // gives NaN or Infinity, and falling back to 0 would claim perfect reliability for a
  // runtime that handled no traffic.
  const errorRate =
    invocations !== null && invocations > 0 && errors !== null
      ? parseFloat(((errors / invocations) * 100).toFixed(2))
      : null;
  // Only average latency is exposed by the runtime metric; surface the real value
  // rather than a fabricated p99 (previously avg * 1.5).
  //
  // Gated on the latency series' OWN measured-ness, not on the invocation count. Since the
  // collector stopped defaulting empty series to 0.0, a null here already means "no latency
  // datapoints", so an extra invocations gate would only be able to discard a latency
  // reading that CloudWatch did return.
  const latencyP99 = avgLatencyMs !== null ? Math.round(avgLatencyMs) : null;
  const status = deriveStatus(latencyP99, errorRate, invocations);

  return {
    // IDENTITY FROM THE RUNTIME NAME, NOT THE ARRAY POSITION.
    //
    // This was `live-cw-${index}` — the row's offset in whatever order CloudWatch
    // happened to return. That value is used as both the React key and the row's identity,
    // and `GetMetricData` guarantees no ordering, so between two fetches `live-cw-3` can
    // designate a DIFFERENT runtime. Anything keyed to it — a selection, an expanded row,
    // a drawer — then silently reattaches to another agent, with no error and nothing on
    // screen to suggest it. It also cannot be joined to anything: every other surface
    // keys agents by id or name, and an ordinal matches neither, so this was the one of
    // the fleet's nine identity vocabularies that could never participate in a join at
    // all.
    //
    // `runtime_name` is the only identifier this payload carries, and it is not a perfect
    // one: CloudWatch dimension values are not guaranteed unique and AWS does not promise
    // a name is stable for a runtime's lifetime. It is still strictly better than an
    // ordinal — it is stable across re-fetches, and it is the key the rest of this module
    // already joins on (`AgentRegistry.tsx` looks metrics up by
    // `runtime_name.toLowerCase()`). Measured against this account on 2026-11-12: 38 rows,
    // 38 distinct lowercased names, 0 empty, so there is no collision to resolve today.
    //
    // The index survives ONLY as a disambiguator for a nameless row, where it is honest:
    // with no name there is nothing else to key on, and `live-cw-unnamed-<n>` says so
    // rather than pretending the ordinal is an identity.
    id: metric.runtime_name?.trim()
      ? `live-cw-${metric.runtime_name.trim()}`
      : `live-cw-unnamed-${index}`,
    name: metric.runtime_name,
    provider: 'AWS',
    status,
    latencyP99,
    errorRate,
    // The narrowed value, so null survives to the renderer. NOT `?? 0`: a runtime whose
    // invocation series had no datapoints was never counted, and "0" is the one reading that
    // makes that indistinguishable from a runtime we counted and found idle.
    invocations24h: invocations,
    // null, not 0. Real 24h cost is not available from CloudWatch runtime metrics, and
    // "$0.00" is a spend claim; an em dash is the absence of one.
    cost24h: null,
    healthHistory: [], // no fabricated sparkline for live agents
    lastIncident: null, // real incident history is not wired for live agents
    owner: 'AWS Account',
    incidents: [], // real incident data is not wired for live agents
    slas: [], // real SLA data is not wired for live agents
    // Empty, not a plausible-looking URL. 'https://wiki.example.com/runbooks/aws-agent'
    // was rendered as a working runbook link for every live agent.
    runbookUrl: '',
    // Empty rather than invented. `AwsAgentRuntimeMetric` carries only runtime_name,
    // invocations, avg_latency_ms, errors and sessions - there is no framework, version
    // or region on the payload to read. These previously read 'Bedrock AgentCore',
    // 'v1.0.0' and 'us-east-1' for EVERY live agent and were printed in the drawer
    // subtitle as "Bedrock AgentCore v1.0.0 - us-east-1", which looks like discovered
    // metadata. 'v1.0.0' in particular is a version nobody deployed.
    framework: '',
    version: '',
    region: '',
    isLive: true,
  };
}

// ============================================================================
// Mock Data (fallback when no live data)
// ============================================================================

const MOCK_AGENTS: FleetAgent[] = [
  // AWS Agents
  { id: 'aws-1', name: 'Customer Support Bot', provider: 'AWS', status: 'healthy', latencyP99: 245, errorRate: 0.3, invocations24h: 45200, cost24h: 128.50, healthHistory: generateHealthHistory(), lastIncident: null, owner: 'support-team', incidents: generateIncidents(2), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/support-bot', framework: 'Bedrock Agents', version: '2.3.1', region: 'us-east-1', isLive: false },
  { id: 'aws-2', name: 'Document Processor', provider: 'AWS', status: 'healthy', latencyP99: 890, errorRate: 0.5, invocations24h: 12800, cost24h: 89.20, healthHistory: generateHealthHistory(), lastIncident: '2024-01-08', owner: 'data-team', incidents: generateIncidents(4), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/doc-processor', framework: 'LangGraph', version: '1.8.0', region: 'us-west-2', isLive: false },
  { id: 'aws-3', name: 'Fraud Detection Agent', provider: 'AWS', status: 'degraded', latencyP99: 1250, errorRate: 2.1, invocations24h: 89400, cost24h: 234.80, healthHistory: generateHealthHistory(), lastIncident: '2024-01-10', owner: 'risk-team', incidents: generateIncidents(6), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/fraud-agent', framework: 'Bedrock Agents', version: '3.1.0', region: 'us-east-1', isLive: false },
  { id: 'aws-4', name: 'Inventory Optimizer', provider: 'AWS', status: 'healthy', latencyP99: 340, errorRate: 0.2, invocations24h: 8900, cost24h: 45.60, healthHistory: generateHealthHistory(), lastIncident: null, owner: 'supply-chain', incidents: generateIncidents(1), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/inventory-opt', framework: 'AutoGen', version: '0.4.2', region: 'eu-west-1', isLive: false },
  { id: 'aws-5', name: 'Compliance Checker', provider: 'AWS', status: 'down', latencyP99: 0, errorRate: 100, invocations24h: 0, cost24h: 0, healthHistory: generateHealthHistory().map(h => ({ ...h, value: 0 })), lastIncident: '2024-01-11', owner: 'compliance-team', incidents: generateIncidents(8), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/compliance', framework: 'Bedrock Agents', version: '2.0.5', region: 'us-east-1', isLive: false },
  // Azure Agents
  { id: 'azure-1', name: 'Knowledge Assistant', provider: 'Azure', status: 'healthy', latencyP99: 310, errorRate: 0.4, invocations24h: 23400, cost24h: 67.80, healthHistory: generateHealthHistory(), lastIncident: null, owner: 'knowledge-team', incidents: generateIncidents(2), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/knowledge-assist', framework: 'Semantic Kernel', version: '1.2.0', region: 'eastus', isLive: false },
  { id: 'azure-2', name: 'HR Onboarding Bot', provider: 'Azure', status: 'healthy', latencyP99: 420, errorRate: 0.6, invocations24h: 3200, cost24h: 23.40, healthHistory: generateHealthHistory(), lastIncident: '2024-01-05', owner: 'hr-team', incidents: generateIncidents(3), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/hr-bot', framework: 'Azure AI Agent Service', version: '1.0.3', region: 'westus2', isLive: false },
  { id: 'azure-3', name: 'Sales Intelligence', provider: 'Azure', status: 'degraded', latencyP99: 980, errorRate: 1.8, invocations24h: 15600, cost24h: 98.50, healthHistory: generateHealthHistory(), lastIncident: '2024-01-11', owner: 'sales-ops', incidents: generateIncidents(5), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/sales-intel', framework: 'LangChain', version: '0.1.5', region: 'northeurope', isLive: false },
  { id: 'azure-4', name: 'IT Helpdesk Agent', provider: 'Azure', status: 'healthy', latencyP99: 280, errorRate: 0.3, invocations24h: 67800, cost24h: 156.20, healthHistory: generateHealthHistory(), lastIncident: null, owner: 'it-support', incidents: generateIncidents(2), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/it-helpdesk', framework: 'Semantic Kernel', version: '1.3.1', region: 'westeurope', isLive: false },
  { id: 'azure-5', name: 'Legal Review Assistant', provider: 'Azure', status: 'healthy', latencyP99: 1100, errorRate: 0.1, invocations24h: 890, cost24h: 34.70, healthHistory: generateHealthHistory(), lastIncident: null, owner: 'legal-team', incidents: generateIncidents(1), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/legal-review', framework: 'AutoGen', version: '0.4.0', region: 'eastus2', isLive: false },
  // GCP Agents
  { id: 'gcp-1', name: 'Data Analytics Agent', provider: 'GCP', status: 'healthy', latencyP99: 560, errorRate: 0.7, invocations24h: 34500, cost24h: 112.30, healthHistory: generateHealthHistory(), lastIncident: '2024-01-07', owner: 'analytics-team', incidents: generateIncidents(3), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/data-analytics', framework: 'Vertex AI Agents', version: '2.1.0', region: 'us-central1', isLive: false },
  { id: 'gcp-2', name: 'Marketing Copilot', provider: 'GCP', status: 'healthy', latencyP99: 380, errorRate: 0.5, invocations24h: 8900, cost24h: 45.80, healthHistory: generateHealthHistory(), lastIncident: null, owner: 'marketing-team', incidents: generateIncidents(2), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/marketing-copilot', framework: 'LangChain', version: '0.1.8', region: 'europe-west1', isLive: false },
  { id: 'gcp-3', name: 'Code Review Bot', provider: 'GCP', status: 'degraded', latencyP99: 1450, errorRate: 3.2, invocations24h: 12300, cost24h: 78.90, healthHistory: generateHealthHistory(), lastIncident: '2024-01-10', owner: 'platform-team', incidents: generateIncidents(7), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/code-review', framework: 'CrewAI', version: '0.28.0', region: 'us-east4', isLive: false },
  { id: 'gcp-4', name: 'Financial Analyst', provider: 'GCP', status: 'healthy', latencyP99: 720, errorRate: 0.2, invocations24h: 5600, cost24h: 89.40, healthHistory: generateHealthHistory(), lastIncident: null, owner: 'finance-team', incidents: generateIncidents(1), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/financial-analyst', framework: 'Vertex AI Agents', version: '2.0.4', region: 'us-central1', isLive: false },
  { id: 'gcp-5', name: 'Research Assistant', provider: 'GCP', status: 'down', latencyP99: 0, errorRate: 100, invocations24h: 0, cost24h: 0, healthHistory: generateHealthHistory().map(h => ({ ...h, value: 0 })), lastIncident: '2024-01-11', owner: 'research-team', incidents: generateIncidents(9), slas: generateSLAs(), runbookUrl: 'https://wiki.example.com/runbooks/research-assist', framework: 'CrewAI', version: '0.27.5', region: 'asia-east1', isLive: false },
];

// ============================================================================
// useFleetStatus - KPI summary for fleet
// ============================================================================

export interface UseFleetStatusResult {
  loading: boolean;
  error: string | null;
  kpis: FleetStatusKPIs;
  source: 'live' | 'demo' | 'mixed';
  refresh: () => void;
}

export function useFleetStatus(): UseFleetStatusResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [summaryData, setSummaryData] = useState<FleetSummaryResponse | null>(null);
  const [metricsData, setMetricsData] = useState<AwsAgentRuntimeMetricsResponse | null>(null);

  useEffect(() => {
    const loadData = async () => {
      setLoading(true);
      setError(null);

      try {
        const [summaryRes, metricsRes] = await Promise.allSettled([
          governFleetApi.summary(),
          governAgentCoreApi.agentMetrics(1), // 1 day for 24h metrics
        ]);

        if (summaryRes.status === 'fulfilled') {
          setSummaryData(summaryRes.value);
        }
        if (metricsRes.status === 'fulfilled') {
          setMetricsData(metricsRes.value);
        }

        if (summaryRes.status === 'rejected' && metricsRes.status === 'rejected') {
          setError('Unable to load fleet data - showing demo data');
        }
      } catch (err) {
        console.error('Failed to load fleet status:', err);
        setError('Unable to load fleet data - showing demo data');
      } finally {
        setLoading(false);
      }
    };

    loadData();
  }, [refreshKey]);

  const result = useMemo(() => {
    const hasLiveSummary = summaryData?.live;
    const hasLiveMetrics = metricsData?.live;

    let kpis: FleetStatusKPIs;

    if (hasLiveSummary && summaryData) {
      // Use live fleet summary data
      const summary = summaryData.summary;
      const total = summary.total;
      // GOVERNANCE POSTURE, NOT HEALTH. These three come from
      // summary.governance.{compliant,review_needed,blocked} and answer "is this
      // agent policy-compliant", not "is it up". They were previously assigned to
      // healthy/degraded/down, so the UI rendered "Healthy 81%" for what is really
      // percent-governance-compliant, and "Degraded 7" for the seven classic Bedrock
      // agents — which are review_needed only because govern_fleet_service hardcodes
      // has_policy=False for them. Zero agents were actually degraded.
      //
      // Renamed at the boundary so the labels downstream cannot keep claiming health.
      // Real runtime health comes from the metrics payload below, where it is
      // measured, and is null when nothing was invoked.
      const governanceCompliant = summary.governance.compliant;
      const governanceReviewNeeded = summary.governance.review_needed;
      const governanceBlocked = summary.governance.blocked;

      // null, NOT 0. Only agents with invocations>0 have a measured latency or error
      // rate; in this account that set is empty, so the old initializers fell through
      // and rendered "Avg Latency p99 0ms" plus "Avg Error Rate 0.00%" in SUCCESS
      // GREEN — a perfect-reliability reading for a fleet nothing has ever called.
      // CLAUDE.md requires "no denominator" here, never 0.
      let avgLatency: number | null = null;
      let avgErrorRate: string | null = null;
      // The denominator both means are computed over, reported alongside them so the card can
      // say "n of m measured". A mean over 2 of 29 runtimes is not a fleet average, and
      // printing it without its denominator is how a partial reading gets read as a total one.
      let metricsQueriedAgents = 0;
      let metricsMeasuredAgents = 0;

      if (hasLiveMetrics && metricsData?.by_agent.length) {
        metricsQueriedAgents = metricsData.by_agent.length;
        // "Active" requires a MEASURED positive count. A null invocation count is not evidence
        // the runtime was idle — it is evidence nothing was measured about it, so it belongs
        // in neither the numerator nor the denominator of a fleet average.
        const activeAgents = metricsData.by_agent.filter(
          a => isMeasured(a.invocations) && a.invocations > 0
        );
        metricsMeasuredAgents = activeAgents.length;

        // Mean over the measured latencies only, and null when not one of them was measured.
        // A `?? 0` inside the old reduce would have let an unmeasured runtime vote for
        // "instant" and pull the fleet mean toward zero.
        const latencyMean = meanOfMeasured(activeAgents.map(a => a.avg_latency_ms));
        avgLatency = latencyMean === null ? null : Math.round(latencyMean);

        // Sum only the measured rows. `0 + null === 0` in JS, so the old plain reduces
        // reported a fleet in which nothing was measured as a confident 0 errors over 0
        // invocations — the most reassuring wrong pair of numbers this surface can produce.
        const totalErrors = sumMeasured(activeAgents.map(a => a.errors)).total;
        const totalInvocations = sumMeasured(activeAgents.map(a => a.invocations)).total;
        // BOTH operands measured AND a non-zero denominator, else null. Never "0.00".
        avgErrorRate =
          totalErrors !== null && totalInvocations !== null && totalInvocations > 0
            ? ((totalErrors / totalInvocations) * 100).toFixed(2)
            : null;
      }

      kpis = {
        total,
        healthy: governanceCompliant,
        degraded: governanceReviewNeeded,
        down: governanceBlocked,
        // null, not 0, when nothing was discovered. A zero denominator produced 0, the
        // card graded it `danger`, and an empty fleet rendered as a rose "0%".
        healthyPct: total > 0 ? Math.round((governanceCompliant / total) * 100) : null,
        avgLatency,
        avgErrorRate,
        metricsQueriedAgents,
        metricsMeasuredAgents,
        // The live path serves fleet/summary's GOVERNANCE buckets. Declared so the
        // component labels them "Policy compliant" rather than "Healthy".
        kpiSemantics: 'governance',
      };
    } else {
      // Fallback to mock data calculations
      const total = MOCK_AGENTS.length;
      const healthy = MOCK_AGENTS.filter(a => a.status === 'healthy').length;
      const degraded = MOCK_AGENTS.filter(a => a.status === 'degraded').length;
      const down = MOCK_AGENTS.filter(a => a.status === 'down').length;
      const healthyAgents = MOCK_AGENTS.filter(a => a.status !== 'down');
      // Averaged over the MEASURED members only, and null when none of them is measured.
      // The old '0'/'0.00' fallbacks are gone: the seeded set happens to be fully
      // populated today, but a fallback that invents a flattering number is the exact
      // shape of the bug being fixed on the live path.
      const avgLatencyMean = meanOfMeasured(healthyAgents.map(a => a.latencyP99));
      const avgLatency = avgLatencyMean === null ? null : Math.round(avgLatencyMean);
      const avgErrorRateMean = meanOfMeasured(healthyAgents.map(a => a.errorRate));
      const avgErrorRate = avgErrorRateMean === null ? null : avgErrorRateMean.toFixed(2);

      // Mock agents carry real health statuses, so on this path the buckets genuinely
      // ARE health — and the whole block sits behind a Demo badge anyway.
      kpis = {
        total, healthy, degraded, down,
        healthyPct: total > 0 ? Math.round((healthy / total) * 100) : null,
        avgLatency, avgErrorRate,
        // Same "n of m" on the seeded path: the set the two means were taken over, and how
        // many of its members actually carried a value. Fully populated today, but computed
        // rather than hardcoded so a seeded row that loses a metric cannot inflate the
        // denominator the card prints.
        metricsQueriedAgents: healthyAgents.length,
        metricsMeasuredAgents: healthyAgents.filter(
          a => isMeasured(a.latencyP99) || isMeasured(a.errorRate)
        ).length,
        kpiSemantics: 'health',
      };
    }

    const source: 'live' | 'demo' | 'mixed' =
      hasLiveSummary && hasLiveMetrics ? 'live' :
      hasLiveSummary || hasLiveMetrics ? 'mixed' : 'demo';

    return {
      loading,
      error,
      kpis,
      source,
      refresh: () => setRefreshKey(k => k + 1),
    };
  }, [loading, error, summaryData, metricsData]);

  return result;
}

// ============================================================================
// useFleetAgents - Agent list with metrics and filtering
// ============================================================================

export interface UseFleetAgentsResult {
  loading: boolean;
  error: string | null;
  agents: FleetAgent[];
  liveCount: number;
  demoCount: number;
  source: 'live' | 'demo' | 'mixed';
  /**
   * ISO instant at which the CloudWatch runtime-metrics response was received by this
   * browser, or null when no live response backs the list.
   *
   * This exists because the detail drawer used to print a hardcoded "Last updated: just
   * now" next to every agent's status — a freshness claim no data supported, and one that
   * stayed "just now" forever. `AwsAgentRuntimeMetricsResponse` carries no timestamp
   * (only `by_agent`, `window_days`, `live`, `source`, `note`), so the one honest thing
   * available is when WE read it, and the UI must say exactly that rather than implying
   * AWS observed it then.
   */
  fetchedAt: string | null;
  refresh: () => void;
}

export function useFleetAgents(filters?: FleetFilters): UseFleetAgentsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [metricsData, setMetricsData] = useState<AwsAgentRuntimeMetricsResponse | null>(null);
  const [metricsFetchedAt, setMetricsFetchedAt] = useState<string | null>(null);
  const [discoveredAgents, setDiscoveredAgents] = useState<AwsDiscoveredAgentsResponse | null>(null);

  useEffect(() => {
    const loadData = async () => {
      setLoading(true);
      setError(null);

      try {
        const [metricsRes, agentsRes] = await Promise.allSettled([
          governAgentCoreApi.agentMetrics(1), // 1 day for 24h metrics
          governAgentCoreApi.agents(),
        ]);

        if (metricsRes.status === 'fulfilled') {
          setMetricsData(metricsRes.value);
          // Stamped only on a fulfilled response, so a failed refresh cannot leave a
          // stale time on screen presented as current.
          setMetricsFetchedAt(new Date().toISOString());
        } else {
          setMetricsFetchedAt(null);
        }
        if (agentsRes.status === 'fulfilled') {
          setDiscoveredAgents(agentsRes.value);
        }

        if (metricsRes.status === 'rejected' && agentsRes.status === 'rejected') {
          setError('Unable to load agent data - showing demo data');
        }
      } catch (err) {
        console.error('Failed to load fleet agents:', err);
        setError('Unable to load agent data - showing demo data');
      } finally {
        setLoading(false);
      }
    };

    loadData();
  }, [refreshKey]);

  const result = useMemo(() => {
    // Build live agents from CloudWatch metrics. Narrowed off `metricsData` inline rather
    // than through a `hasLiveMetrics` boolean, which carries no narrowing — the `metricsData!`
    // that used to stand here was load-bearing for the compiler.
    const liveAgents: FleetAgent[] =
      metricsData && metricsData.live && metricsData.by_agent.length > 0
        ? metricsData.by_agent.map((metric, i) => liveMetricToFleetAgent(metric, i))
        : [];

    // Use live agents when we have them; only fall back to mock/demo agents when
    // there are none. Never inject demo agents alongside live ones — that would
    // render 15 fabricated agents under a live badge.
    const usingLive = liveAgents.length > 0;
    const allAgents = usingLive ? liveAgents : MOCK_AGENTS;

    // Apply filters
    let filteredAgents = allAgents;

    if (filters?.status && filters.status !== 'all') {
      filteredAgents = filteredAgents.filter(a => a.status === filters.status);
    }

    if (filters?.provider && filters.provider !== 'all') {
      filteredAgents = filteredAgents.filter(a => a.provider === filters.provider);
    }

    if (filters?.search) {
      const q = filters.search.toLowerCase();
      filteredAgents = filteredAgents.filter(a =>
        a.name.toLowerCase().includes(q) ||
        a.owner.toLowerCase().includes(q)
      );
    }

    const liveCount = liveAgents.length;
    const demoCount = usingLive ? 0 : MOCK_AGENTS.length;
    const source: 'live' | 'demo' | 'mixed' = usingLive ? 'live' : 'demo';

    return {
      loading,
      error,
      agents: filteredAgents,
      liveCount,
      demoCount,
      source,
      // null on the seeded path: MOCK_AGENTS were never fetched, so there is no read time
      // to report and the drawer shows no freshness line at all.
      fetchedAt: usingLive ? metricsFetchedAt : null,
      refresh: () => setRefreshKey(k => k + 1),
    };
  }, [loading, error, metricsData, metricsFetchedAt, discoveredAgents, filters?.status, filters?.provider, filters?.search]);

  return result;
}

// ============================================================================
// useAgentDetail - Detailed metrics for a specific agent
// ============================================================================

export interface AgentDetailMetrics {
  latencyTrend: { hour: string; latency: number; errors: number; invocations: number }[];
  slas: SLA[];
  incidents: Incident[];
}

export interface UseAgentDetailResult {
  loading: boolean;
  error: string | null;
  agent: FleetAgent | null;
  detailMetrics: AgentDetailMetrics | null;
  source: 'live' | 'demo';
}

export function useAgentDetail(agentId: string | null): UseAgentDetailResult {
  const { agents, loading: agentsLoading } = useFleetAgents();

  const result = useMemo(() => {
    if (!agentId) {
      return {
        loading: false,
        error: null,
        agent: null,
        detailMetrics: null,
        source: 'demo' as const,
      };
    }

    const agent = agents.find(a => a.id === agentId) || null;

    if (!agent) {
      return {
        loading: agentsLoading,
        error: agentsLoading ? null : 'Agent not found',
        agent: null,
        detailMetrics: null,
        source: 'demo' as const,
      };
    }

    // No trend. This used to manufacture 24 hourly points from Math.random():
    //
    //   latency: agent.latencyP99 * (0.6 + Math.random() * 0.8)
    //   errors:  agent.errorRate  * (0.5 + Math.random())
    //   invocations: agent.invocations24h / 24 * (0.5 + Math.random())
    //
    // Three problems. It is random, so the "trend" changed on every render and any shape a
    // viewer read into it was noise. It is returned with `source: 'live'` below whenever the
    // agent is live, so noise would have been labelled as measured. And random variation is
    // more convincing than a static mock precisely because it looks like real telemetry.
    //
    // No component consumes useAgentDetail today, so nothing rendered it — but leaving a
    // fabricated series in the returned object is how it gets rendered by whoever wires this
    // up next. An empty series makes the absence explicit.
    //
    // To populate it for real: CloudWatch GetMetricData over AWS/Bedrock-AgentCore with
    // period=3600 for the agent's runtime dimension, which is the same source the AgentCore
    // telemetry endpoint already uses for its per-agent invocation counts.
    const latencyTrend: { hour: string; latency: number; errors: number; invocations: number }[] = [];

    return {
      loading: agentsLoading,
      error: null,
      agent,
      detailMetrics: {
        latencyTrend,
        slas: agent.slas,
        incidents: agent.incidents,
      },
      source: agent.isLive ? 'live' as const : 'demo' as const,
    };
  }, [agentId, agents, agentsLoading]);

  return result;
}

// Export mock data for fallback use
export { MOCK_AGENTS };
