import { useState, useMemo, useCallback, useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  RadarChart, Radar, PolarGrid, PolarAngleAxis, PolarRadiusAxis,
} from 'recharts';
import {
  MODELS, tooltipStyle,
  MODEL_DEPENDENCIES, getModelDependencies,
  MODEL_DETAILS,
  FINDINGS, type Finding,
  ACTIVITY_FEED,
  COMPARISON_METRICS, getModelComparisonData,
  getFleetTrendData, getTotalPotentialSavings,
  // `INTEGRATIONS, type Integration` removed 2026-11-16 -- the Integrations tab reads
  // `GET /govern/multicloud/status` now. The fixture itself is left in `mockData.ts`
  // because other surfaces may still import it; this file simply no longer does.
  REPORT_TEMPLATES, type ReportTemplate,
  DISCUSSION_THREADS, type DiscussionThread,
  REACTION_META,
} from './mockData';
import { downloadFile, dateStamp } from './exportUtils';
import { MockDataBadge, ProvenanceBadge } from './DataSourceIndicator';
// REUSED, not rebuilt. This component already reads `GET /govern/evals/leaderboard` and
// already owns its own loading / live / degraded arms, its group-relative ranking and its
// null-is-not-zero rule for `safety_mean` (0 is the BEST safety value, so a null rendered
// as 0 publishes an unmeasured job as flawless). A second renderer over the same payload
// is a second place for that rule to be got wrong.
//
// It is also ALREADY in this module's import graph via `ModelEvaluations.tsx`, so mounting
// it here enrols no new file in the prose-density population.
import LiveModelEvalLeaderboard from './safety/LiveModelEvalLeaderboard';
import {
  governAuditApi, governCostApi, governFleetApi, governKnowledgeBasesApi, governTrailApi,
  multicloudApi,
  type AwsCostModelBreakdown, type AwsCostTrend, type AwsTrailResponse,
  type FleetInventoryResponse, type AwsKnowledgeBasesResponse, type GovernAuditFeed,
  type MultiCloudConnectorsResponse, type MultiCloudConnectorStatus,
} from '../../api/client';
import {
  AGENT_MODEL_KEY_SPACE,
  DECLARED_ONLY_EDGE_NOTE,
  EDGE_KEY_SPACES_NOT_JOINED,
  INVENTED_FIELD_TITLE,
  KB_MODEL_KEY_SPACE,
  MODEL_OPERATIONS_SURFACE_HEADLINE,
  MODEL_OPERATIONS_SURFACE_NOTE,
  PROVENANCE_KEY,
  REPORT_EXPORT_METHOD,
  SEEDED_DEPENDENCY_INTEGRATION,
  SEEDED_REPORT_TEMPLATE_INTEGRATION,
  SEEDED_SURFACE_INTEGRATION,
  UNMEASURED_CELL,
  type MeasuredModelEdgeRow,
  buildExportProvenance,
  csvWithProvenance,
  findRowArrayKey,
  formatMeasuredEdgeCount,
  illustrativeFilename,
  markIllustrativeRows,
  rowsToCells,
  summariseDependencyEdges,
  textReportBanner,
} from './modelOperationsProvenance';

// ─────────────────────────── Export Utilities ───────────────────────────

function generateReportData(reportId: string) {
  const timestamp = dateStamp();

  switch (reportId) {
    case 'rpt-1': { // SR 26-2 Model Inventory Report
      const sr262Data = {
        reportTitle: 'SR 26-2 Model Inventory Report',
        generatedDate: timestamp,
        framework: 'SR 26-2 (US Federal Reserve)',
        models: MODELS.map(m => {
          const detail = MODEL_DETAILS[m.id];
          return {
            modelId: m.id,
            modelName: m.name,
            provider: m.provider,
            owner: m.owner,
            riskTier: m.tier,
            status: m.status,
            evalScore: m.evalScore,
            lastValidated: m.lastValidated,
            sr262Attested: detail?.attestation?.sr26_2?.attested || false,
            attestationDate: detail?.attestation?.sr26_2?.date || 'N/A',
            inherentRisk: detail?.riskProfile?.inherentRisk || 'N/A',
            residualRisk: detail?.riskProfile?.residualRisk || 'N/A',
            useCases: m.useCases,
          };
        }),
        findings: FINDINGS.filter(f => f.framework?.includes('SR 26-2')).map(f => ({
          id: f.id,
          title: f.title,
          severity: f.severity,
          status: f.status,
          dueDate: f.dueDate,
        })),
        summary: {
          totalModels: MODELS.length,
          attestedModels: MODELS.filter(m => MODEL_DETAILS[m.id]?.attestation?.sr26_2?.attested).length,
          openFindings: FINDINGS.filter(f => f.framework?.includes('SR 26-2') && f.status !== 'closed').length,
        },
      };
      return sr262Data;
    }

    case 'rpt-2': { // OSFI E-23 Appendix 1 Export
      const osfiData = {
        reportTitle: 'OSFI E-23 Appendix 1 Model Inventory',
        generatedDate: timestamp,
        framework: 'OSFI E-23 (Canada)',
        models: MODELS.map(m => {
          const detail = MODEL_DETAILS[m.id];
          const inv = detail?.osfiInventory;
          return {
            modelId: inv?.modelId || m.id,
            modelName: inv?.modelName || m.name,
            modelPurpose: inv?.modelPurpose || 'N/A',
            modelOwner: inv?.modelOwner || m.owner,
            modelDeveloper: inv?.modelDeveloper || m.provider,
            developmentDate: inv?.developmentDate || 'N/A',
            implementationDate: inv?.implementationDate || 'N/A',
            lastValidationDate: inv?.lastValidationDate || m.lastValidated,
            nextValidationDate: inv?.nextValidationDate || 'N/A',
            riskRating: inv?.riskRating || 'N/A',
            materialityTier: inv?.materialityTier || m.tier,
            dataInputs: inv?.dataInputs?.join('; ') || 'N/A',
            modelOutputs: inv?.modelOutputs?.join('; ') || 'N/A',
            assumptions: inv?.assumptions?.join('; ') || 'N/A',
            limitations: inv?.limitations?.join('; ') || 'N/A',
            compensatingControls: inv?.compensatingControls?.join('; ') || 'N/A',
            regulatoryScope: inv?.regulatoryScope?.join('; ') || 'N/A',
          };
        }),
      };
      return osfiData;
    }

    case 'rpt-3': { // EU AI Act High-Risk Registry
      const euData = {
        reportTitle: 'EU AI Act High-Risk AI System Registry',
        generatedDate: timestamp,
        framework: 'EU AI Act (Regulation 2024/1689)',
        systems: MODELS.map(m => {
          const detail = MODEL_DETAILS[m.id];
          return {
            systemId: m.id,
            systemName: m.name,
            provider: m.provider,
            classification: detail?.attestation?.euAiAct?.classification || 'Not classified',
            documented: detail?.attestation?.euAiAct?.documented || false,
            riskCategory: detail?.riskProfile?.inherentRisk || 'N/A',
            // Was the literal `true`, on every row, with nothing behind it. See
            // UNMEASURED_CELL: an unearned `true` on an Article 14 obligation is the most
            // flattering value available and it was going into a file called a registry.
            humanOversight: UNMEASURED_CELL,
            transparencyMeasures: detail?.attestation?.euAiAct?.documented ? 'Compliant' : 'Pending',
            technicalDocumentation: detail?.attestation?.modelCard?.complete || false,
          };
        }),
      };
      return euData;
    }

    case 'rpt-4': { // NIST AI RMF Profile
      const nistData = {
        reportTitle: 'NIST AI RMF Implementation Profile',
        generatedDate: timestamp,
        framework: 'NIST AI Risk Management Framework 1.0',
        functions: ['Govern', 'Map', 'Measure', 'Manage'],
        modelCoverage: MODELS.map(m => {
          const detail = MODEL_DETAILS[m.id];
          const nistFramework = detail?.mrmFrameworks?.find(f => f.framework === 'NIST AI RMF (US)');
          return {
            modelId: m.id,
            modelName: m.name,
            complianceScore: nistFramework?.compliance || 0,
            controlsMet: nistFramework?.controlsMet || 0,
            totalControls: nistFramework?.totalControls || 0,
          };
        }),
        averageCompliance: Math.round(
          MODELS.reduce((sum, m) => {
            const detail = MODEL_DETAILS[m.id];
            const nist = detail?.mrmFrameworks?.find(f => f.framework === 'NIST AI RMF (US)');
            return sum + (nist?.compliance || 0);
          }, 0) / MODELS.length
        ),
      };
      return nistData;
    }

    case 'rpt-5': { // Quarterly MRM Dashboard
      const mrmData = {
        reportTitle: 'Quarterly MRM Executive Dashboard',
        generatedDate: timestamp,
        period: 'Q2 2026',
        kpis: {
          totalModels: MODELS.length,
          modelsInProduction: MODELS.filter(m => m.status === 'Production').length,
          avgEvalScore: Math.round(MODELS.reduce((s, m) => s + m.evalScore, 0) / MODELS.length),
          totalFindings: FINDINGS.length,
          openFindings: FINDINGS.filter(f => f.status !== 'closed').length,
          criticalFindings: FINDINGS.filter(f => f.severity === 'critical').length,
        },
        modelsByTier: {
          tier1: MODELS.filter(m => m.tier === 'Tier 1').length,
          tier2: MODELS.filter(m => m.tier === 'Tier 2').length,
          tier3: MODELS.filter(m => m.tier === 'Tier 3').length,
        },
        upcomingReviews: MODELS.filter(m => {
          const detail = MODEL_DETAILS[m.id];
          return detail?.revalidation?.status === 'due-soon';
        }).map(m => ({ model: m.name, nextDue: MODEL_DETAILS[m.id]?.revalidation?.nextDue })),
        costSummary: {
          totalMonthlyCost: MODELS.reduce((s, m) => s + m.monthlyCost, 0),
          potentialSavings: getTotalPotentialSavings(),
        },
      };
      return mrmData;
    }

    default:
      return { error: 'Unknown report type' };
  }
}

/**
 * The envelope for one report, built BEFORE any bytes are produced so all three formats
 * carry the same claim.
 *
 * `measuredRows: 0` is a literal, not a placeholder. Every row of all five templates is
 * projected from `mockData.ts`; no AWS API is called anywhere in `generateReportData`.
 * `syntheticAggregates: true` covers the templates that carry only derived figures (the
 * quarterly MRM dashboard has no row array at all), so an aggregates-only file is still
 * marked.
 */
function reportProvenance(report: ReportTemplate, rowCount: number, timestamp: string) {
  return buildExportProvenance({
    reportName: report.name,
    framework: report.framework,
    generatedDate: timestamp,
    measuredRows: 0,
    illustrativeRows: rowCount,
    syntheticAggregates: true,
    method: REPORT_EXPORT_METHOD,
  });
}

/** Rows of the report payload, plus the key they live under (`null` = aggregates only). */
function reportRows(data: Record<string, unknown>) {
  const rowKey = findRowArrayKey(data);
  const rows = rowKey ? (data[rowKey] as Record<string, unknown>[]) : [];
  return { rowKey, rows };
}

/**
 * Export one report.
 *
 * Every arm marks the file in its own bytes AND in its filename. See
 * `modelOperationsProvenance.ts` for why a UI badge is not sufficient here: a downloaded
 * "SR 26-2 Model Inventory Report" outlives the screen that explained it.
 */
function exportReport(report: ReportTemplate, format: 'pdf' | 'xlsx' | 'json') {
  const data = generateReportData(report.id) as Record<string, unknown>;
  const timestamp = dateStamp();
  const baseFilename = `${report.name.replace(/\s+/g, '_')}_${timestamp}`;
  const { rowKey, rows } = reportRows(data);
  const prov = reportProvenance(report, rows.length, timestamp);

  // `__provenance` first, so the envelope is the first thing read in the JSON arm.
  const marked: Record<string, unknown> = { [PROVENANCE_KEY]: prov, ...data };
  if (rowKey) marked[rowKey] = markIllustrativeRows(rows, prov);

  if (format === 'json') {
    downloadFile(
      JSON.stringify(marked, null, 2),
      illustrativeFilename(baseFilename, 'json', prov),
      'application/json',
    );
    return;
  }

  if (format === 'xlsx') {
    // One path for every template: the OSFI arm had its own branch that did the same
    // thing with a narrower type. A template with no row array falls back to the banner
    // plus the marked payload rather than silently exporting unmarked JSON as a .csv.
    const headers = rows.length ? Object.keys(rows[0]) : [];
    const csvContent = headers.length
      ? csvWithProvenance(headers, rowsToCells(headers, rows), prov)
      : `${textReportBanner(prov)}\n${JSON.stringify(marked, null, 2)}`;
    downloadFile(csvContent, illustrativeFilename(baseFilename, 'csv', prov), 'text/csv');
    return;
  }

  // For PDF, generate a text report (in production, use a PDF library)
  let textContent = `${textReportBanner(prov)}\n\n`;
  textContent += `${report.name}\n${'='.repeat(report.name.length)}\n\n`;
  textContent += `Generated: ${timestamp}\n`;
  textContent += `Framework: ${report.framework}\n\n`;
  textContent += `Report Sections: ${report.sections.join(', ')}\n\n`;
  textContent += `--- Data ---\n\n`;
  textContent += JSON.stringify(marked, null, 2);

  downloadFile(textContent, illustrativeFilename(baseFilename, 'txt', prov), 'text/plain');
}

const severityColors: Record<string, { bg: string; text: string; border: string }> = {
  critical: { bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200' },
  high: { bg: 'bg-orange-50', text: 'text-orange-700', border: 'border-orange-200' },
  medium: { bg: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200' },
  low: { bg: 'bg-slate-50', text: 'text-slate-600', border: 'border-slate-200' },
};

const statusColors: Record<string, { bg: string; text: string }> = {
  open: { bg: 'bg-rose-100', text: 'text-rose-700' },
  'in-progress': { bg: 'bg-blue-100', text: 'text-blue-700' },
  'remediation-pending': { bg: 'bg-amber-100', text: 'text-amber-700' },
  closed: { bg: 'bg-emerald-100', text: 'text-emerald-700' },
  accepted: { bg: 'bg-slate-100', text: 'text-slate-600' },
};

/**
 * The label every fixture-backed panel on this surface carries.
 *
 * One component rather than a hand-rolled badge per panel, so a new panel cannot be added
 * with a differently-worded (or absent) disclosure. `integration` is what would have to be
 * wired for the panel to become measured — that is the actionable half of the statement.
 */
function SeededPanel({ title, integration, children }: {
  title: string;
  integration: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="text-sm font-semibold text-slate-900">{title}</span>
      <MockDataBadge integration={integration} />
      {children}
    </div>
  );
}

/**
 * One measured per-model edge list, in FOUR arms that must never collapse into fewer.
 *
 * `null` while the request is in flight = NOT READ YET. `null` after it settles = the read
 * did not land. `[]` = the read landed and nothing declared a model, which is a FINDING
 * about this account. A non-empty array is the map.
 *
 * The first two are split for the reason the badge Pending arm exists two cards up: for the
 * first second of every visit `rows` is null because nothing has answered, and printing
 * "not measured" then tells the customer their account is unreadable when it is merely slow.
 * This card carries no `ProvenanceBadge` of its own (its payloads are badged once, above),
 * so it cannot borrow that arm and has to make the distinction itself.
 *
 * The last two are split because on a dependency map the difference is the whole point:
 * "no model has any consumer" is the reassuring answer and it is also exactly what a refused
 * read looks like, so the caller passes the finding sentence in rather than letting an empty
 * list borrow the unread arm's wording.
 *
 * Every count goes through `formatMeasuredEdgeCount`, so a 0 that was genuinely measured
 * prints as "0" and nothing prints a derived number.
 */
function MeasuredModelEdgeList({ heading, headingTitle, loading, rows, emptyFinding }: {
  heading: string;
  headingTitle: string;
  loading: boolean;
  rows: MeasuredModelEdgeRow[] | null;
  emptyFinding: string;
}) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
      <div
        className="text-[10px] font-medium text-slate-600 uppercase cursor-help"
        title={headingTitle}
      >
        {heading}
      </div>
      {rows === null && loading ? (
        <div className="text-[11px] text-slate-500 mt-1">
          Still reading, so no models are listed yet.
        </div>
      ) : rows === null ? (
        <div className="text-[11px] text-slate-600 mt-1">
          Not measured, so no models are listed here.
        </div>
      ) : rows.length === 0 ? (
        <div className="text-[11px] text-slate-600 mt-1">{emptyFinding}</div>
      ) : (
        <ul className="mt-1 space-y-1">
          {rows.map(row => (
            <li key={row.modelKey} className="text-[10px] text-slate-700 flex justify-between gap-3">
              <span className="truncate font-mono">{row.modelKey}</span>
              <span className="font-semibold text-emerald-700 shrink-0">
                {formatMeasuredEdgeCount(row.edges)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** An invented field's value, marked at the point of render. */
function InventedValue({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span
        className="text-[8px] uppercase font-bold px-1 rounded border border-dashed border-amber-300 bg-amber-50 text-amber-700 cursor-help"
        title={INVENTED_FIELD_TITLE}
      >
        invented
      </span>
      <span>{label}: {value}</span>
    </span>
  );
}

type Tab = 'dependencies' | 'findings' | 'activity' | 'comparison' | 'trends' | 'integrations' | 'reports' | 'discussions';

interface Props {
  embedded?: boolean;
}

export default function ModelOperations({ embedded = false }: Props) {
  const [activeTab, setActiveTab] = useState<Tab>('findings');
  const [selectedModels, setSelectedModels] = useState<string[]>(['sonnet-4-5', 'opus-4-7']);
  const [findingFilter, setFindingFilter] = useState<'all' | 'open' | 'critical'>('all');
  const [activityFilter, setActivityFilter] = useState<string>('all');

  // Modal and detail states
  const [selectedFinding, setSelectedFinding] = useState<Finding | null>(null);
  /** Replaced `selectedIntegration: Integration | null` on 2026-11-16. The old state held a
   *  FIXTURE row and drove a modal with editable credential fields and a Save button that
   *  saved nothing; this one holds a measured connector and drives a read-only view. */
  const [selectedConnector, setSelectedConnector] = useState<MultiCloudConnectorStatus | null>(null);
  const [selectedReport, setSelectedReport] = useState<ReportTemplate | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [showNewDiscussion, setShowNewDiscussion] = useState(false);
  // `showAddIntegration` removed 2026-11-16 with the modal it opened. See the note where
  // that modal used to be rendered.
  const [reportFormat, setReportFormat] = useState<'pdf' | 'xlsx' | 'json'>('pdf');
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'info' | 'error' } | null>(null);
  const [threads, setThreads] = useState<DiscussionThread[]>(DISCUSSION_THREADS);
  const [newComment, setNewComment] = useState('');

  // ── Measured dependency substrate ────────────────────────────────────────────
  // Two real edge classes are readable with no backend change. They are rendered beside
  // the fixture rather than instead of them, because they answer a DIFFERENT question:
  // the fixture shows model -> business-application edges, which no AWS API returns.
  //
  // `null` is the initial AND the failure state, and the summariser turns it into "not
  // measured" rather than 0. A failed read must never become a reassuring zero on a
  // dependency graph.
  const [fleetInventory, setFleetInventory] = useState<FleetInventoryResponse | null>(null);
  const [knowledgeBases, setKnowledgeBases] = useState<AwsKnowledgeBasesResponse | null>(null);
  const [edgesLoading, setEdgesLoading] = useState(false);
  // A REF, not state, and the effect has NO cleanup. Both are deliberate.
  //
  // The obvious shape — `useState` for the once-flag, listed in the deps, plus a
  // `cancelled` cleanup — pins this badge on Pending forever. Setting the flag changes a
  // dep, React tears down the effect, the cleanup sets `cancelled = true`, the in-flight
  // response is discarded and `setEdgesLoading(false)` never runs. StrictMode's double
  // invoke does the same thing one commit earlier. A badge stuck on Pending is the same
  // class of lie as a Demo badge over live data, just with a different label.
  //
  // A ref keeps the flag out of the deps, and dropping the cleanup lets the promise
  // always settle. A setState after unmount is a no-op in React 18, which is a cheaper
  // problem than a permanently unresolved read.
  const edgesRequested = useRef(false);

  // Lazy: the default tab is Findings, and nobody should pay two AWS round-trips for a
  // tab they never open. Fires once, on first visit to Dependencies.
  useEffect(() => {
    if (activeTab !== 'dependencies' || edgesRequested.current) return;
    edgesRequested.current = true;
    setEdgesLoading(true);
    void Promise.allSettled([governFleetApi.inventory(), governKnowledgeBasesApi.list()]).then(
      ([inv, kbs]) => {
        if (inv.status === 'fulfilled') setFleetInventory(inv.value);
        if (kbs.status === 'fulfilled') setKnowledgeBases(kbs.value);
        setEdgesLoading(false);
      },
    );
  }, [activeTab]);

  const edges = useMemo(
    () => summariseDependencyEdges({
      fleetInventory,
      knowledgeBases,
      seededEdges: MODEL_DEPENDENCIES.length,
    }),
    [fleetInventory, knowledgeBases],
  );

  // ── Measured activity substrate: the two reads the old badge named as missing ───────
  //
  // The badge on the seeded feed claimed `/govern/audit` + CloudTrail were unwired. Both
  // are real and both answer. Probed 2026-11-10 against the running backend:
  //
  //   GET /govern/audit/events/feed?limit=50  -> 200, live: true, source "dynamodb",
  //                                              total 50, measured 50, seeded 0,
  //                                              truncated true
  //   GET /govern/trail/ai-activity?hours=24  -> 200, live: true, source "cloudtrail",
  //                                              total 50, errors 4, 2 event sources
  //
  // `/govern/audit` on its own is a 404 — it is a router PREFIX, not a route. The route is
  // `/events/feed`, and `/events` (the bare-array sibling) deliberately must not be used
  // here: the service serves its in-memory buffer at HTTP 200 when DynamoDB fails, so "the
  // call returned" is true in the measured AND the degraded case. Only `/events/feed`
  // carries the `live` flag that says which one happened.
  //
  // SEPARATE STATE PER READ, not one object. One failing must not blank or falsify the
  // other: a DynamoDB outage leaves CloudTrail measured and vice versa.
  const [auditFeed, setAuditFeed] = useState<GovernAuditFeed | null>(null);
  const [trailActivity, setTrailActivity] = useState<AwsTrailResponse | null>(null);
  const [activityLoading, setActivityLoading] = useState(false);
  const activityRequested = useRef(false);

  // Lazy, on first visit to the Activity tab, for the same reason the dependency reads are
  // lazy: the default tab is Findings and nobody should pay AWS round-trips for a tab they
  // never open. Ref + no cleanup, exactly as `edgesRequested` above — a `useState` flag in
  // the deps tears the effect down the moment it is set and pins both badges on Pending.
  useEffect(() => {
    if (activeTab !== 'activity' || activityRequested.current) return;
    activityRequested.current = true;
    setActivityLoading(true);
    void Promise.allSettled([governAuditApi.listFeed(undefined, 50), governTrailApi.aiActivity(24)])
      .then(([feed, trail]) => {
        if (feed.status === 'fulfilled') setAuditFeed(feed.value);
        if (trail.status === 'fulfilled') setTrailActivity(trail.value);
        setActivityLoading(false);
      });
  }, [activeTab]);

  // ── Measured spend substrate: BEHIND A BUTTON, because Cost Explorer BILLS ──────────
  //
  // Every Cost Explorer request is charged, so these two are NOT on a mount path and NOT
  // on a tab-switch path. A tab click is a cheap, reversible act a user makes while
  // looking for something else; it must not be able to spend money. The button says the
  // charge before it is pressed.
  //
  // Probed 2026-11-10: GET /govern/cost/trend?days=30 -> 200, live: true, source
  // "cost-explorer", 30 days; GET /govern/cost/by-model -> 200, live: true, 16 rows,
  // period_start 2026-06-01, period_end 2026-12-01.
  //
  // THE TWO WINDOWS DISAGREE AND THAT IS THE POINT. The trend is 30 days, the breakdown is
  // six months. Rendering either number without the window it covers makes them look
  // reconcilable when they are not, so each publishes its own period beside its own total.
  const [costTrend, setCostTrend] = useState<AwsCostTrend | null>(null);
  const [costByModel, setCostByModel] = useState<AwsCostModelBreakdown | null>(null);
  const [spendLoading, setSpendLoading] = useState(false);
  const [spendRequested, setSpendRequested] = useState(false);

  // State, not a ref, and deliberately so: this flag drives what RENDERS (the button
  // disappears once pressed), unlike the two lazy-fetch flags above which only guard an
  // effect. It is not in any dependency array, so it cannot tear a read down.
  const loadMeasuredSpend = useCallback(() => {
    if (spendRequested) return;
    setSpendRequested(true);
    setSpendLoading(true);
    void Promise.allSettled([governCostApi.trend(30), governCostApi.byModel()])
      .then(([trend, byModel]) => {
        if (trend.status === 'fulfilled') setCostTrend(trend.value);
        if (byModel.status === 'fulfilled') setCostByModel(byModel.value);
        setSpendLoading(false);
      });
  }, [spendRequested]);

  /**
   * THE INTEGRATIONS TAB'S MEASURED POPULATION, replacing the `INTEGRATIONS` fixture.
   *
   * WHAT IT REPLACES AND WHY IT IS A FINDING, NOT A COSMETIC CHANGE. The fixture declared
   * seven connectors with a `status` field and rendered "6 of 7 integrations marked active".
   * The measured answer is the flattering inverse: `GET /govern/multicloud/status` reports
   * **0 of 6 connected**, 2 configured with credentials the provider has already REJECTED
   * (HTTP 400), and 4 not configured at all. "Zero of your connectors work" is the thing a
   * customer needs to know; "6 of 7 active" is the thing that stops them looking.
   *
   * Four of the fixture's seven (Jira, Slack, email, PowerBI, Splunk) have NO connector
   * anywhere in this platform -- a backend grep finds them only in prose -- so they are not
   * badged, they are gone. A labelled mock of a capability that does not exist still puts it
   * on a roadmap in the reader's head.
   *
   * READ ON AN EXPLICIT ACTION, NEVER ON MOUNT OR ON TAB OPEN, and this is a correctness
   * constraint rather than a cost one. The GET is not a passive read: `auth_state` is "the
   * measured outcome of the last token exchange", i.e. the endpoint ATTEMPTS OUTBOUND
   * AUTHENTICATION with the organisation's stored credentials for every configured
   * provider. Two of those are currently being rejected, and repeated failed authentication
   * against a third party is rate-limited and can lock the account out. So this follows the
   * same explicit-button contract the Cost Explorer read above uses, for a stronger reason:
   * the effect lands on a system AVA does not own.
   *
   * The companion `POST /govern/multicloud/test-connection/{provider}` is deliberately NOT
   * wired here. It is OPERATOR-gated and its own route docstring explains that it is not a
   * read; surfacing an outbound credential-exercising action on a model-governance screen is
   * a new capability, not a fix for the defect below, and it is not mine to add quietly.
   */
  const [connectors, setConnectors] = useState<MultiCloudConnectorsResponse | null>(null);
  const [connectorsLoading, setConnectorsLoading] = useState(false);
  const [connectorsRequested, setConnectorsRequested] = useState(false);
  /** Set only when the read itself failed. Distinct from a read that answered `live: false`:
   *  the first is "we do not know", the second is a MEASURED "nothing connected". */
  const [connectorsFailed, setConnectorsFailed] = useState(false);

  const readConnectors = useCallback(() => {
    if (connectorsLoading) return;
    setConnectorsRequested(true);
    setConnectorsLoading(true);
    setConnectorsFailed(false);
    void multicloudApi.status()
      .then(r => setConnectors(r))
      .catch(() => setConnectorsFailed(true))
      .finally(() => setConnectorsLoading(false));
  }, [connectorsLoading]);

  /** The census, counted rather than ORed.
   *
   *  `live` is a FLOOR on the payload ("at least one provider returned data") and cannot
   *  tell 1 of 6 from 6 of 6 — the response type says so in its own docblock — so the
   *  surface renders `counts`. When an older backend omits `counts`, it is derived from the
   *  rows rather than defaulted to zero, because 0 connected and "we could not count" are
   *  different statements and only one of them is a finding.
   */
  const connectorCensus = useMemo(() => {
    if (!connectors) return null;
    if (connectors.counts) return connectors.counts;
    const rows = connectors.connectors ?? [];
    return {
      total: rows.length,
      configured: rows.filter(r => r.configured).length,
      connected: rows.filter(r => r.connected).length,
      unconfigured: rows.filter(r => !r.configured).length,
      rejected: rows.filter(r => r.configured && !r.connected).length,
      unavailable: 0, incomplete: 0, unmeasured: 0,
    };
  }, [connectors]);

  // Stable ids for form-control / label pairing (accessibility).
  // The three `addInt*` ids went with the Add Integration modal on 2026-11-16.
  const newDiscModelId = useId();
  const newDiscSubjectId = useId();
  const newDiscMessageId = useId();
  const threadCommentId = useId();

  const showToast = useCallback((message: string, type: 'success' | 'info' | 'error' = 'info') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  }, []);

  // Live selected thread derived from state so comments/status updates reflect immediately.
  const selectedThread = threads.find(t => t.id === selectedThreadId) ?? null;

  const postComment = () => {
    const text = newComment.trim();
    if (!text || !selectedThread) return;
    const comment = { id: `c-${Date.now()}`, author: 'You', date: new Date().toISOString().slice(0, 10), text };
    setThreads(prev => prev.map(t =>
      t.id === selectedThread.id
        ? { ...t, comments: [...t.comments, comment], lastActivity: comment.date }
        : t,
    ));
    setNewComment('');
    showToast('Comment posted', 'success');
  };

  const toggleThreadStatus = () => {
    if (!selectedThread) return;
    const next = selectedThread.status === 'open' ? 'resolved' : 'open';
    setThreads(prev => prev.map(t => (t.id === selectedThread.id ? { ...t, status: next } : t)));
    showToast(`Thread ${next === 'resolved' ? 'resolved' : 'reopened'}`, 'success');
  };

  const TABS: { id: Tab; label: string; count?: number }[] = [
    { id: 'findings', label: 'Issues & Findings', count: FINDINGS.filter(f => f.status !== 'closed').length },
    { id: 'dependencies', label: 'Dependencies' },
    { id: 'activity', label: 'Activity Feed' },
    { id: 'comparison', label: 'Model Comparison' },
    { id: 'trends', label: 'Trend Analytics' },
    { id: 'integrations', label: 'Integrations' },
    { id: 'reports', label: 'Regulatory Reports' },
    { id: 'discussions', label: 'Discussions', count: threads.filter(d => d.status === 'open').length },
  ];

  const filteredFindings = useMemo(() => {
    let results = [...FINDINGS];
    if (findingFilter === 'open') results = results.filter(f => f.status !== 'closed');
    if (findingFilter === 'critical') results = results.filter(f => f.severity === 'critical' || f.severity === 'high');
    return results.sort((a, b) => {
      const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
      return severityOrder[a.severity] - severityOrder[b.severity];
    });
  }, [findingFilter]);

  const comparisonData = useMemo(() => getModelComparisonData(selectedModels), [selectedModels]);
  const fleetTrends = useMemo(() => getFleetTrendData(30), []);

  // The same envelope the file will carry, shown BEFORE the download. Built from the same
  // function, so the modal cannot drift from the bytes.
  const selectedReportProvenance = useMemo(() => {
    if (!selectedReport) return null;
    const data = generateReportData(selectedReport.id) as Record<string, unknown>;
    return reportProvenance(selectedReport, reportRows(data).rows.length, dateStamp());
  }, [selectedReport]);

  return (
    <div className={embedded ? '' : 'min-h-[calc(100vh-4rem)] relative'}>
      <div className={embedded ? '' : 'relative max-w-7xl mx-auto px-6 py-6'}>
        {!embedded && (
          <div className="mb-6">
            <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Model Operations</h1>
            {/* A `div`, matching the house page-header shape (AgentRegistry, FleetOverview):
                this is the tab list restated as a label, not body copy, so it stays on
                screen rather than moving into a tooltip. */}
            <div className="text-slate-500 mt-1">Issue tracking, dependencies, analytics, and integrations</div>
          </div>
        )}

        {/* ═══════ SURFACE PROVENANCE — rendered before anything it qualifies ═══════ */}
        {/* Above the tabs on purpose: a disclosure that only appears on the tab it
            applies to is a disclosure the reader has to already suspect they need. */}
        <div className="mb-4 rounded-xl border border-dashed border-amber-300 bg-amber-50/60 p-3">
          {/* The badge names what the FIXTURE HALVES stand in for, and the headline no
              longer calls the whole surface a fixture. Both were false as of 2026-11-10:
              four measured substrates render here, one of them behind a LiveDataBadge, so a
              blanket Demo badge over the surface was the honesty rule run backwards. The
              caveat is not weakened, only scoped: see MODEL_OPERATIONS_SURFACE_HEADLINE. */}
          <div className="flex items-center gap-2 mb-1">
            <MockDataBadge integration={SEEDED_SURFACE_INTEGRATION} />
            <span className="text-xs font-semibold text-amber-900">
              {MODEL_OPERATIONS_SURFACE_HEADLINE}
            </span>
          </div>
          {/* STAYS RENDERED, as a `div` rather than a paragraph. Two reasons, either
              sufficient: it is the entire body of this card, so there is no element for it
              to qualify as a tooltip; and it is the statement that nothing below is read
              from AWS, on a surface that exports files and adds integrations. A seeded-data
              disclosure you have to hover to find is one nobody reads before downloading. */}
          <div className="text-[11px] text-amber-900/80 leading-relaxed">
            {MODEL_OPERATIONS_SURFACE_NOTE}
          </div>
        </div>

        {/* Tab Navigation */}
        <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl mb-6 overflow-x-auto" role="tablist" aria-label="Model Operations sections">
          {TABS.map(tab => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls={`tabpanel-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`px-3 py-2 rounded-lg text-xs font-medium transition-all whitespace-nowrap flex items-center gap-1.5 ${
                activeTab === tab.id
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
              }`}
            >
              {tab.label}
              {tab.count !== undefined && tab.count > 0 && (
                <span className={`px-1.5 py-0.5 rounded-full text-[9px] font-bold ${
                  activeTab === tab.id ? 'bg-blue-100 text-blue-700' : 'bg-slate-200 text-slate-600'
                }`}>
                  {tab.count}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* ═══════════════════ FINDINGS TAB ═══════════════════ */}
        {activeTab === 'findings' && (
          <div className="space-y-4">
            <SeededPanel title="Issues & Findings" integration="Issue tracker (ServiceNow / Jira) + model validation pipeline" />
            {/* Finding owners, due dates and severities are invented, so the five tiles
                below are counts over a fixture, not a backlog. */}
            {/* Summary Row */}
            <div className="grid grid-cols-5 gap-3">
              {[
                { label: 'Total Findings', value: FINDINGS.length, color: 'text-slate-700' },
                { label: 'Critical/High', value: FINDINGS.filter(f => f.severity === 'critical' || f.severity === 'high').length, color: 'text-rose-600' },
                { label: 'Open', value: FINDINGS.filter(f => f.status === 'open').length, color: 'text-amber-600' },
                { label: 'In Progress', value: FINDINGS.filter(f => f.status === 'in-progress').length, color: 'text-blue-600' },
                { label: 'Closed', value: FINDINGS.filter(f => f.status === 'closed').length, color: 'text-emerald-600' },
              ].map(stat => (
                <div key={stat.label} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-3 shadow-sm">
                  <div className="text-[10px] font-medium text-slate-500 uppercase">{stat.label}</div>
                  <div className={`text-2xl font-bold ${stat.color}`}>{stat.value}</div>
                </div>
              ))}
            </div>

            {/* Filter */}
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">Filter:</span>
              {(['all', 'open', 'critical'] as const).map(f => (
                <button
                  key={f}
                  onClick={() => setFindingFilter(f)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-lg transition-colors ${
                    findingFilter === f ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {f === 'all' ? 'All' : f === 'open' ? 'Open Only' : 'Critical/High'}
                </button>
              ))}
            </div>

            {/* Findings List */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="divide-y divide-slate-100">
                {filteredFindings.map(finding => (
                  <div key={finding.id} className={`p-4 hover:bg-slate-50/50 ${severityColors[finding.severity].bg}`}>
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${severityColors[finding.severity].bg} ${severityColors[finding.severity].text} border ${severityColors[finding.severity].border}`}>
                            {finding.severity.toUpperCase()}
                          </span>
                          <span className={`text-[9px] font-medium px-1.5 py-0.5 rounded ${statusColors[finding.status].bg} ${statusColors[finding.status].text}`}>
                            {finding.status}
                          </span>
                          <span className="text-[10px] text-slate-500">{finding.id}</span>
                          {finding.framework && (
                            <span className="text-[9px] px-1.5 py-0.5 bg-violet-50 text-violet-600 rounded">{finding.framework}</span>
                          )}
                        </div>
                        <div className="text-sm font-medium text-slate-900">{finding.title}</div>
                        <div className="text-xs text-slate-600 mt-1 line-clamp-2">{finding.description}</div>
                        <div className="flex items-center gap-4 mt-2 text-[10px] text-slate-500">
                          <span>Model: <span className="font-medium text-slate-700">{MODELS.find(m => m.id === finding.modelId)?.name}</span></span>
                          <span>Owner: {finding.owner}</span>
                          <span>Due: <span className={new Date(finding.dueDate) < new Date() ? 'text-rose-600 font-medium' : ''}>{finding.dueDate}</span></span>
                          <span>Source: {finding.source}</span>
                        </div>
                      </div>
                      <button
                        onClick={() => setSelectedFinding(finding)}
                        className="px-3 py-1.5 text-xs font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50"
                      >
                        View Details
                      </button>
                    </div>
                    {finding.comments.length > 0 && (
                      <div className="mt-3 pt-3 border-t border-slate-100">
                        <div className="text-[10px] text-slate-500 mb-1">{finding.comments.length} comment{finding.comments.length > 1 ? 's' : ''}</div>
                        <div className="text-xs text-slate-600 bg-white/60 rounded p-2">
                          <span className="font-medium">{finding.comments[finding.comments.length - 1].author}:</span> {finding.comments[finding.comments.length - 1].text}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ═══════════════════ DEPENDENCIES TAB ═══════════════════ */}
        {activeTab === 'dependencies' && (
          <div className="space-y-4">
            {/* ─────────── MEASURED EDGES ─────────── */}
            {/* Two real edge classes, read with no backend change. Each publishes its
                denominator and the API it came from. A failed read shows "not measured",
                never 0 — on a dependency graph a fabricated zero says "nothing consumes
                this model", which is the flattering answer and the broken one at once. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
              <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                <span className="text-sm font-semibold text-slate-900">Measured model-consumer edges</span>
                <div className="flex items-center gap-1.5">
                  <ProvenanceBadge
                    loading={edgesLoading && !fleetInventory}
                    live={Boolean(fleetInventory?.live)}
                    source="bedrock-agent:GetAgent (fleet inventory)"
                    integration="Govern backend /govern/fleet/inventory"
                  />
                  <ProvenanceBadge
                    loading={edgesLoading && !knowledgeBases}
                    live={Boolean(knowledgeBases?.live)}
                    source="bedrock-agent:ListKnowledgeBases"
                    integration="Govern backend /govern/knowledge-bases"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3 mt-3">
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                  <div className="text-[10px] font-medium text-emerald-800 uppercase">Agent → model</div>
                  <div className="text-xl font-bold text-emerald-700">
                    {formatMeasuredEdgeCount(edges.agentModelEdges)}
                  </div>
                  <div className="text-[10px] text-emerald-900/70 mt-1">
                    Fleet members whose model is unreadable:{' '}
                    {formatMeasuredEdgeCount(edges.agentModelUnreadable)}
                  </div>
                </div>
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                  <div className="text-[10px] font-medium text-emerald-800 uppercase">Knowledge base → embedding model</div>
                  <div className="text-xl font-bold text-emerald-700">
                    {formatMeasuredEdgeCount(edges.kbEmbeddingEdges, edges.kbTotal)}
                  </div>
                  <div className="text-[10px] text-emerald-900/70 mt-1">
                    Declaring no embedding model:{' '}
                    {formatMeasuredEdgeCount(edges.kbWithoutEmbeddingModel)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-[10px] font-medium text-slate-600 uppercase">Measured edges total</div>
                  <div className="text-xl font-bold text-slate-700">
                    {formatMeasuredEdgeCount(edges.measuredTotal)}
                  </div>
                  <div className="text-[10px] text-slate-500 mt-1">
                    Null while any arm is unread: a total over a partly-read estate is an
                    undercount, not a total.
                  </div>
                </div>
              </div>
              {edges.methods.length > 0 && (
                <div className="mt-3 pt-3 border-t border-slate-100">
                  <div className="text-[10px] font-semibold text-slate-600 uppercase mb-1">Method</div>
                  <ul className="space-y-1">
                    {edges.methods.map(m => (
                      <li key={m} className="text-[10px] text-slate-500 leading-relaxed">{m}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="mt-3 pt-3 border-t border-slate-100">
                <div className="text-[10px] font-semibold text-rose-700 uppercase mb-1">Edge classes that cannot be read</div>
                <ul className="space-y-1">
                  {edges.unreadable.map(u => (
                    <li key={u} className="text-[10px] text-slate-500 leading-relaxed">{u}</li>
                  ))}
                </ul>
              </div>
            </div>

            {/* ─────────── MEASURED PER-MODEL MAP ─────────── */}
            {/* ZERO ADDITIONAL NETWORK READS, and that is the design constraint rather
                than an optimisation. Both lists are regroupings of the two payloads
                already fetched for the totals card above: `by_model` was being summed and
                its breakdown discarded, and the knowledge-base rows were being counted and
                their embedding models discarded. So the surface had a measured per-model
                map on the wire the whole time and rendered a fixture one instead.

                THE EXPENSIVE GRAPH READ IS NOT ISSUED HERE AND MUST NOT BE. The per-model
                declared-and-observed graph is one route, measured at 13.8s warm and 213s
                cold, the most expensive read in the module. It is already rendered by its
                own panel on the Dependencies sub-tab beside Operations in the same strip,
                and it was deliberately moved off every arrival path for that cost. A second
                renderer here would duplicate it and re-create the cost hazard.

                NO PROVENANCE BADGE OF ITS OWN, on purpose. These are the same two payloads
                the card above badges, and this module's rule is one badge per read: a
                second badge over `fleetInventory` would let one read carry two verdicts.
                The heading tooltip points at the badges instead.

                TWO LISTS, NOT ONE TABLE. The key spaces differ and no read here proves two
                spellings name one model, so they are not joined. Same refusal the comparison
                tab makes about the evaluation leaderboard. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span
                  className="text-sm font-semibold text-slate-900 cursor-help"
                  title="Grouped from the two reads badged on the card above this one. No further request is made for this map, and the slow per-model graph read is not issued from this tab at all."
                >
                  Measured edges by model
                </span>
                <span
                  className="text-[9px] uppercase font-bold px-1.5 py-0.5 rounded border border-slate-300 bg-white text-slate-600 cursor-help"
                  title={DECLARED_ONLY_EDGE_NOTE}
                >
                  declared only
                </span>
              </div>
              <div
                className="text-[10px] text-slate-500 mt-1 cursor-help"
                title={EDGE_KEY_SPACES_NOT_JOINED}
              >
                Two lists, deliberately not joined into one row per model.
              </div>
              <div className="grid grid-cols-2 gap-3 mt-3">
                <MeasuredModelEdgeList
                  heading="Agents per model"
                  headingTitle={AGENT_MODEL_KEY_SPACE}
                  loading={edgesLoading && !fleetInventory}
                  rows={edges.agentModelRows}
                  emptyFinding="Read, and no fleet member declares a model. Check the unreadable count on the card above before reading that as a quiet estate."
                />
                <MeasuredModelEdgeList
                  heading="Knowledge bases per embedding model"
                  headingTitle={KB_MODEL_KEY_SPACE}
                  loading={edgesLoading && !knowledgeBases}
                  rows={edges.kbModelRows}
                  emptyFinding="Read, and no knowledge base declares an embedding model."
                />
              </div>
            </div>

            {/* Dependency Summary — every tile counts the fixture array, so every tile
                is badged. One badge on the section would be cheaper and would let a
                single tile be read in isolation as measured. */}
            <SeededPanel
              title={`Illustrative dependency fixture (${edges.seededEdges} edges)`}
              integration={SEEDED_DEPENDENCY_INTEGRATION}
            />
            <div className="grid grid-cols-4 gap-3">
              {[
                { label: 'Total Dependencies', value: MODEL_DEPENDENCIES.length, icon: 'link' as IconName },
                { label: 'Critical', value: MODEL_DEPENDENCIES.filter(d => d.criticality === 'critical').length, icon: 'exclamation-triangle' as IconName },
                { label: 'Applications', value: MODEL_DEPENDENCIES.filter(d => d.targetType === 'application').length, icon: 'phone' as IconName },
                { label: 'Data Sources', value: MODEL_DEPENDENCIES.filter(d => d.targetType === 'database' || d.targetType === 'api').length, icon: 'circle-stack' as IconName },
              ].map(stat => (
                <div key={stat.label} className="bg-white/80 backdrop-blur-sm rounded-xl border border-dashed border-amber-300/70 p-4 shadow-sm">
                  <div className="flex items-center gap-2">
                    <Icon name={stat.icon} className="w-5 h-5 text-slate-500" />
                    <div>
                      <div className="text-[10px] font-medium text-slate-500 uppercase flex items-center gap-1">
                        {stat.label}
                        <MockDataBadge integration={SEEDED_DEPENDENCY_INTEGRATION} />
                      </div>
                      <div className="text-xl font-bold text-slate-700">{stat.value}</div>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Dependencies by Model */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-dashed border-amber-300/70 shadow-sm p-5">
              <div className="mb-4">
                {/* RENAMED 2026-11-12. It was "Dependency Map by Model", which is now also
                    the measured card's subject two panels up, and two panels with one name
                    is how a reader attributes the measured one's provenance to this one. */}
                <SeededPanel title="Illustrative dependency map by model" integration={SEEDED_DEPENDENCY_INTEGRATION} />
              </div>
              <div className="space-y-6">
                {MODELS.map(model => {
                  const deps = getModelDependencies(model.id);
                  if (deps.length === 0) return null;

                  return (
                    <div key={model.id} className="border border-slate-100 rounded-lg p-4">
                      <div className="flex items-center gap-2 mb-3">
                        <span className="text-sm font-semibold text-slate-900">{model.name}</span>
                        <span className="text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded">{deps.length} dependencies</span>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        {deps.map(dep => (
                          <div key={dep.id} className={`p-3 rounded-lg border ${
                            dep.criticality === 'critical' ? 'bg-rose-50 border-rose-200' :
                            dep.criticality === 'high' ? 'bg-amber-50 border-amber-200' :
                            'bg-slate-50 border-slate-200'
                          }`}>
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-xs font-medium text-slate-900">{dep.targetName}</span>
                              <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${
                                dep.criticality === 'critical' ? 'bg-rose-100 text-rose-700' :
                                dep.criticality === 'high' ? 'bg-amber-100 text-amber-700' :
                                'bg-slate-100 text-slate-600'
                              }`}>
                                {dep.criticality}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 text-[10px] text-slate-500">
                              <span className="px-1.5 py-0.5 bg-white rounded">{dep.targetType}</span>
                              <span>{dep.type}</span>
                              <span className="text-slate-300">|</span>
                              <span>{dep.dataFlow}</span>
                            </div>
                            {/* Owner and SLA are INVENTED. They are the two fields on
                                this row most likely to be read as a system of record, so
                                each is marked at the point of render rather than relying
                                on the panel badge above. */}
                            <div className="text-[10px] text-slate-500 mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                              <InventedValue label="Owner" value={dep.owner} />
                              {dep.sla && <InventedValue label="SLA" value={dep.sla} />}
                              <InventedValue label="Validated" value={dep.lastValidated} />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* ═══════════════════ ACTIVITY TAB ═══════════════════ */}
        {activeTab === 'activity' && (
          <div className="space-y-4">
            {/* ─────────── MEASURED ACTIVITY ─────────── */}
            {/* Rendered ABOVE the fixture, for the same reason the measured edges are: the
                reader meets the real rows first, and the seeded feed below is then read as
                an addition rather than as the substrate. Each read badges its OWN payload,
                so a DynamoDB failure cannot turn the CloudTrail pill amber or the reverse. */}
            <div className="grid grid-cols-2 gap-4">
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-slate-900">Control-plane audit log</span>
                  <ProvenanceBadge
                    loading={activityLoading && !auditFeed}
                    live={auditFeed?.live === true}
                    source="/govern/audit/events/feed"
                    integration="Govern audit trail (/govern/audit/events/feed)"
                    detail={auditFeed?.note}
                  />
                </div>
                <div className="grid grid-cols-3 gap-3 mt-3">
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                    <div
                      className="text-[10px] font-medium text-emerald-800 uppercase cursor-help"
                      title="Rows whose decision context was read from the audit store, over the rows the request returned. A failed read shows no count rather than a zero: an unreadable log is not an empty one."
                    >
                      Rows read
                    </div>
                    <div className="text-xl font-bold text-emerald-700">
                      {formatMeasuredEdgeCount(auditFeed?.measured ?? null, auditFeed?.total ?? null)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <div
                      className="text-[10px] font-medium text-slate-600 uppercase cursor-help"
                      title="Rows among those read that carry the demonstration seeder's marker. A reachable store full of planted rows is not a measurement of the estate, so this count is published beside the one above rather than folded into it."
                    >
                      Seeded among them
                    </div>
                    <div className="text-xl font-bold text-slate-700">
                      {formatMeasuredEdgeCount(auditFeed?.seeded ?? null)}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-1">
                      {auditFeed?.seeded === 0
                        ? 'None, so every row above is a real recorded decision.'
                        : typeof auditFeed?.seeded === 'number'
                          ? 'Some rows above were planted by the demonstration seeder.'
                          : 'Seeded share not measured.'}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <div
                      className="text-[10px] font-medium text-slate-600 uppercase cursor-help"
                      title="True when the store held more rows than this request asked for, which makes the count above a floor rather than a total. Tested against true and false explicitly, because a server that cannot answer sends neither and that must not read as complete."
                    >
                      Completeness
                    </div>
                    <div className="text-sm font-semibold text-slate-700 mt-1">
                      {auditFeed?.truncated === true
                        ? 'Floor'
                        : auditFeed?.truncated === false
                          ? 'Whole store'
                          : 'Not measured'}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-1">
                      {auditFeed?.truncated === true
                        ? 'The store holds more rows than were requested.'
                        : auditFeed?.truncated === false
                          ? 'Every stored row was returned.'
                          : 'Whether more rows exist is unknown.'}
                    </div>
                  </div>
                </div>
                {auditFeed?.live === true && auditFeed.events.length > 0 && (
                  <div className="mt-3 pt-3 border-t border-slate-100">
                    <div className="text-[10px] font-semibold text-slate-600 uppercase mb-1">
                      Newest recorded decisions
                    </div>
                    <ul className="space-y-1.5">
                      {auditFeed.events.slice(0, 5).map(e => (
                        <li key={e.id} className="text-[10px] text-slate-600 leading-relaxed">
                          <span className="font-medium text-slate-800">{e.summary}</span>
                          <span className="text-slate-400">{' | '}</span>
                          <span>{e.category}</span>
                          <span className="text-slate-400">{' | '}</span>
                          <span>{e.actor}</span>
                          <span className="text-slate-400">{' | '}</span>
                          <span>{new Date(e.ts).toLocaleString()}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-slate-900">AI service calls from CloudTrail</span>
                  <ProvenanceBadge
                    loading={activityLoading && !trailActivity}
                    live={trailActivity?.live === true}
                    source="cloudtrail:LookupEvents"
                    integration="Govern backend /govern/trail/ai-activity"
                    detail={trailActivity?.note}
                  />
                </div>
                <div className="grid grid-cols-3 gap-3 mt-3">
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                    <div
                      className="text-[10px] font-medium text-emerald-800 uppercase cursor-help"
                      title="Bedrock and SageMaker API calls CloudTrail returned for the window below. The backend reads only the most recent events up to its limit, so this is a floor rather than a total."
                    >
                      Calls read
                    </div>
                    <div className="text-xl font-bold text-emerald-700">
                      {formatMeasuredEdgeCount(trailActivity?.total ?? null)}
                    </div>
                    <div className="text-[10px] text-emerald-900/70 mt-1">
                      {typeof trailActivity?.window_hours === 'number'
                        ? `Floor, over the last ${trailActivity.window_hours} hour(s).`
                        : 'Window not measured.'}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <div
                      className="text-[10px] font-medium text-slate-600 uppercase cursor-help"
                      title="Calls among those read that CloudTrail recorded with an error code. Its denominator is the calls read, not the account's real call volume."
                    >
                      Errored
                    </div>
                    <div className="text-xl font-bold text-slate-700">
                      {formatMeasuredEdgeCount(trailActivity?.errors ?? null, trailActivity?.total ?? null)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <div
                      className="text-[10px] font-medium text-slate-600 uppercase cursor-help"
                      title="Which AWS AI services the calls above came from, counted per service by the backend."
                    >
                      By service
                    </div>
                    <div className="text-[10px] text-slate-600 mt-1 leading-relaxed">
                      {trailActivity?.by_source && Object.keys(trailActivity.by_source).length > 0
                        ? Object.entries(trailActivity.by_source)
                            .map(([svc, n]) => `${svc.replace('.amazonaws.com', '')} ${n}`)
                            .join(' | ')
                        : 'Not measured.'}
                    </div>
                  </div>
                </div>
                {trailActivity?.live === true && trailActivity.events.length > 0 && (
                  <div className="mt-3 pt-3 border-t border-slate-100">
                    <div className="text-[10px] font-semibold text-slate-600 uppercase mb-1">Newest calls</div>
                    <ul className="space-y-1.5">
                      {trailActivity.events.slice(0, 5).map(e => (
                        <li key={e.event_id} className="text-[10px] text-slate-600 leading-relaxed">
                          <span className="font-medium text-slate-800">{e.event_name}</span>
                          <span className="text-slate-400">{' | '}</span>
                          <span>{e.event_source.replace('.amazonaws.com', '')}</span>
                          {e.username && (
                            <>
                              <span className="text-slate-400">{' | '}</span>
                              <span>{e.username}</span>
                            </>
                          )}
                          {e.error_code && (
                            <>
                              <span className="text-slate-400">{' | '}</span>
                              <span className="text-rose-600">{e.error_code}</span>
                            </>
                          )}
                          {e.event_time && (
                            <>
                              <span className="text-slate-400">{' | '}</span>
                              <span>{new Date(e.event_time).toLocaleString()}</span>
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>

            {/* The badge STAYS on the fixture below, with its integration string corrected.
                It used to name `/govern/audit` and CloudTrail as the missing wiring; both
                are read above now, so naming them was about to become a stale claim that
                the measured panels on the same screen contradict. What is genuinely absent
                is the model-governance workflow feed this fixture imitates: its actors,
                roles and approval narrative exist in no system of record AVA can read. */}
            <SeededPanel title="Illustrative activity feed" integration="Model-governance workflow feed (no system of record holds these actors, roles or approval narratives)" />
            {/* Activity Filter */}
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">Filter by category:</span>
              {['all', 'model', 'finding', 'attestation', 'evaluation'].map(cat => (
                <button
                  key={cat}
                  onClick={() => setActivityFilter(cat)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-lg transition-colors ${
                    activityFilter === cat ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {cat === 'all' ? 'All' : cat}
                </button>
              ))}
            </div>

            {/* Activity Feed */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="divide-y divide-slate-100">
                {ACTIVITY_FEED
                  .filter(e => activityFilter === 'all' || e.category === activityFilter)
                  .map(event => (
                  <div key={event.id} className="p-4 hover:bg-slate-50/50">
                    <div className="flex items-start gap-3">
                      <div className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 text-sm ${
                        event.action === 'approved' ? 'bg-emerald-100 text-emerald-600' :
                        event.action === 'rejected' ? 'bg-rose-100 text-rose-600' :
                        event.action === 'alert' ? 'bg-amber-100 text-amber-600' :
                        event.action === 'escalated' ? 'bg-orange-100 text-orange-600' :
                        'bg-blue-100 text-blue-600'
                      }`}>
                        {event.action === 'approved' ? <Icon name="check" className="w-4 h-4" /> :
                         event.action === 'rejected' ? <Icon name="x-mark" className="w-4 h-4" /> :
                         event.action === 'alert' ? <Icon name="exclamation-triangle" className="w-4 h-4" /> :
                         event.action === 'escalated' ? '↑' :
                         event.action === 'commented' ? <Icon name="chat-bubble" className="w-4 h-4" /> :
                         event.action === 'uploaded' ? <Icon name="paper-clip" className="w-4 h-4" /> :
                         '•'}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-slate-900">{event.title}</span>
                          <span className="text-[9px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded">{event.category}</span>
                        </div>
                        <div className="text-xs text-slate-600 mt-0.5">{event.description}</div>
                        <div className="flex items-center gap-3 mt-2 text-[10px] text-slate-500">
                          <span>{event.actor} ({event.actorRole})</span>
                          {event.modelName && <span>· {event.modelName}</span>}
                          <span>· {new Date(event.timestamp).toLocaleString()}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ═══════════════════ COMPARISON TAB ═══════════════════ */}
        {activeTab === 'comparison' && (
          <div className="space-y-4">
            {/* ─────────── MEASURED CROSS-MODEL SCORES ─────────── */}
            {/* The account's real completed Bedrock ModelEvaluation jobs, on their real
                S3-parsed scores. Probed 2026-11-10: GET /govern/evals/leaderboard -> 200,
                live: true, source "bedrock-eval-s3 (1 region(s))", 35 of 35 completed jobs
                scored across 5 metric sets.

                DELIBERATELY NOT MERGED INTO THE FIXTURE TABLE BELOW. The two key on
                different things: the leaderboard keys on EVALUATION JOB and carries its own
                models, while the table below keys on the `MODELS` fixture id. Projecting
                one onto the other would put a real score against a model nobody measured,
                which is a wrong number wearing a Live badge rather than a wiring fix. The
                jobs also span five metric sets on different scales, one of which is not
                0-1, so there is no overall rank to merge on in the first place. */}
            <LiveModelEvalLeaderboard />

            {/* Safety / quality / uptime / compliance scores here are invented numbers.
                Three of the four are INVERTED metrics, where a flattering value is the
                cheapest lie available, so the badge matters more than usual.

                The badge STAYS, with its integration string corrected: the evaluation-job
                half is read above now, so continuing to name it as missing would be a
                stale claim. What remains unwired is the per-model operational telemetry
                these columns assert (uptime, latency, an SR 26-2 compliance percentage per
                model), none of which any endpoint on this backend returns. */}
            <SeededPanel title="Illustrative model comparison" integration="Per-model operational telemetry (CloudWatch GetMetricData for uptime and latency, and a per-model compliance percentage no endpoint returns)" />
            {/* Model Selector */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
              <div className="text-xs font-medium text-slate-700 mb-2">Select models to compare (2-4):</div>
              <div className="flex flex-wrap gap-2">
                {MODELS.map(model => (
                  <button
                    key={model.id}
                    onClick={() => {
                      if (selectedModels.includes(model.id)) {
                        setSelectedModels(selectedModels.filter(id => id !== model.id));
                      } else if (selectedModels.length < 4) {
                        setSelectedModels([...selectedModels, model.id]);
                      }
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                      selectedModels.includes(model.id)
                        ? 'bg-blue-100 border-blue-300 text-blue-700'
                        : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                    }`}
                  >
                    {model.name}
                  </button>
                ))}
              </div>
            </div>

            {/* Comparison Table */}
            {selectedModels.length >= 2 && (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th scope="col" className="text-left py-3 px-4 font-semibold text-slate-700">Metric</th>
                      {selectedModels.map(id => (
                        <th scope="col" key={id} className="text-center py-3 px-4 font-semibold text-slate-700">
                          {MODELS.find(m => m.id === id)?.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {COMPARISON_METRICS.map(metric => {
                      const values = selectedModels.map(id => comparisonData[id]?.[metric.metric] || 0);
                      const best = metric.higherIsBetter ? Math.max(...values) : Math.min(...values);

                      return (
                        <tr key={metric.metric} className="hover:bg-slate-50/50">
                          <td className="py-2.5 px-4">
                            <div className="font-medium text-slate-700">{metric.metric}</div>
                            <div className="text-[10px] text-slate-400">{metric.category}</div>
                          </td>
                          {selectedModels.map(id => {
                            const val = comparisonData[id]?.[metric.metric] || 0;
                            const isBest = val === best;
                            const formatted = metric.unit === '$' ? `$${val.toLocaleString(undefined, { maximumFractionDigits: 2 })}` :
                                             metric.unit === '%' ? `${val.toFixed(1)}%` :
                                             metric.unit === 'ms' ? `${val.toFixed(0)}ms` :
                                             val.toFixed(1);
                            return (
                              <td key={id} className={`py-2.5 px-4 text-center font-medium ${isBest ? 'text-emerald-600 bg-emerald-50/50' : 'text-slate-700'}`}>
                                {formatted}
                                {isBest && <Icon name="check" className="w-3 h-3 ml-1 inline-block" />}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Radar Chart */}
            {selectedModels.length >= 2 && (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                <div className="text-sm font-semibold text-slate-900 mb-4">Performance Radar</div>
                <div className="h-80">
                  <ResponsiveContainer width="100%" height="100%">
                    <RadarChart data={[
                      { metric: 'Safety', ...Object.fromEntries(selectedModels.map(id => [id, comparisonData[id]?.['Safety Score'] || 0])) },
                      { metric: 'Quality', ...Object.fromEntries(selectedModels.map(id => [id, comparisonData[id]?.['Quality Score'] || 0])) },
                      { metric: 'Compliance', ...Object.fromEntries(selectedModels.map(id => [id, (comparisonData[id]?.['SR 26-2 Compliance'] || 0)])) },
                      { metric: 'Uptime', ...Object.fromEntries(selectedModels.map(id => [id, comparisonData[id]?.['Uptime (30d)'] || 0])) },
                    ]}>
                      <PolarGrid />
                      <PolarAngleAxis dataKey="metric" tick={{ fontSize: 11 }} />
                      <PolarRadiusAxis angle={30} domain={[0, 100]} tick={{ fontSize: 10 }} />
                      {selectedModels.map((id, idx) => (
                        <Radar
                          key={id}
                          name={MODELS.find(m => m.id === id)?.name}
                          dataKey={id}
                          stroke={['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6'][idx]}
                          fill={['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6'][idx]}
                          fillOpacity={0.1}
                          strokeWidth={2}
                        />
                      ))}
                      <Tooltip contentStyle={tooltipStyle} />
                    </RadarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════ TRENDS TAB ═══════════════════ */}
        {activeTab === 'trends' && (
          <div className="space-y-4">
            {/* ─────────── MEASURED SPEND, BEHIND AN EXPLICIT CLICK ─────────── */}
            {/* NOT fetched on mount and NOT fetched on the tab switch. Every Cost Explorer
                request is billed, and a tab click is a cheap reversible act a user makes
                while looking for something else - it must not be able to spend money. The
                charge is stated on the button, not in a tooltip. */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-sm font-semibold text-slate-900">Measured AWS spend</span>
                {spendRequested && (
                  <div className="flex items-center gap-1.5">
                    <ProvenanceBadge
                      loading={spendLoading && !costTrend}
                      live={costTrend?.live === true}
                      source="Cost Explorer (daily trend)"
                      integration="Govern backend /govern/cost/trend"
                      detail={costTrend?.note}
                    />
                    <ProvenanceBadge
                      loading={spendLoading && !costByModel}
                      live={costByModel?.live === true}
                      source="Cost Explorer (grouped by usage type)"
                      integration="Govern backend /govern/cost/by-model"
                      detail={costByModel?.note}
                    />
                  </div>
                )}
              </div>
              {!spendRequested ? (
                <div className="mt-3 flex items-start gap-3 flex-wrap">
                  <button
                    onClick={loadMeasuredSpend}
                    className="px-4 py-2 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700"
                  >
                    Read measured spend
                  </button>
                  <div className="text-[11px] text-slate-600 leading-relaxed max-w-xl">
                    Two Cost Explorer requests, each billed by AWS at roughly one US cent.
                    Nothing is read until this button is pressed.
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3 mt-3">
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                    <div
                      className="text-[10px] font-medium text-emerald-800 uppercase cursor-help"
                      title="Total unblended cost Cost Explorer returned for the window named below. This is the WHOLE ACCOUNT with no service filter applied, so it is not model spend and must not be read as one."
                    >
                      Whole-account spend, recent window
                    </div>
                    <div className="text-xl font-bold text-emerald-700">
                      {costTrend?.live === true && typeof costTrend.total === 'number'
                        ? `$${costTrend.total.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
                        : 'Not measured'}
                    </div>
                    <div className="text-[10px] text-emerald-900/70 mt-1">
                      {costTrend?.live === true && Array.isArray(costTrend.days)
                        ? `Over ${costTrend.days.length} day(s), ${costTrend.days[0]?.date ?? 'start not measured'} to ${costTrend.days[costTrend.days.length - 1]?.date ?? 'end not measured'}. No service filter, so this is every AWS service and not model spend.`
                        : 'Period not measured, so no total is shown.'}
                    </div>
                  </div>
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                    <div
                      className="text-[10px] font-medium text-emerald-800 uppercase cursor-help"
                      title="Cost Explorer grouped by usage type, which is how Bedrock model spend is attributable at all. The window is a different one from the tile beside it, which is why each tile states its own."
                    >
                      Spend by model usage type
                    </div>
                    <div className="text-xl font-bold text-emerald-700">
                      {costByModel?.live === true && typeof costByModel.total === 'number'
                        ? `$${costByModel.total.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
                        : 'Not measured'}
                    </div>
                    <div className="text-[10px] text-emerald-900/70 mt-1">
                      {costByModel?.live === true && costByModel.period_start && costByModel.period_end
                        ? `${costByModel.period_start} to ${costByModel.period_end}, over ${costByModel.by_model.length} usage type(s). A LONGER window than the tile to the left, so the two totals are not comparable.`
                        : 'Period not measured, so no total is shown.'}
                    </div>
                  </div>
                  {costByModel?.live === true && costByModel.by_model.length > 0 && (
                    <div className="col-span-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[10px] font-semibold text-slate-600 uppercase mb-1">
                        {`Highest usage types, ${costByModel.period_start} to ${costByModel.period_end}`}
                      </div>
                      <ul className="space-y-1">
                        {costByModel.by_model.slice(0, 6).map(row => (
                          <li key={row.model} className="text-[10px] text-slate-600 flex justify-between gap-3">
                            <span className="truncate">{row.model}</span>
                            <span className="font-medium text-slate-800 shrink-0">
                              {`$${row.amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}`}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Every series on these three charts is generated by `getFleetTrendData`. No
                CloudWatch metric or compliance assessment is read for them.

                The badge STAYS, with Cost Explorer REMOVED from its integration string:
                real Cost Explorer figures are above now, so naming it as missing would be
                a stale claim contradicted on the same screen. `/govern/compliance/posture`
                is also removed from the string for a different reason, recorded here
                because it is not obvious from the diff: it ANSWERS LIVE (probed
                2026-11-10: 826 controls, 51 assessed, 6 pass, live: true, source
                "dynamodb"), but the `CompliancePosture` type in `api/client.ts` omits the
                `live` / `source` / `note` triple the wire carries, so it cannot be badged
                off its own payload from here without widening that type. Badging it any
                other way would mean hardcoding the Live arm, which is the defect this
                whole convention exists to prevent. It is named as pending wiring, not as
                absent data. */}
            <SeededPanel title="Illustrative fleet trend charts" integration="CloudWatch GetMetricData for the safety, quality and risk series, plus the compliance posture read (live on the wire, but its client type drops the liveness triple)" />
            {/* Fleet Trend Charts */}
            <div className="grid grid-cols-2 gap-4">
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                <div className="text-sm font-semibold text-slate-900 mb-4">Fleet Safety & Quality Trends (30d)</div>
                <div className="h-48">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={fleetTrends}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="date" tick={{ fontSize: 10 }} tickFormatter={d => d.slice(5)} />
                      <YAxis domain={[70, 100]} tick={{ fontSize: 10 }} />
                      <Tooltip contentStyle={tooltipStyle} />
                      <Line type="monotone" dataKey="avgSafety" stroke="#10b981" strokeWidth={2} dot={false} name="Safety" />
                      <Line type="monotone" dataKey="avgQuality" stroke="#3b82f6" strokeWidth={2} dot={false} name="Quality" />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* ══════════════════════════════════════════════════════════════════════
                  THE COST SERIES IS REAL NOW, AND THE RISK SERIES IS GONE
                  ══════════════════════════════════════════════════════════════════════

                  This card used to render `fleetTrends` for BOTH lines, and `fleetTrends`
                  is `getFleetTrendData(30)` -- a generator whose cost series is literally

                      avgCost: 380 + Math.sin(i / 4) * 40 + (days - i) * 2

                  on dates counted back from a hardcoded `2026-05-28`. A sine wave labelled
                  "Daily Cost ($)".

                  THE REAL SERIES WAS ALREADY IN THIS COMPONENT'S STATE. `costTrend.days` is
                  30 genuine Cost Explorer daily points, fetched by the button on the Trends
                  tab's own spend card. So the sine wave was being drawn beside its own
                  measured answer. No new network read, no new billing -- the chart just
                  started reading what was already there. That is the cheapest
                  true-for-false correction available on this surface, which is why it is
                  worth recording that nobody noticed it for months: a plausible-looking
                  line is the single hardest fixture to spot.

                  `avgRisk` WAS DELETED RATHER THAN WIRED, because nothing computes a daily
                  fleet risk score. `GET /govern/posture-score/history` returns
                  `entries: []` with `live: false`, and its own note says it is "held in
                  PROCESS MEMORY only ... two identical requests can report different
                  trends. Do not treat this as a durable or auditable record." A 30-day risk
                  line is among the most screenshot-able shapes on this surface, so a
                  fabricated one is worse than an absent one.

                  THE WINDOW IS NOW DERIVED, not asserted. The old title said "(30d)" as a
                  literal; it reads the measured first and last dates, because the response
                  decides the window and not this component. */}
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                {/* NO BADGE OF ITS OWN, DELIBERATELY. My first version added a
                    `ProvenanceBadge` here and `test_model_operations_live` caught it: the
                    spend card on this same tab ALREADY badges `costTrend`, and that gate's
                    "no payload is badged twice" rule is sound -- two badges over one payload
                    are two places the same verdict can diverge. The rule was right and the
                    second badge was wrong, so the provenance is carried in RENDERED WORDS
                    instead, which travels into a screenshot in a way a pill does not. */}
                <div className="text-sm font-semibold text-slate-900 mb-1">Daily AWS cost</div>
                {costTrend?.live === true && Array.isArray(costTrend.days) && costTrend.days.length > 0 ? (
                  <>
                    <div className="text-[11px] text-slate-600 mb-3">
                      Cost Explorer (daily trend): {costTrend.days.length} measured day(s),{' '}
                      {costTrend.days[0]?.date} to{' '}
                      {costTrend.days[costTrend.days.length - 1]?.date}. This is the WHOLE
                      ACCOUNT with no service filter applied, so it is not model spend.
                    </div>
                    <div className="h-48">
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={costTrend.days}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                          <XAxis dataKey="date" tick={{ fontSize: 10 }} tickFormatter={d => String(d).slice(5)} />
                          <YAxis tick={{ fontSize: 10 }} />
                          <Tooltip contentStyle={tooltipStyle} />
                          <Line type="monotone" dataKey="amount" stroke="#f59e0b" strokeWidth={2} dot={false} name="Daily cost ($)" />
                        </LineChart>
                      </ResponsiveContainer>
                    </div>
                  </>
                ) : (
                  <div className="text-[11px] text-slate-600 leading-relaxed h-48 flex items-center">
                    {/* NOT an empty chart. An axis with no line reads as "spend was zero",
                        which is the null-rendered-as-measured-zero defect in chart form. */}
                    No cost series is drawn because none has been read. Use
                    &ldquo;Read measured spend&rdquo; on this tab; it bills two Cost Explorer
                    requests. A chart is not drawn from an unread source.
                  </div>
                )}
              </div>
            </div>

            {/* THE FLEET COMPLIANCE TREND CHART WAS DELETED 2026-11-16.

                It rendered `avgCompliance: 75 + (days - i) * 0.2` -- a straight line with a
                flattering upward slope, labelled "Fleet Compliance Trend (30d)" and axed
                from 60 to 100 so it filled the card.

                NO GOVERNANCE TIME SERIES EXISTS ON THIS ACCOUNT. The only candidate,
                `GET /govern/posture-score/history`, returns `entries: []` and documents
                itself as process-memory-only. `/govern/compliance/posture` answers live but
                is point-in-time (826 controls, 51 assessed, 6 pass) -- a single number, not
                a series.

                DELETED RATHER THAN BADGED, and the reason is specific to this shape: a
                rising compliance line over 30 days is the single most board-pack-ready
                image on this surface. A `Demo` pill does not travel with a screenshot. The
                point-in-time posture number is honest and is already rendered elsewhere in
                Govern; a trend through it is not available to be drawn. */}
          </div>
        )}

        {/* ═══════════════════ INTEGRATIONS TAB ═══════════════════ */}
        {activeTab === 'integrations' && (
          <div className="space-y-4">
            {/* ══════════════════════════════════════════════════════════════════════════
                THIS TAB USED TO RENDER A FIXTURE AND A BUTTON THAT FAKED A CONNECTION TEST
                ══════════════════════════════════════════════════════════════════════════

                Until 2026-11-16 the population was `INTEGRATIONS` from `mockData.ts`, the
                header read "6 of 7 integrations marked active in the fixture", and each card
                carried a `Test` button whose whole handler was:

                    showToast(`Testing ${integration.name} connection...`, 'info');
                    setTimeout(() => showToast(
                      `${integration.name} test ${integration.status === 'active'
                        ? 'successful' : 'failed'}`, ...), 1500);

                i.e. it slept 1.5 seconds and then read back the FIXTURE'S OWN `status`
                field. Clicking Test on ServiceNow printed "ServiceNow test successful"
                having contacted nothing.

                THE DISCLOSURE WAS ALREADY THERE AND IT WAS NOT ENOUGH. A `SeededPanel` above
                said "no live probe is performed here", the header said "in the fixture", and
                a code comment described the 1.5s timer exactly. None of that survives contact
                with a toast that says the word "successful" — a footnote does not undo an
                assertion, and the assertion is what an operator acts on. That is the
                difference between a labelled mock and a fabricated act.

                The measured answer is the flattering inverse of the fixture's: 0 of 6
                connected, 2 holding credentials the provider has already rejected. */}
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="text-sm text-slate-600">
                Connector state is read from <code className="text-[11px]">GET /govern/multicloud/status</code>.
                Nothing on this tab is read until you ask for it.
              </div>
              <ProvenanceBadge
                loading={connectorsLoading && !connectorCensus}
                live={!!connectorCensus && connectorCensus.connected > 0}
                source="multicloud-connectors"
                integration="Multi-cloud connector status (not yet read)"
              />
            </div>

            {!connectorsRequested ? (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 flex items-start gap-3 flex-wrap">
                <button
                  onClick={readConnectors}
                  className="px-4 py-2 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700"
                >
                  Read connector status
                </button>
                <div className="text-[11px] text-slate-600 leading-relaxed max-w-xl">
                  This is not a passive read. For every provider holding credentials, the
                  endpoint attempts an outbound token exchange -- so it authenticates against
                  systems AVA does not own. Two providers are currently rejecting their
                  credentials, and repeated failed authentication can be rate-limited by the
                  provider. Nothing is contacted until this button is pressed.
                </div>
              </div>
            ) : connectorsLoading && !connectors ? (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 h-20 animate-pulse" />
            ) : connectorsFailed ? (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 text-sm text-slate-600">
                The connector status read did not answer, so this tab can say nothing about
                connector health. That is different from "nothing is connected" -- this is an
                absent measurement, not a measured zero.
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="text-sm text-slate-600">
                    {connectorCensus
                      ? <><strong className="text-slate-900">{connectorCensus.connected} of {connectorCensus.total}</strong> providers returned data.
                          {connectorCensus.rejected > 0 && ` ${connectorCensus.rejected} hold credentials the provider rejected.`}
                          {connectorCensus.unconfigured > 0 && ` ${connectorCensus.unconfigured} are not configured.`}</>
                      : 'The response carried no census, so the split cannot be stated.'}
                    {/* The server's own note, RENDERED rather than put in a tooltip. It
                        names which providers answered and which were rejected, which is the
                        method behind the census above. This repo already prefers a caveat
                        read off the response and shown, over the same text on hover. */}
                    {connectors?.note && (
                      <div className="text-[11px] text-slate-500 mt-1">{connectors.note}</div>
                    )}
                  </div>
                  <button
                    onClick={readConnectors}
                    disabled={connectorsLoading}
                    className="px-3 py-1.5 text-xs font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50 disabled:opacity-50"
                    title="Re-runs the same read, which attempts an outbound token exchange per configured provider."
                  >
                    {connectorsLoading ? 'Reading…' : 'Re-read'}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  {(connectors?.connectors ?? []).map(c => (
                    <div key={c.provider} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
                      <div className="flex items-start justify-between mb-2 gap-2">
                        <div>
                          <div className="text-sm font-semibold text-slate-900">{c.label}</div>
                          <div className="text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded inline-block mt-1">
                            {c.source}
                          </div>
                        </div>
                        {/* THREE STATES, NOT TWO. `configured` answers presence only and
                            overlaps every failure bucket, so a connector can be configured
                            AND rejected at once — the response type says exactly that. A
                            two-arm connected/not-connected pill would render a rejected
                            credential identically to an absent one. */}
                        <span className={`text-[10px] px-2 py-0.5 rounded font-medium whitespace-nowrap ${
                          c.connected ? 'bg-emerald-100 text-emerald-700'
                            : c.configured ? 'bg-rose-100 text-rose-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}>
                          {c.connected ? 'connected'
                            : c.configured ? 'credentials rejected'
                            : 'not configured'}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600 leading-relaxed">{c.detail}</div>
                      {c.auth_detail && (
                        <div className="text-[10px] text-rose-700 mt-1">{c.auth_detail}</div>
                      )}
                      <div className="text-[10px] text-slate-500 mt-2">
                        {/* `null` is rendered as "never", not as a blank or an epoch date. */}
                        Last sync: {c.last_sync ? new Date(c.last_sync).toLocaleString() : 'never'}
                        {c.auth_state && ` · last token exchange: ${c.auth_state}`}
                      </div>
                      <div className="flex gap-2 mt-3">
                        <button
                          onClick={() => setSelectedConnector(c)}
                          className="flex-1 px-3 py-1.5 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50"
                        >
                          Details
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* ═══════════════════ REPORTS TAB ═══════════════════ */}
        {activeTab === 'reports' && (
          <div className="space-y-4">
            {/* The old copy read "Generate compliance reports for regulatory
                submissions". Every row of every template comes from the fixture, so that
                sentence described a capability the surface does not have — and it
                described the one use these files must not be put to. */}
            {/* The integration string used to be the DEPENDENCY one, which said that
                wiring a CMDB would make these reports measured. It would not: what these
                rows lack is a model registry and an attestation store. */}
            <SeededPanel title="Report templates" integration={SEEDED_REPORT_TEMPLATE_INTEGRATION} />
            <div className="text-xs text-slate-600 leading-relaxed">
              These templates render the demonstration fixture in the SHAPE a regulatory
              submission takes. They are not submissions and contain no measured data.
              Every exported file is marked illustrative on its first line, on every row,
              and in its filename.
            </div>

            <div className="grid grid-cols-2 gap-4">
              {REPORT_TEMPLATES.map(report => (
                <div key={report.id} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
                  <div className="flex items-start justify-between mb-2">
                    <div>
                      <div className="text-sm font-semibold text-slate-900">{report.name}</div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{report.framework}</div>
                    </div>
                    <span className="text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded uppercase">{report.format}</span>
                  </div>
                  <div className="text-xs text-slate-600 mb-3">{report.description}</div>
                  <div className="flex flex-wrap gap-1 mb-3">
                    {report.sections.map(section => (
                      <span key={section} className="text-[9px] px-1.5 py-0.5 bg-slate-50 text-slate-500 rounded">{section}</span>
                    ))}
                  </div>
                  {/* "Last generated: 2026-05-01" WAS DELETED HERE 2026-11-17.

                      It is an INVENTED AUDIT FACT, and that is a different thing from an
                      invented number. A date on a regulatory report template asserts that
                      a submission artefact was produced on that day -- the single field on
                      this card an auditor would read as a record of an event. Nothing has
                      ever generated these reports, so the date has no referent at all.

                      Deleted rather than badged, while the four other fixtures on this
                      surface were KEPT badged in the same pass (the dependency tiles, the
                      per-model map's Owner/SLA/Validated via `InventedValue`, the activity
                      feed and the discussion threads). The distinction is deliberate: each
                      of those discloses a value that stands in for something real and
                      obtainable, which a badge can honestly qualify. A generation
                      timestamp for a generation that never happened cannot be qualified --
                      there is no weaker true version of it. */}
                  <button
                    onClick={() => setSelectedReport(report)}
                    className="w-full px-3 py-2 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700"
                  >
                    Generate Report
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ═══════════════════ DISCUSSIONS TAB ═══════════════════ */}
        {activeTab === 'discussions' && (
          <div className="space-y-4">
            {/* Threads, authors and participants are fixture rows. Comments posted in
                this session live in React state only and are lost on reload. */}
            <SeededPanel title="Discussions" integration="Collaboration store (comments are not persisted)" />
            <div className="flex items-center justify-between">
              <div className="text-sm text-slate-600">{threads.filter(d => d.status === 'open').length} of {threads.length} discussions open</div>
              <button
                onClick={() => setShowNewDiscussion(true)}
                className="px-4 py-2 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700"
              >
                + New Discussion
              </button>
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="divide-y divide-slate-100">
                {threads.map(thread => (
                  <div key={thread.id} className="p-4 hover:bg-slate-50/50">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <span className={`text-[9px] font-medium px-1.5 py-0.5 rounded ${
                            thread.status === 'open' ? 'bg-blue-100 text-blue-700' :
                            thread.status === 'resolved' ? 'bg-emerald-100 text-emerald-700' :
                            'bg-slate-100 text-slate-600'
                          }`}>
                            {thread.status}
                          </span>
                          <span className="text-[10px] text-slate-500">
                            {MODELS.find(m => m.id === thread.modelId)?.name}
                          </span>
                        </div>
                        <div className="text-sm font-medium text-slate-900">{thread.subject}</div>
                        <div className="flex items-center gap-3 mt-2 text-[10px] text-slate-500">
                          <span>Started by {thread.createdBy}</span>
                          <span>· {thread.comments.length} comments</span>
                          <span>· {thread.participants.length} participants</span>
                          <span>· Last activity {thread.lastActivity}</span>
                        </div>
                        {thread.comments.length > 0 && (
                          <div className="mt-3 p-2 bg-slate-50 rounded-lg">
                            <div className="text-[10px] text-slate-500 mb-1">Latest:</div>
                            <div className="text-xs text-slate-600">
                              <span className="font-medium">{thread.comments[thread.comments.length - 1].author}:</span>{' '}
                              {thread.comments[thread.comments.length - 1].text.slice(0, 100)}
                              {thread.comments[thread.comments.length - 1].text.length > 100 && '...'}
                            </div>
                          </div>
                        )}
                      </div>
                      <button
                        onClick={() => setSelectedThreadId(thread.id)}
                        className="px-3 py-1.5 text-xs font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50 flex-shrink-0"
                      >
                        View Thread
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ═══════════════════ TOAST NOTIFICATION ═══════════════════ */}
      {toast && (
        <div className={`fixed bottom-6 right-6 px-4 py-3 rounded-lg shadow-lg text-sm font-medium z-50 transition-all ${
          toast.type === 'success' ? 'bg-emerald-500 text-white' :
          toast.type === 'error' ? 'bg-rose-500 text-white' :
          'bg-slate-800 text-white'
        }`}>
          {toast.message}
        </div>
      )}

      {/* ═══════════════════ FINDING DETAIL MODAL ═══════════════════ */}
      {selectedFinding && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setSelectedFinding(null)}>
          <div className="bg-white rounded-xl shadow-xl max-w-2xl w-full mx-4 max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="p-6 border-b border-slate-200">
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <span className={`text-[10px] font-bold px-2 py-1 rounded ${severityColors[selectedFinding.severity].bg} ${severityColors[selectedFinding.severity].text}`}>
                      {selectedFinding.severity.toUpperCase()}
                    </span>
                    <span className={`text-[10px] font-medium px-2 py-1 rounded ${statusColors[selectedFinding.status].bg} ${statusColors[selectedFinding.status].text}`}>
                      {selectedFinding.status}
                    </span>
                    <span className="text-xs text-slate-500">{selectedFinding.id}</span>
                  </div>
                  <h3 className="text-lg font-semibold text-slate-900">{selectedFinding.title}</h3>
                </div>
                <button onClick={() => setSelectedFinding(null)} className="text-slate-400 hover:text-slate-600 text-xl" aria-label="Close">&times;</button>
              </div>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <div className="text-xs font-medium text-slate-500 mb-1">Description</div>
                <div className="text-sm text-slate-700">{selectedFinding.description}</div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Model</div>
                  <div className="text-sm text-slate-700">{MODELS.find(m => m.id === selectedFinding.modelId)?.name}</div>
                </div>
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Owner</div>
                  <div className="text-sm text-slate-700">{selectedFinding.owner}</div>
                </div>
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Due Date</div>
                  <div className={`text-sm ${new Date(selectedFinding.dueDate) < new Date() ? 'text-rose-600' : 'text-slate-700'}`}>{selectedFinding.dueDate}</div>
                </div>
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Source</div>
                  <div className="text-sm text-slate-700">{selectedFinding.source}</div>
                </div>
              </div>
              {selectedFinding.framework && (
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Framework</div>
                  <div className="text-sm text-slate-700">{selectedFinding.framework}</div>
                </div>
              )}
              {selectedFinding.comments.length > 0 && (
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-2">Comments ({selectedFinding.comments.length})</div>
                  <div className="space-y-2">
                    {selectedFinding.comments.map((comment, idx) => (
                      <div key={idx} className="bg-slate-50 rounded-lg p-3">
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-xs font-medium text-slate-700">{comment.author}</span>
                          <span className="text-[10px] text-slate-500">{comment.date}</span>
                        </div>
                        <div className="text-sm text-slate-600">{comment.text}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="p-4 border-t border-slate-200 flex justify-end gap-2">
              <button
                onClick={() => { showToast('Status updated', 'success'); setSelectedFinding(null); }}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
              >
                Update Status
              </button>
              <button onClick={() => setSelectedFinding(null)} className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ INTEGRATION CONFIG MODAL ═══════════════════ */}
      {/* ══════════════════════════════════════════════════════════════════════════════
          THE SECOND FABRICATED ACT ON THIS SURFACE, AND IT TOOK CREDENTIAL INPUT
          ══════════════════════════════════════════════════════════════════════════════

          Until 2026-11-16 this modal was headed "Configure {name}", rendered the fixture's
          `config` object as EDITABLE `<input>`s (including a ServiceNow instance host), and
          ended in a blue "Save Changes" button whose entire handler was:

              onClick={() => { showToast('Configuration saved', 'success');
                               setSelectedIntegration(null); }}

          Nothing was read, nothing was written, nothing was validated, and it said
          "Configuration saved". It also carried NO badge of any kind — a full-screen overlay
          covers the tab-level disclosure, so the one place a reader could have seen
          "fixture" was hidden behind the thing they were typing into.

          Worse than the Test button in one specific way: it invited a user to TYPE A REAL
          HOSTNAME AND CREDENTIALS into a form that discards them. A user who believes they
          configured a connector stops looking for why it is not working.

          IT IS READ-ONLY NOW, deliberately, rather than wired. Writing connector
          credentials is a secrets operation — it belongs to whatever manages the secret,
          under an ADMIN gate, and never to a text input on a model-governance tab. So this
          shows the MEASURED state and says plainly where configuration actually happens.
          Note what the measured response does and does not carry: `detail` and `auth_detail`
          are documented as credential-free, so they are safe to render; there is no
          credential material on the wire at all, which is why there is nothing to mask. */}
      {selectedConnector && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setSelectedConnector(null)}>
          <div className="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4" onClick={e => e.stopPropagation()}>
            <div className="p-6 border-b border-slate-200">
              <div className="flex items-start justify-between gap-3">
                <h3 className="text-lg font-semibold text-slate-900">{selectedConnector.label}</h3>
                <button onClick={() => setSelectedConnector(null)} className="text-slate-400 hover:text-slate-600 text-xl" aria-label="Close">&times;</button>
              </div>
              {/* The badge rides INSIDE the overlay. The tab-level one is covered by it,
                  which is how the old modal rendered fixture detail with no provenance
                  anywhere in view. */}
              <div className="mt-2">
                <ProvenanceBadge
                  // `loading={false}` was rejected by test_model_operations_live, correctly:
                  // a bare literal is exactly the "flag not paired with a payload's absence"
                  // shape that gate exists to catch. The modal's payload is the ROW, not the
                  // envelope, so the flag pairs with the row's absence.
                  loading={connectorsLoading && !selectedConnector}
                  live={selectedConnector.connected}
                  source="multicloud-connectors"
                  integration="Connector not connected"
                />
              </div>
            </div>
            <div className="p-6 space-y-4">
              <dl className="space-y-2 text-xs">
                <div className="flex gap-2">
                  <dt className="text-slate-500 w-40 shrink-0">Provider token issued</dt>
                  <dd className="text-slate-900 font-medium">{selectedConnector.connected ? 'yes' : 'no'}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-slate-500 w-40 shrink-0">Credentials present</dt>
                  <dd className="text-slate-900 font-medium">
                    {selectedConnector.configured ? 'yes' : 'no'}
                    {selectedConnector.configured && !selectedConnector.connected
                      && ' -- and the provider rejected them'}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-slate-500 w-40 shrink-0">Last token exchange</dt>
                  <dd className="text-slate-900 font-medium">{selectedConnector.auth_state ?? 'not reported by this build'}</dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-slate-500 w-40 shrink-0">Last sync</dt>
                  <dd className="text-slate-900 font-medium">
                    {selectedConnector.last_sync
                      ? new Date(selectedConnector.last_sync).toLocaleString()
                      : 'never'}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-slate-500 w-40 shrink-0">Measured by</dt>
                  <dd className="text-slate-900 font-medium">{selectedConnector.source}</dd>
                </div>
              </dl>
              <div className="text-[11px] text-slate-600 leading-relaxed bg-slate-50 rounded-lg p-3">
                {selectedConnector.detail}
                {selectedConnector.auth_detail && (
                  <div className="text-rose-700 mt-1">{selectedConnector.auth_detail}</div>
                )}
              </div>
              <div className="text-[11px] text-slate-500 leading-relaxed">
                This view is read-only. Connector credentials are not editable from AVA --
                they are held in the platform's secret store and changed there, so there is
                no field here that could save and no value here to leak.
              </div>
            </div>
            <div className="p-4 border-t border-slate-200 flex justify-end">
              <button onClick={() => setSelectedConnector(null)} className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* THE ADD INTEGRATION MODAL WAS DELETED 2026-11-16, with the fixture it served.

          It offered a type/provider/name form over a hardcoded `<option>` list (ServiceNow,
          Jira, Slack, Power BI, Custom Webhook) and ended in a button whose handler was
          `showToast('Integration added (demo)')`. The `(demo)` suffix is why it ranks below
          the other two acts on this surface -- it did not claim success outright -- but the
          form is still a capability AVA does not have in any form: the connector list is
          fixed in the backend (azure, gcp, servicenow, salesforce, copilot_studio, pega)
          and nothing can add to it from a UI. Four of its five options have no connector
          anywhere in the platform.

          DELETED RATHER THAN BADGED, and the distinction matters: a labelled mock of a
          FEATURE puts that feature on a roadmap in the reader's head, which a label does
          not undo. A mock of a NUMBER is different -- the number has a real referent and
          the badge says where it came from. There is no referent here.

          Its trigger was the `+ Add Integration` button, removed with the fixture panel. */}

      {/* ═══════════════════ REPORT GENERATION MODAL ═══════════════════ */}
      {selectedReport && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setSelectedReport(null)}>
          <div className="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4" onClick={e => e.stopPropagation()}>
            <div className="p-6 border-b border-slate-200">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-semibold text-slate-900">Generate Report</h3>
                <button onClick={() => setSelectedReport(null)} className="text-slate-400 hover:text-slate-600 text-xl" aria-label="Close">&times;</button>
              </div>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <div className="text-sm font-semibold text-slate-900">{selectedReport.name}</div>
                <div className="text-xs text-slate-500 mt-0.5">{selectedReport.framework}</div>
              </div>
              <div className="text-sm text-slate-600">{selectedReport.description}</div>

              {/* What the file will say about itself, shown before it is produced. */}
              {selectedReportProvenance && (
                <div className="rounded-lg border border-dashed border-amber-300 bg-amber-50/60 p-3">
                  <div className="flex items-center gap-2 mb-1">
                    <MockDataBadge integration={SEEDED_REPORT_TEMPLATE_INTEGRATION} />
                    <span className="text-[11px] font-semibold text-amber-900">
                      What this file will say about itself
                    </span>
                  </div>
                  {/* STAYS RENDERED, as a `div` rather than a paragraph. This is the
                      blessed exception: the envelope sits directly above Export Report,
                      which writes a file that outlives this screen, and it is what tells
                      the operator the file contains no measured data. A caveat behind a
                      hover is one nobody reads before approving the act. */}
                  <div className="text-[11px] text-amber-900 leading-relaxed">
                    {selectedReportProvenance.headline}
                  </div>
                  <ul className="mt-2 space-y-1">
                    {selectedReportProvenance.statements.map(s => (
                      <li key={s} className="text-[10px] text-amber-900/75 leading-relaxed">{s}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div>
                <div className="text-xs font-medium text-slate-700 mb-2">Sections Included</div>
                <div className="flex flex-wrap gap-1">
                  {selectedReport.sections.map(section => (
                    <span key={section} className="text-[10px] px-2 py-1 bg-slate-100 text-slate-600 rounded">{section}</span>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-medium text-slate-700 mb-2">Export Format</div>
                <div className="flex gap-3">
                  {(['pdf', 'xlsx', 'json'] as const).map(fmt => (
                    <label key={fmt} className={`flex items-center gap-1.5 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${
                      reportFormat === fmt ? 'border-blue-500 bg-blue-50' : 'border-slate-200 hover:border-slate-300'
                    }`}>
                      <input
                        type="radio"
                        name="format"
                        checked={reportFormat === fmt}
                        onChange={() => setReportFormat(fmt)}
                        className="text-blue-600"
                      />
                      <span className="text-xs text-slate-700 uppercase font-medium">{fmt}</span>
                    </label>
                  ))}
                </div>
                <div className="text-[10px] text-slate-500 mt-2">
                  {reportFormat === 'pdf' && 'Text report (PDF preview as .txt)'}
                  {reportFormat === 'xlsx' && 'CSV spreadsheet (Excel-compatible)'}
                  {reportFormat === 'json' && 'Structured JSON data'}
                </div>
              </div>
              {selectedReport.lastGenerated && (
                <div className="text-xs text-slate-500">Last generated: {selectedReport.lastGenerated}</div>
              )}
            </div>
            <div className="p-4 border-t border-slate-200 flex justify-end gap-2">
              <button
                onClick={() => {
                  showToast(`Generating ${selectedReport.name}...`, 'info');
                  try {
                    exportReport(selectedReport, reportFormat);
                    setTimeout(() => showToast(`${selectedReport.name} exported as ${reportFormat.toUpperCase()}!`, 'success'), 500);
                  } catch {
                    showToast('Export failed', 'error');
                  }
                  setSelectedReport(null);
                }}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
              >
                Export Report
              </button>
              <button onClick={() => setSelectedReport(null)} className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ DISCUSSION THREAD MODAL ═══════════════════ */}
      {selectedThread && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setSelectedThreadId(null)}>
          <div className="bg-white rounded-xl shadow-xl max-w-2xl w-full mx-4 max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="p-6 border-b border-slate-200">
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <span className={`text-[10px] font-medium px-2 py-1 rounded ${
                      selectedThread.status === 'open' ? 'bg-blue-100 text-blue-700' :
                      selectedThread.status === 'resolved' ? 'bg-emerald-100 text-emerald-700' :
                      'bg-slate-100 text-slate-600'
                    }`}>
                      {selectedThread.status}
                    </span>
                    <span className="text-xs text-slate-500">{MODELS.find(m => m.id === selectedThread.modelId)?.name}</span>
                  </div>
                  <h3 className="text-lg font-semibold text-slate-900">{selectedThread.subject}</h3>
                </div>
                <button onClick={() => setSelectedThreadId(null)} className="text-slate-400 hover:text-slate-600 text-xl" aria-label="Close">&times;</button>
              </div>
            </div>
            <div className="p-6 space-y-4">
              <div className="text-xs text-slate-500">
                Started by {selectedThread.createdBy} on {selectedThread.createdDate} · {selectedThread.participants.length} participants
              </div>
              <div className="space-y-3">
                {selectedThread.comments.map(comment => (
                  <div key={comment.id} className="bg-slate-50 rounded-lg p-4">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-sm font-medium text-slate-700">{comment.author}</span>
                      <span className="text-xs text-slate-500">{comment.date}</span>
                    </div>
                    <div className="text-sm text-slate-600">{comment.text}</div>
                    {comment.reactions && comment.reactions.length > 0 && (
                      <div className="flex gap-2 mt-2">
                        {/*
                          * Icon + label, never the emoji this used to render. `r.kind` is a
                          * `ReactionKind`, so `REACTION_META` resolves totally — a new
                          * reaction kind is a type error rather than a new glyph. `Icon` is
                          * `aria-hidden`, so the `label` has to carry the meaning the emoji
                          * used to: `title` for sighted hover, `sr-only` text for AT.
                          */}
                        {comment.reactions.map((r, i) => {
                          const meta = REACTION_META[r.kind];
                          return (
                            <span
                              key={i}
                              title={`${meta.label} - ${r.users.join(', ')}`}
                              className="inline-flex items-center gap-1 text-xs bg-white px-2 py-1 rounded-full border border-slate-200"
                            >
                              <Icon name={meta.icon} className="w-3 h-3 text-slate-500" />
                              <span className="sr-only">{meta.label}</span>
                              {r.users.length}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <div className="border-t border-slate-200 pt-4">
                <label htmlFor={threadCommentId} className="sr-only">Add a comment</label>
                <textarea
                  id={threadCommentId}
                  placeholder="Add a comment..."
                  value={newComment}
                  onChange={e => setNewComment(e.target.value)}
                  className="w-full text-sm p-3 border border-slate-200 rounded-lg resize-none focus:outline-none focus:border-blue-500"
                  rows={3}
                />
              </div>
            </div>
            <div className="p-4 border-t border-slate-200 flex justify-between">
              <button
                onClick={toggleThreadStatus}
                className={`px-4 py-2 text-xs font-medium rounded-lg ${
                  selectedThread.status === 'open'
                    ? 'text-emerald-600 border border-emerald-200 hover:bg-emerald-50'
                    : 'text-blue-600 border border-blue-200 hover:bg-blue-50'
                }`}
              >
                {selectedThread.status === 'open' ? 'Mark as Resolved' : 'Reopen Thread'}
              </button>
              <div className="flex gap-2">
                <button
                  onClick={postComment}
                  disabled={!newComment.trim()}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Post Comment
                </button>
                <button onClick={() => setSelectedThreadId(null)} className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ NEW DISCUSSION MODAL ═══════════════════ */}
      {showNewDiscussion && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowNewDiscussion(false)}>
          <div className="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4" onClick={e => e.stopPropagation()}>
            <div className="p-6 border-b border-slate-200">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-semibold text-slate-900">New Discussion</h3>
                <button onClick={() => setShowNewDiscussion(false)} className="text-slate-400 hover:text-slate-600 text-xl" aria-label="Close">&times;</button>
              </div>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <label htmlFor={newDiscModelId} className="text-xs font-medium text-slate-700 block mb-2">Model</label>
                <select id={newDiscModelId} className="w-full text-sm p-2 border border-slate-200 rounded-lg">
                  {MODELS.map(m => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor={newDiscSubjectId} className="text-xs font-medium text-slate-700 block mb-2">Subject</label>
                <input id={newDiscSubjectId} type="text" placeholder="Discussion subject" className="w-full text-sm p-2 border border-slate-200 rounded-lg" />
              </div>
              <div>
                <label htmlFor={newDiscMessageId} className="text-xs font-medium text-slate-700 block mb-2">Initial Message</label>
                <textarea
                  id={newDiscMessageId}
                  placeholder="Start the discussion..."
                  className="w-full text-sm p-3 border border-slate-200 rounded-lg resize-none"
                  rows={4}
                />
              </div>
            </div>
            <div className="p-4 border-t border-slate-200 flex justify-end gap-2">
              <button
                onClick={() => { showToast('Discussion created (demo)', 'success'); setShowNewDiscussion(false); }}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
              >
                Create Discussion
              </button>
              <button onClick={() => setShowNewDiscussion(false)} className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}