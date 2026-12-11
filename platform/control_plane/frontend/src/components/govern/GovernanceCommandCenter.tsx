/**
 * GovernanceCommandCenter — Executive AI GRC Dashboard
 *
 * Organized into Executive Zones (top-down priority):
 * 1. HEALTH ZONE: Live AWS tiles + AI Quality Monitor ("is everything okay?")
 * 2. RISK ZONE: Security posture, Compliance frameworks, Vendor governance
 * 3. AI OPS ZONE: run state — fleet health, alarms, incidents, on-call, SLA
 * 4. COST ZONE: FinOps, BU Budgets, Cost by Model
 * 5. ACTIVITY ZONE: Recent activity, Quick actions, Platform map (collapsible)
 */

import { useState, useEffect, useMemo } from 'react';
import { useGovernanceAggregator, compliancePercentage } from './useGovernanceAggregator';
import {
  governCommandCenterApi, governAuditApi,
  governCostApi, governPostureApi, governModelsApi, governRiskPostureApi, governTrailApi, governEvalsApi, governSecurityApi,
  governInvocationSafetyApi, governDeveloperAiApi, governAgentCoreApi, complianceApi, governAuditManagerApi,
  type AuditManagerAssessmentsResponse,
  type CompliancePosture,
  type AwsCostModelBreakdown, type AwsConfigCompliance, type AwsModelMetricsResponse,
  type AwsRiskPostureResponse, type AwsAiCallersResponse, type AwsEvaluationJobsResponse,
  type AwsSecurityPostureResponse, type AwsInvocationSafetyResponse,
  type AwsBudgetsResponse, type AwsCostAnomalies, type GovernAuditEvent,
  type PolicyEvaluationResult, type AwsAgentRuntimeMetricsResponse,
} from '../../api/client';
import type { ActivityFeedItem } from './useGovernanceAggregator';
import { useGuardrailMetrics } from './useGuardrailMetrics';
import LiveHeader from './LiveHeader';
import { usePollingKey } from './usePollingKey';
import { Icon, type IconName } from './icons';
import ScorecardStrip from './metrics/ScorecardStrip';
import AiOpsZone from './AiOpsZone';
import GovernanceEvidenceStrip from './GovernanceEvidenceStrip';
import { LiveDataBadge, MockDataBadge, ProvenanceBadge } from './DataSourceIndicator';
import { RegionCoverageBadge, FloorCountBadge } from './RegionCoverageBadge';
import { NOT_MEASURED } from './KpiProvenance';
import AIQualityMonitor from './AIQualityMonitor';
import { useDataSources } from './DataSourceContext';
import { activityFeedArm, securityFindingsGrid } from './governanceSourceLiveness';

/** Tile colours for the Security Findings grid, keyed by severity. */
const SEVERITY_TILE_STYLE: Record<'Critical' | 'High' | 'Medium' | 'Low', { box: string; text: string }> = {
  Critical: { box: 'bg-rose-50 border-rose-200/60', text: 'text-rose-700' },
  High: { box: 'bg-amber-50 border-amber-200/60', text: 'text-amber-700' },
  Medium: { box: 'bg-blue-50 border-blue-200/60', text: 'text-blue-700' },
  Low: { box: 'bg-slate-100 border-slate-200/60', text: 'text-slate-700' },
};
import { COMMAND_CENTER_COST_MONTHS, deriveCostWindowDays } from './useAwsCost';

// ─────────────────────────── Platform Integration Data ───────────────────────────
interface PlatformModule {
  name: string;
  route: string;
  layer: 1 | 2 | 3;
  governance: string;
}

interface PlatformPhase {
  phase: string;
  color: string;
  icon: IconName;
  modules: PlatformModule[];
}

const PLATFORM_INTEGRATION: PlatformPhase[] = [
  {
    phase: 'Plan',
    color: '#6366f1',
    icon: 'clipboard-list',
    modules: [
      { name: 'Maturity Assessment', route: '/maturity-assessment', layer: 1, governance: 'Baseline readiness scoring, gap identification' },
      { name: 'Operating Model', route: '/operating-model', layer: 2, governance: '3 Lines of Defense roles, RACI matrix' },
      { name: 'Use Cases', route: '/use-cases', layer: 2, governance: 'Risk tiering, stage gate requirements' },
      { name: 'Business Cases', route: '/business-cases', layer: 2, governance: 'ROI validation, compliance cost estimation' },
    ],
  },
  {
    phase: 'Build',
    color: '#10b981',
    icon: 'wrench-screwdriver',
    modules: [
      { name: 'FSI Foundry', route: '/applications/fsi-foundry', layer: 2, governance: 'Pre-validated patterns, compliance templates' },
      { name: 'Reference Implementations', route: '/applications/reference-implementations', layer: 2, governance: 'Production-grade patterns, validated architectures' },
      { name: 'Templates Catalog', route: '/applications/templates', layer: 2, governance: 'Reusable agent templates, version control' },
      { name: 'App Factory', route: '/applications/app-factory', layer: 3, governance: 'Prototyping pattern, experimental builds' },
      { name: 'Custom Agents', route: '/aaas/custom', layer: 3, governance: 'Agent registration, tool authorization' },
      { name: 'AWS Frontier Agents', route: '/aaas/aws-agents', layer: 3, governance: 'DevOps/Security agent fleet governance' },
      { name: 'Tools Factory', route: '/capabilities/tools', layer: 1, governance: 'MCP tool registration, permission boundaries' },
      { name: 'Knowledge Bases', route: '/capabilities/knowledge', layer: 1, governance: 'Data classification, source attestation' },
      { name: 'Prompts', route: '/capabilities/prompts', layer: 1, governance: 'Prompt library, versioning, evaluations' },
    ],
  },
  {
    phase: 'Secure',
    color: '#f59e0b',
    icon: 'shield-check',
    modules: [
      { name: 'Guardrails', route: '/secure/guardrails', layer: 1, governance: 'Content filters, PII detection, topic denial' },
      { name: 'Policy Management', route: '/secure/policy', layer: 1, governance: 'Cedar policies, deny-by-default rules' },
    ],
  },
  {
    phase: 'Operate & Govern',
    color: '#3b82f6',
    icon: 'chart-bar',
    modules: [
      { name: 'Deployments', route: '/deployments', layer: 2, governance: 'Deployment tracking, version control' },
      { name: 'Observability', route: '/observability', layer: 3, governance: 'Langfuse traces, performance monitoring' },
      { name: 'Model Registry', route: '/govern/models', layer: 2, governance: 'Inventory, lifecycle status, attestation' },
      { name: 'FinOps', route: '/govern/finops', layer: 3, governance: 'Cost allocation, budget alerts, showback' },
      { name: 'Audit Trail', route: '/govern/audit', layer: 3, governance: 'CloudTrail events, incident tracking' },
    ],
  },
];


// ─────────────────────────── Helper Components ───────────────────────────

function ZoneHeader({ icon, title, description, color }: { icon: IconName; title: string; description: string; color: string }) {
  return (
    <div className="flex items-center gap-2 mb-3">
      <div className={`w-7 h-7 rounded-lg flex items-center justify-center ${color}`}>
        <Icon name={icon} className="w-4 h-4 text-white" />
      </div>
      <div>
        <h3 className="text-sm font-semibold text-slate-800">{title}</h3>
        <p className="text-[10px] text-slate-500">{description}</p>
      </div>
    </div>
  );
}

function SeverityBadge({ severity }: { severity: 'low' | 'medium' | 'high' | 'critical' }) {
  const colors = {
    low: 'bg-slate-100 text-slate-600',
    medium: 'bg-amber-100 text-amber-700',
    high: 'bg-orange-100 text-orange-700',
    critical: 'bg-rose-100 text-rose-700',
  };
  return (
    <span className={`text-[8px] px-1.5 py-0.5 rounded font-medium ${colors[severity]}`}>
      {severity}
    </span>
  );
}

function ModuleBadge({ module }: { module: ActivityFeedItem['module'] }) {
  const colors = {
    plan: 'bg-indigo-100 text-indigo-700',
    build: 'bg-emerald-100 text-emerald-700',
    secure: 'bg-amber-100 text-amber-700',
    operate: 'bg-blue-100 text-blue-700',
    govern: 'bg-violet-100 text-violet-700',
  };
  return (
    <span className={`text-[8px] px-1.5 py-0.5 rounded font-medium uppercase ${colors[module]}`}>
      {module}
    </span>
  );
}

function PulseDot({ color, size = 'sm' }: { color: string; size?: 'sm' | 'md' | 'lg' }) {
  const sizes = { sm: 'w-2 h-2', md: 'w-3 h-3', lg: 'w-4 h-4' };
  return (
    <span className="relative flex">
      <span
        className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${sizes[size]}`}
        style={{ backgroundColor: color }}
      />
      <span
        className={`relative inline-flex rounded-full ${sizes[size]}`}
        style={{ backgroundColor: color }}
      />
    </span>
  );
}

// ─────────────────────────── Main Component ───────────────────────────

export default function GovernanceCommandCenter() {
  const [platformExpanded, setPlatformExpanded] = useState(false);
  const [activityExpanded, setActivityExpanded] = useState(true);

  // `useLiveKPIs` was destructured here for `liveKpis`/`liveFlags`, both of which were
  // only read by the deleted External Agents cells. The hook is not called at all now —
  // one fewer polling source on a page that already mounts several.

  const [liveCost, setLiveCost] = useState<AwsCostModelBreakdown | null>(null);
  const [liveConfig, setLiveConfig] = useState<AwsConfigCompliance | null>(null);
  const [liveRuntime, setLiveRuntime] = useState<AwsModelMetricsResponse | null>(null);
  const [liveRisk, setLiveRisk] = useState<AwsRiskPostureResponse | null>(null);
  const [liveCallers, setLiveCallers] = useState<AwsAiCallersResponse | null>(null);
  const [liveEvals, setLiveEvals] = useState<AwsEvaluationJobsResponse | null>(null);
  const [liveSecurity, setLiveSecurity] = useState<AwsSecurityPostureResponse | null>(null);
  const [liveInvSafety, setLiveInvSafety] = useState<AwsInvocationSafetyResponse | null>(null);
  const [liveBudgets, setLiveBudgets] = useState<AwsBudgetsResponse | null>(null);
  const [liveAnomalies, setLiveAnomalies] = useState<AwsCostAnomalies | null>(null);
  // Governance audit log read. `null` = NOT ANSWERED YET (the page renders without a
  // blocking spinner, so this is the state of the FIRST paint, not a failure);
  // `'error'` = the request itself failed; an array = answered, possibly empty.
  // These three were collapsed onto `null`, which is why the fallback arm below could
  // not tell "still loading" from "audit log is down".
  const [liveAuditEvents, setLiveAuditEvents] = useState<GovernAuditEvent[] | 'error' | null>(null);
  const [livePolicyEval, setLivePolicyEval] = useState<PolicyEvaluationResult | null>(null);
  const [liveObservability, setLiveObservability] = useState<AwsAgentRuntimeMetricsResponse | null>(null);
  const [livePosture, setLivePosture] = useState<CompliancePosture | null>(null);
  // AWS Audit Manager read. `null` = not answered yet; `'error'` = the request itself failed
  // (network/5xx), which is NOT the same as the backend answering `live:false`.
  const [auditMgr, setAuditMgr] = useState<AuditManagerAssessmentsResponse | 'error' | null>(null);
  // Control-set total across the first few assessments; null until measured.
  const [auditMgrControlSets, setAuditMgrControlSets] = useState<number | null>(null);
  const pollKey = usePollingKey(60_000);
  const { updateSource } = useDataSources();

  // Single aggregator call replaces 15 separate API calls
  useEffect(() => {
    let cancelled = false;
    const now = Date.now();

    governCommandCenterApi.getData()
      .then(data => {
        if (cancelled) return;

        // Distribute aggregated data to state
        if (data.security_posture) {
          setLiveSecurity(data.security_posture as AwsSecurityPostureResponse);
          if (data.security_posture.live) updateSource('aws-security-hub', { status: 'live', lastFetch: now });
        }
        if (data.runtime_metrics) {
          setLiveRuntime(data.runtime_metrics as AwsModelMetricsResponse);
          if (data.runtime_metrics.live) updateSource('aws-cloudwatch', { status: 'live', lastFetch: now });
        }
        if (data.config_compliance) {
          setLiveConfig(data.config_compliance as AwsConfigCompliance);
          if (data.config_compliance.live) updateSource('aws-config', { status: 'live', lastFetch: now });
        }
        if (data.risk_posture) {
          setLiveRisk(data.risk_posture as AwsRiskPostureResponse);
        }
        if (data.ai_callers) {
          setLiveCallers(data.ai_callers as AwsAiCallersResponse);
          if (data.ai_callers.live) updateSource('aws-cloudtrail', { status: 'live', lastFetch: now });
        }
        if (data.eval_jobs) {
          setLiveEvals(data.eval_jobs as AwsEvaluationJobsResponse);
          if (data.eval_jobs.live) updateSource('aws-bedrock', { status: 'live', lastFetch: now });
        }
        if (data.invocation_safety) {
          setLiveInvSafety(data.invocation_safety as AwsInvocationSafetyResponse);
        }
        if (data.cost_by_model) {
          setLiveCost(data.cost_by_model as AwsCostModelBreakdown);
          if (data.cost_by_model.live) updateSource('aws-cost-explorer', { status: 'live', lastFetch: now });
        }
        if (data.budgets) {
          setLiveBudgets(data.budgets as AwsBudgetsResponse);
        }
        if (data.anomalies) {
          setLiveAnomalies(data.anomalies as AwsCostAnomalies);
        }
        if (data.agent_metrics) {
          setLiveObservability(data.agent_metrics as AwsAgentRuntimeMetricsResponse);
        }
        if (data.policy_eval) {
          setLivePolicyEval(data.policy_eval as PolicyEvaluationResult);
        }
      })
      .catch(() => {
        // Fallback: if aggregator fails, use individual calls with staggered loading
        console.warn('Command center aggregator unavailable, falling back to individual calls');

        governSecurityApi.posture().then(d => {
          if (!cancelled) { setLiveSecurity(d); if (d?.live) updateSource('aws-security-hub', { status: 'live', lastFetch: now }); }
        }).catch(() => {});
        governDeveloperAiApi.evaluatePolicy('default', 7).then(d => { if (!cancelled) setLivePolicyEval(d); }).catch(() => {});
        governModelsApi.runtimeMetrics(7).then(d => {
          if (!cancelled) { setLiveRuntime(d); if (d?.live) updateSource('aws-cloudwatch', { status: 'live', lastFetch: now }); }
        }).catch(() => {});
        governInvocationSafetyApi.telemetry(7).then(d => { if (!cancelled) setLiveInvSafety(d); }).catch(() => {});

        setTimeout(() => {
          if (cancelled) return;
          governRiskPostureApi.securityHub(200).then(d => { if (!cancelled) setLiveRisk(d); }).catch(() => {});
          governTrailApi.aiCallers(168).then(d => { if (!cancelled) setLiveCallers(d); }).catch(() => {});
          governEvalsApi.jobs(100).then(d => { if (!cancelled) setLiveEvals(d); }).catch(() => {});
          governPostureApi.configCompliance().then(d => { if (!cancelled) setLiveConfig(d); }).catch(() => {});
        }, 250);

        setTimeout(() => {
          if (cancelled) return;
          // One window for every cost figure on this page (see COMMAND_CENTER_COST_MONTHS).
          // The literal `3` here happened to match the backend aggregator above it, but it
          // was a coincidence maintained in three files with three different values - the
          // page shipped `byModel(3)` here against `byModel(12)` in useLiveKPIs and
          // useLiveMetrics, so two tiles on one screen disagreed by roughly 4x, both badged
          // Live. The constant is the agreement; the card below labels the period.
          governCostApi.byModel(COMMAND_CENTER_COST_MONTHS).then(d => { if (!cancelled) setLiveCost(d); }).catch(() => {});
          governCostApi.budgets().then(d => { if (!cancelled) setLiveBudgets(d); }).catch(() => {});
          governCostApi.anomalies(60).then(d => { if (!cancelled) setLiveAnomalies(d); }).catch(() => {});
          governAgentCoreApi.agentMetrics(7).then(d => { if (!cancelled) setLiveObservability(d); }).catch(() => {});
        }, 500);
      });

    return () => { cancelled = true; };
  }, [pollKey, updateSource]);

  // Recent Activity feed + External Agents inventory — live from their own APIs.
  // Each degrades independently: a failure leaves the mock fallback in place.
  useEffect(() => {
    let cancelled = false;
    governAuditApi.list()
      .then(events => { if (!cancelled) setLiveAuditEvents(events); })
      .catch(() => { if (!cancelled) setLiveAuditEvents('error'); });
    // LIVE compliance posture — per-framework coverage for the Compliance card bars.
    complianceApi.getPosture()
      .then(p => { if (!cancelled) setLivePosture(p); })
      .catch(() => { /* keep seeded COMPLIANCE_FRAMEWORKS bars — and they are labelled seeded below */ });
    // AWS Audit Manager — the GRC mapping the Compliance card used to NAME without ever
    // calling. Three outcomes are kept distinct: live (maybe empty), backend-reported
    // not-readable (live:false + note), and request failure ('error').
    governAuditManagerApi.assessments()
      .then(r => {
        if (cancelled) return;
        setAuditMgr(r);
        if (r.live && r.assessments.length > 0) {
          const subset = r.assessments.slice(0, 5);
          Promise.all(subset.map(a => governAuditManagerApi.controlSets(a.id)))
            .then(cs => {
              // Only a count when EVERY read was live; a partial sum would be a derived number.
              if (!cancelled && cs.every(c => c.live)) setAuditMgrControlSets(cs.reduce((n, c) => n + c.count, 0));
            })
            .catch(() => { /* leave control-set count unmeasured (rendered as an em dash) */ });
        }
      })
      .catch(() => { if (!cancelled) setAuditMgr('error'); });
    return () => { cancelled = true; };
  }, [pollKey]);

  const aggResult = useGovernanceAggregator();
  const {
    error: aggError,
    loading: aggLoading,
    summary,
    activityFeed,
    complianceFrameworks,
    complianceAssurance,
    costByModel,
    sourceLiveness,
    refresh: refreshAggregator,
  } = aggResult;

  // Recent Activity card provenance. Four arms, one of them live — see `activityFeedArm`
  // for why the un-gated PulseDot + conditional LiveDataBadge pairing was wrong.
  const activityFallback = useMemo(() => activityFeed.slice(0, 5), [activityFeed]);
  const activityArm = useMemo(
    () => activityFeedArm(liveAuditEvents, activityFallback),
    [liveAuditEvents, activityFallback],
  );
  const activityRows = useMemo<ActivityFeedItem[]>(() => {
    if (activityArm.kind === 'audit-log' && Array.isArray(liveAuditEvents)) {
      return liveAuditEvents.slice(0, 5).map(e => ({
        id: e.id,
        ts: e.ts,
        type: 'config' as const,
        module: (e.category === 'guardrail' ? 'secure' : e.category === 'deployment' ? 'operate' : 'govern') as ActivityFeedItem['module'],
        severity: e.severity,
        title: e.summary,
        description: e.action,
      }));
    }
    if (activityArm.kind === 'platform-records') return activityFallback;
    return [];
  }, [activityArm.kind, liveAuditEvents, activityFallback]);

  // The `rawSummary ?? { …zeros… }` fallback that used to sit here was DELETED, not
  // rewritten. `GovernanceSummary` is non-nullable on the aggregator's result type, so
  // the branch could never execute — including the `criticalIncidents: null` honesty fix
  // that landed inside it. A degraded path that cannot run reads to the next maintainer
  // as a handled case, which is worse than no branch at all.
  //
  // Cold-load and per-source failure are handled where they are actually visible: the
  // consuming tiles read `aggLoading` and render an em dash rather than a zero.
  //
  // The residual this comment used to end on — "the aggregator uses `Promise.allSettled`
  // and copies only fulfilled values, so a single rejected source still yields an empty
  // array with `aggError` null. Closing that needs per-source status in the aggregator
  // itself." — IS NOW CLOSED. `aggResult.sourceLiveness` reports the outcome of all
  // nineteen calls, keyed by source id, with the real axios error text on rejection and
  // each payload's own `live` flag kept separate from its transport outcome. See
  // `governanceSourceLiveness.ts`.
  //
  // `aggError` is still the wrong channel for a partial outage and deliberately stays
  // unreachable for one: the guard below REPLACES the whole dashboard, so routing one
  // rejected source through it would blank eighteen healthy surfaces to report one
  // failure. The notice rendered from `sourceLiveness` is non-blocking instead.

  const {
    error: guardrailError,
    loading: guardrailsLoading,
    bedrockLive: guardrailsBedrockLive,
    activeCount: guardrailsActive,
    failedCount: guardrailsFailed,
    // The counts are null rather than 0 when the store behind them could not be read, and
    // this note is the backend's own sentence saying which table and which region. Passed
    // through so the tile's tooltip states the measured reason instead of guessing one.
    templateStore: guardrailTemplateStore,
    refresh: refreshGuardrails,
  } = useGuardrailMetrics();

  const refresh = () => {
    refreshAggregator();
    refreshGuardrails();
  };

  // No blocking spinner - show skeleton tiles immediately, data fills in progressively

  if (aggError) {
    return (
      <div className="p-4 bg-rose-50 border border-rose-200 rounded-lg text-rose-700 text-sm">
        {aggError}
      </div>
    );
  }

  // The `effectiveGuardrails*` consts that were here are GONE, not relocated. They read
  // `guardrailError ? 0 : count`, which coerced a failed guardrail API into three zeros
  // and painted them success-green, warning-amber and danger-rose — a clean bill of
  // health manufactured by an outage, indistinguishable from an account that genuinely
  // has no guardrails. AiOpsZone takes the raw counts plus `error` and `loading` and
  // renders an em dash instead, so unknown is never drawn as zero.
  //
  // `compliancePct` MOVED, it was not deleted: see `compliancePublishable` further down.
  // It used to be derived here, unconditionally, as
  // `Math.round((summary.controlsImplemented / summary.controlsTotal) * 100)`, and it had
  // to move because it cannot be computed before the liveness of the payload it divides is
  // known — `complianceCountsLive` is not in scope yet at this point in the component.

  // Compliance card bars — LIVE from complianceApi.getPosture(), mock
  // COMPLIANCE_FRAMEWORKS fallback. A successful posture with at least one framework is
  // treated as live (mirrors the aggregator's rule); the 80% threshold matches the mock's
  // 'on-track' cut.
  //
  // The bar renders ASSESSED COVERAGE (assessed_pct), not coverage_pct. coverage_pct is a
  // pass rate over assessed controls ONLY, so SR 26-2 reports 100 there off 2 of its 16
  // controls — a full green bar labelled "SR 26-2" on the executive dashboard for a
  // framework that has barely been looked at. client.ts states the contract on the field:
  // "Never render this without assessed_count beside it; for true coverage use
  // assessed_pct." The pass rate moves into the row tooltip where it keeps its denominator.
  // TWO INDEPENDENT READS OF THE SAME ENDPOINT, and this card renders BOTH.
  //
  // The framework bars come from `livePosture` — this component's own
  // `complianceApi.getPosture()` state. The control counts on the footer line
  // (`summary.controlsImplemented` / `controlsTotal`) come from the AGGREGATOR's separate
  // read of that same endpoint. One can succeed while the other rejects, and until now a
  // single `complianceLive` derived from `livePosture` badged the whole card: the
  // aggregator's read could fail, its counts fall back to the non-empty
  // COMPLIANCE_FRAMEWORKS mock, and those invented numbers render under a green
  // LiveDataBadge on the strength of a DIFFERENT payload's success. That is exactly the
  // "never borrow one payload's liveness for another payload" rule, and the fact that
  // both payloads come from the same URL makes it harder to see, not less wrong.
  //
  // So the two are gated separately, each on its own source, and the card-level badge
  // requires both — because it sits above both.
  // GATED ON THE PAYLOAD'S OWN `live`, NOT ON PROMISE FULFILMENT.
  //
  // `/govern/compliance/posture` had no live/source/note until 2026-11-02 and FAILS OPEN:
  // when the attestation table is unreachable the service falls back to a class-level
  // in-memory dict, which is EMPTY on a fresh process, so every count computes to 0 and
  // `frameworks.length` is still 15. This card then rendered "0 of 826 controls assessed,
  // 0%" with every bar slate, under a Compliance posture Live badge — a measured claim
  // that nothing is assessed, made when nothing was read.
  //
  // The route now publishes the triple from `attestation_store_is_persistent()`. Read
  // structurally rather than through the `CompliancePosture` interface because that
  // interface lives in `api/client.ts`, which is outside this change; `!== false` so a
  // backend that has not been rebuilt yet (the container has no source mount) keeps the
  // prior behaviour instead of blanking the card on a missing field.
  const postureStoreLive = (livePosture as { live?: boolean } | null)?.live !== false;
  const postureNote = (livePosture as { note?: string | null } | null)?.note ?? null;
  const complianceBarsLive = !!livePosture && livePosture.frameworks.length > 0 && postureStoreLive;
  const complianceCountsLive =
    sourceLiveness.sources.compliancePosture.measured && !!complianceAssurance;
  const complianceLive = complianceBarsLive && complianceCountsLive;
  /** The aggregator posture read's OWN reason for withholding, verbatim, never paraphrased.
   *  `payloadNote` is the server's `_STORE_UNREACHABLE_NOTE` — it is the sentence that ends
   *  "Do not render any percentage derived from these counts." It was always `null` until
   *  the aggregator started passing a triple extractor to `readSource('compliancePosture')`;
   *  `error` covers the rejected-transport case, which carries no note at all. */
  const complianceCountsNote =
    sourceLiveness.sources.compliancePosture.payloadNote
    ?? sourceLiveness.sources.compliancePosture.error
    ?? null;
  // ── THE CONTROL COUNTS AND THEIR PERCENTAGE ──
  //
  // WHAT WAS WRONG. `compliancePct` was `Math.round((controlsImplemented / controlsTotal)
  // * 100)`, derived at the top of the component and rendered unconditionally at the foot
  // of this card, while `complianceLive` was computed six lines above with real care and
  // then SPENT ENTIRELY ON THE BADGE. On a store-unreachable posture read the aggregator
  // published `total_pass: 0` against a static `total_controls: 826`, so the card rendered
  // "0/826 controls" and a bold "0%" beside a Demo badge. A badge qualifies provenance; it
  // does not stop 0% reading as total control failure on an executive dashboard — which is
  // the strongest possible claim this card can make, made from no measurement at all.
  //
  // `null`, never 0, and never NaN: with the fix to `posture` in the aggregator a dead read
  // falls back to COMPLIANCE_FRAMEWORKS, whose `total` is the count of controls carrying an
  // ASSESSED seeded status — and every catalog status is now `'not-started'`, so
  // `controlsTotal` is 0 on that arm and the old expression was `Math.round(0 / 0 * 100)`,
  // i.e. the literal string "NaN%". The no-denominator arm is therefore explicit and comes
  // FIRST, before any arithmetic.
  // DERIVED BY A PURE EXPORTED FUNCTION, not inline, so a gate can drive the rule in both
  // directions (including the measured-zero case, which must still publish) instead of
  // grepping this JSX. See `compliancePercentage`.
  const compliancePct = compliancePercentage(
    complianceCountsLive,
    summary.controlsImplemented,
    summary.controlsTotal,
  );
  const compliancePublishable = compliancePct !== null;
  // THREE BAR STATES, NEVER TWO, ON BOTH ARMS.
  //
  // `'not-assessed'` is the third, and it is rendered slate rather than amber. Both arms
  // used to collapse onto `pct >= 80 ? 'on-track' : 'attention'`, which has no way to say
  // "no denominator": a framework with 0 of N controls assessed scores 0, fails the >=80
  // test and paints AMBER — a measured finding of non-compliance, manufactured from an
  // absence of data, on the executive dashboard. The tooltip below already said the
  // opposite in words ("not assessed is not the same as failing") while the colour said
  // "attention", and the colour is what gets read.
  //
  // Live, that is 13 of 15 frameworks today (measured: 50 of 826 controls assessed, and
  // 11 frameworks hold no attestation at all). Seeded, it is all 15, since every catalog
  // status is now `'not-started'`. So this is the dominant case on both arms, not an edge.
  const frameworkBars: {
    name: string;
    pct: number | null;
    status: 'on-track' | 'attention' | 'not-assessed';
    title?: string;
  }[] = complianceBarsLive
    ? livePosture!.frameworks.map(f => {
        const assessed = f.assessed_count ?? 0;
        // `null`, not 0, when nothing was assessed: there is no coverage figure for a
        // framework nobody looked at. The bar renders no fill at all rather than a 0%
        // fill, which is what distinguishes it from a measured 0.
        const pct =
          assessed > 0
            ? Math.round(f.assessed_pct ?? (f.total_controls > 0 ? (assessed / f.total_controls) * 100 : 0))
            : null;
        return {
          name: f.framework_name,
          pct,
          status: (pct === null ? 'not-assessed' : pct >= 80 ? 'on-track' : 'attention') as
            | 'on-track'
            | 'attention'
            | 'not-assessed',
          title: assessed > 0
            ? `${assessed} of ${f.total_controls} controls assessed (${pct}%). ${Math.round(f.coverage_pct)}% of those assessed pass. The other ${f.total_controls - assessed} were never looked at, which is not the same as failing.`
            : `0 of ${f.total_controls} controls assessed. Nothing has been attested for this framework — not assessed is not the same as failing.`,
        };
      })
    // `f.total` is the count of controls whose seeded status is not `not-started`, so a
    // framework with nothing assessed has total 0 and this arm divided by zero. Unguarded,
    // `Math.round(0/0)` is NaN, which renders as the literal text "NaN%" and as
    // `width: NaN%` on the bar. It became reachable when aws-rai-lens's 35 seeded statuses
    // were corrected to `not-started`, and it is now reachable for EVERY framework: all
    // 826 catalog statuses are `'not-started'`, so `f.total` is 0 for all fifteen and this
    // whole arm is the no-denominator case.
    //
    // `null` rather than the 0 this used to substitute, for the reason given on the live
    // arm above: 0 is a measured verdict and this is the absence of one. `f.status` is
    // `'not-assessed'` for the same rows (COMPLIANCE_FRAMEWORKS derives it from the same
    // `total === 0`), so the colour and the number agree.
    : complianceFrameworks.map(f => ({
        name: f.name,
        pct: f.total > 0 ? Math.round((f.covered / f.total) * 100) : null,
        status: f.status,
        title: f.total > 0
          ? `${f.covered} of ${f.total} assessed controls carry a 'pass' status in the seeded control catalog. Checklist completeness, not a measurement.`
          : 'No control in this framework carries an assessed status in the seeded catalog, so there is nothing to score. Not assessed is not the same as failing.',
      }));

  const secLive = liveSecurity?.live ? liveSecurity : null;
  const riskCrit = secLive ? secLive.critical : (liveRisk?.live ? liveRisk.critical : null);
  // riskCrit/riskHigh keep the nullable shape for the KPI tile at the top of this
  // component. HISTORY, kept because the fix is easy to undo: the Security Findings grid
  // used to re-derive these inline as `secLive?.critical ?? liveRisk?.critical ?? 0` and
  // print a bold coloured 0, while Medium/Low resolved to a grey "—". An account with no
  // Security Hub access read "0 Critical · 0 High · — Medium · — Low", where the two
  // dashes actively imply the two zeros WERE measured. The grid no longer derives
  // anything itself: every tile comes from `securityFindingsGrid`, which returns `null`
  // for an unsupplied severity and names the producer of every value it does return.
  // `riskHigh` was deleted with the hand-rolled grid: `securityFindingsGrid` returns the
  // High tile with its producer attached, and nothing else read the bare number.
  // Per-tile provenance for the Security Findings grid. Two disjoint payloads fill that
  // grid and they used to share one badge and one floor flag — see `securityFindingsGrid`
  // for exactly what was attributed to the wrong service. `riskSub` is that helper's
  // headline, which now carries BOTH the denominator (`sources_live of sources_total`) and
  // the backend's note; it previously dropped both.
  const findingsGrid = securityFindingsGrid(secLive, liveRisk?.live ? liveRisk : null);
  const riskSub = findingsGrid.headline;
  const riskLive = !!secLive || !!liveRisk?.live;
  // The External Agents card and its seven per-provider cells were REMOVED from this
  // zone along with the card itself. `/govern/agents` already owns the connector matrix
  // and has room for per-connector provenance, and the connector census pill on
  // `/govern/multicloud` reports "n of 6 connected" honestly.
  //
  // One of those cells was actively wrong and is worth recording so it is not recreated:
  // `awsAgentCell` read `multicloudAgentsLive ? (liveFlags.agents ? bedrockAgents : '—') : 12`,
  // so whenever no multi-cloud connector was live — the normal state, 0 of 6 connected — it
  // printed the literal 12, DISCARDING a live measured Bedrock count the component already
  // held. A measured number must never be replaced by an illustrative literal because a
  // different provider is unconfigured.
  const runtimeInv = liveRuntime?.live ? liveRuntime.total_invocations : null;
  const runtimeErr = liveRuntime?.live ? liveRuntime.fleet_error_rate_pct : 0;
  const unrecognizedCallers = liveCallers?.live ? liveCallers.unrecognized : null;
  const evalsDone = liveEvals?.live ? liveEvals.completed : null;
  const interventions = liveInvSafety?.live ? liveInvSafety.guardrail_intervened : null;
  const compact = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : `${n}`;
  const usdCompact = (n: number) => `$${compact(Math.round(n))}`;

  // Budgets card — LIVE AWS Budgets (DescribeBudgets) only. Renders real budget rows
  // when connected, otherwise an honest degraded state. No mock BU-budget fallback.
  const budgetsLive = !!liveBudgets?.live && liveBudgets.budgets.length > 0;

  // Policy violation counts — gated on livePolicyEval.live, NOT on the payload merely
  // existing. The policy-evaluate endpoint answers with live=false and zeroed counts when
  // it cannot read the events it evaluates, so `livePolicyEval?.blocked_count ?? 0` and
  // `livePolicyEval ? total : '—'` rendered "0 violations · 0 blocked · 0 review" — a
  // clean bill of health — for an estate that was never examined, and rendered it beside
  // the Live banner. Verified against the running backend: setting policy_eval.live=false
  // still produced a green 0 with no live dot. A degraded engine now renders "—" like
  // every other tile in this row, and cannot raise the alert banner above.
  const policyLive = !!livePolicyEval?.live;
  const policyBlocked = policyLive ? livePolicyEval!.blocked_count : 0;
  const policyReview = policyLive ? livePolicyEval!.review_count : 0;
  const policyViolationTotal = policyLive ? (livePolicyEval!.violations?.length ?? 0) : null;
  const hasPolicyAlerts = policyBlocked > 0 || policyReview > 0;

  // Health banner asserts "Live" only when at least one of its five tiles actually has
  // live data; otherwise it degrades to an honest, non-Live state.
  //
  // The caption is derived from the SAME five flags rather than naming a fixed source
  // list. It used to read "Security Hub · CloudWatch · CloudTrail · Bedrock evals &
  // guardrails" unconditionally, which named four sources beside a "Live" label while
  // three of them could be dark — the caption asserted connectivity the tiles below were
  // simultaneously denying with "—". Only sources whose own tile is live are listed, so
  // the caption can never name a source that is not answering.
  const healthSources: string[] = [];
  if (policyLive) healthSources.push('Policy engine');
  if (riskLive) healthSources.push('Security Hub');
  if (liveRuntime?.live) healthSources.push('CloudWatch');
  if (liveCallers?.live) healthSources.push('CloudTrail');
  if (liveInvSafety?.live) healthSources.push('Bedrock invocation logs & guardrails');
  const healthLive = healthSources.length > 0;
  const healthCaption = healthLive
    ? `${healthSources.join(' · ')} · ${healthSources.length} of 5 sources answering`
    : 'No source answered — connect Security Hub, CloudWatch, CloudTrail, or Bedrock invocation logging';

  // Period label for the Cost by Model tile. Taken from the response's OWN period when it
  // is live, because `months=3` ends at the first of NEXT month and therefore spans a
  // partial current month — "3 months" and the actual day count are not the same claim.
  // The non-live branch of that tile shows `summary.monthlySpend`, a single illustrative
  // MONTH, so it gets its own label rather than inheriting this one; the two totals were
  // previously rendered under one unlabelled "Total" and read as the same period.
  const liveCostWindowDays = liveCost?.live
    ? deriveCostWindowDays(liveCost.period_start, liveCost.period_end)
    : null;
  const costWindowLabel = liveCostWindowDays
    ? `trailing ${liveCostWindowDays}d`
    : `trailing ${COMMAND_CENTER_COST_MONTHS} calendar months`;

  return (
    <div className="space-y-6">
      {/* PARTIAL-OUTAGE NOTICE — non-blocking, by design.
          `aggError` above replaces the entire dashboard, which is the right response to a
          total failure and the wrong one to a single dead source out of nineteen. This
          notice names the sources that did not answer, quotes the real axios message for
          each, and prints measured-over-attempted so the reader can size the gap. It is
          slate rather than rose because a partial outage is a caveat on the numbers below,
          not an alarm — and it is suppressed entirely while sources are still in flight,
          so a cold load does not flash an outage. */}
      {sourceLiveness.failed.length > 0 && (
        <div className="px-4 py-3 rounded-lg border border-slate-200 bg-slate-50" data-testid="agg-source-outage">
          <div className="flex items-start gap-2">
            <Icon name="exclamation-circle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-800">
                {sourceLiveness.census.measured} of {sourceLiveness.census.total} governance
                sources measured
              </div>
              <ul className="mt-1 space-y-0.5">
                {sourceLiveness.failed.map(s => (
                  <li key={s.id} className="text-[11px] text-slate-600">
                    <span className="font-medium text-slate-700">{s.label}</span>
                    <span className="text-slate-400"> · {s.endpoint}</span>
                    {s.error && <span className="text-amber-700"> — {s.error}</span>}
                  </li>
                ))}
              </ul>
              {sourceLiveness.fabricating.length > 0 && (
                <div className="mt-1.5 text-[11px] text-amber-700 leading-snug">
                  Figures from {sourceLiveness.fabricating.map(s => s.label).join(', ')} fall
                  back to hardcoded values and are not measurements.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Policy Violation Alert Banner */}
      {hasPolicyAlerts && (
        <a
          href="/govern/dev-tools?tab=policies"
          className={`flex items-center justify-between px-4 py-2 rounded-lg border transition-colors ${
            policyBlocked > 0
              ? 'bg-rose-50 border-rose-200 hover:bg-rose-100'
              : 'bg-amber-50 border-amber-200 hover:bg-amber-100'
          }`}
        >
          <div className="flex items-center gap-2">
            <Icon
              name="exclamation-triangle"
              className={`w-4 h-4 ${policyBlocked > 0 ? 'text-rose-600' : 'text-amber-600'}`}
            />
            <span className={`text-sm font-medium ${policyBlocked > 0 ? 'text-rose-800' : 'text-amber-800'}`}>
              {policyBlocked > 0 && <span>{policyBlocked} blocked event{policyBlocked !== 1 ? 's' : ''}</span>}
              {policyBlocked > 0 && policyReview > 0 && <span>, </span>}
              {policyReview > 0 && <span>{policyReview} requiring review</span>}
            </span>
          </div>
          <span className={`text-xs font-medium ${policyBlocked > 0 ? 'text-rose-600' : 'text-amber-600'}`}>
            View details
          </span>
        </a>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════════════
          ZONE 1: HEALTH — "Is everything okay?"
          Live AWS metrics + AI Quality Monitor
          ═══════════════════════════════════════════════════════════════════════════════ */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <ZoneHeader
            icon="check-circle"
            title="Health"
            description="Real-time system health and quality metrics"
            color="bg-emerald-500"
          />
          <button
            onClick={refresh}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-[10px] font-medium text-slate-700 border border-slate-200 transition-colors"
          >
            <Icon name="arrow-path" className="w-3 h-3" strokeWidth={2} />
            Refresh All
          </button>
        </div>

        {/* Live AWS Tiles */}
        <div className="rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/50 via-white to-white p-4 shadow-sm">
          <LiveHeader
            live={healthLive}
            label={healthLive ? 'Live · from your AWS account' : 'AWS account not connected'}
            caption={healthCaption}
            autoRefresh
          />
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <a href="/govern/dev-tools?tab=policies" className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 hover:shadow-md hover:border-slate-300 transition-all">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Policy Violations</span>
                {policyLive && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Live" />}
              </div>
              <div className={`text-2xl font-bold tabular-nums ${policyViolationTotal === null ? 'text-slate-400' : policyViolationTotal > 0 ? (policyBlocked > 0 ? 'text-rose-600' : 'text-amber-600') : 'text-emerald-600'}`}>
                {policyViolationTotal === null ? '—' : String(policyViolationTotal)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {policyLive
                  ? `${policyBlocked} blocked · ${policyReview} review`
                  : 'Policy engine unavailable'}
              </div>
            </a>
            <a href="/govern/risk?tab=monitoring" className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 hover:shadow-md hover:border-slate-300 transition-all">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Security Posture</span>
                {riskLive && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Live" />}
              </div>
              <div className={`text-2xl font-bold tabular-nums ${riskCrit === null ? 'text-slate-400' : riskCrit > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                {riskCrit === null ? '—' : String(riskCrit)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">{riskSub}</div>
            </a>
            <a href="/govern/models?tab=operations" className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 hover:shadow-md hover:border-slate-300 transition-all">
              <div className="flex items-center gap-1.5 mb-1">
                {/* Scoped deliberately. This is Bedrock MODEL metrics
                    (AwsModelMetricsResponse); the AI Ops zone renders AgentCore RUNTIME
                    metrics from the AWS/Bedrock-AgentCore namespace. Two different
                    invocation totals and two different error figures on one page, so each
                    names its own scope — unlabelled, a reader reconciles them by assuming
                    one is broken. */}
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Bedrock model invocations</span>
                {liveRuntime?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Live" />}
              </div>
              {/* `runtimeErr` is null when no error series answered. `null > 2` is false
                  in JS, so the old expression quietly took the healthy branch for an
                  unmeasured fleet. Neutral unless genuinely measured above threshold. */}
              <div className={`text-2xl font-bold tabular-nums ${runtimeErr !== null && runtimeErr > 2 ? 'text-rose-600' : 'text-slate-900'}`}>
                {runtimeInv === null ? '—' : compact(runtimeInv)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {liveRuntime?.live ? `invocations/7d · ${runtimeErr}% errors` : 'CloudWatch unavailable'}
              </div>
            </a>
            <a href="/govern/shadow-ai" className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 hover:shadow-md hover:border-slate-300 transition-all">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Shadow AI</span>
                {liveCallers?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Live" />}
              </div>
              <div className={`text-2xl font-bold tabular-nums ${unrecognizedCallers && unrecognizedCallers > 0 ? 'text-amber-600' : 'text-emerald-600'}`}>
                {unrecognizedCallers === null ? '—' : String(unrecognizedCallers)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {liveCallers?.live ? 'unrecognized AI callers' : 'CloudTrail unavailable'}
              </div>
            </a>
            <a href="/govern/safety/evals" className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 hover:shadow-md hover:border-slate-300 transition-all">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Guardrail Blocks</span>
                {liveInvSafety?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Live" />}
              </div>
              <div className={`text-2xl font-bold tabular-nums ${interventions && interventions > 0 ? 'text-emerald-600' : 'text-slate-900'}`}>
                {interventions === null ? '—' : compact(interventions)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {liveInvSafety?.live
                  // `evalsDone` is a DIFFERENT payload (liveEvals) from the one gating this
                  // line (liveInvSafety). `?? 0` printed "0 evals" whenever the evaluation
                  // read was the thing that did not answer — borrowing invocation-safety's
                  // liveness for a count nobody measured, beside this tile's live dot.
                  //
                  // AND `intervention_rate_pct` NEEDS THE SAME GUARD, which it did not have:
                  // observed on the live demo 2026-11-24 rendering the literal string
                  // "null% intervention rate · 3 evals" under this tile's live dot. The
                  // field is correctly typed `number | null` and its doc comment in
                  // client.ts says it "must NEVER be rendered as 0% from a null — that is
                  // an affirmative safety claim". TYPESCRIPT CANNOT CATCH THIS: `${x}` where
                  // x is `number | null` is legal and stringifies to "null", so the honest
                  // type bought nothing at the interpolation site. The identical fix already
                  // existed in models/ModelRuntimeView.tsx with a comment describing this
                  // exact string; this site never received it.
                  //
                  // "not measured" rather than 0%, deliberately: a guardrail intervention
                  // rate of 0% asserts that nothing was blocked, and the whole reason the
                  // field is null is that content-body logging is off so nobody knows.
                  ? `${
                      liveInvSafety.intervention_rate_pct == null
                        ? 'intervention rate not measured'
                        : `${liveInvSafety.intervention_rate_pct}% intervention rate`
                    } · ${evalsDone === null ? '—' : evalsDone} evals`
                  : 'Invocation logs unavailable'}
              </div>
            </a>
          </div>
        </div>

      </section>

      {/* ═══════════════════════════════════════════════════════════════════════════════
          ZONE 1c: EVIDENCE — "is the governance doing anything?"

          THREE CARDS, NO ZONE HEADER, DELIBERATELY. This page was reported as too long
          twice on the day this was added, so the row carries one 11px label instead of a
          ~50px ZoneHeader, and each card links to the surface that owns its detail rather
          than reproducing a table that already exists there.

          It answers the one question the five zones do not: health, risk, ops, cost and
          activity all describe the ESTATE. These three describe the CONTROLS — whose
          spend got attributed, which enforcement actions actually ran, and whether any
          model was evaluated. `eval_jobs` is handed down because the aggregator above
          already fetched it; the other two reads are the component's own and are deferred
          off this page's arrival burst.
          ═══════════════════════════════════════════════════════════════════════════════ */}
      <section className="space-y-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] font-semibold text-slate-700 uppercase tracking-wide">
            Governance evidence
          </span>
          <span className="text-[10px] text-slate-400">
            what the controls actually did — each card opens the surface that owns the detail
          </span>
        </div>
        <GovernanceEvidenceStrip evals={liveEvals} />
      </section>

      {/* ═══════════════════════════════════════════════════════════════════════════════
          ZONE 1b: AI QUALITY — model quality, drift, latency & evaluation signals
          ═══════════════════════════════════════════════════════════════════════════════ */}
      <section className="space-y-4">
        <ZoneHeader
          icon="sparkles"
          title="AI Quality"
          description="Model quality, drift, latency, and evaluation signals"
          color="bg-violet-500"
        />
        <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <AIQualityMonitor compact />
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════════════════════
          ZONE 2: RISK — Security posture, Compliance, Vendor governance
          ═══════════════════════════════════════════════════════════════════════════════ */}
      <section className="space-y-4">
        <ZoneHeader
          icon="shield-exclamation"
          title="Risk"
          description="Security posture, compliance status, and third-party risk"
          color="bg-rose-500"
        />

        <div className="grid grid-cols-3 gap-4">
          {/* Compliance Frameworks */}
          <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name="document-check" className="w-4 h-4 text-indigo-600" />
                <span className="text-sm font-semibold text-slate-800">Compliance</span>
                {complianceCountsLive && summary.frameworksNeedingAttention.length > 0 && (
                  /* GATED ON LIVENESS, NOT JUST ON LENGTH. This is a derived
                     RECOMMENDATION — an amber attention flag naming frameworks — and it
                     came off the same posture payload as the counts below. With the old
                     `frameworks.length > 0` liveness test in the aggregator, a
                     store-unreachable read gave every framework `assessed_pct: 0`, every
                     one satisfied `pct < 80`, and this badge read "15 need attention":
                     a fleet-wide compliance alarm manufactured by an outage. The
                     aggregator now falls to the seeded arm in that state, which happens to
                     name no framework today — this gate is what stops that from being a
                     coincidence the seeded catalog could revoke.

                     This badge and the bars below it measure the same quantity — assessed
                     coverage under 80% — so the count always matches the number of amber
                     bars. The aggregator previously selected on coverage_pct (pass rate
                     over ASSESSED controls), which meant a framework could sit at 13% on
                     its bar and still not be counted here because the two controls it had
                     assessed both passed. */
                  <span
                    className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium"
                    title={complianceAssurance
                      ? 'Frameworks where fewer than 80% of the controls have been assessed at all — the same measure the bars below show. A framework whose few assessed controls all pass still needs attention: the rest were never looked at.'
                      : undefined}
                  >
                    {summary.frameworksNeedingAttention.length} need attention
                  </span>
                )}
                {complianceLive
                  ? <LiveDataBadge source="Compliance posture" detail="Live per-framework coverage from complianceApi.getPosture()" />
                  : <MockDataBadge integration="Seeded per-framework status (derived from the control catalog). The live posture read failed or returned no frameworks; these bars are NOT a measurement and NOT an Audit Manager mapping." />}
              </div>
              <a href="/govern/compliance" className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">View →</a>
            </div>
            <div className="space-y-2">
              {/* `fw.pct === null` means no control in this framework was assessed, so
                  there is no bar to draw and no number to print.

                  Width 0 AND no colour, rather than a 0-width amber fill: an empty track
                  reads as "nothing measured", while any coloured sliver reads as a
                  measured low score. The three statuses map to three distinct paints
                  (emerald / amber / nothing) so the colour can never assert more than the
                  number does. `${null}%` would have printed the literal string "null%" in
                  both the width and the label. */}
              {frameworkBars.slice(0, 4).map((fw, i) => (
                <div key={i} className="flex items-center gap-2" title={fw.title}>
                  <div className="w-20 text-[10px] text-slate-700 truncate font-medium">{fw.name}</div>
                  <div className="flex-1 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: fw.pct === null ? '0%' : `${fw.pct}%`,
                        background: fw.status === 'on-track' ? '#10b981' : fw.status === 'attention' ? '#f59e0b' : 'transparent',
                      }}
                    />
                  </div>
                  <div className="w-8 text-right text-[10px] font-semibold text-slate-600">
                    {fw.pct === null ? '—' : `${fw.pct}%`}
                  </div>
                </div>
              ))}
            </div>
            {/* THE STORE-UNREACHABLE ARM IS FIRST AND SEPARATE. "The attestation store
                could not be read" and "nothing is attested" are different facts, and the
                second notice is the one that used to be shown for both — so an outage
                read as a complete, measured programme assessment of zero. */}
            {!!livePosture && !postureStoreLive && (
              <p className="mt-2 text-[10px] text-rose-700 leading-snug">
                NOT ASSESSED — the attestation store could not be read, so these bars and
                counts are the absence of a measurement, not a measurement of zero.
                {postureNote ? ` ${postureNote}` : ''}
              </p>
            )}
            {!complianceBarsLive && postureStoreLive && (
              <p className="mt-2 text-[10px] text-amber-700 leading-snug">
                Seeded status. Bars are derived from the control catalog, not measured, and are not an Audit Manager mapping.
              </p>
            )}
            {/* The bars and the counts have separate sources (see complianceBarsLive /
                complianceCountsLive above), so they get separate notices. This one fires
                when the bars are measured but the counts are not — the case that used to
                publish the COMPLIANCE_FRAMEWORKS mock under a green Live badge. */}
            {complianceBarsLive && !complianceCountsLive && (
              <p className="mt-2 text-[10px] text-amber-700 leading-snug">
                The bars above are measured, but the control counts below are not: the
                aggregator&rsquo;s posture read did not answer
                {/* THE SERVER'S OWN NOTE, VERBATIM, NOT A PARAPHRASE. `error` only exists
                    on a rejected transport; a fulfilled-but-degraded read carries its
                    reason in `payloadNote` instead, and that arm printed nothing at all
                    until the aggregator began extracting the triple. The note is the one
                    that names the in-memory fallback and says a 0 here is the absence of a
                    read. */}
                {complianceCountsNote ? ` — ${complianceCountsNote}` : ''}
                , so they fall back to the seeded control catalog. Treat them as
                illustrative, not as an estate measurement.
              </p>
            )}
            {/* AWS Audit Manager — the real GRC source this card previously only named. Three
                honest states: live with assessments (counts under a Live badge), live and
                empty (a real answer: none configured), and not readable (the backend's own
                `note` is shown verbatim — it names the missing permission). A not-readable
                source is never rendered as 0, and the catalog numbers below are a separate
                measurement from this block. */}
            <div className="mt-3 pt-2 border-t border-slate-200/60" data-testid="audit-manager-status">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[10px] font-semibold text-slate-700">Audit Manager</span>
                {auditMgr && auditMgr !== 'error' && auditMgr.live
                  ? <LiveDataBadge source="AWS Audit Manager" detail="Live from auditmanager:ListAssessments" />
                  : auditMgr === null
                    ? <span className="text-[9px] text-slate-400">checking…</span>
                    : <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">Not readable</span>}
              </div>
              {auditMgr && auditMgr !== 'error' && auditMgr.live && auditMgr.assessments.length > 0 && (
                <p className="text-[10px] text-slate-600">
                  {auditMgr.count} assessment{auditMgr.count === 1 ? '' : 's'} · {auditMgrControlSets === null ? '—' : auditMgrControlSets} control sets
                  {auditMgr.assessments.length > 5 ? ' (first 5 assessments)' : ''}
                </p>
              )}
              {auditMgr && auditMgr !== 'error' && auditMgr.live && auditMgr.assessments.length === 0 && (
                <p className="text-[10px] text-slate-600">Readable, and no Audit Manager assessments are configured.</p>
              )}
              {auditMgr && auditMgr !== 'error' && !auditMgr.live && (
                <p className="text-[10px] text-amber-700 leading-snug">
                  {auditMgr.note || 'Audit Manager could not be read.'}
                </p>
              )}
              {auditMgr === 'error' && (
                <p className="text-[10px] text-amber-700 leading-snug">Audit Manager request failed; its state is unknown.</p>
              )}
            </div>
            {/* GATED ON `complianceCountsLive`, WHICH WAS ALREADY COMPUTED AND ONLY SPENT
                ON THE BADGE. Both halves of this row are derived from the aggregator's
                posture read: the ratio is `total_pass / total_controls` and the percentage
                is that ratio rounded. Neither is publishable when the read did not answer,
                and "0/826 · 0%" is the most damaging thing this card can say — a measured
                finding that no control in the estate is compliant.
                COLOUR AND TITLE ARE WITHHELD WITH THE NUMBER. `text-slate-800` bold reads
                as a verdict; the degrade arm is slate-400 and the `title` is replaced by
                the server's own note instead of a sentence asserting what the figure means. */}
            <div className="mt-3 pt-2 border-t border-slate-200/60 flex items-center justify-between">
              <span
                className="text-[10px] text-slate-500"
                title={compliancePublishable
                  ? 'Control catalog count (measured separately from Audit Manager)'
                  : complianceCountsNote
                    ?? 'The compliance posture read did not answer, so no control count was measured.'}
              >
                {compliancePublishable
                  ? `${summary.controlsImplemented}/${summary.controlsTotal} controls`
                  : `${NOT_MEASURED} controls assessed — posture not read`}
              </span>
              <span
                className={`text-xs font-bold ${compliancePublishable ? 'text-slate-800' : 'text-slate-400 font-normal'}`}
                title={compliancePublishable
                  ? `Controls with a passing attestation as a share of all ${summary.controlsTotal} controls across every mapped framework.`
                  : complianceCountsNote
                    ?? 'No percentage is derived from counts that were never read. This is not a finding of 0%.'}
              >
                {compliancePct === null ? NOT_MEASURED : `${compliancePct}%`}
              </span>
            </div>
            {/* The one disclosure this card owes an executive: those passing controls were
                mostly FOUND, not TESTED. Nearly every assessed control is an automated
                existence probe — the probe asks whether the AWS resource a control depends
                on is present and then marks the control pass. The guardrail probe is now
                the single exception: it joins real per-agent attachment and refuses to
                pass while any agent is unprotected or unreadable. It is still not an
                efficacy test, so the disclosure stands; it just no longer claims that
                EVERY probe is existence-only. Without this line, "24/826 controls · 3%"
                under a Live badge reads as 24 controls verified working, and the four
                framework bars above read as measured programme coverage. Numbers come from
                the same getPosture() payload as the counts they qualify (aggregator
                complianceAssurance), so they can never drift apart; the block is absent
                entirely on the mock path, because the mock has no notion of "assessed".

                GATED ON `complianceCountsLive` AS WELL AS ON THE OBJECT. `!!complianceAssurance`
                was NOT a liveness test: the aggregator built the object from any posture
                response with a non-empty framework list, so a store-unreachable read
                produced `{assessedControls: 0, totalControls: 826, assessedPct: 0}` and
                this line rendered "0 of 826 controls assessed (0%) · 0 set automatically"
                as a measured finding. The aggregator now returns null in that state, and
                `complianceCountsLive` is the independent second statement of the same fact
                — it reads the census outcome for this source rather than the object the
                census is about, so the two cannot both be satisfied by one bad payload. */}
            {complianceCountsLive && complianceAssurance && (
              <div
                className="mt-2 flex items-start gap-1.5"
                title={
                  `An existence probe asks whether the AWS resource a control depends on is present, then marks the control pass. ` +
                  `Two CloudTrail trails existing is enough to pass NIST AI RMF MANAGE 3.1 — nothing checks what those trails cover, ` +
                  `whether they are retained, or whether anyone reads them. Read a passing control as "the prerequisite exists", never as ` +
                  `"this control was tested and works". The guardrail probe is the one exception: it joins real per-agent attachment across ` +
                  `the fleet and will not pass while any agent is unprotected or its attachment unreadable — still not an efficacy test, ` +
                  `because a guardrail passed per request at invocation time leaves no trace on the agent resource. ` +
                  `${complianceAssurance.autoDetectedControls} of the ${complianceAssurance.assessedControls} assessed controls were set automatically rather than by human attestation. ` +
                  `The other ${complianceAssurance.notAssessedControls} of ${complianceAssurance.totalControls} controls are not assessed, which is not the same as failing.`
                }
              >
                <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0 mt-px" />
                <span className="text-[10px] text-slate-500 leading-snug">
                  {complianceAssurance.assessedControls} of {complianceAssurance.totalControls} controls assessed
                  {' '}({complianceAssurance.assessedPct}%) · {complianceAssurance.autoDetectedControls} set automatically,
                  {' '}mostly by existence probes — not efficacy tests
                </span>
              </div>
            )}
          </div>

          {/* Security Findings */}
          <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-600" />
                <span className="text-sm font-semibold text-slate-800">Security Findings</span>
                {/* TWO badges, because two disjoint payloads fill the grid below and the
                    single `Live (AWS Security Hub)` badge that used to sit here named a
                    service that produced none of Critical/High. Each badge is derived from
                    its OWN payload's `live`, and each floor flag is attached only to the
                    tiles that payload produced. See `securityFindingsGrid`. */}
                {findingsGrid.aggregateLive && (
                  <LiveDataBadge
                    source="AWS security services"
                    detail={`Critical and High from GuardDuty, Macie, Inspector, Access Analyzer and Detective. ${findingsGrid.headline}`}
                  />
                )}
                {findingsGrid.aggregateFloor && (
                  <FloorCountBadge truncated scanned={null} noun="aggregate findings" />
                )}
                {findingsGrid.hubLive && (
                  <LiveDataBadge source="AWS Security Hub" detail="Medium and Low from the Security Hub finding severities" />
                )}
                {findingsGrid.hubFloor && (
                  <FloorCountBadge truncated={liveRisk?.truncated} scanned={liveRisk?.scanned} noun="Security Hub findings" />
                )}
                {!riskLive && <MockDataBadge integration="AWS Security Hub / GuardDuty / Macie / Inspector" />}
                <RegionCoverageBadge regions={liveRisk?.regions} noun="Security Hub finding counts" />
              </div>
              <a href="/govern/risk" className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">View →</a>
            </div>
            <div className="grid grid-cols-4 gap-2 mb-1">
              {findingsGrid.tiles.map(tile => (
                <div
                  key={tile.severity}
                  className={`text-center p-2 rounded-lg border ${SEVERITY_TILE_STYLE[tile.severity].box}`}
                  title={
                    tile.value == null
                      ? `${tile.severity}-severity findings NOT ASSESSED — no security service supplied this count. This is not zero findings.`
                      : `${tile.value} ${tile.severity}-severity findings from ${tile.producerLabel}.` +
                        (tile.floor ? ' That source capped its scan, so this is a floor, not a total.' : '')
                  }
                >
                  <div className={`text-lg font-bold ${tile.value != null ? SEVERITY_TILE_STYLE[tile.severity].text : 'text-slate-300'}`}>
                    {tile.value != null ? tile.value : '—'}
                    {tile.floor && <span className="text-[9px] font-semibold text-amber-600 align-super">+</span>}
                  </div>
                  <div className="text-[9px] text-slate-600 font-medium">{tile.severity}</div>
                  {/* Names the producer ON the tile. Without this the grid reads as one
                      measurement from one service, which it is not. */}
                  <div className="text-[8px] text-slate-400 truncate">
                    {tile.producer === 'aws-security-services' ? 'AWS sec. services' : tile.producer === 'security-hub' ? 'Security Hub' : 'not assessed'}
                  </div>
                </div>
              ))}
            </div>
            {findingsGrid.aggregateNote && (
              <div className="text-[9px] text-amber-700 leading-snug mb-2">{findingsGrid.aggregateNote}</div>
            )}
            {liveConfig?.live && (
              <div className="flex items-center gap-2 pt-2 border-t border-slate-200/60">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <span className="text-[10px] text-slate-600">AWS Config: {liveConfig.pct_compliant}% rules passing</span>
              </div>
            )}
          </div>

          {/* Vendor Governance */}
          <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name="building-office" className="w-4 h-4 text-violet-600" />
                <span className="text-sm font-semibold text-slate-800">Vendors</span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-medium">TPRM</span>
                <MockDataBadge integration="Third-party risk management (TPRM) feed" />
              </div>
              <a href="/govern/risk?tab=third-party" className="text-[10px] text-blue-600 hover:text-blue-800 font-medium">View →</a>
            </div>
            <div className="grid grid-cols-4 gap-2 mb-3">
              <div className="text-center p-2 rounded-lg bg-rose-50 border border-rose-200/60">
                <div className="text-lg font-bold text-rose-700">2</div>
                <div className="text-[9px] text-slate-600 font-medium">Critical</div>
              </div>
              <div className="text-center p-2 rounded-lg bg-amber-50 border border-amber-200/60">
                <div className="text-lg font-bold text-amber-700">5</div>
                <div className="text-[9px] text-slate-600 font-medium">High</div>
              </div>
              <div className="text-center p-2 rounded-lg bg-blue-50 border border-blue-200/60">
                <div className="text-lg font-bold text-blue-700">8</div>
                <div className="text-[9px] text-slate-600 font-medium">Medium</div>
              </div>
              <div className="text-center p-2 rounded-lg bg-slate-100 border border-slate-200/60">
                <div className="text-lg font-bold text-slate-700">12</div>
                <div className="text-[9px] text-slate-600 font-medium">Low</div>
              </div>
            </div>
            <div className="space-y-1 pt-2 border-t border-slate-200/60">
              <div className="flex items-center justify-between p-1 rounded bg-amber-50 border border-amber-200/60">
                <span className="text-[10px] text-amber-800">3 contracts expiring &lt;90d</span>
                <span className="text-[9px] text-amber-600 font-semibold">Review</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════════════════════
          ZONE 3: AI OPS — run state: fleet health, alarms, incidents, on-call, SLA
          ═══════════════════════════════════════════════════════════════════════════════ */}
      <section className="space-y-4">
        <ZoneHeader
          icon="cpu-chip"
          title="AI Ops"
          description="Run state: fleet health, firing alarms, open incidents, on-call coverage, and SLA targets"
          color="bg-blue-500"
        />
        <AiOpsZone
          liveObservability={liveObservability}
          guardrailsActive={guardrailsActive}
          guardrailsFailed={guardrailsFailed}
          guardrailsNote={guardrailTemplateStore.note}
          guardrailsError={guardrailError}
          guardrailsLoading={guardrailsLoading}
          guardrailsBedrockLive={guardrailsBedrockLive}
          deploymentsActive={summary.deploymentsActive}
          deploymentsFailed={summary.deploymentsFailed}
          aggLoading={aggLoading}
        />
      </section>

      {/* ═══════════════════════════════════════════════════════════════════════════════
          ZONE 4: COST — FinOps, BU Budgets, Cost by Model
          ═══════════════════════════════════════════════════════════════════════════════ */}
      <section className="space-y-4">
        <ZoneHeader
          icon="currency-dollar"
          title="Cost"
          description="AI spend, budget tracking, and cost allocation"
          color="bg-amber-500"
        />

        <div className="grid grid-cols-3 gap-4">
          {/* Cost by Model */}
          <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name="currency-dollar" className="w-4 h-4 text-emerald-600" />
                <span className="text-sm font-semibold text-slate-800">Cost by Model</span>
                {liveCost?.live && liveCost.by_model.length > 0
                  ? <LiveDataBadge source="Cost Explorer" detail={`Live cost by model from AWS Cost Explorer (GetCostAndUsage), ${costWindowLabel}`} />
                  : <MockDataBadge integration="Cost Explorer (GetCostAndUsage grouped by model)" />}
              </div>
              <a href="/govern/finops" className="text-[10px] text-blue-600 hover:text-blue-800">FinOps →</a>
            </div>
            <div className="space-y-2">
              {(() => {
                const palette = ['#6366f1', '#3b82f6', '#8b5cf6', '#10b981', '#f59e0b'];
                const live = liveCost?.live && liveCost.by_model.length > 0;
                const items = live
                  ? liveCost!.by_model.slice(0, 5).map((m, i) => ({ model: m.model.replace(/^[a-z]+\./, ''), cost: m.amount, color: palette[i % palette.length] }))
                  : costByModel.slice(0, 5).map(m => ({ model: m.model, cost: m.cost, color: m.color }));
                const maxCost = Math.max(...items.map(c => c.cost), 1);
                return items.map((m, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <div className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: m.color }} />
                    <span className="text-[10px] text-slate-700 w-20 truncate font-medium">{m.model}</span>
                    <div className="flex-1 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div className="h-full rounded-full" style={{ width: `${(m.cost / maxCost) * 100}%`, background: m.color }} />
                    </div>
                    <span className="text-[10px] font-semibold text-slate-700 w-14 text-right">${Math.round(m.cost).toLocaleString()}</span>
                  </div>
                ));
              })()}
            </div>
            <div className="mt-3 pt-2 border-t border-slate-200/60 flex items-center justify-between">
              {/* The period is part of the number. An unlabelled "Total" let a multi-month
                  Cost Explorer figure read as a monthly one, and let it sit beside a
                  differently-windowed total elsewhere on the page with nothing to tell
                  them apart. */}
              <span className="text-[10px] text-slate-500">
                Total · {liveCost?.live ? costWindowLabel : 'one month (illustrative)'}
              </span>
              <span className="text-sm font-bold text-slate-800">
                ${liveCost?.live ? (liveCost.total / 1000).toFixed(1) : (summary.monthlySpend / 1000).toFixed(0)}k
              </span>
            </div>
          </div>

          {/* Budgets — LIVE AWS Budgets (DescribeBudgets); honest degraded state when not connected */}
          <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name="building-office" className="w-4 h-4 text-blue-600" />
                <span className="text-sm font-semibold text-slate-800">Budgets</span>
                {budgetsLive
                  ? <LiveDataBadge source="AWS Budgets" detail="Live budget utilization from AWS Budgets (DescribeBudgets)" />
                  : <MockDataBadge integration="AWS Budgets (DescribeBudgets)" />}
              </div>
              <a href="/govern/finops" className="text-[10px] text-blue-600 hover:text-blue-800">FinOps →</a>
            </div>
            {budgetsLive ? (
              <>
                <div className="space-y-2">
                  {liveBudgets!.budgets.slice(0, 4).map((b) => {
                    const pct = Math.round(b.pct_used);
                    const color = pct > 90 ? '#ef4444' : pct > 75 ? '#f59e0b' : '#10b981';
                    return (
                      <div
                        key={b.name}
                        className="flex items-center gap-2"
                        title={`${b.name}: ${usdCompact(b.actual)} of ${usdCompact(b.limit)} · forecast ${usdCompact(b.forecast)} · ${b.time_unit.toLowerCase()}`}
                      >
                        <span className="text-[10px] text-slate-700 w-20 truncate font-medium">{b.name}</span>
                        <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
                          <div className="h-full rounded-full" style={{ width: `${Math.min(pct, 100)}%`, background: color }} />
                        </div>
                        <span className="text-[10px] font-semibold w-12 text-right tabular-nums" style={{ color }}>{pct}%</span>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-3 pt-2 border-t border-slate-200/60 flex items-center justify-between">
                  <span className="text-[10px] text-slate-500">Total actual / limit</span>
                  <span className="text-xs font-bold text-slate-800 tabular-nums">{usdCompact(liveBudgets!.total_actual)} / {usdCompact(liveBudgets!.total_limit)}</span>
                </div>
              </>
            ) : (
              <div className="flex items-start gap-2 text-[11px] text-slate-500 bg-slate-50 rounded-lg px-3 py-2.5">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-medium text-slate-600">Budgets unavailable</div>
                  <div className="text-[10px] mt-0.5">{liveBudgets?.note ?? 'Create AWS Budgets in the Billing console to track budget-vs-actual here.'}</div>
                </div>
              </div>
            )}
            {/* THE `summary.costAnomalies` FALLBACK ARM IS GONE, NOT RELOCATED.
                It read `liveAnomalies?.live ? <real count> : summary.costAnomalies`, and
                `summary.costAnomalies` falls back to `ANOMALY_ALERTS.length` — three
                INVENTED alerts ("Customer Service spend +38% in 2h", "Claude Opus usage up
                22% w/w", "Fraud Detection at 92% of budget") — whenever the aggregator's
                command-center read fails or its anomalies sub-payload reports not-live.
                Those three then rendered "3 anomalies detected" with an amber pulse dot
                INSIDE a card whose header badge is gated on `budgetsLive`, i.e. on a
                completely different payload (AWS Budgets). A healthy Budgets read
                therefore put a green LiveDataBadge above a fabricated alarm count, and
                the only tell was the absence of a small "(live)" suffix.
                A fabricated alarm is worse than a fabricated metric: it asks someone to
                act. The chip is now rendered ONLY from the measured anomalies payload. */}
            {liveAnomalies?.live && liveAnomalies.anomalies.length > 0 && (
              <div className="mt-3 pt-2 border-t border-slate-200/60 flex items-center gap-2">
                <PulseDot color="#f59e0b" size="sm" />
                <span className="text-[10px] text-amber-600 font-medium">
                  {liveAnomalies.anomalies.length} anomalies detected
                  <span className="ml-1 text-emerald-600">(live)</span>
                </span>
              </div>
            )}
            {/* A measured zero is a real finding and says so with its denominator. */}
            {liveAnomalies?.live && liveAnomalies.anomalies.length === 0 && (
              <div className="mt-3 pt-2 border-t border-slate-200/60 flex items-center gap-2">
                <Icon name="check-circle" className="w-3.5 h-3.5 text-emerald-600" />
                <span className="text-[10px] text-slate-600">
                  Cost Explorer reported no anomalies in the window.
                </span>
              </div>
            )}
            {/* Unmeasured: an em dash, never a zero and never the mock three. */}
            {!liveAnomalies?.live && (
              <div className="mt-3 pt-2 border-t border-slate-200/60 flex items-center gap-2">
                <Icon name="minus-circle" className="w-3.5 h-3.5 text-slate-400" />
                <span className="text-[10px] text-slate-500">
                  Anomaly detection not measured &mdash;{' '}
                  {liveAnomalies?.note ?? 'the Cost Explorer anomaly read did not report live detection.'}
                </span>
              </div>
            )}
          </div>

          {/* Value Scorecard */}
          <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name="chart-bar" className="w-4 h-4 text-violet-600" />
                <span className="text-sm font-semibold text-slate-800">Value Metrics</span>
              </div>
              <a href="/govern/finops" className="text-[10px] text-blue-600 hover:text-blue-800">Details →</a>
            </div>
            <ScorecardStrip compact />
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════════════════════
          ZONE 5: ACTIVITY — Recent activity, Quick actions, Platform map
          ═══════════════════════════════════════════════════════════════════════════════ */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <ZoneHeader
            icon="bell"
            title="Activity"
            description="Recent events, quick actions, and platform navigation"
            color="bg-slate-500"
          />
          <button
            onClick={() => setActivityExpanded(!activityExpanded)}
            className="text-[10px] text-slate-500 hover:text-slate-700"
          >
            {activityExpanded ? 'Collapse' : 'Expand'}
          </button>
        </div>

        {activityExpanded && (
          <>
            <div className="grid grid-cols-3 gap-4">
              {/* Recent Activity — prefer live audit events, fallback to mock */}
              <div className="col-span-2 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-700 uppercase tracking-wide">Recent Activity</span>
                    {/* The pulse is gated on the SAME condition as the badge. It used to be
                        unconditional, so a cold first paint pulsed emerald over the
                        fallback arm. See `activityFeedArm`. */}
                    {activityArm.live && <PulseDot color="#10b981" size="sm" />}
                    <ProvenanceBadge
                      loading={activityArm.loading}
                      live={activityArm.live}
                      source={activityArm.source}
                      detail="Live audit events"
                    />
                    {activityArm.anySeededRow && <MockDataBadge integration="Guardrail validation runs are seeded (MOCK_VALIDATION_SUMMARY)" />}
                  </div>
                  <a href="/govern/audit" className="text-[10px] text-blue-600 hover:text-blue-700 font-medium">
                    Audit Log →
                  </a>
                </div>
                <div className="space-y-1.5 max-h-[140px] overflow-y-auto">
                  {activityArm.kind === 'reading' && (
                    <div className="text-[10px] text-slate-500 p-1.5">Reading the governance audit log…</div>
                  )}
                  {activityArm.kind === 'empty' && (
                    <div className="text-[10px] text-slate-500 p-1.5">
                      {liveAuditEvents === 'error'
                        ? 'The governance audit log could not be read. NOT ASSESSED — this is not an empty log.'
                        : 'No activity recorded.'}
                    </div>
                  )}
                  {activityArm.kind === 'platform-records' && (
                    <div className="text-[9px] text-amber-700 bg-amber-50/70 border border-amber-200/60 rounded px-1.5 py-1">
                      {liveAuditEvents === 'error'
                        ? 'The governance audit log could not be read.'
                        : 'The governance audit log returned no events.'}{' '}
                      Showing AVA control-plane records instead.
                    </div>
                  )}
                  {activityRows.map((item) => (
                    <div key={item.id} className="flex items-start gap-2 p-1.5 rounded-lg bg-slate-50/80 border border-slate-200/40 hover:border-slate-300 transition-colors">
                      <div className="flex items-center gap-1 flex-shrink-0 mt-0.5">
                        <ModuleBadge module={item.module} />
                        <SeverityBadge severity={item.severity} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-[10px] text-slate-800 font-medium truncate">
                          {item.seeded && <span className="text-amber-600 font-semibold">[demo] </span>}
                          {item.title}
                        </div>
                        <div className="text-[9px] text-slate-500 truncate">{item.description}</div>
                      </div>
                      <span className="text-[8px] text-slate-400 flex-shrink-0">{item.ts}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Quick Actions */}
              <div className="grid grid-cols-2 gap-2">
                <a href="/govern/audit" className="block p-3 rounded-xl bg-gradient-to-br from-blue-50 to-indigo-50 border border-blue-200/60 hover:shadow-md hover:-translate-y-0.5 transition-all">
                  <div className="w-7 h-7 rounded-lg bg-blue-500 flex items-center justify-center text-white shadow-sm mb-2">
                    <Icon name="clipboard-list" className="w-3.5 h-3.5" strokeWidth={2} />
                  </div>
                  <div className="text-[10px] font-semibold text-blue-800">Audit Log</div>
                </a>
                <a href="/govern/risk" className="block p-3 rounded-xl bg-gradient-to-br from-rose-50 to-orange-50 border border-rose-200/60 hover:shadow-md hover:-translate-y-0.5 transition-all">
                  <div className="w-7 h-7 rounded-lg bg-rose-500 flex items-center justify-center text-white shadow-sm mb-2">
                    <Icon name="exclamation-triangle" className="w-3.5 h-3.5" strokeWidth={2} />
                  </div>
                  <div className="text-[10px] font-semibold text-rose-800">Risk Register</div>
                </a>
                <a href="/govern/fleet" className="block p-3 rounded-xl bg-gradient-to-br from-emerald-50 to-cyan-50 border border-emerald-200/60 hover:shadow-md hover:-translate-y-0.5 transition-all">
                  <div className="w-7 h-7 rounded-lg bg-emerald-500 flex items-center justify-center text-white shadow-sm mb-2">
                    <Icon name="cpu-chip" className="w-3.5 h-3.5" strokeWidth={2} />
                  </div>
                  <div className="text-[10px] font-semibold text-emerald-800">Fleet</div>
                </a>
                <a href="/govern/agents" className="block p-3 rounded-xl bg-gradient-to-br from-cyan-50 to-teal-50 border border-cyan-200/60 hover:shadow-md hover:-translate-y-0.5 transition-all">
                  <div className="w-7 h-7 rounded-lg bg-cyan-500 flex items-center justify-center text-white shadow-sm mb-2">
                    <Icon name="rectangle-stack" className="w-3.5 h-3.5" strokeWidth={2} />
                  </div>
                  <div className="text-[10px] font-semibold text-cyan-800">Registry</div>
                </a>
              </div>
            </div>

            {/* Platform Integration (Collapsible) */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <button
                onClick={() => setPlatformExpanded(!platformExpanded)}
                className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-slate-50 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <Icon name={platformExpanded ? 'chevron-down' : 'chevron-right'} className="w-4 h-4 text-slate-400" />
                  <span className="text-xs font-semibold text-slate-700">Governance Across AVA Platform</span>
                  <span className="text-[9px] text-slate-400">{PLATFORM_INTEGRATION.reduce((n, p) => n + p.modules.length, 0)} modules</span>
                </div>
                <div className="flex gap-1">
                  {[{ label: 'L1', color: '#8b5cf6' }, { label: 'L2', color: '#10b981' }, { label: 'L3', color: '#3b82f6' }].map((l) => (
                    <span key={l.label} className="text-[8px] font-bold px-1.5 py-0.5 rounded" style={{ background: `${l.color}15`, color: l.color }}>{l.label}</span>
                  ))}
                </div>
              </button>
              {platformExpanded && (
                <div className="px-4 pb-4 border-t border-slate-100">
                  <div className="grid grid-cols-4 gap-3 pt-3">
                    {PLATFORM_INTEGRATION.map((phase, pi) => (
                      <div key={pi} className="space-y-1.5">
                        <div className="flex items-center gap-1.5 pb-1.5 border-b-2" style={{ borderColor: phase.color }}>
                          <span style={{ color: phase.color }} className="flex items-center"><Icon name={phase.icon} className="w-3.5 h-3.5" strokeWidth={2} /></span>
                          <span className="text-xs font-bold" style={{ color: phase.color }}>{phase.phase}</span>
                          <span className="text-[9px] text-slate-400 ml-auto">{phase.modules.length}</span>
                        </div>
                        {phase.modules.map((mod, mi) => (
                          <a key={mi} href={mod.route} className="block p-1.5 rounded-lg bg-slate-50/80 border border-slate-200/60 hover:border-slate-300 hover:bg-white transition-all">
                            <div className="flex items-center justify-between">
                              <span className="text-[9px] font-semibold text-slate-700">{mod.name}</span>
                              <span className="text-[7px] font-bold px-1 py-0.5 rounded" style={{ background: mod.layer === 1 ? '#8b5cf615' : mod.layer === 2 ? '#10b98115' : '#3b82f615', color: mod.layer === 1 ? '#8b5cf6' : mod.layer === 2 ? '#10b981' : '#3b82f6' }}>L{mod.layer}</span>
                            </div>
                          </a>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </section>

    </div>
  );
}
