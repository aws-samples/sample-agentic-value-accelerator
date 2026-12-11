/**
 * ReportsLanding - Enterprise GRC Reports & Assessments Hub
 *
 * Standalone top-level module for:
 * - Agent Control Assessments (multi-agent, design + operating effectiveness)
 * - Framework Compliance Reports (SR 26-2, NIST AI RMF, EU AI Act)
 * - Evidence Management (chain of custody, integrity verification)
 * - Attestation Workflows (multi-level sign-off)
 * - Trend Analysis (historical effectiveness)
 * - Remediation Playbooks
 *
 * This is NOT buried under Audit Trail - it's a first-class GRC capability.
 */

import { useState, useEffect, Suspense, lazy } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { Icon } from './icons';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import { useReportsDataSummary, complianceStripArm } from './operations/useReportsLiveData';
import { NOT_MEASURED } from './KpiProvenance';

// Lazy load the heavy components
const ReportsCenter = lazy(() => import('./operations/ReportsCenter'));
const AttestationWorkflow = lazy(() => import('./operations/AttestationWorkflow'));
const ControlTrends = lazy(() => import('./operations/ControlTrends'));
const RemediationPlaybooks = lazy(() => import('./operations/RemediationPlaybooks'));
const AgentResourceInventory = lazy(() => import('./operations/AgentResourceInventory'));
const FrameworkReportsModule = lazy(() => import('./operations/FrameworkReportsModule'));
const ReportsOverview = lazy(() => import('./operations/ReportsOverview'));

type ReportTab = 'overview' | 'assessments' | 'inventory' | 'attestation' | 'trends' | 'playbooks' | 'framework';

interface TabConfig {
  id: ReportTab;
  label: string;
  icon: string;
  description: string;
}

const TABS: TabConfig[] = [
  {
    id: 'overview',
    label: 'Overview',
    icon: 'squares-2x2',
    description: 'Estate-wide compliance posture and what needs attention',
  },
  {
    id: 'assessments',
    label: 'Control Assessments',
    icon: 'shield-check',
    description: 'Multi-agent control design & operating effectiveness',
  },
  {
    id: 'inventory',
    label: 'Resource Inventory',
    icon: 'cube-transparent',
    description: 'Full agent resource & control mapping',
  },
  {
    id: 'attestation',
    label: 'Attestation',
    icon: 'check-badge',
    description: 'Sign-off workflows & approval chains',
  },
  {
    id: 'trends',
    label: 'Trends & History',
    icon: 'chart-bar',
    description: 'Historical effectiveness analysis',
  },
  {
    id: 'playbooks',
    label: 'Remediation Playbooks',
    icon: 'book-open',
    description: 'Step-by-step remediation guides',
  },
  {
    id: 'framework',
    label: 'Framework Reports',
    icon: 'clipboard-document-list',
    description: 'SR 26-2, NIST AI RMF, EU AI Act, ISO 42001',
  },
];

function TabSkeleton() {
  return (
    <div className="animate-pulse space-y-6">
      <div className="h-8 bg-slate-200 rounded w-48" />
      <div className="grid grid-cols-4 gap-4">
        {[...Array(4)].map((_, i) => (
          <div key={i} className="h-24 bg-slate-200 rounded-xl" />
        ))}
      </div>
      <div className="h-96 bg-slate-200 rounded-xl" />
    </div>
  );
}

export default function ReportsLanding() {
  // URL-driven tab, mirroring RiskManagement's pattern. Without this, /govern/reports?tab=playbooks
  // silently landed on Overview, so nothing on this page could be deep-linked or shared - every
  // cross-link to a report tab had to be "go here then click that".
  const [searchParams, setSearchParams] = useSearchParams();
  const tabFromUrl = searchParams.get('tab') as ReportTab | null;
  const [activeTab, setActiveTabState] = useState<ReportTab>(
    tabFromUrl && TABS.some(t => t.id === tabFromUrl) ? tabFromUrl : 'overview'
  );

  // One-way URL->state, matching the precedent; activeTab is intentionally omitted from the deps.
  useEffect(() => {
    if (tabFromUrl && TABS.some(t => t.id === tabFromUrl) && tabFromUrl !== activeTab) {
      setActiveTabState(tabFromUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabFromUrl]);

  // Keeps the existing setActiveTab(tab) call shape, including ReportsOverview's onNavigate prop,
  // so every caller writes the URL without knowing it.
  const setActiveTab = (tab: ReportTab) => {
    setActiveTabState(tab);
    if (tab === 'overview') {
      searchParams.delete('tab');
    } else {
      searchParams.set('tab', tab);
    }
    setSearchParams(searchParams, { replace: true });
  };
  // Live cross-source summary (AgentCore, Guardrails, Deployments, Compliance,
  // Security, Risk, Fleet) — the header badge and strip reflect real source status.
  const { summary, loading: summaryLoading } = useReportsDataSummary();
  const liveSourceCount = summary.dataSources.filter(s => s.status === 'live').length;
  const totalSourceCount = summary.dataSources.length;
  /** Which compliance arm may render, decided by a pure exported function rather than by a
   *  chain of inline ternaries over nullable numbers. See `complianceStripArm`. */
  const complianceArm = complianceStripArm(summary);

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-[1600px] mx-auto px-6 py-8">
        {/* Header */}
        <Link to="/govern" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
          ← Govern
        </Link>

        <div className="flex items-end justify-between mt-3 mb-6">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">
                Reports & Assessments
              </h1>
              {summaryLoading ? null : liveSourceCount > 0
                ? <LiveDataBadge source={`${liveSourceCount}/${totalSourceCount} live sources`} detail="AgentCore, Guardrails, Deployments, Compliance, Security, Risk, Fleet" />
                : <MockDataBadge integration="Connect GRC, ITSM, and Audit systems" />}
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              Assessment and attestation, board-ready — control assessments, attestation workflows, and audit-grade compliance reports.
            </p>
            {/* THE WRAPPER CONDITION USED TO BE `liveSourceCount > 0`, AND THAT IS AN OR
                ACROSS SEVEN UNRELATED SOURCES. `liveSourceCount` counts how many of
                Bedrock Agents, Bedrock Guardrails, AVA Deployments, Compliance Frameworks,
                Security Posture, Risk Posture and Fleet Summary reported `live`. One of
                them being up admitted ALL of these figures, so a compliance pass rate
                could render on the strength of Fleet Summary's liveness — the single
                worst shape in this file, because the badge beside it truthfully says
                "1/7 live sources" while the number next to it borrows that 1.
                Each figure below now carries its own gate against its own source, so the
                strip renders whenever the reads have settled and says nothing it cannot
                attribute. */}
            {!summaryLoading && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-3 text-xs text-slate-500">
                {/* Deliberately NOT "N live agents". `summary.liveAgents` equals
                    `summary.totalAgents` by construction - every row the hook builds hardcodes
                    `isLive: true` - so "36 live agents" claimed a measurement that was really
                    just a row count, and would have kept claiming it if a seeded source were
                    ever added. The provenance is already carried honestly by the
                    LiveDataBadge above ("N/M live sources"); these two are plain inventory
                    counts and are labelled as such. See ReportsDataSummary.liveAgents. */}
                {/* EACH COUNT GATED ON ITS OWN SOURCES. These were admitted by
                    `liveSourceCount > 0` alone, so "0 agents · 0 guardrails" could render
                    on the strength of the compliance read. The flags say which reads
                    contributed — see ReportsDataSummary.agentInventoryMeasured. */}
                <span
                  title={summary.agentInventoryMeasured
                    ? 'At least one of agent discovery, the deployments table and the fleet summary answered. A FLOOR over the sources that did.'
                    : 'No agent source answered, so this is unknown rather than zero.'}
                >
                  <span className={`font-semibold ${summary.agentInventoryMeasured ? 'text-slate-700' : 'text-slate-400'}`}>
                    {summary.agentInventoryMeasured ? summary.totalAgents : NOT_MEASURED}
                  </span> agents
                </span>
                <span
                  title={summary.guardrailInventoryMeasured
                    ? 'From the guardrail telemetry read.'
                    : 'The guardrail telemetry read did not answer, so this is unknown rather than zero.'}
                >
                  <span className={`font-semibold ${summary.guardrailInventoryMeasured ? 'text-slate-700' : 'text-slate-400'}`}>
                    {summary.guardrailInventoryMeasured ? summary.totalGuardrails : NOT_MEASURED}
                  </span> guardrails
                </span>
                {/* This percentage is a pass rate over ASSESSED controls, not coverage of
                    the estate, so it must carry its denominator here. Unqualified it read
                    "100% avg compliance" beside "36 live agents" while 802 of 826 controls
                    had never been looked at - the single most misleading number on the page.
                    A 0/em-dash means nothing is attested yet, not that every control failed. */}
                {/* Needs the RATE as well as the denominator. `assessedControls` comes
                    from the framework list and `avgCompliancePct` from the posture read,
                    so "we know 24 controls were assessed" and "we know what fraction
                    passed" are two different measurements and can fail apart. */}
                {/* THE THIRD ARM WAS THE DEFECT, AND IT WAS THE ONE THAT ACTUALLY RENDERED.
                    It read "— compliance (0 of {totalControls} controls assessed)", which
                    looks like a careful withheld-figure arm and is not: the dash withholds
                    the RATE while the parenthetical publishes "0 of 826 assessed" as a
                    measured finding about the estate. On a store-unreachable posture read
                    — the route fails open into an empty in-memory attestation store — both
                    `assessedControls` and `avgCompliancePct` are zeros nobody measured, so
                    that arm was exactly where a failed read landed. It then sat under a
                    Live badge borrowed from six unrelated sources.
                    FOUR arms now, because "not read" and "read, nothing attested yet" are
                    different facts and the second is a legitimate measurement worth
                    publishing. `assessedControls` is `number | null` at source, so the
                    not-read case cannot be spelled with a 0 any more. */}
                {complianceArm === 'not-read' ? (
                  <span title="The compliance posture read did not answer, so neither the pass rate nor the assessed-control count was measured. A 0 here would be the absence of a read, not a finding that nothing is assessed.">
                    <span className="font-semibold text-slate-400">{NOT_MEASURED}</span> compliance
                    {' '}(posture not read)
                  </span>
                ) : complianceArm === 'rate' && summary.assessedControls !== null && summary.totalControls !== null && summary.avgCompliancePct !== null ? (
                  <span
                    title={
                      `${summary.avgCompliancePct}% of the ${summary.assessedControls} assessed controls pass. ` +
                      `${summary.totalControls - summary.assessedControls} of ${summary.totalControls} controls ` +
                      `are not assessed and are excluded from this rate` +
                      (summary.autoDetectedControls !== null && summary.autoDetectedControls > 0
                        ? `. ${summary.autoDetectedControls} of the ${summary.assessedControls} were set by auto-detection, not human attestation.`
                        : '.')
                    }
                  >
                    <span className="font-semibold text-slate-700">{summary.avgCompliancePct}%</span>{' '}
                    of {summary.assessedControls} assessed controls pass
                    <span className="text-slate-400">
                      {' '}({summary.assessedControls} of {summary.totalControls} assessed
                      {summary.autoDetectedControls !== null && summary.autoDetectedControls > 0
                        ? `, ${summary.autoDetectedControls} auto-detected`
                        : ''})
                    </span>
                  </span>
                ) : complianceArm === 'rate-unmeasured' ? (
                  <span title="Controls are assessed but the pass rate did not arrive, so no rate was measured. This is not a finding that controls are failing.">
                    <span className="font-semibold text-slate-700">{NOT_MEASURED}</span> compliance
                    {' '}({summary.assessedControls} of {summary.totalControls} assessed, pass rate not measured)
                  </span>
                ) : (
                  /* Reached only when the posture WAS read and reported zero assessed
                     controls. That is a real measurement — the estate genuinely has no
                     attestations — so the denominator is publishable here. */
                  <span title="The compliance posture was read and reports no attested controls. This is a measured zero, not a failed read.">
                    <span className="font-semibold text-slate-700">{NOT_MEASURED}</span> compliance
                    {' '}(0 of {summary.totalControls} controls assessed)
                  </span>
                )}
                {/* Named precisely: this is Security Hub findings PLUS risk-register entries
                    (useReportsLiveData:584), NOT failing compliance controls. Sitting
                    unqualified beside the compliance figure, "447 findings" read as 447
                    control failures, which contradicted the Overview's failing-control count. */}
                {/* A FLOOR, and it says so. The header badge above already reports
                    "N/M live sources"; this number is summed over only TWO of those
                    sources, so when one of the two is missing the figure here was
                    strictly lower than the estate while reading as a complete count —
                    the badge was honest and the number beside it was not. */}
                {summary.totalFindings === null ? (
                  <span title="Neither the Security Posture nor the Risk Posture read answered, so no findings were counted. This is not a finding of zero.">
                    <span className="font-semibold text-slate-700">—</span> security &amp; risk findings
                    {' '}(not measured)
                  </span>
                ) : (
                  <span
                    title={
                      `Security Hub findings plus risk-register entries, counted over ` +
                      `${summary.findingSourcesMeasured} of ${summary.findingSourcesTotal} finding sources. ` +
                      (summary.findingSourcesMeasured < summary.findingSourcesTotal
                        ? `At least this many — the other source did not answer, so the real total can only be higher. `
                        : '') +
                      `These are not compliance control failures — the Overview tab reports those separately.`
                    }
                  >
                    <span className="font-semibold text-slate-700">
                      {summary.findingSourcesMeasured < summary.findingSourcesTotal ? '≥' : ''}
                      {summary.totalFindings}
                    </span> security &amp; risk findings ({summary.criticalFindings} critical)
                    {summary.findingSourcesMeasured < summary.findingSourcesTotal && (
                      <span className="text-slate-400">
                        {' '}({summary.findingSourcesMeasured} of {summary.findingSourcesTotal} finding sources)
                      </span>
                    )}
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition">
              <Icon name="cog-6-tooth" className="w-4 h-4" />
              Settings
            </button>
            {/* Deliberately de-emphasised rather than removed: it competed visually with the
                per-tab "Export Report" button, which is the one that actually works. Kept
                visible so the planned capability is discoverable, styled as unavailable. */}
            <button
              type="button"
              disabled
              title="Export Package would bundle every tab's report into one archive. Not yet available — use Export Report within a tab."
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-400 bg-white border border-dashed border-slate-300 rounded-lg cursor-not-allowed"
            >
              <Icon name="document-arrow-down" className="w-4 h-4" />
              Export Package
              <span className="text-[10px] font-semibold uppercase tracking-wide bg-slate-100 text-slate-400 px-1.5 py-0.5 rounded">Planned</span>
            </button>
          </div>
        </div>

        {/* Tab Navigation */}
        <div className="border-b border-slate-200 mb-6">
          <div className="flex gap-1">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-2 px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === tab.id
                    ? 'border-indigo-600 text-indigo-600'
                    : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
                }`}
              >
                <Icon name={tab.icon as any} className="w-4 h-4" />
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab Content */}
        <Suspense fallback={<TabSkeleton />}>
          {activeTab === 'overview' && <ReportsOverview onNavigate={setActiveTab} />}
          {activeTab === 'assessments' && <ReportsCenter />}
          {activeTab === 'inventory' && <AgentResourceInventory />}
          {activeTab === 'attestation' && <AttestationWorkflow />}
          {activeTab === 'trends' && <ControlTrends />}
          {activeTab === 'playbooks' && <RemediationPlaybooks />}
          {activeTab === 'framework' && <FrameworkReportsModule />}
        </Suspense>
      </div>
    </div>
  );
}
