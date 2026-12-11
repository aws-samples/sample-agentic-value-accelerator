/**
 * AgentFleetGovernance — Agent Control Plane for the Govern module.
 *
 * Centralized governance dashboard for agentic AI fleet:
 *   - 5-Pillar Control Plane posture (Registry, Access, Visualization, Interop, Security)
 *   - Fleet Risk Posture aligned to AWS Scoping Matrix & OWASP Agentic AI Threats
 *   - Emergency Controls for incident response (Kill, Throttle, LOG_ONLY, Restart)
 *   - Guardrail observability with real-time metrics
 *   - Use case risk heatmap and control checklist
 */

import { useState, useMemo, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
} from 'recharts';
import { tooltipStyle, AGENT_PROVIDER_CONFIG, ALL_AGENTS, type AgentProvider } from './mockData';
import RiskDrawer from './RiskDrawer';
import UnifiedGuide, { FLEET_GUIDE } from './UnifiedGuide';
import { useGovernanceAggregator, type GovernanceControl } from './useGovernanceAggregator';
import { useGuardrailMetrics } from './useGuardrailMetrics';
import EmergencyControls from './EmergencyControls';
import FleetPostureSection, { type PosturePillarKey } from './FleetPostureSection';
import FleetIdentitySection from './FleetIdentitySection';
import EmptyState from './EmptyState';
import GovernPageLayout from './GovernPageLayout';
import FleetScaleView from './FleetScaleView';
import GovernanceDimensionsCard from './GovernanceDimensionsCard';
import { Icon, type IconName } from './icons';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from './DataSourceIndicator';
// Per-source transport + payload outcomes for the aggregator's nineteen reads. Every
// counter on this page that comes from the aggregator is gated on ITS OWN source's
// outcome: `measuredCount` returns `null` for a read that is pending, skipped or
// rejected, and `0` only for a read that answered with nothing.
import {
  measuredCount, sourceRenderState,
  type GovernanceSourceOutcome, type SourceRenderState,
} from './governanceSourceLiveness';
import { governAgentCoreApi, type AwsDiscoveredAgent, type AwsAgentRuntimeMetric, type AwsAgentRuntimeMetricsResponse, type AwsResourceUsageResponse, type AwsRegionProvenance } from '../../api/client';
// Shared nullability vocabulary for CloudWatch-backed runtime metrics. `isMeasured` is a
// `typeof x === 'number'` test (never truthiness — a measured 0 is falsy) and `runtimeTotals`
// sums only the measured rows, returning null when not one row carried a value.
import { isMeasured, runtimeTotals } from './aiOpsDerive';
import {
  computeRiskHeatmapFromAgents,
  heatmapCaption,
  HEATMAP_CAP,
  RANKING_CAP,
  SCORING_IS_ILLUSTRATIVE,
  type FleetRiskModel,
} from './fleetRiskHeatmap';
import { NOT_MEASURED, NotMeasuredChip } from './KpiProvenance';
import { RegionCoverageBadge } from './RegionCoverageBadge';
import {
  governTrailApi, governAuditApi, governFleetApi, multicloudApi, governResourceTagsApi,
  governPostureScoreApi,
  type AwsTrailResponse, type GovernAuditEvent, type FleetSegmentsResponse, type MultiCloudAllAgents,
  type AwsGovernanceResourceTagsResponse, type AwsDiscoveredAgentsResponse,
  type PostureScoreResponse,
} from '../../api/client';
import CoreBadge from './CoreBadge';
import { DataSourceInfo, getPageDataSources } from './DataSourceInfo';

function cellColor(score: number): string {
  if (score < 20) return 'bg-emerald-100 text-emerald-800';
  if (score < 40) return 'bg-lime-100 text-lime-800';
  if (score < 60) return 'bg-amber-100 text-amber-800';
  if (score < 80) return 'bg-orange-100 text-orange-800';
  return 'bg-rose-100 text-rose-800';
}

function scoreColor(score: number): string {
  if (score >= 80) return '#10b981';
  if (score >= 60) return '#3b82f6';
  if (score >= 40) return '#f59e0b';
  return '#ef4444';
}

// Demo data for Fleet Risk View when no real data exists
const DEMO_RISK_HEATMAP = [
  { useCaseId: 'demo-1', name: 'Fraud Detection Agent', scores: [75, 82, 45, 68, 55], goNoGo: 'CONDITIONAL GO' },
  { useCaseId: 'demo-2', name: 'Customer Service Bot', scores: [25, 35, 20, 42, 30], goNoGo: 'GO' },
  { useCaseId: 'demo-3', name: 'Credit Risk Analyzer', scores: [88, 72, 65, 80, 78], goNoGo: 'NO GO' },
  { useCaseId: 'demo-4', name: 'Document Classifier', scores: [15, 22, 18, 25, 12], goNoGo: 'GO' },
  { useCaseId: 'demo-5', name: 'Trading Assistant', scores: [65, 78, 55, 72, 60], goNoGo: 'CONDITIONAL GO' },
  { useCaseId: 'demo-6', name: 'Compliance Reviewer', scores: [45, 52, 38, 55, 48], goNoGo: 'GO' },
];

const DEMO_TOP_RISKY = [
  { useCaseId: 'demo-3', name: 'Credit Risk Analyzer', riskScore: 77, status: 'Development' },
  { useCaseId: 'demo-1', name: 'Fraud Detection Agent', riskScore: 65, status: 'Production' },
  { useCaseId: 'demo-5', name: 'Trading Assistant', riskScore: 66, status: 'Staging' },
  { useCaseId: 'demo-6', name: 'Compliance Reviewer', riskScore: 48, status: 'Production' },
  { useCaseId: 'demo-2', name: 'Customer Service Bot', riskScore: 30, status: 'Production' },
  { useCaseId: 'demo-4', name: 'Document Classifier', riskScore: 18, status: 'Production' },
];

// Fleet Risk View - Combined heatmap, rankings, and KPIs
function FleetRiskView({
  useCaseRiskHeatmap,
  useCaseRiskCategories,
  topRiskyUseCases,
  onOpenRisk,
  cellColor,
  tooltipStyle,
  liveAgentData,
}: {
  useCaseRiskHeatmap: Array<{ useCaseId: string; name: string; scores: number[]; goNoGo: string }>;
  useCaseRiskCategories: string[];
  topRiskyUseCases: Array<{ useCaseId: string; name: string; riskScore: number; status: string }>;
  onOpenRisk: (risk: { useCaseId: string; useCaseName: string; category: string; score: number }) => void;
  cellColor: (score: number) => string;
  tooltipStyle: React.CSSProperties;
  liveAgentData?: FleetRiskModel;
}) {
  const [riskView, setRiskView] = useState<'heatmap' | 'ranking'>('heatmap');

  // Prioritize live agent data if available, then use case data, then demo data
  const hasLiveAgentData = liveAgentData && liveAgentData.heatmap.length > 0;
  const hasUseCaseData = useCaseRiskHeatmap.length > 0 || topRiskyUseCases.length > 0;
  const isDemo = !hasLiveAgentData && !hasUseCaseData;

  const effectiveHeatmap = hasLiveAgentData ? liveAgentData.heatmap : (hasUseCaseData ? useCaseRiskHeatmap : DEMO_RISK_HEATMAP);
  const effectiveTopRisky = hasLiveAgentData ? liveAgentData.topRisky : (hasUseCaseData ? topRiskyUseCases : DEMO_TOP_RISKY);

  // THE DENOMINATOR, and it is the FLEET on the live arm — not the 12-row heatmap slice
  // and not the top-10-by-score ranking slice. `null` on the other two arms means no
  // fleet denominator exists there (the use-case arm has no agent inventory behind it),
  // which is why the caption helper takes it as `number | null` rather than defaulting.
  const fleetDenominator = hasLiveAgentData ? liveAgentData.fleetTotal : null;

  // Calculate risk KPIs. Every one of these was previously computed over whichever slice
  // happened to be in scope: `totalUseCases` was the 12-row heatmap, `avgRiskScore` the
  // mean of the WORST TEN labelled "avg", and `goCount`/`noGoCount` the GO verdicts among
  // the first 12 agents in list order. All three sat beside a badge reading "Live agent
  // inventory from AWS Bedrock + AgentCore".
  const totalUseCases = fleetDenominator ?? effectiveHeatmap.length;
  const highRiskCount = hasLiveAgentData
    ? liveAgentData.highRiskCountFleet
    : effectiveTopRisky.filter(uc => uc.riskScore >= 50).length;
  const criticalCount = hasLiveAgentData
    ? liveAgentData.criticalCountFleet
    : effectiveTopRisky.filter(uc => uc.riskScore >= 75).length;
  // null, not 0, when there is nothing to average: `0 avg` renders in the emerald band
  // and reads as a fleet with no risk at all.
  const avgRiskScore = hasLiveAgentData
    ? liveAgentData.avgRiskScoreFleet
    : (effectiveTopRisky.length > 0
      ? Math.round(effectiveTopRisky.reduce((sum, uc) => sum + uc.riskScore, 0) / effectiveTopRisky.length)
      : null);
  const goCount = hasLiveAgentData
    ? liveAgentData.goCountFleet
    : effectiveHeatmap.filter(uc => uc.goNoGo === 'GO').length;
  const noGoCount = hasLiveAgentData
    ? liveAgentData.noGoCountFleet
    : effectiveHeatmap.filter(uc => uc.goNoGo === 'NO GO').length;
  const conditionalCount = hasLiveAgentData
    ? liveAgentData.conditionalCountFleet
    : effectiveHeatmap.filter(uc => uc.goNoGo === 'CONDITIONAL GO').length;

  const hasData = true; // Always show data now (demo or real)

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header - Compact */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <div className="text-sm font-semibold text-slate-900">Fleet Risk Overview</div>
          {isDemo ? (
            <MockDataBadge />
          ) : hasLiveAgentData ? (
            <>
              {/* The agent inventory (names/count/status) is live from AWS, but the
                  per-category risk scores are a heuristic derived from the agent's
                  name/status (see computeRiskHeatmapFromAgents), NOT a live risk signal.
                  Keep the inventory "Live" but disclose the scoring as illustrative. */}
              <LiveDataBadge source="AgentCore" detail={`Live agent inventory from AWS Bedrock + AgentCore — ${liveAgentData!.fleetTotal} agents, and every KPI beside this badge is over all ${liveAgentData!.fleetTotal}. The grid below renders at most ${HEATMAP_CAP} rows and the ranking at most ${RANKING_CAP}; those are display caps, not denominators.`} />
              <MockDataBadge integration={SCORING_IS_ILLUSTRATIVE} />
            </>
          ) : (
            <LiveDataBadge source="Use Cases" detail="Computed from AVA use case risk scores" />
          )}
          {/* Inline KPIs.

              EVERY ONE IS OVER `totalUseCases`, which on the live arm is the FLEET. They
              used to be over whichever slice was in scope — the 12-row heatmap for
              "cases"/"GO", the top-ten-by-score for "avg" — beside a badge claiming the
              live inventory. The noun is "agents" on the live arm because that is what
              the rows are; "cases" described the use-case arm and was never corrected
              when the agent arm was added.

              `avgRiskScore` is `number | null`: an em dash, never a 0, because 0 lands in
              the emerald band and reads as a fleet with no risk. The `>=` comparisons are
              guarded by the explicit null test — `null >= 50` is false but `null >= 0` is
              TRUE, which is the family of trap this repo has measured. */}
          <div className="flex items-center gap-3 ml-3 text-[10px]">
              <span><strong className="text-slate-700">{totalUseCases}</strong> {hasLiveAgentData ? 'agents' : 'cases'}</span>
              <span title={hasLiveAgentData ? `Mean of the per-agent averages over all ${totalUseCases} agents. It used to be the mean of the ten highest-scoring agents, labelled the same way.` : undefined}>
                <strong className={avgRiskScore === null ? 'text-slate-400' : avgRiskScore >= 75 ? 'text-rose-600' : avgRiskScore >= 50 ? 'text-amber-600' : 'text-emerald-600'}>{avgRiskScore ?? '—'}</strong> avg
              </span>
              {criticalCount > 0 && <span><strong className="text-rose-600">{criticalCount}</strong> critical</span>}
              <span><strong className="text-emerald-600">{goCount}</strong> GO</span>
              {conditionalCount > 0 && <span><strong className="text-amber-600">{conditionalCount}</strong> conditional</span>}
              {noGoCount > 0 && <span><strong className="text-rose-600">{noGoCount}</strong> NO GO</span>}
              {hasLiveAgentData && <span className="text-slate-400">of {totalUseCases} scored</span>}
            </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-0.5 bg-slate-100 rounded p-0.5">
            <button
              onClick={() => setRiskView('heatmap')}
              className={`px-2 py-0.5 text-[9px] font-medium rounded transition-all ${
                riskView === 'heatmap' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'
              }`}
            >
              Heatmap
            </button>
            <button
              onClick={() => setRiskView('ranking')}
              className={`px-2 py-0.5 text-[9px] font-medium rounded transition-all ${
                riskView === 'ranking' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'
              }`}
            >
              Rankings
            </button>
          </div>
          <Link to="/govern/risk" className="text-[10px] text-blue-600 hover:text-blue-700 font-medium">
            Full Report →
          </Link>
        </div>
      </div>

      {/* Content - Compact */}
      <div className="p-3">
        {!hasData ? (
          <EmptyState
            icon="chart-bar"
            title="Visualize risk across your fleet"
            description="Add and score use cases to see risk distribution, identify hotspots, and track GO/NO GO decisions."
            tips={['Add use cases in Plan → Use Cases', 'Score them to populate the heatmap']}
            actionLabel="Add Use Cases"
            actionLink="/use-cases"
          />
        ) : riskView === 'heatmap' ? (
          <div>
            {/* Legend */}
            <div className="flex items-center justify-end gap-1 text-[10px] text-slate-400 mb-3">
              <span>Low</span>
              <span className="w-3 h-3 rounded-sm bg-emerald-100" />
              <span className="w-3 h-3 rounded-sm bg-lime-100" />
              <span className="w-3 h-3 rounded-sm bg-amber-100" />
              <span className="w-3 h-3 rounded-sm bg-orange-100" />
              <span className="w-3 h-3 rounded-sm bg-rose-100" />
              <span>High</span>
            </div>
            {/* Heatmap Table */}
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-slate-500">
                    <th scope="col" className="text-left font-medium pr-3 pb-2">Use Case</th>
                    {useCaseRiskCategories.map((c) => (
                      <th scope="col" key={c} className="text-center font-medium px-1.5 pb-2 whitespace-nowrap">{c}</th>
                    ))}
                    <th scope="col" className="text-center font-medium px-1.5 pb-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {effectiveHeatmap.slice(0, 8).map((r) => (
                    <tr key={r.useCaseId} className="border-t border-slate-100">
                      <td className="py-2 pr-3 text-slate-700 font-medium max-w-[140px] truncate" title={r.name}>
                        {r.name}
                      </td>
                      {r.scores.map((s, i) => (
                        <td key={i} className="p-1 text-center">
                          <button
                            onClick={() => onOpenRisk({ useCaseId: r.useCaseId, useCaseName: r.name, category: useCaseRiskCategories[i], score: s })}
                            className={`w-full py-1.5 rounded font-semibold cursor-pointer hover:ring-2 hover:ring-slate-400 transition ${cellColor(s)}`}
                            title={`${useCaseRiskCategories[i]}: ${s}/100 risk`}
                          >
                            {s}
                          </button>
                        </td>
                      ))}
                      <td className="p-1 text-center">
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                          r.goNoGo === 'GO' ? 'bg-emerald-100 text-emerald-700' :
                          r.goNoGo === 'CONDITIONAL GO' ? 'bg-amber-100 text-amber-700' :
                          r.goNoGo === 'NO GO' ? 'bg-rose-100 text-rose-700' :
                          'bg-slate-100 text-slate-600'
                        }`}>
                          {r.goNoGo}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {/* "Showing top 8 of {effectiveHeatmap.length} use cases" printed the
                  SLICE as the estate: 12, on a fleet of 38, as an affirmative sentence.
                  `heatmapCaption` takes the fleet denominator explicitly and returns null
                  when there is nothing to disclose. */}
              {heatmapCaption(
                Math.min(8, effectiveHeatmap.length),
                effectiveHeatmap.length,
                fleetDenominator,
              ) && (
                <div className="text-[10px] text-slate-400 mt-2 text-center">
                  {heatmapCaption(
                    Math.min(8, effectiveHeatmap.length),
                    effectiveHeatmap.length,
                    fleetDenominator,
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-4">
            {/* Bar Chart */}
            <div>
              <div className="text-xs font-medium text-slate-700 mb-2">Risk Score Ranking</div>
              <ResponsiveContainer width="100%" height={200}>
                <BarChart data={effectiveTopRisky.slice(0, 6)} layout="vertical" margin={{ left: 10, right: 30 }}>
                  <CartesianGrid horizontal={false} strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis type="number" domain={[0, 100]} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                  <YAxis type="category" dataKey="name" tick={{ fill: '#475569', fontSize: 10 }} width={100} />
                  <Tooltip
                    contentStyle={tooltipStyle}
                    formatter={(value) => [`${value}/100`, 'Risk Score']}
                  />
                  <Bar dataKey="riskScore" radius={[0, 6, 6, 0]}>
                    {effectiveTopRisky.slice(0, 6).map((entry, index) => (
                      <Cell key={index} fill={entry.riskScore >= 70 ? '#ef4444' : entry.riskScore >= 50 ? '#f59e0b' : '#10b981'} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
            {/* Risk Breakdown.

                Critical and High come from the FLEET-wide counts on the live arm;
                Medium and Low are derived by subtraction from the same denominator
                rather than being filtered out of `effectiveTopRisky`, which is the
                top-ten slice and therefore contains almost no low-risk rows by
                construction. Mixing a fleet count with a slice count in one stacked
                distribution is how these four bars came to sum to less than the fleet
                with nothing saying so. */}
            <div>
              <div className="text-xs font-medium text-slate-700 mb-2">
                Risk Distribution
                <span className="text-slate-400 font-normal"> · {totalUseCases} {hasLiveAgentData ? 'agents' : 'cases'}</span>
              </div>
              <div className="space-y-2">
                {[
                  { label: 'Critical (75+)', count: criticalCount, color: 'bg-rose-500', textColor: 'text-rose-700' },
                  { label: 'High (50-74)', count: highRiskCount - criticalCount, color: 'bg-orange-500', textColor: 'text-orange-700' },
                  {
                    label: 'Medium (25-49)',
                    count: hasLiveAgentData
                      ? liveAgentData.mediumRiskCountFleet
                      : effectiveTopRisky.filter(uc => uc.riskScore >= 25 && uc.riskScore < 50).length,
                    color: 'bg-amber-500', textColor: 'text-amber-700',
                  },
                  {
                    label: 'Low (<25)',
                    count: hasLiveAgentData
                      ? liveAgentData.lowRiskCountFleet
                      : effectiveTopRisky.filter(uc => uc.riskScore < 25).length,
                    color: 'bg-emerald-500', textColor: 'text-emerald-700',
                  },
                ].map(tier => (
                  <div key={tier.label} className="flex items-center gap-2">
                    <div className={`w-3 h-3 rounded ${tier.color}`} />
                    <span className="text-xs text-slate-600 flex-1">{tier.label}</span>
                    <span className={`text-sm font-bold ${tier.textColor}`}>{tier.count}</span>
                    <div className="w-16 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full ${tier.color} rounded-full`}
                        style={{ width: `${totalUseCases > 0 ? (tier.count / totalUseCases) * 100 : 0}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
              {/* GO/NO GO Summary */}
              <div className="mt-4 pt-3 border-t border-slate-100">
                <div className="text-xs font-medium text-slate-700 mb-2">
                  Decision Status
                  <span className="text-slate-400 font-normal"> · {totalUseCases} {hasLiveAgentData ? 'agents' : 'cases'}</span>
                </div>
                {/* All three over `totalUseCases`. The CONDITIONAL tile was the only one
                    still filtering `effectiveHeatmap`, i.e. the 12-row display slice,
                    beside two tiles now counted over the fleet — three tiles, two
                    denominators, no label. */}
                <div className="flex items-center gap-3">
                  <div className="flex-1 bg-emerald-50 rounded-lg p-2 text-center">
                    <div className="text-lg font-bold text-emerald-600">{goCount}</div>
                    <div className="text-[10px] text-emerald-700">GO</div>
                  </div>
                  <div className="flex-1 bg-amber-50 rounded-lg p-2 text-center">
                    <div className="text-lg font-bold text-amber-600">{conditionalCount}</div>
                    <div className="text-[10px] text-amber-700">CONDITIONAL</div>
                  </div>
                  <div className="flex-1 bg-rose-50 rounded-lg p-2 text-center">
                    <div className="text-lg font-bold text-rose-600">{noGoCount}</div>
                    <div className="text-[10px] text-rose-700">NO GO</div>
                  </div>
                </div>
                {hasLiveAgentData && (
                  <p className="text-[9px] text-slate-400 mt-1.5 leading-relaxed">
                    {SCORING_IS_ILLUSTRATIVE}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
        {/* Registry Link */}
        <div className="mt-3 pt-2 border-t border-slate-100 flex justify-end">
          <Link
            to="/govern/agents"
            className="text-[10px] text-indigo-600 hover:text-indigo-700 font-medium flex items-center gap-1"
          >
            View Full Agent Registry
            <Icon name="arrow-right" className="w-3 h-3" strokeWidth={2} />
          </Link>
        </div>
      </div>
    </div>
  );
}

// Derive data context from use case properties
function deriveDataContext(useCases: Array<{ name: string; business_domain: string; ai_type: string; integration_depth: string }>) {
  // Map business domains to likely data sources
  const domainDataMap: Record<string, { sources: string[]; sensitivity: string }> = {
    'Lending': { sources: ['Loan Applications (S3)', 'Credit Scores API', 'Customer Profiles'], sensitivity: 'PII/PCI' },
    'Insurance': { sources: ['Policy Documents (S3)', 'Claims Database', 'Risk Models'], sensitivity: 'PII/PHI' },
    'Wealth Management': { sources: ['Portfolio Data (S3)', 'Market Data API', 'Client Profiles'], sensitivity: 'PII/PCI' },
    'Contact Center': { sources: ['Call Transcripts (S3)', 'CRM Database', 'Knowledge Base'], sensitivity: 'PII' },
    'Risk & Compliance': { sources: ['Regulatory KB (Bedrock)', 'Transaction Logs', 'Audit Trail'], sensitivity: 'Internal' },
    'Operations': { sources: ['Process Logs', 'Workflow Data', 'System Metrics'], sensitivity: 'Internal' },
  };

  // Map AI types to likely tools/capabilities
  const aiTypeToolMap: Record<string, string[]> = {
    'Generative AI': ['Bedrock Claude', 'Titan Embeddings', 'RAG Pipeline'],
    'Agentic AI': ['Bedrock Claude', 'MCP Servers', 'Tool Orchestrator', 'Action Executor'],
    'Traditional ML': ['SageMaker Endpoint', 'Feature Store', 'Model Registry'],
  };

  const dataSources: Array<{ id: string; name: string; type: string; sensitivity: string; useCases: string[] }> = [];
  const tools: Array<{ id: string; name: string; type: string; useCases: string[] }> = [];
  const seenSources = new Set<string>();
  const seenTools = new Set<string>();

  useCases.forEach(uc => {
    // Add data sources for this domain
    const domainData = domainDataMap[uc.business_domain] || { sources: ['General Data Store'], sensitivity: 'Internal' };
    domainData.sources.forEach(source => {
      if (!seenSources.has(source)) {
        seenSources.add(source);
        dataSources.push({
          id: source.toLowerCase().replace(/[^a-z0-9]/g, '-'),
          name: source,
          type: source.includes('S3') ? 's3' : source.includes('API') ? 'api' : source.includes('Bedrock') ? 'bedrock-kb' : 'database',
          sensitivity: domainData.sensitivity,
          useCases: [uc.name],
        });
      } else {
        const existing = dataSources.find(d => d.name === source);
        if (existing && !existing.useCases.includes(uc.name)) {
          existing.useCases.push(uc.name);
        }
      }
    });

    // Add tools for this AI type
    const typeTools = aiTypeToolMap[uc.ai_type] || ['Bedrock Claude'];
    typeTools.forEach(tool => {
      if (!seenTools.has(tool)) {
        seenTools.add(tool);
        tools.push({
          id: tool.toLowerCase().replace(/[^a-z0-9]/g, '-'),
          name: tool,
          type: tool.includes('MCP') ? 'mcp-server' : tool.includes('Bedrock') || tool.includes('Titan') ? 'bedrock-model' : 'lambda',
          useCases: [uc.name],
        });
      } else {
        const existing = tools.find(t => t.name === tool);
        if (existing && !existing.useCases.includes(uc.name)) {
          existing.useCases.push(uc.name);
        }
      }
    });
  });

  return { dataSources, tools };
}

// ─────────────────────────── Agent Chain Visualization ───────────────────────────
// Visualizes agent execution paths like attack path analysis - shows how agents
// connect to data sources, tools, MCP servers, identities, and network flows

interface ChainNode {
  id: string;
  type: 'agent' | 'data' | 'tool' | 'mcp' | 'skill' | 'identity' | 'network' | 'guardrail' | 'output';
  name: string;
  risk: 'low' | 'medium' | 'high' | 'critical';
  details?: string;
  metadata?: {
    role?: string;
    permissions?: string[];
    protocol?: string;
    endpoint?: string;
    vpc?: string;
    classification?: string;
  };
}

interface ChainEdge {
  from: string;
  to: string;
  label?: string;
  risk?: 'low' | 'medium' | 'high' | 'critical';
  protocol?: string;
}

interface ChainRiskMetrics {
  cascadeScore: number;
  blastRadius: number;
  chainDepth: number;
  humanGates: number;
  trustDegradation: number;
}

interface AgentChain {
  id: string;
  name: string;
  description: string;
  nodes: ChainNode[];
  edges: ChainEdge[];
  overallRisk: 'low' | 'medium' | 'high' | 'critical';
  riskMetrics?: ChainRiskMetrics;
}

// Demo chains for visualization when no real data exists
// Includes full resource visibility: MCP servers, skills, IAM roles, identities, network flows
const DEMO_CHAINS: AgentChain[] = [
  {
    id: 'demo-fraud',
    name: 'Fraud Detection Pipeline',
    description: 'Multi-agent fraud analysis with real-time transaction monitoring',
    overallRisk: 'high',
    nodes: [
      // Entry point
      { id: 'fraud-input', type: 'output', name: 'Transaction Event', risk: 'low', details: 'EventBridge trigger', metadata: { protocol: 'EventBridge' } },
      // Identity & IAM
      { id: 'fraud-role', type: 'identity', name: 'FraudAgentRole', risk: 'high', details: 'IAM Role • Cross-account access', metadata: { role: 'arn:aws:iam::123456789012:role/FraudAgentRole', permissions: ['bedrock:*', 'dynamodb:*', 'sns:Publish'] } },
      // Main classifier agent
      { id: 'fraud-classifier', type: 'agent', name: 'Fraud Classifier', risk: 'medium', details: 'Claude Haiku • Fast triage', metadata: { role: 'Classifier' } },
      // Skills
      { id: 'fraud-skill-score', type: 'skill', name: 'Risk Scoring', risk: 'medium', details: 'ML model invocation skill' },
      { id: 'fraud-skill-geo', type: 'skill', name: 'Geo Analysis', risk: 'low', details: 'Location verification' },
      // Network flow to external
      { id: 'fraud-net-ext', type: 'network', name: 'Partner API', risk: 'high', details: 'HTTPS egress • fraud-check.partner.com', metadata: { protocol: 'HTTPS', endpoint: 'fraud-check.partner.com:443', vpc: 'vpc-fraud-prod' } },
      // Data sources
      { id: 'fraud-data-txn', type: 'data', name: 'Transaction DB', risk: 'high', details: 'Aurora • PCI-DSS data', metadata: { classification: 'PCI-DSS' } },
      { id: 'fraud-data-profile', type: 'data', name: 'Customer Profiles', risk: 'high', details: 'DynamoDB • PII data', metadata: { classification: 'PII' } },
      // MCP servers
      { id: 'fraud-mcp-db', type: 'mcp', name: 'Database MCP', risk: 'high', details: 'PostgreSQL read/write • 12 tools', metadata: { protocol: 'stdio' } },
      { id: 'fraud-mcp-notify', type: 'mcp', name: 'Notification MCP', risk: 'medium', details: 'SNS/SES • 4 tools', metadata: { protocol: 'stdio' } },
      // Deep analyst agent
      { id: 'fraud-analyst', type: 'agent', name: 'Deep Analyst', risk: 'high', details: 'Claude Sonnet • Complex reasoning', metadata: { role: 'Analyst' } },
      // Tools
      { id: 'fraud-tool-block', type: 'tool', name: 'Account Blocker', risk: 'critical', details: 'Can freeze accounts • Requires approval' },
      { id: 'fraud-tool-alert', type: 'tool', name: 'Alert Generator', risk: 'medium', details: 'SNS notifications' },
      // Guardrail
      { id: 'fraud-guardrail', type: 'guardrail', name: 'PII Filter', risk: 'low', details: '3 guardrails • PII masking, toxicity, grounding' },
      // Output
      { id: 'fraud-output', type: 'output', name: 'Risk Decision', risk: 'medium', details: 'Approve/Block/Review' },
    ],
    edges: [
      { from: 'fraud-input', to: 'fraud-classifier', label: 'trigger', protocol: 'EventBridge' },
      { from: 'fraud-classifier', to: 'fraud-role', label: 'assume', risk: 'high' },
      { from: 'fraud-classifier', to: 'fraud-skill-score', label: 'invoke' },
      { from: 'fraud-classifier', to: 'fraud-skill-geo', label: 'invoke' },
      { from: 'fraud-classifier', to: 'fraud-mcp-db', label: 'connect', risk: 'high' },
      { from: 'fraud-mcp-db', to: 'fraud-data-txn', label: 'query', risk: 'high', protocol: 'TCP/5432' },
      { from: 'fraud-classifier', to: 'fraud-analyst', label: 'escalate', risk: 'medium' },
      { from: 'fraud-analyst', to: 'fraud-data-profile', label: 'enrich', risk: 'high' },
      { from: 'fraud-analyst', to: 'fraud-net-ext', label: 'verify', risk: 'high', protocol: 'HTTPS' },
      { from: 'fraud-analyst', to: 'fraud-tool-block', label: 'action', risk: 'high' },
      { from: 'fraud-analyst', to: 'fraud-mcp-notify', label: 'call' },
      { from: 'fraud-mcp-notify', to: 'fraud-tool-alert', label: 'publish', risk: 'low' },
      { from: 'fraud-analyst', to: 'fraud-guardrail', label: 'filter' },
      { from: 'fraud-guardrail', to: 'fraud-output' },
    ],
    riskMetrics: { cascadeScore: 68, blastRadius: 35, chainDepth: 3, humanGates: 2, trustDegradation: 27 },
  },
  {
    id: 'demo-customer',
    name: 'Customer Service Agent',
    description: 'Conversational AI with CRM integration and action capabilities',
    overallRisk: 'medium',
    nodes: [
      // Entry
      { id: 'cs-input', type: 'output', name: 'Customer Query', risk: 'low', details: 'Chat/Voice input', metadata: { protocol: 'WebSocket' } },
      // Identity
      { id: 'cs-role', type: 'identity', name: 'ServiceAgentRole', risk: 'medium', details: 'IAM Role • Scoped to CRM', metadata: { role: 'arn:aws:iam::123456789012:role/ServiceAgentRole', permissions: ['bedrock:InvokeModel', 'dynamodb:Query', 'ses:SendEmail'] } },
      // Router agent
      { id: 'cs-router', type: 'agent', name: 'Intent Router', risk: 'low', details: 'Claude Haiku • Fast routing' },
      // Skills
      { id: 'cs-skill-sentiment', type: 'skill', name: 'Sentiment Analysis', risk: 'low', details: 'Customer mood detection' },
      { id: 'cs-skill-escalate', type: 'skill', name: 'Escalation Logic', risk: 'low', details: 'Priority routing rules' },
      // Main service agent
      { id: 'cs-agent', type: 'agent', name: 'Service Agent', risk: 'medium', details: 'Claude Sonnet • Main handler' },
      // MCP servers
      { id: 'cs-mcp-snow', type: 'mcp', name: 'ServiceNow MCP', risk: 'medium', details: 'Ticket CRUD • 8 tools', metadata: { protocol: 'HTTP', endpoint: 'servicenow.internal:443' } },
      { id: 'cs-mcp-crm', type: 'mcp', name: 'Salesforce MCP', risk: 'medium', details: 'Customer lookup • 6 tools', metadata: { protocol: 'HTTP', endpoint: 'salesforce-proxy:8080' } },
      // Network
      { id: 'cs-net-sf', type: 'network', name: 'Salesforce API', risk: 'medium', details: 'HTTPS egress • api.salesforce.com', metadata: { protocol: 'HTTPS', endpoint: 'api.salesforce.com', vpc: 'vpc-services' } },
      // Data
      { id: 'cs-data-crm', type: 'data', name: 'CRM Database', risk: 'medium', details: 'Customer records', metadata: { classification: 'PII' } },
      { id: 'cs-data-kb', type: 'data', name: 'Knowledge Base', risk: 'low', details: 'Bedrock KB • Support docs' },
      // Tools
      { id: 'cs-tool-ticket', type: 'tool', name: 'Ticket Creator', risk: 'low', details: 'Create/update tickets' },
      { id: 'cs-tool-refund', type: 'tool', name: 'Refund Processor', risk: 'high', details: 'Max $500 limit • Requires manager approval > $200' },
      // Guardrail
      { id: 'cs-guardrail', type: 'guardrail', name: 'Content Filter', risk: 'low', details: '2 guardrails • Toxicity, brand compliance' },
      // Output
      { id: 'cs-output', type: 'output', name: 'Response', risk: 'low', details: 'Filtered output' },
    ],
    edges: [
      { from: 'cs-input', to: 'cs-router', label: 'classify', protocol: 'WebSocket' },
      { from: 'cs-router', to: 'cs-skill-sentiment', label: 'analyze' },
      { from: 'cs-router', to: 'cs-skill-escalate', label: 'check' },
      { from: 'cs-router', to: 'cs-agent', label: 'route' },
      { from: 'cs-agent', to: 'cs-role', label: 'assume', risk: 'medium' },
      { from: 'cs-agent', to: 'cs-mcp-crm', label: 'connect', risk: 'medium' },
      { from: 'cs-mcp-crm', to: 'cs-net-sf', label: 'egress', risk: 'medium', protocol: 'HTTPS' },
      { from: 'cs-mcp-crm', to: 'cs-data-crm', label: 'lookup', risk: 'medium' },
      { from: 'cs-agent', to: 'cs-data-kb', label: 'search', risk: 'low' },
      { from: 'cs-agent', to: 'cs-mcp-snow', label: 'connect' },
      { from: 'cs-mcp-snow', to: 'cs-tool-ticket', label: 'create', risk: 'low' },
      { from: 'cs-agent', to: 'cs-tool-refund', label: 'process', risk: 'high' },
      { from: 'cs-agent', to: 'cs-guardrail', label: 'filter' },
      { from: 'cs-guardrail', to: 'cs-output' },
    ],
    riskMetrics: { cascadeScore: 42, blastRadius: 22, chainDepth: 2, humanGates: 1, trustDegradation: 19 },
  },
  {
    id: 'demo-compliance',
    name: 'Regulatory Compliance Review',
    description: 'Document analysis with multi-framework compliance checking',
    overallRisk: 'critical',
    nodes: [
      // Entry
      { id: 'comp-input', type: 'output', name: 'Document Upload', risk: 'low', details: 'S3 trigger', metadata: { protocol: 'S3 Event' } },
      // Identity - elevated permissions
      { id: 'comp-role', type: 'identity', name: 'ComplianceAgentRole', risk: 'critical', details: 'IAM Role • Regulatory submission access', metadata: { role: 'arn:aws:iam::123456789012:role/ComplianceAgentRole', permissions: ['bedrock:*', 's3:*', 'secretsmanager:GetSecretValue', 'regulatory-api:Submit'] } },
      // Extractor agent
      { id: 'comp-extractor', type: 'agent', name: 'Doc Extractor', risk: 'low', details: 'Textract + Claude Haiku' },
      // Skills
      { id: 'comp-skill-ocr', type: 'skill', name: 'OCR Processing', risk: 'low', details: 'Textract document analysis' },
      { id: 'comp-skill-classify', type: 'skill', name: 'Doc Classification', risk: 'low', details: 'Document type detection' },
      // Main analyzer
      { id: 'comp-analyzer', type: 'agent', name: 'Compliance Analyzer', risk: 'high', details: 'Claude Opus • Deep analysis' },
      // MCP servers
      { id: 'comp-mcp-reg', type: 'mcp', name: 'Regulatory MCP', risk: 'high', details: 'Framework queries • 15 tools', metadata: { protocol: 'stdio' } },
      { id: 'comp-mcp-doc', type: 'mcp', name: 'Document MCP', risk: 'medium', details: 'PDF/Excel generation • 6 tools', metadata: { protocol: 'stdio' } },
      // Network - external regulatory
      { id: 'comp-net-reg', type: 'network', name: 'Regulatory Portal', risk: 'critical', details: 'HTTPS egress • submit.regulator.gov', metadata: { protocol: 'mTLS', endpoint: 'submit.regulator.gov:443', vpc: 'vpc-compliance' } },
      // Data
      { id: 'comp-data-reg', type: 'data', name: 'Regulatory KB', risk: 'low', details: 'SR 26-2, EU AI Act, SOX' },
      { id: 'comp-data-audit', type: 'data', name: 'Audit Trail', risk: 'medium', details: 'DynamoDB • Immutable logs', metadata: { classification: 'Audit' } },
      { id: 'comp-data-secrets', type: 'data', name: 'API Credentials', risk: 'critical', details: 'Secrets Manager • Regulatory certs', metadata: { classification: 'Secret' } },
      // Validator agent
      { id: 'comp-validator', type: 'agent', name: 'Finding Validator', risk: 'high', details: 'Claude Sonnet • Verify findings' },
      // Tools
      { id: 'comp-tool-report', type: 'tool', name: 'Report Generator', risk: 'medium', details: 'PDF/Excel export' },
      { id: 'comp-tool-submit', type: 'tool', name: 'Regulatory Submit', risk: 'critical', details: 'External API • Dual approval required' },
      // Guardrail
      { id: 'comp-guardrail', type: 'guardrail', name: 'Accuracy Check', risk: 'low', details: 'Grounding guardrail • Citation validation' },
      // Output
      { id: 'comp-output', type: 'output', name: 'Compliance Report', risk: 'high', details: 'Official submission ready' },
    ],
    edges: [
      { from: 'comp-input', to: 'comp-extractor', label: 'extract', protocol: 'S3' },
      { from: 'comp-extractor', to: 'comp-skill-ocr', label: 'process' },
      { from: 'comp-extractor', to: 'comp-skill-classify', label: 'classify' },
      { from: 'comp-extractor', to: 'comp-analyzer', label: 'analyze' },
      { from: 'comp-analyzer', to: 'comp-role', label: 'assume', risk: 'high' },
      { from: 'comp-analyzer', to: 'comp-mcp-reg', label: 'connect', risk: 'high' },
      { from: 'comp-mcp-reg', to: 'comp-data-reg', label: 'reference', risk: 'low' },
      { from: 'comp-analyzer', to: 'comp-data-audit', label: 'log', risk: 'medium' },
      { from: 'comp-analyzer', to: 'comp-validator', label: 'verify', risk: 'high' },
      { from: 'comp-validator', to: 'comp-mcp-doc', label: 'connect' },
      { from: 'comp-mcp-doc', to: 'comp-tool-report', label: 'generate', risk: 'medium' },
      { from: 'comp-validator', to: 'comp-data-secrets', label: 'fetch', risk: 'critical' },
      { from: 'comp-validator', to: 'comp-net-reg', label: 'submit', risk: 'critical', protocol: 'mTLS' },
      { from: 'comp-net-reg', to: 'comp-tool-submit', label: 'execute', risk: 'high' },
      { from: 'comp-validator', to: 'comp-guardrail', label: 'check' },
      { from: 'comp-guardrail', to: 'comp-output' },
    ],
    riskMetrics: { cascadeScore: 85, blastRadius: 52, chainDepth: 4, humanGates: 3, trustDegradation: 35 },
  },
  {
    id: 'demo-trading',
    name: 'Trading Assistant',
    description: 'Market analysis with portfolio recommendations',
    overallRisk: 'high',
    nodes: [
      // Entry
      { id: 'trade-input', type: 'output', name: 'Advisor Query', risk: 'low', details: 'Natural language', metadata: { protocol: 'API Gateway' } },
      // Identity
      { id: 'trade-role', type: 'identity', name: 'TradingAgentRole', risk: 'high', details: 'IAM Role • Read-only market data, portfolio access', metadata: { role: 'arn:aws:iam::123456789012:role/TradingAgentRole', permissions: ['bedrock:InvokeModel', 'dynamodb:Query', 'timestream:Select'] } },
      // Main agent
      { id: 'trade-agent', type: 'agent', name: 'Trading Analyst', risk: 'high', details: 'Claude Opus • Complex reasoning' },
      // Skills
      { id: 'trade-skill-tech', type: 'skill', name: 'Technical Analysis', risk: 'medium', details: 'Chart pattern recognition' },
      { id: 'trade-skill-risk', type: 'skill', name: 'Risk Modeling', risk: 'high', details: 'VaR calculation' },
      { id: 'trade-skill-sentiment', type: 'skill', name: 'Market Sentiment', risk: 'low', details: 'News analysis' },
      // MCP servers
      { id: 'trade-mcp-market', type: 'mcp', name: 'Market Data MCP', risk: 'low', details: 'Real-time feeds • 20 tools', metadata: { protocol: 'WebSocket', endpoint: 'market-feed.internal' } },
      { id: 'trade-mcp-portfolio', type: 'mcp', name: 'Portfolio MCP', risk: 'high', details: 'Client positions • 8 tools', metadata: { protocol: 'gRPC' } },
      // Network
      { id: 'trade-net-market', type: 'network', name: 'Bloomberg API', risk: 'medium', details: 'HTTPS egress • api.bloomberg.com', metadata: { protocol: 'HTTPS', endpoint: 'api.bloomberg.com', vpc: 'vpc-trading' } },
      // Data
      { id: 'trade-data-market', type: 'data', name: 'Market Data', risk: 'low', details: 'Timestream • Real-time feeds' },
      { id: 'trade-data-portfolio', type: 'data', name: 'Client Portfolio', risk: 'high', details: 'DynamoDB • PII + Financial', metadata: { classification: 'PII, Financial' } },
      { id: 'trade-data-hist', type: 'data', name: 'Historical Data', risk: 'low', details: 'S3 • 10yr price history' },
      // Tools
      { id: 'trade-tool-simulate', type: 'tool', name: 'Trade Simulator', risk: 'medium', details: 'What-if analysis • No execution' },
      { id: 'trade-tool-alert', type: 'tool', name: 'Price Alerts', risk: 'low', details: 'SNS notifications' },
      // Guardrail
      { id: 'trade-guardrail', type: 'guardrail', name: 'Suitability Check', risk: 'low', details: 'Compliance guardrail • Risk tolerance validation' },
      // Output
      { id: 'trade-output', type: 'output', name: 'Recommendation', risk: 'medium', details: 'Human approval required' },
    ],
    edges: [
      { from: 'trade-input', to: 'trade-agent', label: 'query', protocol: 'HTTPS' },
      { from: 'trade-agent', to: 'trade-role', label: 'assume', risk: 'high' },
      { from: 'trade-agent', to: 'trade-skill-tech', label: 'analyze' },
      { from: 'trade-agent', to: 'trade-skill-risk', label: 'calculate', risk: 'medium' },
      { from: 'trade-agent', to: 'trade-skill-sentiment', label: 'scan' },
      { from: 'trade-agent', to: 'trade-mcp-market', label: 'connect' },
      { from: 'trade-mcp-market', to: 'trade-net-market', label: 'fetch', protocol: 'HTTPS' },
      { from: 'trade-mcp-market', to: 'trade-data-market', label: 'query', risk: 'low' },
      { from: 'trade-agent', to: 'trade-mcp-portfolio', label: 'connect', risk: 'high' },
      { from: 'trade-mcp-portfolio', to: 'trade-data-portfolio', label: 'analyze', risk: 'high' },
      { from: 'trade-agent', to: 'trade-data-hist', label: 'read', risk: 'low' },
      { from: 'trade-agent', to: 'trade-tool-simulate', label: 'simulate', risk: 'medium' },
      { from: 'trade-agent', to: 'trade-tool-alert', label: 'configure' },
      { from: 'trade-agent', to: 'trade-guardrail', label: 'validate' },
      { from: 'trade-guardrail', to: 'trade-output' },
    ],
    riskMetrics: { cascadeScore: 58, blastRadius: 28, chainDepth: 2, humanGates: 1, trustDegradation: 15 },
  },
];

function AgentChainVisualization({
  useCases,
  activeGuardrailCount,
}: {
  useCases: Array<{ use_case_id: string; name: string; business_domain: string; ai_type: string; status: string }>;
  /**
   * Count of ACTIVE guardrails protecting the fleet — sourced from live Bedrock
   * telemetry (useGuardrailMetrics.activeCount), falling back to the AVA template table,
   * so a chain never renders "unprotected" while real guardrails are deployed.
   *
   * NULL means NOT MEASURED. On the template fallback `GET /guardrails` answers `[]` both
   * for an account with no templates and for a table that could not be read, and a `0`
   * here REMOVED the guardrail node from every chain and downgraded the output node to
   * medium risk — a topology asserting "nothing filters this agent", which is the strongest
   * claim on this panel and the one an unread store cannot make. Three states below, not
   * two.
   */
  activeGuardrailCount: number | null;
}) {
  const [selectedChain, setSelectedChain] = useState<string | null>(null);
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);

  // Build agent chains from use cases, or use demo data if none exist
  const chains = useMemo<AgentChain[]>(() => {
    const agenticUseCases = useCases.filter(uc => uc.ai_type === 'Agentic AI' || uc.ai_type === 'Generative AI');

    // Use demo data if no real use cases exist
    if (agenticUseCases.length === 0) {
      return DEMO_CHAINS;
    }

    return agenticUseCases.slice(0, 4).map((uc) => {
      const isAgentic = uc.ai_type === 'Agentic AI';
      // THREE states. `guardrailsUnread` is not folded into `hasGuardrails: false`: that
      // arm is the positive claim "no guardrail stands between this agent and its output".
      const guardrailsUnread = activeGuardrailCount === null;
      const hasGuardrails = (activeGuardrailCount ?? 0) > 0;

      // Build chain nodes
      const nodes: ChainNode[] = [
        // User input
        { id: `${uc.use_case_id}-user`, type: 'output', name: 'User Request', risk: 'low', details: 'Natural language input' },
        // Main agent
        { id: `${uc.use_case_id}-agent`, type: 'agent', name: uc.name.slice(0, 25), risk: isAgentic ? 'medium' : 'low', details: `${uc.ai_type} • ${uc.business_domain}` },
      ];

      // Data sources based on domain
      const domainData: Record<string, { name: string; risk: 'low' | 'medium' | 'high' }[]> = {
        'Lending': [{ name: 'Credit Data', risk: 'high' }, { name: 'Customer PII', risk: 'high' }],
        'Insurance': [{ name: 'Claims DB', risk: 'medium' }, { name: 'Policy Docs', risk: 'low' }],
        'Wealth Management': [{ name: 'Portfolio Data', risk: 'high' }, { name: 'Market API', risk: 'low' }],
        'Contact Center': [{ name: 'CRM Data', risk: 'medium' }, { name: 'Knowledge Base', risk: 'low' }],
        'Risk & Compliance': [{ name: 'Audit Logs', risk: 'medium' }, { name: 'Regulatory KB', risk: 'low' }],
      };

      const dataSources = domainData[uc.business_domain] || [{ name: 'Data Store', risk: 'low' as const }];
      dataSources.forEach((ds, i) => {
        nodes.push({ id: `${uc.use_case_id}-data-${i}`, type: 'data', name: ds.name, risk: ds.risk, details: 'Data source' });
      });

      // Tools for agentic workflows
      if (isAgentic) {
        nodes.push({ id: `${uc.use_case_id}-tool-1`, type: 'tool', name: 'Action Executor', risk: 'high', details: 'Performs actions' });
        nodes.push({ id: `${uc.use_case_id}-tool-2`, type: 'tool', name: 'MCP Server', risk: 'medium', details: 'External integration' });
      }

      // Guardrail if active, or an explicitly UNREAD guardrail step when the count was
      // withheld. Omitting the node entirely is the "unprotected" topology, which is a
      // measurement; the unread node says the step exists and its state was not read.
      if (hasGuardrails) {
        nodes.push({ id: `${uc.use_case_id}-guardrail`, type: 'guardrail', name: 'Guardrails', risk: 'low', details: `${activeGuardrailCount} active` });
      } else if (guardrailsUnread) {
        nodes.push({ id: `${uc.use_case_id}-guardrail`, type: 'guardrail', name: 'Guardrails', risk: 'medium', details: 'how many are active was not read — not zero' });
      }

      // Output. `medium` on BOTH non-protected arms, so an unread guardrail state is never
      // graded `low` (a protection claim) and the chain carries no fabricated all-clear.
      nodes.push({ id: `${uc.use_case_id}-output`, type: 'output', name: 'Response', risk: hasGuardrails ? 'low' : 'medium', details: 'Final output' });

      // Build edges
      const edges: ChainEdge[] = [
        { from: `${uc.use_case_id}-user`, to: `${uc.use_case_id}-agent`, label: 'prompt' },
      ];

      // Agent to data sources
      dataSources.forEach((ds, i) => {
        edges.push({ from: `${uc.use_case_id}-agent`, to: `${uc.use_case_id}-data-${i}`, label: 'query', risk: ds.risk });
      });

      // Agent to tools (agentic only)
      if (isAgentic) {
        edges.push({ from: `${uc.use_case_id}-agent`, to: `${uc.use_case_id}-tool-1`, label: 'action', risk: 'high' });
        edges.push({ from: `${uc.use_case_id}-agent`, to: `${uc.use_case_id}-tool-2`, label: 'call', risk: 'medium' });
      }

      // To guardrail if it exists OR if whether it exists was not read — in both cases
      // the node is on the path, so the edges must route through it or the diagram
      // contradicts its own node list.
      if (hasGuardrails || guardrailsUnread) {
        edges.push({
          from: `${uc.use_case_id}-agent`,
          to: `${uc.use_case_id}-guardrail`,
          label: guardrailsUnread ? 'not read' : 'filter',
        });
        edges.push({ from: `${uc.use_case_id}-guardrail`, to: `${uc.use_case_id}-output` });
      } else {
        edges.push({ from: `${uc.use_case_id}-agent`, to: `${uc.use_case_id}-output` });
      }

      // Calculate overall risk
      const highRiskNodes = nodes.filter(n => n.risk === 'high' || n.risk === 'critical').length;
      const overallRisk: 'low' | 'medium' | 'high' | 'critical' =
        highRiskNodes >= 3 ? 'critical' : highRiskNodes >= 2 ? 'high' : highRiskNodes >= 1 ? 'medium' : 'low';

      return {
        id: uc.use_case_id,
        name: uc.name,
        description: `${uc.ai_type} workflow in ${uc.business_domain}`,
        nodes,
        edges,
        overallRisk,
      };
    });
  }, [useCases, activeGuardrailCount]);

  const activeChain = chains.find(c => c.id === selectedChain) || chains[0];
  // REFERENCE EQUALITY AGAINST THE FIXTURE, not a second copy of the selection predicate.
  // This read `useCases.filter(uc => uc.ai_type === 'Agentic AI' || uc.ai_type ===
  // 'Generative AI').length === 0` -- character-for-character the condition the `chains`
  // memo uses above to decide whether to return `DEMO_CHAINS`. Two copies of one
  // predicate, 85 lines apart, with the disclosure chip depending on one and the rendered
  // data on the other: edit either and the panel shows seeded chains with no Demo chip,
  // or real chains labelled Demo. Asking "is the fixture the thing on screen?" cannot
  // drift, because it interrogates the rendered value rather than re-deciding.
  const isDemo = chains === DEMO_CHAINS;

  const nodeColors: Record<ChainNode['type'], { bg: string; border: string; icon: IconName }> = {
    agent: { bg: 'bg-indigo-100', border: 'border-indigo-400', icon: 'cpu-chip' },
    data: { bg: 'bg-cyan-100', border: 'border-cyan-400', icon: 'circle-stack' },
    tool: { bg: 'bg-orange-100', border: 'border-orange-400', icon: 'wrench' },
    mcp: { bg: 'bg-purple-100', border: 'border-purple-400', icon: 'plug' },
    skill: { bg: 'bg-pink-100', border: 'border-pink-400', icon: 'bolt' },
    identity: { bg: 'bg-rose-100', border: 'border-rose-400', icon: 'finger-print' },
    network: { bg: 'bg-blue-100', border: 'border-blue-400', icon: 'globe-alt' },
    guardrail: { bg: 'bg-emerald-100', border: 'border-emerald-400', icon: 'shield-check' },
    output: { bg: 'bg-slate-100', border: 'border-slate-400', icon: 'document-arrow-down' },
  };

  const riskBgColors: Record<string, string> = {
    low: 'bg-emerald-500',
    medium: 'bg-amber-500',
    high: 'bg-orange-500',
    critical: 'bg-rose-500',
  };

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <Icon name="link" className="w-5 h-5 text-indigo-600" />
          <span className="text-sm font-semibold text-slate-900">Agent Chain Analysis</span>
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 font-medium">
            {chains.length} chains
          </span>
          {isDemo && (
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium">
              Demo Data
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 text-[9px] text-slate-500">
            <span className="w-2 h-2 rounded-full bg-emerald-500"></span> Low
            <span className="w-2 h-2 rounded-full bg-amber-500 ml-2"></span> Med
            <span className="w-2 h-2 rounded-full bg-orange-500 ml-2"></span> High
            <span className="w-2 h-2 rounded-full bg-rose-500 ml-2"></span> Crit
          </div>
        </div>
      </div>

      {/* Chain Selector */}
      <div className="flex gap-2 px-4 py-2 bg-slate-50 border-b border-slate-100 overflow-x-auto">
        {chains.map(chain => (
          <button
            key={chain.id}
            onClick={() => setSelectedChain(chain.id)}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all ${
              activeChain?.id === chain.id
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'bg-white text-slate-600 border border-slate-200 hover:border-indigo-300'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${riskBgColors[chain.overallRisk]}`}></span>
            {chain.name.slice(0, 20)}
          </button>
        ))}
      </div>

      {/* Chain Visualization */}
      {activeChain && (
        <div className="p-4">
          {/* Chain Header */}
          <div className="flex items-center justify-between mb-4">
            <div>
              <div className="text-sm font-semibold text-slate-800">{activeChain.name}</div>
              <div className="text-xs text-slate-500">{activeChain.description}</div>
            </div>
            <div className="flex items-center gap-3">
              {activeChain.riskMetrics && (
                <div className="flex items-center gap-2 text-[10px]">
                  <div className="flex items-center gap-1 px-2 py-1 rounded bg-slate-100" title="Cascade Score: Risk amplification through agent chain">
                    <Icon name="arrows-right-left" className="w-3 h-3 text-slate-500" />
                    <span className="text-slate-600">Cascade</span>
                    <span className={`font-semibold ${activeChain.riskMetrics.cascadeScore >= 70 ? 'text-rose-600' : activeChain.riskMetrics.cascadeScore >= 50 ? 'text-amber-600' : 'text-emerald-600'}`}>
                      {activeChain.riskMetrics.cascadeScore}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 px-2 py-1 rounded bg-slate-100" title="Blast Radius: Potential impact scope of a failure">
                    <Icon name="fire" className="w-3 h-3 text-slate-500" />
                    <span className="text-slate-600">Blast</span>
                    <span className={`font-semibold ${activeChain.riskMetrics.blastRadius >= 40 ? 'text-rose-600' : activeChain.riskMetrics.blastRadius >= 25 ? 'text-amber-600' : 'text-emerald-600'}`}>
                      {activeChain.riskMetrics.blastRadius}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 px-2 py-1 rounded bg-slate-100" title="Chain Depth: Number of agent-to-agent hops">
                    <Icon name="queue-list" className="w-3 h-3 text-slate-500" />
                    <span className="text-slate-600">Depth</span>
                    <span className="font-semibold text-slate-700">{activeChain.riskMetrics.chainDepth}</span>
                  </div>
                  <div className="flex items-center gap-1 px-2 py-1 rounded bg-slate-100" title="Human Gates: Human approval points in chain">
                    <Icon name="user" className="w-3 h-3 text-slate-500" />
                    <span className="text-slate-600">Gates</span>
                    <span className={`font-semibold ${activeChain.riskMetrics.humanGates === 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                      {activeChain.riskMetrics.humanGates}
                    </span>
                  </div>
                </div>
              )}
              <div className={`flex items-center gap-1.5 px-2 py-1 rounded-full text-xs font-semibold ${riskBgColors[activeChain.overallRisk]} text-white`}>
                {activeChain.overallRisk.toUpperCase()} RISK
              </div>
            </div>
          </div>

          {/* Visual Chain Graph - Tiered Layout by Category */}
          <div className="relative bg-slate-50 rounded-lg p-4 overflow-x-auto">
            {/* Tiered rows by node category */}
            {(() => {
              // Group nodes by category for tiered display
              const tiers: { label: string; types: ChainNode['type'][]; bgColor: string }[] = [
                { label: 'Entry/Output', types: ['output'], bgColor: 'bg-slate-100' },
                { label: 'Agents', types: ['agent'], bgColor: 'bg-indigo-50' },
                { label: 'Identity & Access', types: ['identity'], bgColor: 'bg-rose-50' },
                { label: 'Skills', types: ['skill'], bgColor: 'bg-pink-50' },
                { label: 'MCP Servers', types: ['mcp'], bgColor: 'bg-purple-50' },
                { label: 'Network Flows', types: ['network'], bgColor: 'bg-blue-50' },
                { label: 'Data Sources', types: ['data'], bgColor: 'bg-cyan-50' },
                { label: 'Tools', types: ['tool'], bgColor: 'bg-orange-50' },
                { label: 'Guardrails', types: ['guardrail'], bgColor: 'bg-emerald-50' },
              ];

              return (
                <div className="space-y-2">
                  {tiers.map(tier => {
                    const tierNodes = activeChain.nodes.filter(n => tier.types.includes(n.type));
                    if (tierNodes.length === 0) return null;

                    return (
                      <div key={tier.label} className={`flex items-center gap-2 p-2 rounded-lg ${tier.bgColor}`}>
                        <div className="w-24 flex-shrink-0 text-[9px] font-medium text-slate-500 uppercase tracking-wider">
                          {tier.label}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {tierNodes.map(node => {
                            const colors = nodeColors[node.type];
                            const isHovered = hoveredNode === node.id;
                            const connectedEdges = activeChain.edges.filter(e => e.from === node.id || e.to === node.id);
                            const hasHighRiskConnection = connectedEdges.some(e => e.risk === 'high');

                            return (
                              <div
                                key={node.id}
                                className={`relative flex items-center gap-1.5 px-2 py-1.5 rounded-lg border-2 cursor-pointer transition-all ${
                                  isHovered ? 'scale-105 shadow-md z-10' : ''
                                } ${colors.bg} ${colors.border} ${hasHighRiskConnection ? 'ring-2 ring-orange-300' : ''}`}
                                onMouseEnter={() => setHoveredNode(node.id)}
                                onMouseLeave={() => setHoveredNode(null)}
                              >
                                <Icon name={colors.icon} className="w-4 h-4 text-slate-600" />
                                <div className="flex flex-col">
                                  <span className="text-[10px] font-medium text-slate-700 max-w-[100px] truncate">{node.name}</span>
                                  {node.details && (
                                    <span className="text-[8px] text-slate-500 max-w-[100px] truncate">{node.details}</span>
                                  )}
                                </div>
                                {/* Risk indicator */}
                                <div className={`absolute -top-1 -right-1 w-3 h-3 rounded-full ${riskBgColors[node.risk]} border border-white`}></div>
                                {/* Connection count badge */}
                                {connectedEdges.length > 0 && (
                                  <div className="absolute -bottom-1 -right-1 w-4 h-4 rounded-full bg-slate-600 text-white text-[8px] flex items-center justify-center border border-white">
                                    {connectedEdges.length}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {/* Connection Legend */}
            <div className="flex items-center gap-4 mt-3 pt-3 border-t border-slate-200">
              <div className="text-[9px] text-slate-500 font-medium">Risk Levels:</div>
              <div className="flex items-center gap-3 text-[9px]">
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-emerald-500"></span> Low</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-amber-500"></span> Medium</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-orange-500"></span> High</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-rose-500"></span> Critical</span>
              </div>
              <div className="text-[9px] text-slate-500 ml-4">
                <span className="px-1.5 py-0.5 rounded ring-2 ring-orange-300 bg-white">Orange ring</span> = high-risk connection
              </div>
            </div>
          </div>

          {/* Resource Summary - All node types */}
          <div className="mt-4 grid grid-cols-3 lg:grid-cols-5 gap-2">
            {(['agent', 'mcp', 'skill', 'identity', 'network', 'data', 'tool', 'guardrail'] as const).map(type => {
              const typeNodes = activeChain.nodes.filter(n => n.type === type);
              if (typeNodes.length === 0) return null;
              const highRisk = typeNodes.filter(n => n.risk === 'high' || n.risk === 'critical').length;
              const typeLabels: Record<string, string> = {
                agent: 'Agents',
                mcp: 'MCP Servers',
                skill: 'Skills',
                identity: 'IAM Roles',
                network: 'Network Flows',
                data: 'Data Sources',
                tool: 'Tools',
                guardrail: 'Guardrails',
              };
              const registryLinks: Record<string, string> = {
                agent: '/govern/agents',
                mcp: '/govern/agents?tab=mcp',
                tool: '/govern/agents?tab=tools',
              };
              const linkTo = registryLinks[type];
              const content = (
                <>
                  <Icon name={nodeColors[type].icon} className="w-4 h-4 text-slate-500" />
                  <div className="flex-1 min-w-0">
                    <div className="text-[10px] font-medium text-slate-700 truncate">{typeLabels[type]}</div>
                    <div className="text-[9px] text-slate-500">
                      {typeNodes.length} total{highRisk > 0 && <span className="text-orange-600"> • {highRisk} high</span>}
                    </div>
                  </div>
                </>
              );
              return linkTo ? (
                <Link
                  key={type}
                  to={linkTo}
                  className="flex items-center gap-2 p-2 bg-slate-50 rounded-lg hover:bg-indigo-50 hover:ring-1 hover:ring-indigo-200 transition-all"
                >
                  {content}
                </Link>
              ) : (
                <div key={type} className="flex items-center gap-2 p-2 bg-slate-50 rounded-lg">
                  {content}
                </div>
              );
            })}
          </div>

          {/* Detailed Node Panel */}
          {hoveredNode && (() => {
            const node = activeChain.nodes.find(n => n.id === hoveredNode);
            if (!node?.metadata) return null;
            return (
              <div className="mt-3 p-3 bg-slate-50 rounded-lg border border-slate-200">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name={nodeColors[node.type].icon} className="w-4 h-4 text-slate-600" />
                  <span className="text-xs font-semibold text-slate-800">{node.name}</span>
                  <span className={`text-[9px] px-1.5 py-0.5 rounded ${riskBgColors[node.risk]} text-white`}>
                    {node.risk.toUpperCase()}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-[10px]">
                  {node.metadata.role && (
                    <div><span className="text-slate-500">Role:</span> <span className="text-slate-700 font-mono text-[9px]">{node.metadata.role}</span></div>
                  )}
                  {node.metadata.protocol && (
                    <div><span className="text-slate-500">Protocol:</span> <span className="text-slate-700">{node.metadata.protocol}</span></div>
                  )}
                  {node.metadata.endpoint && (
                    <div><span className="text-slate-500">Endpoint:</span> <span className="text-slate-700 font-mono text-[9px]">{node.metadata.endpoint}</span></div>
                  )}
                  {node.metadata.vpc && (
                    <div><span className="text-slate-500">VPC:</span> <span className="text-slate-700">{node.metadata.vpc}</span></div>
                  )}
                  {node.metadata.classification && (
                    <div><span className="text-slate-500">Classification:</span> <span className="text-amber-700 font-medium">{node.metadata.classification}</span></div>
                  )}
                  {node.metadata.permissions && (
                    <div className="col-span-2">
                      <span className="text-slate-500">Permissions:</span>
                      <div className="flex flex-wrap gap-1 mt-1">
                        {node.metadata.permissions.map((perm, i) => (
                          <span key={i} className="px-1.5 py-0.5 bg-rose-100 text-rose-700 rounded text-[8px] font-mono">{perm}</span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}

// Governance Tag Coverage — real governed denominator + owner/project/env tag
// coverage across the AI estate, scanned via the Resource Groups Tagging API
// (GET /governance/resource-tags). The payload carries a real `.live` flag; when
// the backend can't reach AWS we render an honest empty-state with the server note
// rather than a green Live badge over empty/derived numbers.
//
// The scan is fetched ONCE by <FleetOverview/> and handed down, because the same
// coverage ratios also score the Registry and Access posture pillars. Sharing the
// response keeps the card and the pillars on identical numbers with one network call.
function GovernanceTagCoverage({ resp, loading }: {
  resp: AwsGovernanceResourceTagsResponse | null;
  loading: boolean;
}) {
  const live = resp?.live === true;

  // The three governance-tag dimensions the fleet card surfaces as coverage bars.
  const dimensions = resp
    ? [
        { label: 'Owner', pct: resp.owner_coverage_pct, count: resp.with_owner, color: 'bg-indigo-500', text: 'text-indigo-600' },
        { label: 'Project', pct: resp.project_coverage_pct, count: resp.with_project, color: 'bg-violet-500', text: 'text-violet-600' },
        { label: 'Environment', pct: resp.env_coverage_pct, count: resp.with_env, color: 'bg-sky-500', text: 'text-sky-600' },
      ]
    : [];

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <Icon name="tag" className="w-5 h-5 text-indigo-600" />
          <span className="text-sm font-semibold text-slate-900">Governance Tag Coverage</span>
          {/* Honesty gate: pass the REAL `.live` so a green Live pill never sits over
              non-live/empty data — LiveDataBadge renders the Demo badge when live===false. */}
          {live
            ? <LiveDataBadge live={resp!.live} source="Resource Tags" detail="Governance-tag coverage across the AI estate (Resource Groups Tagging API)" />
            : <MockDataBadge integration="Resource Groups Tagging API" />}
        </div>
        <Link to="/govern/data" className="text-[10px] text-blue-600 hover:text-blue-700 font-medium">
          Data Governance →
        </Link>
      </div>

      <div className="p-4">
        {loading ? (
          <div className="flex items-center gap-2 py-6 text-slate-400 text-xs">
            <span className="w-2 h-2 rounded-full bg-slate-300 animate-pulse" />
            Scanning governance tags…
          </div>
        ) : !live ? (
          <EmptyState
            icon="tag"
            title="Tag coverage unavailable"
            description={resp?.note || 'Connect AWS credentials to scan owner, project, and environment tags across your AI estate.'}
          />
        ) : (
          <>
            {/* Headline metrics: total AI resources, real governed denominator, ungoverned */}
            <div className="grid grid-cols-3 gap-2 mb-4">
              <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200/60 text-center">
                <div className="text-xl font-bold text-slate-900">{resp!.total_ai_resources.toLocaleString()}</div>
                <div className="text-[9px] text-slate-500 font-medium">AI Resources</div>
              </div>
              <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200/60 text-center" title="Resources carrying governance tags — the real governed denominator">
                <div className="text-xl font-bold text-emerald-700">{resp!.governed_denominator.toLocaleString()}</div>
                <div className="text-[9px] text-emerald-600 font-medium">Governed</div>
              </div>
              <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200/60 text-center">
                <div className="text-xl font-bold text-amber-700">{resp!.ungoverned.toLocaleString()}</div>
                <div className="text-[9px] text-amber-600 font-medium">Ungoverned</div>
              </div>
            </div>

            {/* Governed percentage bar (real governed denominator ÷ total AI resources) */}
            <div className="flex items-center gap-2 mb-4">
              <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
                <div className="h-full bg-emerald-500 rounded-full transition-all" style={{ width: `${Math.min(100, Math.max(0, resp!.governed_pct))}%` }} />
              </div>
              <span className="text-[10px] font-semibold text-emerald-600">{resp!.governed_pct}% governed</span>
            </div>

            {/* Per-dimension tag coverage: owner / project / environment */}
            <div className="space-y-2">
              <div className="text-[9px] font-semibold text-slate-500 uppercase tracking-wide">Tag Coverage</div>
              {dimensions.map(d => (
                <div key={d.label} className="flex items-center gap-2">
                  <span className="text-[10px] text-slate-600 w-24 flex-shrink-0">{d.label}</span>
                  <div className="flex-1 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                    <div className={`h-full ${d.color} rounded-full transition-all`} style={{ width: `${Math.min(100, Math.max(0, d.pct))}%` }} />
                  </div>
                  <span className={`text-[10px] font-semibold ${d.text} w-10 text-right`}>{Math.round(d.pct)}%</span>
                  <span className="text-[9px] text-slate-400 w-14 text-right">{d.count.toLocaleString()}/{resp!.total_ai_resources.toLocaleString()}</span>
                </div>
              ))}
            </div>

            {/* Scanned resource types footnote */}
            {resp!.resource_types_scanned.length > 0 && (
              <div className="mt-3 pt-2 border-t border-slate-100 text-[9px] text-slate-400">
                Scanned: {resp!.resource_types_scanned.join(', ')}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// Provider Summary - Shows agent distribution and governance status by provider
function ProviderSummary() {
  // Live sources: server-side provider governance rollups (Fleet Aggregator, has
  // `.live`) for AWS + the multi-cloud connector inventory for non-AWS counts.
  const [segResp, setSegResp] = useState<FleetSegmentsResponse | null>(null);
  const [mcAgents, setMcAgents] = useState<MultiCloudAllAgents | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [seg, mc] = await Promise.all([
        governFleetApi.segments('provider').catch(() => null),
        multicloudApi.allAgents().catch(() => null),
      ]);
      if (cancelled) return;
      setSegResp(seg);
      setMcAgents(mc);
    })();
    return () => { cancelled = true; };
  }, []);
  const fleetLive = segResp?.live === true;
  // `nonAwsLive` was deleted on 2026-11-12. It existed only to suppress the non-AWS
  // MockDataBadge, which was the wrong direction: a live non-AWS inventory supplies a
  // measured agent COUNT and still no governance breakdown, so going live removed the
  // disclosure while the fabricated half remained. The disclosure now keys on
  // `governanceUnreadAgents`, which is the quantity it actually describes.

  // Provider stats: server rollups when live, else the ALL_AGENTS demo fallback;
  // non-AWS live inventories overlay counts only (no governance breakdown to fabricate).
  //
  // THE GOVERNANCE TRIPLE IS NULLABLE, AND THE NULL IS THE WHOLE POINT. Until 2026-11-12
  // the live non-AWS overlay below wrote `{ count: inv.total, compliant: 0,
  // review_needed: 0, blocked: 0 }` -- a real measured COUNT beside three FABRICATED
  // zeros, because there genuinely is no governance breakdown for Azure/GCP/ServiceNow/
  // Salesforce/Copilot Studio. Those zeros were then summed with the AWS rollup and
  // divided by the whole-fleet total to render "N% governed" under a LiveDataBadge. With
  // 10 compliant AWS agents and 5 live Azure agents that published "67% governed", where
  // the entire 33% shortfall was placeholder rather than a finding -- and because the
  // metric is inverted (more unmeasured providers => lower "% governed"), the fabrication
  // read as a credible-looking problem rather than as an obvious bug.
  //
  // `null` means NOT MEASURED and must never collapse to 0. A null provider contributes
  // nothing to the three sums AND nothing to the percentage's DENOMINATOR, so the
  // published rate is over the population whose governance was actually read. The
  // denominator is rendered next to the rate for exactly that reason.
  type ProviderStat = {
    count: number;
    compliant: number | null;
    review_needed: number | null;
    blocked: number | null;
  };
  const providerStats = useMemo(() => {
    const empty = (): ProviderStat => ({ count: 0, compliant: 0, review_needed: 0, blocked: 0 });
    const stats: Record<AgentProvider, ProviderStat> = {
      aws: empty(), azure: empty(), gcp: empty(), servicenow: empty(),
      salesforce: empty(), copilot_studio: empty(), custom: empty(),
    };
    const PROVIDERS = new Set<string>(['aws', 'azure', 'gcp', 'servicenow', 'salesforce', 'copilot_studio', 'custom']);

    if (fleetLive && segResp) {
      for (const seg of segResp.segments) {
        if (PROVIDERS.has(seg.key)) {
          stats[seg.key as AgentProvider] = {
            count: seg.total, compliant: seg.compliant, review_needed: seg.review_needed, blocked: seg.blocked,
          };
        }
      }
    } else {
      ALL_AGENTS.forEach(agent => {
        const provider = agent.provider || 'custom';
        stats[provider].count++;
        const govStatus = agent.governanceStatus || 'unknown';
        // `?? 0` is sound HERE and only here: this is the demo-fallback branch, every
        // provider still holds the `empty()` triple of zeros, and a seeded agent always
        // carries an authored governanceStatus. The nullable arm is introduced by the
        // live non-AWS overlay below, which this branch never reaches.
        const s = stats[provider];
        if (govStatus === 'compliant') s.compliant = (s.compliant ?? 0) + 1;
        else if (govStatus === 'review_needed') s.review_needed = (s.review_needed ?? 0) + 1;
        else if (govStatus === 'blocked') s.blocked = (s.blocked ?? 0) + 1;
      });
    }

    if (mcAgents) {
      for (const p of ['azure', 'gcp', 'servicenow', 'salesforce', 'copilot_studio'] as const) {
        const inv = mcAgents[p];
        if (inv?.live && stats[p].count === 0) {
          // Count is measured; governance is not readable for this provider at all.
          stats[p] = { count: inv.total, compliant: null, review_needed: null, blocked: null };
        }
      }
    }

    return stats;
  }, [fleetLive, segResp, mcAgents]);

  // Get providers with agents, sorted by count
  const activeProviders = useMemo(() => {
    return (Object.entries(providerStats) as [AgentProvider, typeof providerStats[AgentProvider]][])
      .filter(([, stat]) => stat.count > 0)
      .sort((a, b) => b[1].count - a[1].count);
  }, [providerStats]);

  const totalAgents = activeProviders.reduce((sum, [, stat]) => sum + stat.count, 0);

  // A provider whose governance is null is excluded from BOTH the numerators and the
  // denominator. `sum + (stat.compliant ?? 0)` on its own would be the old bug wearing a
  // nullish operator -- it keeps the agent in `totalAgents` while contributing 0
  // compliant, which is precisely how an unread provider became a governance shortfall.
  const governanceMeasured = activeProviders.filter(([, stat]) => stat.compliant !== null);
  const governanceMeasuredAgents = governanceMeasured.reduce((sum, [, stat]) => sum + stat.count, 0);
  const totalCompliant = governanceMeasured.reduce((sum, [, stat]) => sum + (stat.compliant ?? 0), 0);
  const totalReviewNeeded = governanceMeasured.reduce((sum, [, stat]) => sum + (stat.review_needed ?? 0), 0);
  const totalBlocked = governanceMeasured.reduce((sum, [, stat]) => sum + (stat.blocked ?? 0), 0);
  const governanceUnreadAgents = totalAgents - governanceMeasuredAgents;
  const governedPct = governanceMeasuredAgents > 0
    ? Math.round((totalCompliant / governanceMeasuredAgents) * 100)
    : null;

  // Provider card colors based on provider
  const providerCardStyles: Record<AgentProvider, string> = {
    aws: 'from-orange-50 to-amber-50 border-orange-200/60',
    azure: 'from-blue-50 to-cyan-50 border-blue-200/60',
    gcp: 'from-indigo-50 to-violet-50 border-indigo-200/60',
    servicenow: 'from-lime-50 to-green-50 border-lime-200/60',
    salesforce: 'from-cyan-50 to-teal-50 border-cyan-200/60',
    copilot_studio: 'from-purple-50 to-pink-50 border-purple-200/60',
    custom: 'from-slate-50 to-gray-50 border-slate-200/60',
  };

  const providerTextColors: Record<AgentProvider, string> = {
    aws: 'text-orange-700',
    azure: 'text-blue-700',
    gcp: 'text-indigo-700',
    servicenow: 'text-lime-700',
    salesforce: 'text-cyan-700',
    copilot_studio: 'text-purple-700',
    custom: 'text-slate-700',
  };

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <Icon name="server-stack" className="w-5 h-5 text-indigo-600" />
          <span className="text-sm font-semibold text-slate-900">Provider Summary</span>
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 font-medium">
            {totalAgents} agents
          </span>
          {fleetLive ? <LiveDataBadge source="Fleet Aggregator" /> : <MockDataBadge integration="Agent registry" />}
          {/* This disclosure used to be `{!nonAwsLive && ...}`, i.e. it was REMOVED when
              the non-AWS inventories went live -- backwards, because going live gave us a
              real agent COUNT and still no governance breakdown, which is the half the
              cards and the rate are about. It now tracks the thing it describes: whether
              any counted agent's governance status went unread. */}
          {governanceUnreadAgents > 0 && <MockDataBadge integration="Non-AWS governance breakdown" />}
        </div>
        <Link to="/govern/agents" className="text-[10px] text-blue-600 hover:text-blue-700 font-medium">
          Agent Registry →
        </Link>
      </div>

      <div className="p-4">
        {/* Provider Cards Grid */}
        <div className="grid grid-cols-3 gap-2 mb-3">
          {activeProviders.slice(0, 6).map(([provider, stat]) => {
            const config = AGENT_PROVIDER_CONFIG[provider];
            return (
              <Link
                key={provider}
                to={`/govern/agents?provider=${provider}`}
                className={`p-2 rounded-lg bg-gradient-to-br ${providerCardStyles[provider]} border text-center hover:shadow-md transition-shadow`}
              >
                <div className="text-xl font-bold text-slate-900">{stat.count}</div>
                <div className={`text-[9px] ${providerTextColors[provider]} font-semibold`}>{config.label}</div>
                {/* Mini governance indicator. A null triple renders as a stated absence,
                    NOT as three missing dots -- `null > 0` is false, so the old
                    comparisons would have hidden an unmeasured provider behind the same
                    empty row a fully-compliant one produces. */}
                <div className="flex items-center justify-center gap-1 mt-1">
                  {stat.compliant === null ? (
                    <span className="text-[8px] text-slate-400" title="This provider exposes an agent count but no governance status, so nothing here is counted as compliant or as a violation.">
                      governance not read
                    </span>
                  ) : (
                    <>
                      {stat.compliant > 0 && (
                        <span className="flex items-center gap-0.5 text-[8px] text-emerald-600">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          {stat.compliant}
                        </span>
                      )}
                      {(stat.review_needed ?? 0) > 0 && (
                        <span className="flex items-center gap-0.5 text-[8px] text-amber-600">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                          {stat.review_needed}
                        </span>
                      )}
                      {(stat.blocked ?? 0) > 0 && (
                        <span className="flex items-center gap-0.5 text-[8px] text-rose-600">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                          {stat.blocked}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </Link>
            );
          })}
        </div>

        {/* Governance Status Summary */}
        <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-200/60">
          <div className="flex items-center justify-between p-2 rounded-lg bg-emerald-50 border border-emerald-200/60">
            <div className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500" />
              <span className="text-[10px] text-slate-600">Compliant</span>
            </div>
            <span className="text-sm font-bold text-emerald-600">{totalCompliant}</span>
          </div>
          <div className="flex items-center justify-between p-2 rounded-lg bg-amber-50 border border-amber-200/60">
            <div className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-amber-500" />
              <span className="text-[10px] text-slate-600">Review</span>
            </div>
            <span className="text-sm font-bold text-amber-600">{totalReviewNeeded}</span>
          </div>
          <div className="flex items-center justify-between p-2 rounded-lg bg-rose-50 border border-rose-200/60">
            <div className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-rose-500" />
              <span className="text-[10px] text-slate-600">Blocked</span>
            </div>
            <span className="text-sm font-bold text-rose-600">{totalBlocked}</span>
          </div>
        </div>

        {/* Compliance percentage — over the governance-measured population, with the
            denominator stated. Never over totalAgents; see providerStats. */}
        <div className="mt-3 flex items-center gap-2">
          <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-emerald-500 rounded-full transition-all"
              style={{ width: `${governedPct ?? 0}%` }}
            />
          </div>
          {governedPct === null ? (
            <span className="text-[10px] font-semibold text-slate-500">Governance not measured</span>
          ) : (
            <span
              className="text-[10px] font-semibold text-emerald-600"
              title={`${totalCompliant} of ${governanceMeasuredAgents} agents whose governance status was read.${
                governanceUnreadAgents > 0
                  ? ` ${governanceUnreadAgents} agent${governanceUnreadAgents === 1 ? '' : 's'} on providers with no readable governance breakdown are excluded from both sides of this rate.`
                  : ''
              }`}
            >
              {governedPct}% governed of {governanceMeasuredAgents}
            </span>
          )}
        </div>
        {governanceUnreadAgents > 0 && (
          <div className="mt-1 text-[10px] text-slate-500">
            {governanceUnreadAgents} of {totalAgents} agents are counted but their governance
            status is not readable, so they are excluded from the rate above rather than
            counted as ungoverned.
          </div>
        )}
      </div>
    </div>
  );
}

// Agentic Data & Tools View - Shows what data and tools agents access based on use cases
function AgentDataToolsView({
  useCases,
  guardrailCount,
  guardrailCountWhy,
}: {
  useCases: Array<{ use_case_id: string; name: string; business_domain: string; ai_type: string; integration_depth: string; status: string }>;
  /**
   * Active guardrails, or NULL when that count was not measured.
   *
   * `GET /guardrails` answers `[]` both for an account with no guardrail templates and for
   * a template table that could not be read, so the caller withholds the number in the
   * second case. This KPI used to take a plain `number` and render an emerald
   * "0 guardrails" beside two measured counts — the `?? 0` floor its caller keeps for its
   * boolean predicates, published as a measurement.
   */
  guardrailCount: number | null;
  /** Why `guardrailCount` is null, in the words of whoever knows. Shown on hover. */
  guardrailCountWhy?: string | null;
}) {
  const [activeTab, setActiveTab] = useState<'data' | 'tools'>('data');

  // Derive data sources and tools from use cases
  const { dataSources, tools } = useMemo(() => deriveDataContext(useCases), [useCases]);

  // Aggregate stats
  const dataSourceCount = dataSources.length;
  const toolCount = tools.length;
  const piiSources = dataSources.filter(d => d.sensitivity.includes('PII') || d.sensitivity.includes('PHI') || d.sensitivity.includes('PCI')).length;

  const hasData = useCases.length > 0;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header - Compact */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <div className="text-sm font-semibold text-slate-900">Agentic Data & Tools</div>
          {hasData && (
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-medium" title="Data sources & tools are inferred from live use cases, not scanned from AWS">Inferred</span>
          )}
          {/* Inline KPIs */}
          {hasData && (
            <div className="flex items-center gap-3 ml-2 text-[10px]">
              <span><strong className="text-slate-700">{dataSourceCount}</strong> sources</span>
              {piiSources > 0 && <span><strong className="text-amber-600">{piiSources}</strong> sensitive</span>}
              <span><strong className="text-slate-700">{toolCount}</strong> tools</span>
              {/* A measured 0 still prints as an emerald 0 — an account with no active
                  guardrails is a real finding and hiding it would hide one. A NULL prints
                  the dash and says why: not counted is not none. */}
              {guardrailCount === null ? (
                <span className="inline-flex items-center gap-1">
                  <strong className="text-slate-400">{NOT_MEASURED}</strong>
                  <span className="text-slate-500">guardrails</span>
                  <NotMeasuredChip title={guardrailCountWhy
                    ?? 'The guardrail read did not answer, so this is unknown rather than zero.'} />
                </span>
              ) : (
                <span><strong className="text-emerald-600">{guardrailCount}</strong> guardrails</span>
              )}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div role="tablist" aria-label="Fleet data view tabs" className="flex items-center gap-0.5 bg-slate-100 rounded p-0.5">
            <button
              role="tab"
              aria-selected={activeTab === 'data'}
              onClick={() => setActiveTab('data')}
              className={`px-2 py-0.5 text-[9px] font-medium rounded transition-all ${
                activeTab === 'data' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'
              }`}
            >
              Data
            </button>
            <button
              role="tab"
              aria-selected={activeTab === 'tools'}
              onClick={() => setActiveTab('tools')}
              className={`px-2 py-0.5 text-[9px] font-medium rounded transition-all ${
                activeTab === 'tools' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'
              }`}
            >
              Tools
            </button>
          </div>
          <Link to="/govern/data" className="text-[10px] text-blue-600 hover:text-blue-700 font-medium">
            Data Governance →
          </Link>
        </div>
      </div>

      {/* Content - Compact */}
      <div className="p-3">
        {!hasData ? (
          <EmptyState
            icon="circle-stack"
            title="No use cases defined"
            description="Create use cases to see data sources and tools."
            actionLabel="Add Use Cases"
            actionLink="/use-cases"
          />
        ) : activeTab === 'data' ? (
          <div className="grid grid-cols-2 gap-1.5">
            {dataSources.slice(0, 6).map(source => (
              <div key={source.id} className="flex items-center gap-2 p-2 bg-slate-50 rounded border border-slate-100">
                <Icon
                  name={source.type === 's3' ? 'archive-box' : source.type === 'bedrock-kb' ? 'book-open' : source.type === 'database' ? 'circle-stack' : 'plug'}
                  className="w-4 h-4 text-slate-500"
                />
                <div className="flex-1 min-w-0">
                  <span className="text-[10px] font-medium text-slate-800 truncate block">{source.name}</span>
                </div>
                <span className={`text-[8px] px-1 py-0.5 rounded font-medium ${
                  source.sensitivity.includes('PII') || source.sensitivity.includes('PCI') || source.sensitivity.includes('PHI')
                    ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-500'
                }`}>{source.sensitivity}</span>
              </div>
            ))}
            {dataSources.length > 6 && (
              <div className="text-[10px] text-slate-400 p-2">+{dataSources.length - 6} more</div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5">
            {tools.slice(0, 6).map(tool => (
              <div key={tool.id} className="flex items-center gap-2 p-2 bg-slate-50 rounded border border-slate-100">
                <span className="text-slate-500">
                  <Icon name={tool.type === 'lambda' ? 'bolt' : tool.type === 'mcp-server' ? 'server-stack' : 'sparkles'} className="w-4 h-4" />
                </span>
                <div className="flex-1 min-w-0">
                  <span className="text-[10px] font-medium text-slate-800 truncate block">{tool.name}</span>
                </div>
                <span className={`text-[8px] px-1 py-0.5 rounded font-medium ${
                  tool.type === 'mcp-server' ? 'bg-violet-100 text-violet-700' :
                  tool.type === 'lambda' ? 'bg-orange-100 text-orange-700' :
                  'bg-emerald-100 text-emerald-700'
                }`}>{tool.type}</span>
              </div>
            ))}
            {tools.length > 6 && (
              <div className="text-[10px] text-slate-400 p-2">+{tools.length - 6} more</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// The per-agent scoring, the caps and — the point of the move — every DENOMINATOR, now
// live in `fleetRiskHeatmap.ts` as pure exported functions. Two defects were invisible
// while this was a module-private function inside a 3k-line component:
//
//   * `agents.slice(0,12)` and `.slice(0,10)` were the populations the KPI strip's
//     "{n} cases", "{n} GO" and "{n} avg" were computed over, on a 38-agent fleet, beside
//     a badge claiming the live AWS inventory;
//   * `agent.platform === 'agentcore'` could never match the emitted 'agentcore-runtime',
//     so all 31 runtimes took the unknown-platform baseline.
//
// Neither is a type error, so only a value assertion over an exported function can stop
// them coming back. See that module's header for the full autopsy.

/** Per-tone classes for the runtime-observability KPI tiles, measured state only. */
const RUNTIME_KPI_TONES = {
  indigo: { box: 'bg-indigo-50 border-indigo-200/60', value: 'text-indigo-700', label: 'text-indigo-600' },
  emerald: { box: 'bg-emerald-50 border-emerald-200/60', value: 'text-emerald-700', label: 'text-emerald-600' },
  amber: { box: 'bg-amber-50 border-amber-200/60', value: 'text-amber-700', label: 'text-amber-600' },
  rose: { box: 'bg-rose-50 border-rose-200/60', value: 'text-rose-700', label: 'text-rose-600' },
  // Added 2026-11-12 for the CPU tile, which until then was hand-rolled markup outside
  // this component and therefore had no unmeasured arm. It kept its original violet.
  violet: { box: 'bg-violet-50 border-violet-200/60', value: 'text-violet-700', label: 'text-violet-600' },
} as const;

/**
 * One runtime-observability KPI tile.
 *
 * `value === null` means the CloudWatch series was queried and came back with no datapoints —
 * "not measured", which is a different fact from "measured at zero". In that state the tile
 * drops its own colour and paints slate: an unmeasured error count in a reassuring emerald
 * (or an alarming rose) is a verdict on data nobody collected, and the emerald version is the
 * most convincing wrong number this widget could show.
 */
function RuntimeKpiTile({ label, value, tone, note, unmeasuredHint }: {
  label: string;
  /** Pre-formatted string, or null for "queried, nothing measured". Never pass '0' for null. */
  value: string | null;
  tone: keyof typeof RUNTIME_KPI_TONES;
  /** Coverage denominator for a partial sum, e.g. "12 of 29 measured". */
  note?: string;
  /** Why there is no number, shown on the slate chip. */
  unmeasuredHint: string;
}) {
  const t = RUNTIME_KPI_TONES[tone];
  const measured = value !== null;
  return (
    <div className={`p-2.5 rounded-lg border ${measured ? t.box : 'bg-slate-50 border-slate-200/60'}`}>
      <div className={`text-lg font-bold ${measured ? t.value : 'text-slate-400'}`}>
        {measured ? value : NOT_MEASURED}
      </div>
      <div className={`text-[9px] font-medium ${measured ? t.label : 'text-slate-500'}`}>{label}</div>
      {measured && note && <div className="text-[8px] text-slate-500 mt-0.5">{note}</div>}
      {!measured && <div className="mt-1"><NotMeasuredChip title={unmeasuredHint} /></div>}
    </div>
  );
}

/**
 * "n of m measured" — the denominator a reader needs before trusting a partial sum.
 *
 * Undefined when every row contributed (the total is complete, nothing to qualify) and when
 * none did (the tile already renders an em dash instead of a total).
 */
function measuredCoverageNote(measuredRows: number, totalRows: number): string | undefined {
  if (measuredRows === 0 || measuredRows >= totalRows) return undefined;
  return `${measuredRows} of ${totalRows} measured`;
}

// ─────────────────── Fleet data strip: one provenance per counter ───────────────────

/**
 * One counter in the fleet data strip.
 *
 * `value: null` means NOT MEASURED — pending, skipped or rejected. It is never a
 * stand-in for zero, and the strip prints an em dash plus a slate chip for it.
 */
interface StripCounter {
  noun: string;
  /** Measured value, or `null` when this counter's own source did not answer. */
  value: number | null;
  /** Three-state verdict for THIS counter's own source. Never a sibling's. */
  state: SourceRenderState;
  /** Endpoint, and the verbatim failure text when there is one. Shown on hover. */
  hint: string;
}

/** Build a counter from an aggregator source outcome and its rows. One source, one counter. */
function counterFromSource(
  noun: string,
  outcome: GovernanceSourceOutcome,
  rows: { length: number } | null | undefined,
): StripCounter {
  const state = sourceRenderState(outcome);
  return {
    noun,
    value: measuredCount(outcome, rows),
    state,
    hint:
      state === 'measured'
        ? `Measured by ${outcome.endpoint}.`
        : state === 'pending'
          ? `${outcome.endpoint} is still reading. Not yet read is not zero.`
          : `${outcome.endpoint} did not answer${outcome.error ? `: ${outcome.error}` : ''}. Nobody looked, so there is no count to report.`,
  };
}

/**
 * The fleet data strip — replaces a hand-rolled "Live AVA Data" chip.
 *
 * ## What was wrong with the chip
 *
 * It was a single emerald pill, pulsing dot and all, that printed five counters
 * side by side under one unconditional "Live AVA Data" claim. Four of the five come
 * from independent calls inside the aggregator's `Promise.allSettled` fan-out, where a
 * rejection leaves the state at its initial `[]`. So on a PARTIAL outage the strip
 * rendered "Live AVA Data: 7 active guardrails, 0 policies, 0 deployments, 0 use
 * cases" — three fabricated zeros wearing the liveness of the one source that did
 * answer. That is the exact "borrow one payload's flag for a different payload" trap.
 *
 * Its visibility gate made the total-outage case worse, not better: the strip only
 * rendered when at least one counter was non-zero, so an estate where every read failed
 * showed no strip and therefore no notice.
 *
 * ## What this does instead
 *
 * Every counter carries its own source's verdict. An unmeasured counter prints an em
 * dash on slate with the verbatim axios error on hover; a measured zero prints `0`. The
 * strip is emerald ONLY when every counter is measured, carries the measured/total
 * census otherwise, and names the sources that went unread.
 */
function FleetDataStrip({ counters, extra }: { counters: StripCounter[]; extra?: React.ReactNode }) {
  const measured = counters.filter(c => c.state === 'measured').length;
  const pendingCount = counters.filter(c => c.state === 'pending').length;
  const unread = counters.filter(c => c.state === 'unmeasured');
  const allMeasuredHere = measured === counters.length && counters.length > 0;
  const allPending = pendingCount === counters.length && counters.length > 0;

  const tone = allMeasuredHere
    ? 'bg-emerald-50 border-emerald-200'
    : unread.length > 0
      ? 'bg-amber-50 border-amber-200'
      : 'bg-slate-50 border-slate-200';

  return (
    <div className={`rounded-lg border px-3 py-2 w-fit max-w-full ${tone}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px]">
        {allMeasuredHere ? (
          <LiveDataBadge source="AVA control plane" detail="Every counter in this strip was measured by its own read" />
        ) : allPending ? (
          <PendingDataBadge api="Governance aggregator" />
        ) : (
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-white/70 text-slate-600 border border-slate-300 font-medium">
            {measured} of {counters.length} counters measured
          </span>
        )}
        {counters.map(c => (
          <span key={c.noun} className="inline-flex items-center gap-1" title={c.hint}>
            {c.value === null ? (
              <>
                <strong className="text-slate-400">{NOT_MEASURED}</strong>
                <span className="text-slate-500">{c.noun}</span>
              </>
            ) : (
              <>
                <strong className="text-slate-800">{c.value.toLocaleString()}</strong>
                <span className="text-slate-600">{c.noun}</span>
              </>
            )}
          </span>
        ))}
        {extra}
      </div>
      {unread.length > 0 && (
        <div className="mt-1 flex items-start gap-1.5">
          <NotMeasuredChip
            title={unread.map(c => `${c.noun}: ${c.hint}`).join('\n')}
          />
          <span className="text-[10px] text-amber-800 leading-snug">
            {unread.length === 1 ? 'One source' : `${unread.length} sources`} did not answer
            {' '}({unread.map(c => c.noun).join(', ')}), so {unread.length === 1 ? 'that counter reads' : 'those counters read'}{' '}
            {NOT_MEASURED} rather than 0.
          </span>
        </div>
      )}
    </div>
  );
}

// ─────────────────── Control checklist: fixtures are not controls ───────────────────

/**
 * Checklist rows whose evidence has NO ENDPOINT BEHIND IT.
 *
 * `guardrailValidationApi.getSummary()` in `api/client.ts` is
 * `Promise.resolve(MOCK_VALIDATION_SUMMARY)` — a module-level literal that never leaves
 * the browser. Verified by reading the function, by the `clientSeeded: true` /
 * `endpoint: 'none — client-side literal'` descriptor in `governanceSourceLiveness.ts`,
 * and by the absence of any `/guardrails/validation/*` route on the live backend.
 *
 * Because the literal is returned unconditionally it fires on EVERY load, not only on
 * failure. Its `passRate24h: 97.7` cleared the `>= 95` threshold and its
 * `totalSuites: 4` cleared the `> 0` threshold, so both rows arrived `implemented: true`
 * with emerald detail text reading "4 test suite(s), 97.7% pass rate" and "97.7% pass
 * rate, 1 failed in 24h" — two green ticks and a percentage measuring nothing, counted
 * into the Governance Controls ratio and from there into the Security posture pillar.
 *
 * A number with no endpoint behind it cannot be shown as a measurement at any fidelity,
 * so the figures are removed from the rendered row (the literal survives only in the
 * chip's hover text, as the audit trail for why the row is empty) and the rows are
 * EXCLUDED from the implemented/total ratio rather than counted as either pass or fail.
 */
const FIXTURE_CONTROL_IDS = new Set(['validation-testing', 'validation-passing']);

const FIXTURE_CONTROL_NOTE =
  'No validation endpoint exists. guardrailValidationApi.getSummary() returns a hardcoded ' +
  'client-side fixture (4 suites, 97.7% pass rate, 1 failed) that is returned on every load ' +
  'regardless of the account, so it is not evidence of anything. This row is excluded from the ' +
  'control ratio rather than scored.';

// Unified activity-feed row consumed by the Activity Feed card — bridges the mock
// ActivityFeedItem, CloudTrail events, and governance audit events into one shape.
interface FeedRow { id: string; ts: string; type: string; severity: 'low' | 'medium' | 'high' | 'critical'; title: string; }

export default function FleetOverview() {
  const [openRisk, setOpenRisk] = useState<{ useCaseId: string; useCaseName: string; category: string; score: number } | null>(null);
  const [activityFilter, setActivityFilter] = useState<'all' | 'critical' | 'high'>('all');
  // View toggle: the standard operations overview vs the large-fleet (10k+) scale view.
  const [fleetView, setFleetView] = useState<'overview' | 'scale'>('overview');
  // Default to LIVE fleet data (server rollups / agent registry). FleetScaleView
  // gates its badge on the real `.live`/source signal and falls back to synthetic
  // only when the user unchecks this box.
  const [useRealFleetData, setUseRealFleetData] = useState(true);

  // Live agent data from governAgentCoreApi
  const [liveAgents, setLiveAgents] = useState<AwsDiscoveredAgent[]>([]);
  // The FULL discovery payload, kept because its `bedrock_agents` / `agentcore_runtimes`
  // split is the only measured source of those two counters on this page. The aggregator
  // makes the same call inside a Promise.allSettled fan-out and coerces a rejection to
  // `?? 0`, which is how "0 Bedrock Agents / 0 AgentCore" rendered beside this response's
  // own 7 and 31 in the same page load.
  const [agentDiscovery, setAgentDiscovery] = useState<AwsDiscoveredAgentsResponse | null>(null);
  const [liveAgentsLoading, setLiveAgentsLoading] = useState(true);
  const [liveAgentsError, setLiveAgentsError] = useState<string | null>(null);
  // Region coverage of the agent-discovery fan-out: an unanswered governed region is
  // dropped rather than failing the request, so the "(N from AWS)" count can be a floor.
  const [liveAgentRegions, setLiveAgentRegions] = useState<AwsRegionProvenance | null>(null);

  // Observability metrics state
  const [runtimeMetrics, setRuntimeMetrics] = useState<AwsAgentRuntimeMetricsResponse | null>(null);
  const [resourceUsage, setResourceUsage] = useState<AwsResourceUsageResponse | null>(null);

  // Activity Feed live sources: CloudTrail AI activity (has `.live`) + governance audit log.
  const [trailResp, setTrailResp] = useState<AwsTrailResponse | null>(null);
  const [auditEvents, setAuditEvents] = useState<GovernAuditEvent[]>([]);

  // Governance-tag scan of the AI estate (Resource Groups Tagging API). Fetched here
  // rather than inside <GovernanceTagCoverage/> because the Registry and Access
  // posture pillars are scored from these same real ratios — one call, one source.
  const [tagCoverage, setTagCoverage] = useState<AwsGovernanceResourceTagsResponse | null>(null);
  const [tagCoverageLoading, setTagCoverageLoading] = useState(true);

  // THE authoritative governance posture score (GET /govern/posture-score/score).
  //
  // This page did not call it. The Fleet Posture hero's score/grade was fed
  // `controlStats.percentage` — the 11-item AVA platform control checklist — which on a
  // degraded aggregator load read 0/11 and published "0 / grade F" for an estate whose
  // measured posture is 70.9 / C. Same endpoint TrustStack3Layer, GovernPostureScore and
  // operations/ControlTrends already read, so the four now agree by construction.
  const [posture, setPosture] = useState<PostureScoreResponse | null>(null);
  const [postureLoading, setPostureLoading] = useState(true);

  // Fetch live agent data and observability metrics on mount
  useEffect(() => {
    let cancelled = false;
    async function fetchLiveData() {
      try {
        setLiveAgentsLoading(true);
        setLiveAgentsError(null);
        const [agentsResp, metricsResp, resourceResp] = await Promise.all([
          governAgentCoreApi.agents(),
          governAgentCoreApi.agentMetrics(7).catch(() => null),
          governAgentCoreApi.resourceUsage(7).catch(() => null),
        ]);
        if (!cancelled) {
          setLiveAgents(agentsResp.agents || []);
          setAgentDiscovery(agentsResp);
          setLiveAgentRegions(agentsResp.regions ?? null);
          setRuntimeMetrics(metricsResp);
          setResourceUsage(resourceResp);
        }
      } catch (err) {
        if (!cancelled) {
          setLiveAgentsError(err instanceof Error ? err.message : 'Failed to fetch agents');
          setLiveAgents([]);
          setAgentDiscovery(null);
          setLiveAgentRegions(null);
        }
      } finally {
        if (!cancelled) {
          setLiveAgentsLoading(false);
        }
      }
    }
    fetchLiveData();
    return () => { cancelled = true; };
  }, []);

  // Fetch CloudTrail AI activity + governance audit events for the Activity Feed.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [trail, audit] = await Promise.all([
        governTrailApi.aiActivity(24).catch(() => null),
        governAuditApi.list(undefined, 50).catch(() => [] as GovernAuditEvent[]),
      ]);
      if (cancelled) return;
      setTrailResp(trail);
      setAuditEvents(audit);
    })();
    return () => { cancelled = true; };
  }, []);

  // Fetch the governance-tag coverage scan (shared by the posture pillars + tag card).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const data = await governResourceTagsApi.coverage().catch(() => null);
      if (cancelled) return;
      setTagCoverage(data);
      setTagCoverageLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  // Fetch the governance posture score for the Fleet Posture headline. A failure leaves
  // `posture` null, which renders an em dash — never a 0 and never a grade letter.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const data = await governPostureScoreApi.score().catch(() => null);
      if (cancelled) return;
      setPosture(data);
      setPostureLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  // Compute risk heatmap from live agent data
  const liveAgentRiskData = useMemo(() => {
    if (liveAgentsLoading || liveAgentsError || liveAgents.length === 0) {
      return null;
    }
    return computeRiskHeatmapFromAgents(liveAgents);
  }, [liveAgents, liveAgentsLoading, liveAgentsError]);

  // Runtime-observability totals. Every per-runtime series on the wire is nullable and the two
  // states are not interchangeable: `null` means CloudWatch was queried and answered with no
  // datapoints, `0` means it answered zero. `runtimeTotals` sums only the measured rows and
  // reports how many contributed, so a fleet nobody measured stays null rather than collapsing
  // into a confident "0 invocations, 0 errors" — `0 + null === 0` in JS is exactly how a plain
  // reduce turns silence into good news.
  const runtimeTotalsView = useMemo(
    () => (runtimeMetrics ? runtimeTotals(runtimeMetrics.by_agent) : null),
    [runtimeMetrics],
  );

  // The activity ranking sorts on invocations, so a row without a MEASURED positive count has no
  // rank to occupy. A null count is not evidence the runtime was idle; it is evidence nothing was
  // measured about it — and `null - null` in the comparator would scramble the order silently.
  const topAgentsByInvocations = useMemo(
    () =>
      (runtimeMetrics?.by_agent ?? [])
        .filter((a): a is AwsAgentRuntimeMetric & { invocations: number } => isMeasured(a.invocations) && a.invocations > 0)
        .sort((a, b) => b.invocations - a.invocations)
        .slice(0, 5),
    [runtimeMetrics],
  );

  const {
    loading: aggLoading,
    policies,
    // policyMetricsTotal available for future features
    deployments,
    useCases,
    frontierAgents,
    useCaseRiskHeatmap,
    useCaseRiskCategories,
    topRiskyUseCases,
    activityFeed,
    trendData30d,
    controlChecklist,
    // ADDITIVE per-source outcomes for all nineteen aggregator reads. Every counter below
    // that comes from this hook is gated on its OWN entry here, because the hook's state
    // keeps its initial `[]` for any call that rejects and `length === 0` cannot tell a
    // dead endpoint from an empty estate.
    sourceLiveness,
    // `summary` and `controlStats` are deliberately NOT read here any more.
    //   - summary.bedrockAgents / .agentcoreRuntimes are `awsAgents?.x ?? 0` inside the
    //     aggregator's Promise.allSettled fan-out, so a timed-out discovery call reads as
    //     a confident 0. This page makes the same call itself (`agentDiscovery`) and
    //     renders "—" when it has not landed.
    //   - controlStats is recomputed below as `reconciledControlStats`, which folds in
    //     this page's own guardrail read so the checklist cannot contradict the
    //     "N guardrails" line beside it.
  } = useGovernanceAggregator();

  // Live activity: prefer the governance audit log (richest context), else CloudTrail
  // AI-service activity; fall back to the demo feed when neither is live.
  const liveActivity = useMemo<FeedRow[]>(() => {
    if (auditEvents.length > 0) {
      return auditEvents.map((e): FeedRow => ({ id: e.id, ts: e.ts, type: e.category, severity: e.severity, title: e.summary }));
    }
    if (trailResp?.live && trailResp.events.length > 0) {
      return trailResp.events.map((ev): FeedRow => ({
        id: ev.event_id,
        ts: ev.event_time ?? '',
        type: ev.event_source.replace('.amazonaws.com', ''),
        severity: ev.error_code ? 'high' : 'low',
        title: ev.username ? `${ev.event_name} by ${ev.username}` : ev.event_name,
      }));
    }
    return [];
  }, [auditEvents, trailResp]);
  const activityLive = auditEvents.length > 0 || trailResp?.live === true;
  const displayFeed: FeedRow[] = activityLive ? liveActivity : activityFeed;

  // Use shared guardrail metrics hook for consistent data across all Govern pages
  const {
    error: guardrailError,
    guardrails,
    templates: guardrailTemplates,
    metrics: guardrailMetricsTotal,
    activeCount: guardrailsActive,
    draftCount: guardrailsDraft,
    failedCount: guardrailsFailed,
    // The counts' OWN verdict, and the provenance of the store they may have come from.
    // `guardrailsApi.list()` answers `[]` both for an account with no guardrail templates
    // and for a template table that could not be read; these two fields are how the hook
    // tells the page which of those it is looking at, so this page can stop publishing the
    // second one as a measured zero.
    countsState: guardrailCountsState,
    templateStore: guardrailTemplateStore,
    windowDays: guardrailWindowDays,
    regions: guardrailRegions,
  } = useGuardrailMetrics();

  // Only block on aggregator loading - guardrail errors are handled gracefully
  const loading = aggLoading;

  // Fallback values if guardrail data fails.
  //
  // THESE ARE FLOORS FOR THE BOOLEAN PREDICATES BELOW, NOT RENDERABLE NUMBERS. The hook
  // now returns `null` for a count it did not measure, including the case where the
  // control-plane template table could not be read at all, and every site that RENDERS
  // one of these is gated on `guardrailReadState === 'measured'`. A 0 reaching this line
  // means "no population to compare against", never "zero guardrails" - do not render one
  // outside that gate.
  const effectiveGuardrailsActive = guardrailError ? 0 : (guardrailsActive ?? 0);
  const effectiveGuardrailsDraft = guardrailError ? 0 : (guardrailsDraft ?? 0);
  const effectiveGuardrailsFailed = guardrailError ? 0 : (guardrailsFailed ?? 0);
  // `blockedCount: null` on error, not 0. A failed guardrail read is not "zero
  // refusals" - and refusals are unmeasured even on success, because AWS publishes no
  // InvocationsBlocked series. `totalInvocations` is null on the same terms now: it is
  // summed over the TEMPLATE join, so an unreadable template table leaves it with no
  // left-hand side rather than with zero traffic.
  const effectiveGuardrailMetrics = guardrailError
    ? { totalInvocations: null as number | null, blockedCount: null as number | null }
    : guardrailMetricsTotal;

  // AVA-managed guardrail TEMPLATES (the control-plane table). Distinct from
  // `effectiveGuardrailsActive`, which is the live Bedrock guardrail count. Only the
  // template list may be labelled "AVA-managed"; every other "guardrails" surface on
  // this page uses the live count so the page can never report 0 and 7 at once.
  const avaActiveTemplates = guardrails.filter(g => g.status === 'active');

  // ── Per-counter provenance for the fleet data strip and the empty states ──────
  //
  // The guardrail counts come from `useGuardrailMetrics`, NOT from the aggregator, so
  // they get that hook's own verdict. Borrowing `sourceLiveness.sources.guardrails`
  // here would be labelling one payload with another payload's liveness — the two are
  // separate fetches with separate caches that are known to disagree.
  //
  // The pending arm is `loading && nothing landed`, never bare `loading`: an explicit
  // refresh must not retract a verdict that has already been established. That rule now
  // lives in the hook (`templateStoreRead` reports `pending` only while the provenance
  // read has not landed), which is why this file no longer reads `loading` itself.
  //
  // The `measured` arm is now the HOOK's verdict rather than this file's `else`. The old
  // final arm was an unconditional 'measured', so a template table that could not be read
  // took it - the read "succeeded", returned `[]`, and this page rendered 0 guardrails,
  // 0 template calls and a violet tile over a store nothing could reach. `countsState` is
  // `unmeasured` in exactly that case and `measured` for a store that answered with
  // nothing, which is a real finding and still renders as 0.
  const guardrailReadState: SourceRenderState =
    guardrailError ? 'unmeasured' : guardrailCountsState;

  /**
   * Why there is no guardrail count, in the words of whoever knows. The hook carries the
   * backend's own sentence (it names the table and the region it searched); this page adds
   * nothing to it and guesses no cause of its own.
   */
  const guardrailUnmeasuredReason = guardrailError
    ? `The guardrail read failed: ${guardrailError}. Nobody looked, so there is no count to report.`
    : guardrailTemplateStore.note
      ?? 'The guardrail read has not answered, so there is no count to report.';

  // This page's own AgentCore discovery call, with its own error state.
  const awsAgentReadState: SourceRenderState =
    liveAgentsError
      ? 'unmeasured'
      : liveAgentsLoading && liveAgents.length === 0
        ? 'pending'
        : 'measured';

  const fleetStripCounters = useMemo<StripCounter[]>(() => [
    {
      noun: 'active guardrails',
      value: guardrailReadState === 'measured' ? effectiveGuardrailsActive : null,
      state: guardrailReadState,
      hint:
        guardrailReadState === 'measured'
          ? 'Live deployed Bedrock guardrail count (bedrock:ListGuardrails), falling back to the AVA template table when Bedrock is unreachable.'
          : guardrailReadState === 'pending'
            ? 'The guardrail read is still in flight. Not yet read is not zero.'
            : guardrailUnmeasuredReason,
    },
    counterFromSource('policies', sourceLiveness.sources.policies, policies),
    counterFromSource('deployments', sourceLiveness.sources.deployments, deployments),
    counterFromSource('use cases', sourceLiveness.sources.useCases, useCases),
    counterFromSource('frontier agents', sourceLiveness.sources.frontierAgents, frontierAgents),
    {
      // Deliberately NOT summed with `frontier agents` any more. The two come from
      // different calls, and `frontierAgents.length + liveAgents.length` silently
      // published a floor as a total whenever one of them had not answered.
      noun: 'AWS agents',
      value: awsAgentReadState === 'measured' ? liveAgents.length : null,
      state: awsAgentReadState,
      hint:
        awsAgentReadState === 'measured'
          ? 'GET /api/v1/govern/agentcore/agents — Bedrock Agents plus AgentCore runtimes discovered in the governed regions.'
          : awsAgentReadState === 'pending'
            ? 'AgentCore discovery is still in flight. Not yet read is not zero.'
            : `AgentCore discovery failed${liveAgentsError ? `: ${liveAgentsError}` : ''}. Nobody looked, so there is no count to report.`,
    },
  ], [
    guardrailReadState, effectiveGuardrailsActive, guardrailUnmeasuredReason,
    sourceLiveness, policies, deployments, useCases, frontierAgents,
    awsAgentReadState, liveAgents, liveAgentsError,
  ]);

  // ── Security Controls card: four states, not two ──────────────────────────────
  //
  // The card used to branch on `active === 0 && templates === 0 && policies === 0`,
  // which is satisfied just as well by two dead reads as by an unprotected fleet, and
  // then rendered "Protect your AI fleet · Add" either way.
  const policiesSource = sourceLiveness.sources.policies;
  const policiesState = sourceRenderState(policiesSource);
  const securityControlsEmptyState: 'populated' | 'unread' | 'pending' | 'measured-empty' =
    effectiveGuardrailsActive > 0 || avaActiveTemplates.length > 0 || policies.length > 0
      ? 'populated'
      : guardrailReadState === 'unmeasured' || policiesState === 'unmeasured'
        ? 'unread'
        : guardrailReadState === 'pending' || policiesState === 'pending'
          ? 'pending'
          : 'measured-empty';

  const deploymentsSource = sourceLiveness.sources.deployments;
  const deploymentsState = sourceRenderState(deploymentsSource);

  // ONE sentence per unread feed, and for guardrails it is `guardrailUnmeasuredReason` —
  // the same string the tiles use, which carries the BACKEND's own note verbatim. This arm
  // used to hardcode "The guardrail read failed", and the read does NOT fail in the live
  // case: it returns 200 with `[]` and the store-status sibling says the table is not
  // there. A surface may publish what it measured and must not assert a cause it cannot.
  const securityControlsUnreadNote = [
    guardrailReadState === 'unmeasured' ? guardrailUnmeasuredReason : null,
    policiesState === 'unmeasured'
      ? `${policiesSource.endpoint} did not answer${policiesSource.error ? ` (${policiesSource.error})` : ''}.`
      : null,
  ].filter(Boolean).join(' ');

  // ── Governance control checklist: reconciled with THIS page's guardrail read ──
  //
  // The page reported two different guardrail facts at once: "Security Controls ·
  // 7 guardrails" from `useGuardrailMetrics`, and "Guardrails Deployed → Fix · 0/11 · 0%"
  // from the aggregator's `controlChecklist`. Both read the same two sources; they
  // disagreed because they are separate fetches with separate caches, and the
  // aggregator's fan-out (a Promise.allSettled over ~20 calls) silently yields an empty
  // array for any call that rejects or times out on a cold backend. Six of the eleven
  // controls are guardrail-derived, so one timed-out `guardrailsApi.list()` took the
  // checklist to 0/11 — and that 0% was then fed to the Fleet Posture hero as a score.
  //
  // The reconciliation is deliberately MONOTONE: each `implemented` flag is a positive
  // existence claim ("some active guardrail declares PII entities"), so OR-ing two reads
  // of the same table can only ever turn a missed read into a found one. A control stays
  // false only when NEITHER read saw it. Nothing here can manufacture a pass.
  //
  // SECOND pass, independent of the reconciliation: the two `validation-*` rows are
  // stripped of their fabricated detail text and flagged as fixtures. See
  // FIXTURE_CONTROL_IDS above for what is behind them (nothing).
  const reconciledChecklist = useMemo<Array<GovernanceControl & { fixture?: boolean }>>(() => {
    const active = guardrailTemplates.filter(t => t.status === 'active');

    // Applied to BOTH exits below, so a page that returns early still cannot render the
    // 97.7% literal.
    const stripFixtures = (
      rows: GovernanceControl[],
    ): Array<GovernanceControl & { fixture?: boolean }> =>
      rows.map(c =>
        FIXTURE_CONTROL_IDS.has(c.id)
          ? {
              ...c,
              fixture: true,
              // Not `true` and not `false`: the row is excluded from the ratio, and
              // `implemented: false` would read as a measured failure.
              implemented: false,
              details: undefined,
              action: undefined,
            }
          : c,
      );

    if (active.length === 0 && effectiveGuardrailsActive === 0) return stripFixtures(controlChecklist);

    const proven: Record<string, { ok: boolean; detail: string }> = {
      'pii-protection': {
        ok: active.some(t => (t.pii_entities?.length ?? 0) > 0),
        detail: `${active.filter(t => (t.pii_entities?.length ?? 0) > 0).length} guardrail(s) with PII detection`,
      },
      'content-filtering': {
        ok: active.some(t => (t.content_filters?.length ?? 0) > 0),
        detail: `Content filters active on ${active.filter(t => (t.content_filters?.length ?? 0) > 0).length} guardrail(s)`,
      },
      'topic-blocking': {
        ok: active.some(t => (t.denied_topics?.length ?? 0) > 0),
        detail: `${active.filter(t => (t.denied_topics?.length ?? 0) > 0).length} guardrail(s) with denied topics`,
      },
      grounding: {
        ok: active.some(t => t.contextual_grounding?.enabled),
        detail: 'Grounding enabled with threshold checks',
      },
      'word-filter': {
        ok: active.some(t => t.word_filter?.enable_profanity || (t.word_filter?.blocked_words?.length ?? 0) > 0),
        detail: 'Word filtering active',
      },
      // The one that produced the visible contradiction. Graded on the LIVE deployed
      // Bedrock count when there is one, falling back to the template count — the same
      // precedence the "Security Controls · N guardrails" line above uses.
      'guardrail-deployed': {
        ok: effectiveGuardrailsActive > 0 || active.length > 0,
        detail: effectiveGuardrailsActive > 0
          ? `${effectiveGuardrailsActive} guardrail(s) deployed and READY in Bedrock`
          : `${active.length} active guardrail template(s)`,
      },
    };

    return stripFixtures(
      controlChecklist.map(c => {
        const p = proven[c.id];
        if (!p || !p.ok || c.implemented) return c;
        return { ...c, implemented: true, details: p.detail, action: undefined };
      }),
    );
  }, [controlChecklist, guardrailTemplates, effectiveGuardrailsActive]);

  // The ratio EXCLUDES fixture rows from both numerator and denominator — an unmeasured
  // input is excluded, never defaulted and never zeroed. `excluded` travels with the
  // ratio so the shrinking denominator is stated rather than hidden: "9/9" on an
  // eleven-row checklist is only honest next to "2 not measured".
  const reconciledControlStats = useMemo(() => {
    const scorable = reconciledChecklist.filter(c => !c.fixture);
    const implemented = scorable.filter(c => c.implemented).length;
    const total = scorable.length;
    return {
      implemented,
      total,
      excluded: reconciledChecklist.length - total,
      percentage: total > 0 ? Math.round((implemented / total) * 100) : 0,
    };
  }, [reconciledChecklist]);

  // ── Fleet posture pillars ──────────────────────────────────────────────────
  // Registry and Access are REAL coverage ratios over the scanned AI estate, not
  // point formulas:
  //   registry = governance_tagged / total_ai_resources  (tag_coverage_pct) — is the
  //              resource in the governance inventory at all?
  //   access   = with_scope       / total_ai_resources  (scope_coverage_pct) — does it
  //              carry an access-scope tag?
  // Both come from GET /governance/resource-tags (resourcegroupstaggingapi:GetResources)
  // and are gated on that response's own `live` flag: when the scan is not live they
  // degrade to 0 (rendered "—") and drop out of `livePillars` instead of falling back
  // to a heuristic. `security` is already a real ratio (implemented/total controls).
  // `visualization` / `interoperability` remain boolean gates on real counts and stay
  // disclosed via `illustrativePillars`.
  const tagCoverageLive = tagCoverage?.live === true && tagCoverage.total_ai_resources > 0;
  // The checklist is only a measurement once the aggregator has settled. While its
  // fan-out is in flight every `implemented` flag is false, so the ratio is a literal
  // 0/11 — which rendered "Security 0%" under a live declaration for the first ~40s of
  // every page load. Not-yet-read is not a measured zero: the pillar is withdrawn from
  // `livePillars` and renders "—" until there is something behind it.
  const checklistMeasured = !loading;
  const posturePillars = useMemo<Record<PosturePillarKey, number>>(() => ({
    registry: tagCoverageLive ? Math.round(tagCoverage!.tag_coverage_pct) : 0,
    access: tagCoverageLive ? Math.round(tagCoverage!.scope_coverage_pct) : 0,
    visualization: useCases.length > 0 ? 80 : 40,
    interoperability: effectiveGuardrailsActive > 0 ? 70 : 30,
    // The reconciled checklist, so the Security pillar and the Governance Controls tile
    // below can never print different percentages for the same 11 controls.
    security: checklistMeasured ? reconciledControlStats.percentage : 0,
  }), [tagCoverageLive, tagCoverage, useCases.length, effectiveGuardrailsActive, checklistMeasured, reconciledControlStats.percentage]);

  // Pillars whose score is an actual measurement — drives the badge copy and the
  // "N/5 pillars measured" chip. A pillar listed in neither this nor
  // `illustrativePillars` renders "—" and is excluded from everything.
  const livePillars = useMemo<PosturePillarKey[]>(() => {
    const keys: PosturePillarKey[] = [];
    if (tagCoverageLive) keys.push('registry', 'access');
    if (checklistMeasured) keys.push('security');
    return keys;
  }, [tagCoverageLive, checklistMeasured]);

  return (
    <GovernPageLayout
      title="Agent Fleet Governance"
      // THE SUBTITLE STATES THE FLEET, not the ambition. It read "The control plane for
      // your agentic fleet — monitor posture, enforce policies, and respond to incidents
      // across thousands of agents." Three problems: it named three capabilities while
      // two of them (enforce, respond) were rendered below ~2,000px of posture reporting;
      // "thousands of agents" describes a target, not this estate; and it told an operator
      // nothing they could act on.
      //
      // The loading and failed arms are distinct on purpose. A failed discovery read must
      // not render as a fleet of zero — on this page zero agents is the most reassuring
      // possible answer, so it is the one number a broken read must never be allowed to
      // publish.
      description={
        liveAgentsError !== null
          ? 'Agent discovery did not answer, so the size of this fleet is unmeasured — not zero. The controls below still work; they just cannot tell you what they would reach.'
          : liveAgentsLoading && liveAgents.length === 0
            ? 'Reading the fleet from Bedrock Agents and AgentCore…'
            : `${liveAgents.length} agent${liveAgents.length === 1 ? '' : 's'} discovered across Bedrock Agents and AgentCore. The controls that can act on them come first; posture and coverage follow.`
      }
      badge={<CoreBadge module="fleet" />}
    >
        {/* How to Use Guide */}
        <UnifiedGuide {...FLEET_GUIDE} />

        {/* Navigation tabs */}
        <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl mb-6">
          {([
            ['overview', 'Overview'],
            ['scale', 'At Scale (10k+)'],
            ['observability', 'Observability'],
            ['risk', 'Risk Management'],
          ] as const).map(([id, label]) => {
            const isLink = id === 'observability' || id === 'risk';
            const isActive = !isLink && fleetView === id;

            if (isLink) {
              return (
                <Link
                  key={id}
                  to={id === 'observability' ? '/govern/fleet/observability' : '/govern/risk'}
                  className="px-4 py-2 rounded-lg text-sm font-medium transition-all text-slate-600 hover:text-slate-900 hover:bg-white/50"
                >
                  {label}
                </Link>
              );
            }

            return (
              <button
                key={id}
                onClick={() => setFleetView(id as 'overview' | 'scale')}
                className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${
                  isActive ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {fleetView === 'scale' && (
          <div className="space-y-4">
            <div className="flex items-center gap-4 text-xs">
              <label className="flex items-center gap-2 text-slate-600">
                <input
                  type="checkbox"
                  checked={useRealFleetData}
                  onChange={e => setUseRealFleetData(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                Use real fleet data
              </label>
            </div>
            <FleetScaleView useRealData={useRealFleetData} />
          </div>
        )}

        {fleetView === 'overview' && (
        <div className="space-y-6">
          {/* Fleet data strip. Six counters, six independent reads, six provenances.
              The guardrail count is the LIVE Bedrock count (useGuardrailMetrics), not
              the AVA template-table length — the two disagree (0 templates vs 7 deployed
              guardrails) — so it is gated on THAT hook's own loading/error state and not
              on the aggregator's. Rendered unconditionally: the old `!loading && (any > 0)`
              gate hid the strip entirely when every read failed, which is the one case
              that most needed saying out loud. */}
          <FleetDataStrip
            counters={fleetStripCounters}
            extra={
              liveAgentsError === null && liveAgents.length > 0 ? (
                <RegionCoverageBadge regions={liveAgentRegions} noun="AWS agent counts" />
              ) : undefined
            }
          />

          {/* ── Fleet controls ──────────────────────────────────────────────────────
              ACT-FIRST, by direction (2026-11-12): the controls lead, posture follows.
              This component was the LAST thing on the Overview tab; it is now the first
              thing after the data strip.

              It is MOVED, not duplicated, and that was the whole design constraint. A
              summary strip at the top linking down to the real controls would have been
              a second surface describing the same nine write endpoints, and this repo's
              standing rule for exactly this situation is to reuse the built act path
              rather than add a parallel one. It also costs nothing: `EmergencyControls`
              already fetches `/fleet/catalog` itself, and this page already fires ~75
              requests on load (measured with a network trace: 75 requests, and under a
              dead backend 73 of them failed), so a summary that re-read the catalog would
              have made the worst number on the page worse.

              The discovered-agent list is still handed down rather than re-fetched: this
              page holds it from `governAgentCoreApi.agents()`, and a destructive control
              surface is the last place to introduce a second, possibly divergent view of
              the fleet. */}
          <section aria-labelledby="fleet-controls-heading">
            <h2 id="fleet-controls-heading" className="sr-only">Fleet controls</h2>
            <EmergencyControls
              agents={liveAgents}
              agentsLoading={liveAgentsLoading}
              agentsError={liveAgentsError}
            />
          </section>

          {/* ── Posture ─────────────────────────────────────────────────────────── */}
          {/* Fleet Posture — Unified hero section */}
          <FleetPostureSection
            // The REAL governance posture score, not the control-checklist percentage.
            // `overall_score` is already renormalised over measured dimensions only, so
            // its coverage travels with it; null when nothing was read.
            score={posture ? Math.round(posture.overall_score * 10) / 10 : null}
            scoreMeasuredWeightPct={posture?.measured_weight_pct ?? null}
            scoreUnverifiedDimensions={posture?.unverified_dimensions ?? []}
            scoreLoading={postureLoading && posture == null}
            scoreLive={posture?.live === true}
            scoreSource={posture?.source ?? 'posture-score/score'}
            pillarScores={posturePillars}
            livePillars={livePillars}
            illustrativePillars={['visualization', 'interoperability']}
            trendIllustrative
            // THE SAME GATE AS EVERY OTHER GUARDRAIL FIGURE ON THIS PAGE. These three
            // dots were passing the `?? 0` floors straight through, so an unreadable
            // template store rendered "0 active · 0 draft · 0 failed" beside three
            // coloured dots — the most measured-looking statement on the card, over a
            // table nothing could reach. The floors stay for the boolean predicates; the
            // RENDERED values go through `guardrailReadState`.
            statusCounts={guardrailReadState === 'measured'
              ? {
                  healthy: effectiveGuardrailsActive,
                  watch: effectiveGuardrailsDraft,
                  gap: effectiveGuardrailsFailed,
                }
              : { healthy: null, watch: null, gap: null }}
            statusCountsNote={guardrailReadState === 'measured' ? null : guardrailUnmeasuredReason}
            trendData={trendData30d.map(d => ({ day: d.date, trustScore: d.trustScore }))}
            controlGaps={
              // Only show gaps when there's real governance activity but issues exist
              // Every gap here is a POSITIVE claim about the estate, so each one requires
              // its inputs to have been measured. "Deployments Unprotected" in particular
              // fires on `effectiveGuardrailsActive === 0`, which a failed guardrail read
              // produces for free — a fabricated finding against real deployments.
              (() => {
                const gaps: Array<{ dimension: string; gap: number }> = [];
                const guardrailsMeasured = guardrailReadState === 'measured';
                const deploymentsMeasured = sourceLiveness.sources.deployments.measured;
                const useCasesMeasured = sourceLiveness.sources.useCases.measured;

                if (guardrailsMeasured && effectiveGuardrailsFailed > 0) {
                  gaps.push({ dimension: 'Guardrails Failing', gap: effectiveGuardrailsFailed });
                }
                if (guardrailsMeasured && deploymentsMeasured && deployments.length > 0 && effectiveGuardrailsActive === 0) {
                  gaps.push({ dimension: 'Deployments Unprotected', gap: deployments.length });
                }
                if (useCasesMeasured) {
                  const unscoredUseCases = useCases.filter(uc => !uc.computed?.composite).length;
                  if (useCases.length > 0 && unscoredUseCases > 0) {
                    gaps.push({ dimension: 'Use Cases Unscored', gap: unscoredUseCases });
                  }
                }
                return gaps;
              })()
            }
            // Every counter here is null until its own read lands. The aggregator's
            // fan-out takes ~40s on a cold backend and yields empty arrays throughout, so
            // without these gates the row asserted "0 use cases, 0 deployments,
            // 0 guardrails, 0 Bedrock agents, 0 AgentCore" for the whole load — on an
            // estate with 10, 7 and 38 of them respectively.
            // `measuredCount` replaces the old `loading ? null : rows.length`. Both gate
            // the in-flight case, but only this one also returns null for a read that
            // SETTLED AS A REJECTION — the case where `loading` is false and the array is
            // `[]` for the wrong reason.
            metrics={{
              useCases: measuredCount(sourceLiveness.sources.useCases, useCases),
              deployments: measuredCount(sourceLiveness.sources.deployments, deployments),
              // From THIS page's own discovery response, and null — not 0 — until it
              // lands. `summary.bedrockAgents` / `summary.agentcoreRuntimes` are the
              // aggregator's `?? 0` of the same call and read 0 while this one carried
              // 7 and 31.
              bedrockAgents: agentDiscovery?.bedrock_agents ?? null,
              agentcoreRuntimes: agentDiscovery?.agentcore_runtimes ?? null,
              activeGuardrails: guardrailReadState === 'measured' ? effectiveGuardrailsActive : null,
              policiesEnforced: measuredCount(sourceLiveness.sources.policies, policies),
              eventsToday: loading ? null : activityFeed.length,
              blockedToday: loading
                ? null
                : activityFeed.filter(e => e.severity === 'critical' || e.severity === 'high').length,
            }}
          />

          {/* AgentCore Identity — workload identities issued to fleet agents */}
          <FleetIdentitySection />

          {/* AWS Governance Dimensions Coverage */}
          {/* `auditEnabled` and `identityConfigured` are NOT passed, and that is the fix.
              They used to be literal `true`, which painted the Identity Context and
              Audit & Logging dimensions emerald "Full" on every estate from no input at
              all. Omitting them makes both render "not measured" — the honest state,
              because nothing on this surface reads either one. If you add a real read
              (a workload-identity probe, an audit-configuration read), pass it here;
              do NOT pass `true`.

              The two counts now go through the measured gate this file already uses for
              its other tiles: a guardrail read ERROR was collapsing to
              `effectiveGuardrailsActive = 0`, which the card rendered as a measured "0
              controls found" rather than an unanswered read. */}
          <GovernanceDimensionsCard
            guardrailsActive={guardrailReadState === 'measured' ? effectiveGuardrailsActive : null}
            policiesActive={measuredCount(sourceLiveness.sources.policies, policies)}
          />

          {/* Governance Tag Coverage — real governed denominator + owner/project/env
              tag coverage across the AI estate (GET /governance/resource-tags).
              Same response that scores the Registry/Access posture pillars above. */}
          <GovernanceTagCoverage resp={tagCoverage} loading={tagCoverageLoading} />

          {/* Security Controls + Activity Feed - Side by side */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Security Controls - Compact */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3 shadow-sm">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-slate-900">Security Controls</span>
                {/* "guardrails" = live Bedrock count; the invocation/block counters come
                    from AVA-managed templates only, so they are labelled as such rather
                    than reading as traffic through the live guardrails. */}
                {securityControlsEmptyState === 'populated' && (
                  /* Each number carries its own read's verdict. An unmeasured counter is
                     slate and reads "—": a guardrail read that failed must not contribute
                     a violet "0 guardrails" beside a measured policy count. */
                  <div className="flex items-center gap-3 ml-2 text-[10px]">
                    {guardrailReadState === 'measured' ? (
                      <>
                        <span title="Active guardrails deployed in Bedrock (live telemetry)"><strong className="text-violet-600">{effectiveGuardrailsActive}</strong> guardrails</span>
                        {/* `totalInvocations` is null when the template store could not be
                            read, because the number is a sum over that store's rows. The
                            arm is unreachable from here - this branch requires
                            `guardrailReadState === 'measured'` - and it still renders the
                            em dash rather than `0`, so a future change that widens the
                            gate cannot silently publish a zero. */}
                        {effectiveGuardrailMetrics.totalInvocations === null ? (
                          <span className="inline-flex items-center gap-1">
                            <strong className="text-slate-400">{NOT_MEASURED}</strong>
                            <span className="text-slate-500">template calls</span>
                            <NotMeasuredChip title={guardrailUnmeasuredReason} />
                          </span>
                        ) : (
                          <span title={`Invocations recorded against AVA-managed guardrail templates over the last ${guardrailWindowDays} day(s)`}><strong className="text-emerald-600">{effectiveGuardrailMetrics.totalInvocations.toLocaleString()}</strong> template calls</span>
                        )}
                        {/* `blockedCount` STAYS NULL EVEN ON A SUCCESSFUL READ, so it
                            cannot be rendered bare inside this `measured` arm. AWS
                            publishes no `InvocationsBlocked` series for guardrails, which
                            this file states at the derive site. React renders `null` as
                            nothing, so the old markup produced an amber empty space
                            followed by the bare word "blocked" -- a reader sees a styled
                            gap where a number belongs and cannot tell whether it is zero,
                            loading, or broken. Being inside the `measured` branch made it
                            worse: everything around it IS measured, so the gap inherits
                            that credibility. */}
                        {effectiveGuardrailMetrics.blockedCount === null ? (
                          <span className="inline-flex items-center gap-1">
                            <strong className="text-slate-400">{NOT_MEASURED}</strong>
                            <span className="text-slate-500">blocked</span>
                            <NotMeasuredChip
                              title="AWS publishes no InvocationsBlocked metric for Bedrock guardrails, so the number of blocked requests has no live source. This is not zero blocks — it is no measurement."
                            />
                          </span>
                        ) : (
                          <span title={`Blocks recorded against AVA-managed guardrail templates over the last ${guardrailWindowDays} day(s)`}><strong className="text-amber-600">{effectiveGuardrailMetrics.blockedCount}</strong> blocked</span>
                        )}
                        <RegionCoverageBadge regions={guardrailRegions} noun="Guardrail invocation and block counts" />
                      </>
                    ) : (
                      <span className="inline-flex items-center gap-1">
                        <strong className="text-slate-400">{NOT_MEASURED}</strong>
                        <span className="text-slate-500">guardrails</span>
                        <NotMeasuredChip
                          title={
                            guardrailReadState === 'pending'
                              ? 'The guardrail read is still in flight. Not yet read is not zero.'
                              : guardrailUnmeasuredReason
                          }
                        />
                      </span>
                    )}
                    {policiesState === 'measured' ? (
                      <span><strong className="text-indigo-600">{policies.length}</strong> policies</span>
                    ) : (
                      <span className="inline-flex items-center gap-1">
                        <strong className="text-slate-400">{NOT_MEASURED}</strong>
                        <span className="text-slate-500">policies</span>
                        <NotMeasuredChip
                          title={
                            policiesState === 'pending'
                              ? `${policiesSource.endpoint} is still reading. Not yet read is not zero.`
                              : `${policiesSource.endpoint} did not answer${policiesSource.error ? `: ${policiesSource.error}` : ''}.`
                          }
                        />
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Link to="/secure/guardrails" className="text-[10px] text-blue-600 font-medium">Guardrails →</Link>
                <Link to="/secure/policy" className="text-[10px] text-blue-600 font-medium">Policies →</Link>
              </div>
            </div>

            {securityControlsEmptyState === 'unread' ? (
              /* "You have no protection" is a FINDING, and it needs measured inputs. On a
                 partial outage every one of the three tests above is satisfied by a
                 rejected read, so the CTA told a customer with 7 active Bedrock
                 guardrails to go add some. Name what did not answer instead. */
              <div className="flex items-start gap-3 py-3 px-3 bg-amber-50 border border-amber-200 rounded-lg">
                <div className="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center flex-shrink-0">
                  <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600" strokeWidth={2} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[11px] font-medium text-amber-900">Protection status unread</div>
                  <div className="text-[10px] text-amber-800 leading-snug">
                    {securityControlsUnreadNote} Whether this fleet is protected is unknown, not no.
                  </div>
                </div>
                <NotMeasuredChip title={securityControlsUnreadNote} />
              </div>
            ) : securityControlsEmptyState === 'pending' ? (
              <div className="flex items-center gap-3 py-3 px-3 bg-slate-50 rounded-lg">
                <div className="w-8 h-8 rounded-lg bg-slate-200 flex items-center justify-center flex-shrink-0">
                  <Icon name="spinner" className="w-4 h-4 text-slate-500 animate-spin" strokeWidth={2} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[11px] font-medium text-slate-700">Reading guardrails and policies…</div>
                  <div className="text-[10px] text-slate-500">No verdict yet on what is protecting this fleet.</div>
                </div>
                <PendingDataBadge api="Guardrails + policies" />
              </div>
            ) : securityControlsEmptyState === 'measured-empty' ? (
              <div className="flex items-center gap-3 py-3 px-3 bg-slate-50 rounded-lg">
                <div className="w-8 h-8 rounded-lg bg-violet-100 flex items-center justify-center flex-shrink-0">
                  <Icon name="shield-check" className="w-4 h-4 text-violet-600" strokeWidth={2} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[11px] font-medium text-slate-700">Protect your AI fleet</div>
                  <div className="text-[10px] text-slate-500">
                    Measured: no guardrails and no policies. Add guardrails to filter content and
                    policies to control access.
                  </div>
                </div>
                <LiveDataBadge source="Guardrails + policies" detail="Both reads answered; both are genuinely empty" />
                <Link to="/secure/guardrails" className="px-2 py-1 bg-violet-600 hover:bg-violet-700 text-white text-[9px] font-medium rounded transition-colors flex-shrink-0">
                  Add
                </Link>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {/* AVA-managed guardrail templates — this list IS the control-plane
                    template table, so it is labelled as such. When it is empty but live
                    Bedrock guardrails exist, say so rather than implying no protection. */}
                <div className="space-y-1">
                  <div className="text-[9px] font-semibold text-slate-500 uppercase" title="Guardrail templates managed in AVA (control plane)">AVA-Managed Templates</div>
                  {avaActiveTemplates.slice(0, 3).map((g) => (
                    <div key={g.template_id} className="flex items-center gap-1.5 py-1 px-2 bg-slate-50 rounded text-[10px]">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      <span className="text-slate-700 truncate flex-1">{g.name}</span>
                    </div>
                  ))}
                  {avaActiveTemplates.length > 3 && (
                    <div className="text-[9px] text-slate-400 pl-2">+{avaActiveTemplates.length - 3} more</div>
                  )}
                  {avaActiveTemplates.length === 0 && (
                    <div className="py-1 px-2 bg-slate-50 rounded text-[10px] text-slate-500">
                      {effectiveGuardrailsActive > 0
                        ? `None — ${effectiveGuardrailsActive} guardrail${effectiveGuardrailsActive === 1 ? '' : 's'} active directly in Bedrock`
                        : 'No guardrail templates yet'}
                    </div>
                  )}
                </div>
                {/* Policies - compact list */}
                <div className="space-y-1">
                  <div className="text-[9px] font-semibold text-slate-500 uppercase">Policies</div>
                  {/* An empty policy column next to a populated guardrail column is
                      ambiguous on its own: the policies read is a separate call and leaves
                      `[]` behind when it rejects. Say which it was. */}
                  {policiesState !== 'measured' && (
                    <div className="py-1 px-2 bg-slate-50 rounded text-[10px] text-slate-500 flex items-center gap-1.5">
                      <span>{NOT_MEASURED}</span>
                      <NotMeasuredChip
                        title={
                          policiesState === 'pending'
                            ? `${policiesSource.endpoint} is still reading. Not yet read is not zero.`
                            : `${policiesSource.endpoint} did not answer${policiesSource.error ? `: ${policiesSource.error}` : ''}. This column is blank because nobody looked, not because there are no policies.`
                        }
                      />
                    </div>
                  )}
                  {policiesState === 'measured' && policies.filter(p => p.status === 'active').length === 0 && (
                    <div className="py-1 px-2 bg-slate-50 rounded text-[10px] text-slate-500">No active policies</div>
                  )}
                  {policies.filter(p => p.status === 'active').slice(0, 3).map((p) => (
                    <div key={p.policy_id} className="flex items-center gap-1.5 py-1 px-2 bg-slate-50 rounded text-[10px]">
                      <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" />
                      <span className="text-slate-700 truncate flex-1">{p.name}</span>
                      <span className="text-[8px] text-slate-400">{p.rules_count}r</span>
                    </div>
                  ))}
                  {policies.filter(p => p.status === 'active').length > 3 && (
                    <div className="text-[9px] text-slate-400 pl-2">+{policies.filter(p => p.status === 'active').length - 3} more</div>
                  )}
                </div>
              </div>
            )}
            </div>

            {/* Activity Feed - Clean table layout */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">Activity Feed</span>
                  {activityLive
                    ? <LiveDataBadge source={auditEvents.length > 0 ? 'Audit Log' : 'CloudTrail'} />
                    : <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium">Demo</span>}
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-0.5 bg-slate-100 rounded p-0.5">
                    {(['all', 'critical', 'high'] as const).map(f => (
                      <button
                        key={f}
                        onClick={() => setActivityFilter(f)}
                        className={`px-2 py-0.5 text-[9px] font-medium rounded transition-all ${
                          activityFilter === f ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'
                        }`}
                      >
                        {f === 'all' ? 'All' : f === 'critical' ? 'Critical' : 'High'}
                      </button>
                    ))}
                  </div>
                  <Link to="/govern/audit" className="text-[10px] text-blue-600 font-medium">View All →</Link>
                </div>
              </div>
              <div className="divide-y divide-slate-100">
                {displayFeed.length === 0 ? (
                  <div className="text-center py-6 text-slate-400 text-xs">No activity yet</div>
                ) : (
                  (activityFilter === 'all' ? displayFeed : displayFeed.filter(e => e.severity === activityFilter)).slice(0, 5).map((e) => (
                    <Link
                      key={e.id}
                      to="/govern/audit"
                      className="flex items-start gap-3 py-2 px-3 hover:bg-slate-50 transition-colors"
                    >
                      <div className={`mt-0.5 w-2 h-2 rounded-full flex-shrink-0 ${
                        e.severity === 'critical' ? 'bg-rose-500' :
                        e.severity === 'high' ? 'bg-orange-500' :
                        'bg-slate-300'
                      }`} />
                      <div className="flex-1 min-w-0">
                        <div className="text-xs text-slate-800 leading-tight">{e.title}</div>
                        <div className="flex items-center gap-2 mt-0.5">
                          <span className={`text-[9px] font-medium ${
                            e.severity === 'critical' ? 'text-rose-600' :
                            e.severity === 'high' ? 'text-orange-600' :
                            'text-slate-500'
                          }`}>{e.type}</span>
                          <span className="text-[9px] text-slate-400">
                            {new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                      </div>
                    </Link>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Governance Controls + Deployments - Side by side */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Governance Controls - Clean checklist layout */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <span
                    className="text-sm font-semibold text-slate-900 cursor-help"
                    title="AVA platform capability checklist — 11 control-plane features. This is NOT the governance posture score in the hero above, which grades the AWS estate against a weighted 6-dimension model."
                  >
                    Governance Controls
                  </span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium">
                    {reconciledControlStats.implemented}/{reconciledControlStats.total}
                  </span>
                  {/* The denominator shrank when the fixture rows were excluded, so it has
                      to say so. "9/9" alone on an eleven-row checklist is the shrinking
                      denominator the liveness module warns about. */}
                  {reconciledControlStats.excluded > 0 && (
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-dashed border-slate-300 font-medium cursor-help"
                      title={`${reconciledControlStats.excluded} of ${reconciledChecklist.length} rows are excluded from this ratio because nothing measures them. ${FIXTURE_CONTROL_NOTE}`}
                    >
                      {reconciledControlStats.excluded} not measured
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <div className="w-16 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all"
                      style={{
                        width: `${reconciledControlStats.percentage}%`,
                        backgroundColor: scoreColor(reconciledControlStats.percentage)
                      }}
                    />
                  </div>
                  <span className="text-[10px] font-semibold" style={{ color: scoreColor(reconciledControlStats.percentage) }}>
                    {reconciledControlStats.percentage}%
                  </span>
                </div>
              </div>
              <div className="divide-y divide-slate-100 max-h-[200px] overflow-y-auto">
                {reconciledChecklist.map((control) => {
                  const categoryColors: Record<string, string> = {
                    technical: 'text-blue-600',
                    security: 'text-emerald-600',
                    governance: 'text-violet-600',
                    process: 'text-amber-600',
                  };
                  // A fixture row gets NO tick box, NO emerald, and no number. The
                  // marker is a beaker on a dashed slate square, which cannot be
                  // mistaken for the green check beside it.
                  if (control.fixture) {
                    return (
                      <div
                        key={control.id}
                        className="flex items-center gap-3 py-2 px-3 bg-slate-50/60 hover:bg-slate-100/60 transition-colors"
                      >
                        <div className="w-4 h-4 rounded flex items-center justify-center flex-shrink-0 bg-white border border-dashed border-slate-300">
                          <Icon name="beaker" className="w-2.5 h-2.5 text-slate-400" strokeWidth={2} />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="text-xs leading-tight text-slate-500">{control.name}</div>
                          <div className="text-[9px] text-slate-500 mt-0.5">
                            No endpoint — figures are a client-side fixture, not a measurement
                          </div>
                        </div>
                        <span className={`text-[8px] font-medium uppercase ${categoryColors[control.category]}`}>
                          {control.category.slice(0, 4)}
                        </span>
                        <span
                          className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-dashed border-slate-300 font-medium cursor-help flex-shrink-0"
                          title={FIXTURE_CONTROL_NOTE}
                        >
                          Fixture
                        </span>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={control.id}
                      className="flex items-center gap-3 py-2 px-3 hover:bg-slate-50 transition-colors"
                    >
                      <div className={`w-4 h-4 rounded flex items-center justify-center flex-shrink-0 ${
                        control.implemented ? 'bg-emerald-100' : 'bg-slate-100'
                      }`}>
                        {control.implemented ? (
                          <Icon name="check" className="w-2.5 h-2.5 text-emerald-600" strokeWidth={3} />
                        ) : (
                          <span className="w-1.5 h-1.5 rounded-full bg-slate-300" />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className={`text-xs leading-tight ${control.implemented ? 'text-slate-800' : 'text-slate-500'}`}>
                          {control.name}
                        </div>
                        {control.details && (
                          <div className="text-[9px] text-emerald-600 mt-0.5">{control.details}</div>
                        )}
                      </div>
                      <span className={`text-[8px] font-medium uppercase ${categoryColors[control.category]}`}>
                        {control.category.slice(0, 4)}
                      </span>
                      {!control.implemented && control.link && (
                        <Link
                          to={control.link}
                          className="text-[9px] px-1.5 py-0.5 bg-blue-50 text-blue-600 rounded hover:bg-blue-100 transition-colors"
                        >
                          Fix
                        </Link>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Deployments - Compact (in grid) */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3 shadow-sm">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">Deployments</span>
                  {/* Provenance on the card, not just on the empty state: GET
                      /api/v1/deployments returns [] on this estate and that IS a
                      measurement, so it earns a Live badge — but a rejected read would
                      leave the identical [] behind. */}
                  {deploymentsState === 'measured' ? (
                    <LiveDataBadge source="Deployments" detail="GET /api/v1/deployments answered" />
                  ) : deploymentsState === 'pending' ? (
                    <PendingDataBadge api={deploymentsSource.endpoint} />
                  ) : (
                    <NotMeasuredChip
                      title={`${deploymentsSource.endpoint} did not answer${deploymentsSource.error ? `: ${deploymentsSource.error}` : ''}. Nobody looked, so there is no deployment count to report.`}
                    />
                  )}
                  {deploymentsState === 'measured' && deployments.length > 0 && (
                    <>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium">
                        {deployments.filter(d => d.status === 'deployed' || d.status === 'delivered').length}/{deployments.length}
                      </span>
                      <div className="flex items-center gap-2 ml-2 text-[10px]">
                        <span className="flex items-center gap-1">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          <span className="text-slate-600">{deployments.filter(d => d.status === 'deployed' || d.status === 'delivered').length}</span>
                        </span>
                        <span className="flex items-center gap-1">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                          <span className="text-slate-600">{deployments.filter(d => d.status === 'pending' || d.status === 'deploying').length}</span>
                        </span>
                        {deployments.filter(d => d.status === 'failed').length > 0 && (
                          <span className="flex items-center gap-1">
                            <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                            <span className="text-rose-600">{deployments.filter(d => d.status === 'failed').length}</span>
                          </span>
                        )}
                      </div>
                    </>
                  )}
                </div>
                <Link to="/deployments" className="text-[10px] text-blue-600 font-medium">View All →</Link>
              </div>
              {deploymentsState === 'unmeasured' ? (
                /* "Get started with AVA" asserts the estate is empty. A rejected
                   deployments read produces the same `[]` that a genuinely empty estate
                   does, and the CTA cannot tell them apart — so it only runs on the
                   measured branch. */
                <div className="flex items-start gap-3 py-3 px-3 bg-amber-50 border border-amber-200 rounded-lg">
                  <div className="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center flex-shrink-0">
                    <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600" strokeWidth={2} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] font-medium text-amber-900">Deployments unread</div>
                    <div className="text-[10px] text-amber-800 leading-snug">
                      <code className="bg-amber-100 px-1 rounded">{deploymentsSource.endpoint}</code> did not answer
                      {deploymentsSource.error ? <> — <span className="font-mono">{deploymentsSource.error}</span></> : null}.
                      Whether anything is deployed is unknown, not none.
                    </div>
                  </div>
                </div>
              ) : deploymentsState === 'pending' ? (
                <div className="flex items-center gap-3 py-3 px-3 bg-slate-50 rounded-lg">
                  <div className="w-8 h-8 rounded-lg bg-slate-200 flex items-center justify-center flex-shrink-0">
                    <Icon name="spinner" className="w-4 h-4 text-slate-500 animate-spin" strokeWidth={2} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] font-medium text-slate-700">Reading deployments…</div>
                    <div className="text-[10px] text-slate-500">No verdict yet on what is deployed.</div>
                  </div>
                </div>
              ) : deployments.length === 0 ? (
                <div className="flex items-center gap-3 py-3 px-3 bg-slate-50 rounded-lg">
                  <div className="w-8 h-8 rounded-lg bg-blue-100 flex items-center justify-center flex-shrink-0">
                    <Icon name="bolt" className="w-4 h-4 text-blue-600" strokeWidth={2} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] font-medium text-slate-700">Get started with AVA</div>
                    <div className="text-[10px] text-slate-500">
                      Measured: zero deployments. Deploy use cases from Applications or connect AWS
                      Frontier Agents.
                    </div>
                  </div>
                  <Link to="/applications" className="px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white text-[9px] font-medium rounded transition-colors flex-shrink-0">
                    Deploy
                  </Link>
                </div>
              ) : (
                <div className="grid grid-cols-4 gap-1">
                  {deployments.slice(0, 8).map((d) => (
                    <Link
                      key={d.deployment_id}
                      to="/deployments"
                      className="flex items-center gap-1.5 py-1 px-2 rounded bg-slate-50 hover:bg-slate-100 text-[10px]"
                    >
                      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                        d.status === 'deployed' || d.status === 'delivered' ? 'bg-emerald-500' :
                        d.status === 'pending' || d.status === 'deploying' ? 'bg-amber-500' :
                        d.status === 'failed' ? 'bg-rose-500' : 'bg-slate-400'
                      }`} />
                      <span className="text-slate-700 truncate">{d.deployment_name}</span>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Runtime Observability - Compact metrics widget */}
          {runtimeMetrics && runtimeTotalsView && runtimeMetrics.by_agent.length > 0 && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Icon name="chart-bar" className="w-4 h-4 text-indigo-600" />
                  <span className="text-sm font-semibold text-slate-900">Runtime Observability</span>
                  {/* Passing `live` explicitly: a non-live payload renders the Demo badge rather
                      than no badge at all, so these numbers are never unlabelled. */}
                  <LiveDataBadge live={runtimeMetrics.live} source="CloudWatch AgentCore runtime metrics" />
                </div>
                <Link to="/govern/fleet/observability" className="text-[10px] text-blue-600 hover:text-blue-700 font-medium">
                  Full Dashboard →
                </Link>
              </div>
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                {/* KPIs — each is a partial sum over the runtimes CloudWatch actually measured. */}
                <RuntimeKpiTile
                  label="Total Invocations"
                  tone="indigo"
                  value={isMeasured(runtimeTotalsView.invocations) ? runtimeTotalsView.invocations.toLocaleString() : null}
                  note={measuredCoverageNote(runtimeTotalsView.measuredRows.invocations, runtimeTotalsView.totalCount)}
                  unmeasuredHint={`No Invocations datapoints came back for any of the ${runtimeTotalsView.totalCount} discovered runtimes over the last ${runtimeMetrics.window_days}d, so there is no total to report. This is not a measured zero.`}
                />
                {/* "Active" requires a measured positive invocation count. With no runtime
                    measured at all, "0 active" would assert an idle fleet nobody observed. */}
                <RuntimeKpiTile
                  label="Active Agents"
                  tone="emerald"
                  value={runtimeTotalsView.measuredRows.invocations > 0 ? `${runtimeTotalsView.activeCount}` : null}
                  note={`of ${runtimeTotalsView.totalCount} discovered · ${runtimeTotalsView.measuredRows.invocations} measured`}
                  unmeasuredHint={`No runtime reported a measured invocation count in the last ${runtimeMetrics.window_days}d, so whether any was active is unknown rather than no.`}
                />
                {/* Invocation-weighted over the invoked, measured rows only. The unweighted mean
                    let stale zero-traffic runtimes drag the figure down; null when nothing ran,
                    because "0ms" reads as instant rather than as absent. */}
                <RuntimeKpiTile
                  label="Avg Latency"
                  tone="amber"
                  value={isMeasured(runtimeTotalsView.avgLatencyMs) ? `${runtimeTotalsView.avgLatencyMs}ms` : null}
                  unmeasuredHint={`No runtime has both a measured invocation count and a measured latency in the last ${runtimeMetrics.window_days}d, so there is no weight to average over.`}
                />
                {/* An unmeasured error count must never paint as a calm zero — the slate arm of
                    the tile exists for exactly this field. */}
                <RuntimeKpiTile
                  label={`Errors (${runtimeMetrics.window_days}d)`}
                  tone="rose"
                  value={isMeasured(runtimeTotalsView.errors) ? runtimeTotalsView.errors.toLocaleString() : null}
                  note={measuredCoverageNote(runtimeTotalsView.measuredRows.errors, runtimeTotalsView.totalCount)}
                  unmeasuredHint={`No Errors datapoints came back for any of the ${runtimeTotalsView.totalCount} discovered runtimes over the last ${runtimeMetrics.window_days}d. Absence of datapoints is not absence of errors.`}
                />
                {/* THREE FIXES, all of which its four sibling tiles already had.
                    1. It was the only tile here NOT routed through `RuntimeKpiTile`, so it
                       had no unmeasured arm at all -- it either rendered a violet number
                       or vanished, and a vanished tile is indistinguishable from a fleet
                       with no CPU usage.
                    2. It sat under `<LiveDataBadge live={runtimeMetrics.live} />` -- A
                       DIFFERENT PAYLOAD'S FLAG. `resourceUsage` is a separate response
                       with its own `live`, and borrowing the neighbour's meant a dead
                       resource-usage read could publish a number under a badge earned by
                       the runtime-metrics read. Every read degrades independently or the
                       badge means nothing.
                    3. It summed `cpu_vcpu_hours` client-side with no coverage note, so a
                       partial `by_resource` published a confident short total.

                    ON (3), AND THIS IS A CORRECTION TO THIS COMMENT'S OWN FIRST VERSION:
                    the fix initially read `resourceUsage.total_cpu_vcpu_hours.toFixed(1)`,
                    on the reasoning that the server already computes that sum and two
                    implementations of one sum can disagree. The reasoning is right and the
                    code was WRONG, because **the backend does not send that field**.
                    `AwsResourceUsageResponse` in `api/client.ts` declares
                    `total_cpu_vcpu_hours: number` — required, non-optional — but the live
                    response's top-level keys are exactly
                    `['by_resource','live','note','source','window_days']`, measured against
                    `GET /govern/agentcore/resource-usage?days=7` on 2026-11-12. So
                    `.toFixed()` ran on `undefined`, threw, and the error boundary replaced
                    the WHOLE fleet view with "This view hit an error". A TypeScript
                    interface is a claim about the wire, not a guarantee of it, and an
                    unguarded method call on a typed-but-absent field is how one tile takes
                    down a page.
                    So: use the server's total when it is actually present, fall back to
                    summing the rows, and never call a method on either without checking.
                    `tone` stays violet to match the markup this replaced. */}
                <RuntimeKpiTile
                  label="CPU (vCPU-hrs)"
                  tone="violet"
                  value={(() => {
                    if (!resourceUsage?.live) return null;
                    const served = resourceUsage.total_cpu_vcpu_hours;
                    const hours = typeof served === 'number'
                      ? served
                      : resourceUsage.by_resource.reduce((sum, r) => sum + (typeof r.cpu_vcpu_hours === 'number' ? r.cpu_vcpu_hours : 0), 0);
                    return `${hours.toFixed(1)}h`;
                  })()}
                  note={resourceUsage?.live
                    ? `over ${resourceUsage.window_days}d · ${resourceUsage.by_resource.length} resource${resourceUsage.by_resource.length === 1 ? '' : 's'}${typeof resourceUsage.total_cpu_vcpu_hours === 'number' ? '' : ' · summed here'}`
                    : undefined}
                  unmeasuredHint={
                    resourceUsage
                      ? `The resource-usage read answered but reported itself not live (source: ${resourceUsage.source}${resourceUsage.note ? ` — ${resourceUsage.note}` : ''}), so there is no measured CPU total. This is not zero usage.`
                      : 'The resource-usage read did not answer, so CPU hours are unmeasured. This is a failed read, not an idle fleet.'
                  }
                />
              </div>
              {/* Top agents by invocations */}
              <div className="mt-3 pt-3 border-t border-slate-200/60">
                <div className="text-[9px] text-slate-500 uppercase tracking-wide mb-2 font-medium">Top Agents by Activity</div>
                {topAgentsByInvocations.length === 0 ? (
                  // An empty ranking here means no runtime carried a measured invocation count —
                  // not that every runtime was quiet. Saying so out loud, because a blank row
                  // would be read as the latter.
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-slate-500">No runtime reported a measured invocation count</span>
                    <NotMeasuredChip title={`CloudWatch returned no Invocations datapoints for the ${runtimeMetrics.by_agent.length} discovered runtimes over the last ${runtimeMetrics.window_days}d, so there is no activity ranking to draw.`} />
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {topAgentsByInvocations.map((agent, idx) => (
                      <div key={agent.runtime_name} className="flex items-center gap-2 px-2 py-1 bg-slate-50 rounded-lg border border-slate-200/60">
                        <span className="text-[10px] font-bold text-slate-400">#{idx + 1}</span>
                        <span className="text-xs text-slate-700">{agent.runtime_name}</span>
                        <span className="text-[10px] text-indigo-600 font-semibold">{agent.invocations.toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Provider Summary + Vendor Health - Side by side */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Provider Summary - Agent distribution by provider with governance status */}
            <ProviderSummary />

            {/* Vendor Health Overview */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="flex items-center justify-between px-4 py-2 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <Icon name="building-office" className="w-5 h-5 text-violet-600" />
                  <span className="text-sm font-semibold text-slate-900">Vendor Health</span>
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-medium">
                    27 vendors
                  </span>
                  <MockDataBadge integration="TPRM / vendor risk source" />
                </div>
                <Link to="/govern/risk?tab=third-party" className="text-[10px] text-blue-600 hover:text-blue-700 font-medium">
                  TPRM →
                </Link>
              </div>
              <div className="p-4">
                {/* Key Vendors */}
                <div className="space-y-2 mb-4">
                  {[
                    { name: 'OpenAI', tier: 'Critical', score: 92, status: 'Compliant' },
                    { name: 'Anthropic', tier: 'Critical', score: 95, status: 'Compliant' },
                    { name: 'Cohere', tier: 'High', score: 88, status: 'Review Due' },
                    { name: 'Pinecone', tier: 'High', score: 85, status: 'Compliant' },
                  ].map((vendor) => (
                    <div key={vendor.name} className="flex items-center gap-3 p-2 rounded-lg bg-slate-50 border border-slate-200/60">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-slate-800">{vendor.name}</span>
                          <span className={`text-[8px] px-1 py-0.5 rounded font-medium ${
                            vendor.tier === 'Critical' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-700'
                          }`}>{vendor.tier}</span>
                        </div>
                      </div>
                      <div className="w-12 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full ${vendor.score >= 90 ? 'bg-emerald-500' : vendor.score >= 80 ? 'bg-blue-500' : 'bg-amber-500'}`}
                          style={{ width: `${vendor.score}%` }}
                        />
                      </div>
                      <span className="text-[10px] font-semibold text-slate-600 w-8">{vendor.score}%</span>
                      <span className={`text-[9px] font-medium ${
                        vendor.status === 'Compliant' ? 'text-emerald-600' : 'text-amber-600'
                      }`}>{vendor.status}</span>
                    </div>
                  ))}
                </div>
                {/* Alerts */}
                <div className="pt-3 border-t border-slate-200/60">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-amber-600 font-medium">3 contracts expiring &lt;90 days</span>
                    <span className="text-rose-600 font-medium">2 DDQs overdue</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Expand Fleet CTA */}
          <div className="bg-gradient-to-r from-blue-50 via-violet-50 to-emerald-50 rounded-xl border border-blue-200/60 p-3 shadow-sm">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-6 h-6 rounded-lg bg-gradient-to-br from-blue-500 to-violet-500 flex items-center justify-center">
                  <Icon name="plus" className="w-3 h-3 text-white" strokeWidth={2} />
                </div>
                <div>
                  <div className="text-[11px] font-semibold text-slate-900">Expand Your Governed Fleet</div>
                  <div className="text-[9px] text-slate-500">Deploy use cases or connect frontier agents</div>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Link
                  to="/govern/agents"
                  className="px-2 py-1 bg-slate-600 hover:bg-slate-700 text-white text-[9px] font-medium rounded transition-colors"
                >
                  Registry
                </Link>
                <Link
                  to="/applications"
                  className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white text-[9px] font-medium rounded transition-colors"
                >
                  Deploy
                </Link>
                <Link
                  to="/aaas/aws-agents"
                  className="px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white text-[9px] font-medium rounded transition-colors"
                >
                  Connect
                </Link>
              </div>
            </div>
          </div>

          {/* Fleet Risk + Agentic Data & Tools - Side by side */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Fleet Risk View — Combined heatmap + rankings + KPIs */}
            <FleetRiskView
              useCaseRiskHeatmap={useCaseRiskHeatmap}
              useCaseRiskCategories={[...useCaseRiskCategories]}
              topRiskyUseCases={topRiskyUseCases}
              onOpenRisk={setOpenRisk}
              cellColor={cellColor}
              tooltipStyle={tooltipStyle}
              liveAgentData={liveAgentRiskData ?? undefined}
            />

            {/* Agentic Data & Tools - Derived from use cases */}
            <AgentDataToolsView
              useCases={useCases.map(uc => ({
                use_case_id: uc.use_case_id,
                name: uc.name,
                business_domain: uc.business_domain,
                ai_type: uc.ai_type,
                integration_depth: uc.integration_depth,
                status: uc.status,
              }))}
              guardrailCount={guardrailReadState === 'measured' ? effectiveGuardrailsActive : null}
              guardrailCountWhy={guardrailReadState === 'measured' ? null : guardrailUnmeasuredReason}
            />
          </div>

          {/* Agent Chain Analysis - Attack path style visualization */}
          <AgentChainVisualization
            useCases={useCases}
            // Null, not the `?? 0` floor. With a 0 here every chain lost its guardrail
            // node and its output node was downgraded to medium risk — a diagram asserting
            // "nothing filters this agent" from a template table nobody could read.
            activeGuardrailCount={guardrailReadState === 'measured' ? effectiveGuardrailsActive : null}
          />

          {/* `EmergencyControls` USED TO RENDER HERE, at the very bottom of the Overview.
              It has moved to the top of this tab — see the "Fleet controls" section above.
              Rationale, measured: this page's own subtitle promises "monitor posture,
              enforce policies, and respond to incidents", and two of those three were
              below 2,000px of posture reporting. The nine write endpoints this component
              reaches — including a live `iam:PutRolePolicy` Deny across every execution
              role in the fleet — were the least reachable thing on the control plane's
              own front door. Nothing about the component changed; only where it sits. */}

          {/* Data Source Info Panel */}
          <DataSourceInfo
            pageId="fleet"
            pageTitle="Fleet Overview"
            sources={getPageDataSources('fleet')}
          />
        </div>
        )}

      <RiskDrawer selection={openRisk} onClose={() => setOpenRisk(null)} />
    </GovernPageLayout>
  );
}
