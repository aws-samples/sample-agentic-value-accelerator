/**
 * useLiveKPIs — Centralized hook for Command Center KPIs from live AWS APIs.
 *
 * Aggregates data from multiple govern APIs to compute executive-level KPIs:
 * - Total agents (from governAgentCoreApi)
 * - Compliance % (from governPostureApi configCompliance)
 * - Risk score (from governRiskPostureApi securityHub + governSecurityApi)
 * - Guardrail block rate (from governGuardrailsApi telemetry)
 * - Cost metrics (from governCostApi)
 * - Invocation safety (from governInvocationSafetyApi)
 *
 * Returns live values where available, with fallback to mock/default values.
 * All fetches are independent and gracefully handle failures.
 */
import { useState, useEffect, useMemo } from 'react';
import {
  governAgentCoreApi,
  governPostureApi,
  governRiskPostureApi,
  governSecurityApi,
  governGuardrailsApi,
  governInvocationSafetyApi,
  governCostApi,
  governModelsApi,
  governTrailApi,
  governResourceTagsApi,
  type AwsDiscoveredAgentsResponse,
  type AwsConfigCompliance,
  type AwsRiskPostureResponse,
  type AwsSecurityPostureResponse,
  type AwsGuardrailTelemetryResponse,
  type AwsInvocationSafetyResponse,
  type AwsCostModelBreakdown,
  type AwsModelMetricsResponse,
  type AwsAiCallersResponse,
  type AwsGovernanceResourceTagsResponse,
} from '../../api/client';
import { useDataSources } from './DataSourceContext';
import { COMMAND_CENTER_COST_MONTHS, deriveCostWindowDays } from './useAwsCost';

// ─────────────────────────── Types ───────────────────────────

export interface LiveKPIs {
  // Agent counts
  totalAgents: number;
  bedrockAgents: number;
  agentcoreRuntimes: number;
  externalAgents: number;  // Multi-cloud + SaaS
  governedAgents: number;
  governedPct: number;

  // Compliance
  configCompliancePct: number;
  configCompliant: number;
  configNonCompliant: number;
  configTotalRules: number;

  // Security / Risk
  criticalFindings: number;
  highFindings: number;
  totalFindings: number;
  securitySourcesLive: number;

  // Guardrails
  totalGuardrails: number;
  guardrailInvocations: number;
  guardrailInterventions: number;
  interventionRatePct: number;
  guardrailsWithMetrics: number;

  // Invocation Safety
  //
  // Both nullable, and they start null rather than 0. They are derived from
  // `stopReason`, which lives inside the invocation record's output body and is absent
  // from every record when Bedrock invocation logging has text data delivery off — so
  // the API itself returns null for them. A 0 default would re-manufacture downstream
  // exactly the clean-safety-record claim the API stopped making.
  guardrailBlocked: number | null;
  invocationWindowDays: number;
  invocationInterventionPct: number | null;

  // Cost
  totalCost: number;
  costWindowDays: number;
  costByModel: { model: string; amount: number }[];

  // Runtime
  totalInvocations: number;
  /**
   * Trailing window the CloudWatch invocation count covers, in days.
   *
   * Load-bearing, and still load-bearing after the cost window was standardised:
   * `totalCost` comes from governCostApi.byModel(COMMAND_CENTER_COST_MONTHS) - THREE
   * CALENDAR MONTHS, reported exactly as `costWindowDays` - while `totalInvocations`
   * comes from governModelsApi.runtimeMetrics(7) - SEVEN DAYS. Aligning the cost window
   * across the page did NOT align it with this one, so dividing one by the other still
   * overstates cost per invocation by roughly the ratio of the windows. Any consumer
   * combining the two must reduce both to a daily rate first (AIQualityMonitor's
   * `costPerInvocationDaily` and metrics/useLiveMetrics' finops.cost-per-task both do)
   * and must say which two windows it used.
   */
  runtimeWindowDays: number;
  //: null when NO error series answered in any region. Not zero: measured in us-east-1,
  //: InvocationClientErrors / InvocationServerErrors / InvocationThrottles are absent
  //: from the AWS/Bedrock namespace entirely, so a 0% fleet error rate was never a
  //: measurement. Every consumer must check this before a `> 2` comparison, because
  //: `null > 2` is false and silently takes the healthy branch.
  fleetErrorRatePct: number | null;
  avgLatencyMs: number;

  // Shadow AI
  /** NULL = no classification was performed. The backend publishes null because no
   *  recognition logic exists on either side; 0 would assert every caller is known. */
  unrecognizedCallers: number | null;
  totalAiCallers: number;
}

export interface LiveKPIsResult {
  loading: boolean;
  error: string | null;
  kpis: LiveKPIs;
  liveFlags: {
    agents: boolean;
    config: boolean;
    security: boolean;
    guardrails: boolean;
    invocationSafety: boolean;
    cost: boolean;
    runtime: boolean;
    callers: boolean;
  };
  liveSources: string[];
  refresh: () => void;
}

// ─────────────────────────── Default/Fallback Values ───────────────────────────

const DEFAULT_KPIS: LiveKPIs = {
  // Agent counts - fallback to illustrative values
  totalAgents: 0,
  bedrockAgents: 0,
  agentcoreRuntimes: 0,
  // This hook has NO multi-cloud/SaaS source, so it cannot produce a real external-agent count.
  // It stays 0 rather than carrying a fabricated constant that leaked into the governed
  // denominator below and into the command center's External KPI. Consumers that need this
  // figure must sum the live connector inventories themselves (see GovernanceCommandCenter).
  externalAgents: 0,
  governedAgents: 0,
  governedPct: 0,

  // Compliance
  configCompliancePct: 0,
  configCompliant: 0,
  configNonCompliant: 0,
  configTotalRules: 0,

  // Security / Risk
  criticalFindings: 0,
  highFindings: 0,
  totalFindings: 0,
  securitySourcesLive: 0,

  // Guardrails
  totalGuardrails: 0,
  guardrailInvocations: 0,
  guardrailInterventions: 0,
  interventionRatePct: 0,
  guardrailsWithMetrics: 0,

  // Invocation Safety — null, not 0. See the interface for why.
  guardrailBlocked: null,
  invocationWindowDays: 7,
  invocationInterventionPct: null,

  // Cost
  totalCost: 0,
  costWindowDays: 30,
  costByModel: [],

  // Runtime
  totalInvocations: 0,
  runtimeWindowDays: 7,
  fleetErrorRatePct: 0,
  avgLatencyMs: 0,

  // Shadow AI
  unrecognizedCallers: null,
  totalAiCallers: 0,
};

// ─────────────────────────── Hook ───────────────────────────

export function useLiveKPIs(pollIntervalMs = 60_000): LiveKPIsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  // Data source context for health reporting
  const { updateSource } = useDataSources();

  // Live data slices
  const [agents, setAgents] = useState<AwsDiscoveredAgentsResponse | null>(null);
  const [config, setConfig] = useState<AwsConfigCompliance | null>(null);
  const [riskHub, setRiskHub] = useState<AwsRiskPostureResponse | null>(null);
  const [security, setSecurity] = useState<AwsSecurityPostureResponse | null>(null);
  const [guardrails, setGuardrails] = useState<AwsGuardrailTelemetryResponse | null>(null);
  const [invSafety, setInvSafety] = useState<AwsInvocationSafetyResponse | null>(null);
  const [cost, setCost] = useState<AwsCostModelBreakdown | null>(null);
  const [runtime, setRuntime] = useState<AwsModelMetricsResponse | null>(null);
  const [callers, setCallers] = useState<AwsAiCallersResponse | null>(null);
  const [resourceTags, setResourceTags] = useState<AwsGovernanceResourceTagsResponse | null>(null);

  // Polling effect
  useEffect(() => {
    const fetchAll = async () => {
      // Don't set loading on refresh to avoid flash
      if (refreshKey === 0) setLoading(true);

      const results = await Promise.allSettled([
        governAgentCoreApi.agents(),
        governPostureApi.configCompliance(),
        governRiskPostureApi.securityHub(200),
        governSecurityApi.posture(),
        governGuardrailsApi.telemetry(30),
        governInvocationSafetyApi.telemetry(7),
        // Was byModel(12), against GovernanceCommandCenter's byModel(3) and
        // useLiveMetrics' byModel(12) — three windows feeding one page. Standardised on
        // the page's shared window; see COMMAND_CENTER_COST_MONTHS for why it is 3.
        governCostApi.byModel(COMMAND_CENTER_COST_MONTHS),
        governModelsApi.runtimeMetrics(7),
        governTrailApi.aiCallers(168),
        governResourceTagsApi.coverage(),
      ]);

      // Process each result independently - failures don't block others
      const [
        agentsRes,
        configRes,
        riskRes,
        securityRes,
        guardrailsRes,
        invSafetyRes,
        costRes,
        runtimeRes,
        callersRes,
        resourceTagsRes,
      ] = results;

      if (agentsRes.status === 'fulfilled') setAgents(agentsRes.value);
      if (configRes.status === 'fulfilled') setConfig(configRes.value);
      if (riskRes.status === 'fulfilled') setRiskHub(riskRes.value);
      if (securityRes.status === 'fulfilled') setSecurity(securityRes.value);
      if (guardrailsRes.status === 'fulfilled') setGuardrails(guardrailsRes.value);
      if (invSafetyRes.status === 'fulfilled') setInvSafety(invSafetyRes.value);
      if (costRes.status === 'fulfilled') setCost(costRes.value);
      if (runtimeRes.status === 'fulfilled') setRuntime(runtimeRes.value);
      if (callersRes.status === 'fulfilled') setCallers(callersRes.value);
      if (resourceTagsRes.status === 'fulfilled') setResourceTags(resourceTagsRes.value);

      // Update data source health based on fetch results
      const now = Date.now();
      // Bedrock (agents, guardrails)
      if (agentsRes.status === 'fulfilled' && agentsRes.value?.live) {
        updateSource('aws-bedrock', { status: 'live', lastFetch: now });
      } else if (agentsRes.status === 'rejected') {
        updateSource('aws-bedrock', { status: 'error', error: 'API unavailable' });
      }
      // Config
      if (configRes.status === 'fulfilled' && configRes.value?.live) {
        updateSource('aws-config', { status: 'live', lastFetch: now });
      } else if (configRes.status === 'rejected') {
        updateSource('aws-config', { status: 'error', error: 'API unavailable' });
      }
      // Security Hub
      if ((riskRes.status === 'fulfilled' && riskRes.value?.live) ||
          (securityRes.status === 'fulfilled' && securityRes.value?.live)) {
        updateSource('aws-security-hub', { status: 'live', lastFetch: now });
      }
      // CloudWatch (runtime metrics)
      if (runtimeRes.status === 'fulfilled' && runtimeRes.value?.live) {
        updateSource('aws-cloudwatch', { status: 'live', lastFetch: now });
      }
      // Cost Explorer
      if (costRes.status === 'fulfilled' && costRes.value?.live) {
        updateSource('aws-cost-explorer', { status: 'live', lastFetch: now });
      }
      // CloudTrail (callers)
      if (callersRes.status === 'fulfilled' && callersRes.value?.live) {
        updateSource('aws-cloudtrail', { status: 'live', lastFetch: now });
      }

      // Check if all critical fetches failed
      const anySuccess = results.some(r => r.status === 'fulfilled');
      if (!anySuccess) {
        setError('Unable to fetch live data - showing fallback values');
      } else {
        setError(null);
      }

      setLoading(false);
    };

    fetchAll();

    // Set up polling interval
    const intervalId = setInterval(fetchAll, pollIntervalMs);
    return () => clearInterval(intervalId);
  }, [refreshKey, pollIntervalMs]);

  // Compute live flags
  const liveFlags = useMemo(() => ({
    agents: !!agents?.live,
    config: !!config?.live,
    security: !!security?.live || !!riskHub?.live,
    guardrails: !!guardrails?.live,
    invocationSafety: !!invSafety?.live,
    cost: !!cost?.live,
    runtime: !!runtime?.live,
    callers: !!callers?.live,
  }), [agents, config, security, riskHub, guardrails, invSafety, cost, runtime, callers]);

  // Compute live sources list
  const liveSources = useMemo(() => {
    const sources: string[] = [];
    if (liveFlags.agents) sources.push('Bedrock Agents');
    if (liveFlags.config) sources.push('AWS Config');
    if (liveFlags.security) sources.push('Security Hub');
    if (liveFlags.guardrails) sources.push('Bedrock Guardrails');
    if (liveFlags.invocationSafety) sources.push('Invocation Logs');
    if (liveFlags.cost) sources.push('Cost Explorer');
    if (liveFlags.runtime) sources.push('CloudWatch');
    if (liveFlags.callers) sources.push('CloudTrail');
    return sources;
  }, [liveFlags]);

  // Compute aggregated KPIs
  const kpis = useMemo<LiveKPIs>(() => {
    // Start with defaults
    const result = { ...DEFAULT_KPIS };

    // Agents
    if (agents?.live) {
      result.totalAgents = agents.total;
      result.bedrockAgents = agents.bedrock_agents;
      result.agentcoreRuntimes = agents.agentcore_runtimes;
    }

    // Config compliance
    if (config?.live) {
      result.configCompliancePct = config.pct_compliant;
      result.configCompliant = config.compliant;
      result.configNonCompliant = config.non_compliant;
      result.configTotalRules = config.total_rules;
    }

    // Security posture - prefer multi-service posture over Security Hub alone
    if (security?.live) {
      result.criticalFindings = security.critical;
      result.highFindings = security.high;
      result.totalFindings = security.total_findings;
      result.securitySourcesLive = security.sources_live;
    } else if (riskHub?.live) {
      result.criticalFindings = riskHub.critical;
      result.highFindings = riskHub.high;
      result.totalFindings = riskHub.total;
      result.securitySourcesLive = 1;
    }

    // Guardrails telemetry
    if (guardrails?.live) {
      result.totalGuardrails = guardrails.total_guardrails;
      result.guardrailInvocations = guardrails.total_invocations;
      result.guardrailInterventions = guardrails.total_interventions;
      result.interventionRatePct = guardrails.intervention_rate_pct;
      result.guardrailsWithMetrics = guardrails.guardrails_with_metrics;
    }

    // Invocation safety
    if (invSafety?.live) {
      result.guardrailBlocked = invSafety.guardrail_intervened;
      result.invocationWindowDays = invSafety.window_days;
      result.invocationInterventionPct = invSafety.intervention_rate_pct;
    }

    // Cost
    if (cost?.live) {
      result.totalCost = cost.total;
      // Same derivation as every other cost consumer, via the shared helper, so the span
      // used to label and to normalise this total cannot drift from the span the response
      // actually covers. When the period is unparseable the DEFAULT_KPIS value stands and
      // is not a measured window — consumers that turn cost into a rate must gate on
      // `liveFlags.cost` (they do) and state the window they used (see the source string
      // in metrics/useLiveMetrics.ts).
      const derived = deriveCostWindowDays(cost.period_start, cost.period_end);
      if (derived !== null) result.costWindowDays = derived;
      result.costByModel = cost.by_model.map(m => ({
        model: m.model,
        amount: m.amount,
      }));
    }

    // Runtime metrics
    if (runtime?.live) {
      result.totalInvocations = runtime.total_invocations;
      result.runtimeWindowDays = runtime.window_days ?? 7;
      result.fleetErrorRatePct = runtime.fleet_error_rate_pct;
      result.avgLatencyMs = runtime.avg_latency_ms;
    }

    // AI callers (shadow AI)
    if (callers?.live) {
      result.unrecognizedCallers = callers.unrecognized;
      result.totalAiCallers = callers.total_callers;
    }

    // Compute governed percentage.
    // Prefer the REAL governed denominator from Resource Groups Tagging (AI resources carrying
    // owner/project governance tags) over the old guardrails*3 heuristic; fall back to the
    // heuristic only when the tag source is not live.
    const totalManagedAgents = result.totalAgents + result.externalAgents;
    if (resourceTags?.live && resourceTags.total_ai_resources > 0) {
      result.governedAgents = resourceTags.governed_denominator;
      result.governedPct = resourceTags.governed_pct;
    } else if (totalManagedAgents > 0 && result.guardrailsWithMetrics > 0) {
      // Fallback heuristic (tag source unavailable): ~3 agents per guardrail-with-metrics.
      result.governedAgents = Math.min(
        result.guardrailsWithMetrics * 3,
        totalManagedAgents,
      );
      result.governedPct = Math.round((result.governedAgents / totalManagedAgents) * 100);
    }

    return result;
  }, [agents, config, security, riskHub, guardrails, invSafety, cost, runtime, callers, resourceTags]);

  const refresh = () => setRefreshKey(k => k + 1);

  return {
    loading,
    error,
    kpis,
    liveFlags,
    liveSources,
    refresh,
  };
}

export default useLiveKPIs;
