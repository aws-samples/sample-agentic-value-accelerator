/**
 * DataGovernanceLanding — Hub for data governance sub-modules
 *
 * Tabs:
 * - Dashboard: KPIs, charts, metrics at a glance
 * - Tools: Core capabilities, Knowledge Architecture, Assessment modules
 * - Setup: Getting started guide, maturity assessment
 */

import { useState, useMemo, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useDataGovernance } from './useDataGovernance';
import { useDataReadiness } from './useDataReadiness';
import { PII_COVERAGE_TARGET, computeMaturityAssessment } from './dataReadinessEngine';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import {
  chartProvenance,
  domainTableCountBasis,
  qualityRuleBasis,
  type ChartProvenance,
  type QualityRuleBasis,
} from './dataGovernanceDerive';
import {
  sensitivityDisclosures as deriveSensitivityDisclosures,
  type MacieSensitivityFacts,
} from './macieSensitivityDisclosure';
import { SetupGuidanceCard } from '../SetupGuidanceCard';
import { governDataCatalogApi, type DataCatalogSummary } from '../../../api/client';
import { MATURITY_QUESTIONS, DATA_DOMAINS, QUALITY_RULES, AI_DATASETS, tooltipStyle } from './dataGovernanceData';
import { RadarChart, Radar, PolarGrid, PolarAngleAxis, PolarRadiusAxis, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell, PieChart, Pie } from 'recharts';
import { Icon, type IconName } from '../icons';
import KnowledgeSources from './KnowledgeSources';
import KnowledgeBaseGovernance from './KnowledgeBaseGovernance';
import RagSecurityControls from './RagSecurityControls';
import DataSensitivity from './DataSensitivity';
import CoreBadge from '../CoreBadge';
import { useDataSources } from '../DataSourceContext';

// ─────────────────────────── Constants ───────────────────────────

function sensitivityBucket(classification: string): string {
  const c = classification.toLowerCase();
  if (c.includes('phi')) return 'PHI';
  if (c.includes('pci')) return 'PCI';
  if (c.includes('pii')) return 'PII';
  if (c.includes('public') || c.includes('synthetic') || c.includes('no pii')) return 'Public / Synthetic';
  if (c.includes('regulatory') || c.includes('government')) return 'Regulatory';
  if (c.includes('confidential') || c.includes('restricted')) return 'Confidential / Restricted';
  return 'Other';
}

const SENSITIVITY_COLORS: Record<string, string> = {
  'PHI': '#ef4444', 'PCI': '#f59e0b', 'PII': '#8b5cf6',
  'Regulatory': '#3b82f6', 'Confidential / Restricted': '#0ea5e9',
  'Public / Synthetic': '#10b981', 'Other': '#94a3b8',
};

/**
 * Macie's OWN four bucket-sensitivity states, from GetBucketStatistics.
 *
 * These are deliberately NOT sensitivity classifications and must never be merged into
 * the detection pie above — that chart counts DETECTIONS, these count BUCKETS, and
 * summing the two into one denominator is what the removed backend "Public" slice did.
 *
 * `not_classified` gets slate, not green. It means Macie has never analyzed the bucket,
 * so it is the absence of a measurement, not a reassuring result; the backend used to
 * report those buckets as "Public" in emerald, which inverted the risk. `Analyzed, none
 * found` is the only state that earns green, and it earns it because Macie actually
 * looked.
 */
const COVERAGE_ORDER = ['sensitive', 'not_sensitive', 'not_classified', 'classification_error'] as const;
type CoverageKey = typeof COVERAGE_ORDER[number];

const COVERAGE_STYLE: Record<CoverageKey, { label: string; color: string }> = {
  sensitive: { label: 'Sensitive data found', color: '#8b5cf6' },
  not_sensitive: { label: 'Analyzed, none found', color: '#10b981' },
  not_classified: { label: 'Not classified', color: '#64748b' },
  classification_error: { label: 'Classification error', color: '#f97316' },
};

/**
 * TEMPORARY local mirror of the backend's `sensitivity.coverage` block.
 *
 * `api/client.ts` was owned by another change this cycle, so `MacieBucketCoverage` is
 * not on `DataCatalogSummary` yet. Delete this interface AND `readCoverage` below the
 * moment the typed field lands in client.ts — they exist only so this file typechecks
 * against a payload the shared type does not describe yet.
 *
 * Every count is `number | null` on purpose: null means that state was never measured,
 * and collapsing it to 0 would assert "no buckets are in this state".
 */
interface MacieBucketCoverage {
  buckets_total: number | null;
  sensitive: number | null;
  not_sensitive: number | null;
  not_classified: number | null;
  classification_error: number | null;
  never_analyzed: number | null;
  monitored_by_job: number | null;
  buckets_examined: number | null;
  never_analyzed_is_floor: boolean;
  last_updated: string | null;
  note: string | null;
}

function readCoverage(sens: DataCatalogSummary['sensitivity'] | undefined): MacieBucketCoverage | null {
  if (!sens) return null;
  return (sens as typeof sens & { coverage?: MacieBucketCoverage | null }).coverage ?? null;
}

/**
 * TEMPORARY local mirror, same reason and same lifetime as `readCoverage` above.
 *
 * These five fields are newer than `DataCatalogSummary['sensitivity']` in
 * `api/client.ts`, which is owned by another change this cycle. Delete this function the
 * moment they land on the shared type. What they are, and why each one exists:
 *
 *   `buckets_with_findings`           distinct buckets in the bounded FINDINGS sweep.
 *   `buckets_with_findings_is_floor`  true when that sweep was capped.
 *   `detections_unclassified`         occurrences Macie reported with NO category.
 *   `unclassified_types`              the detection types those occurrences came from.
 *   `detections_without_count`        detections that omitted the optional `count`.
 *
 * The first two exist because the backend used to publish the findings-sweep bucket
 * count under BOTH `buckets_analyzed` and `buckets_with_sensitive`, so the payload said
 * "2 analyzed / 2 sensitive" beside a coverage block saying 51 monitored and 46 with a
 * verdict. The last three exist because unclassified detections used to be charted as a
 * grey "Other" slice — a classification nobody performed.
 *
 * Every one is read as `?? null` / `?? []`, so a backend that has not been rebuilt yet
 * yields no disclosure rather than a fabricated zero.
 */
type NewSensitivityFields = {
  buckets_with_findings?: number | null;
  buckets_with_findings_is_floor?: boolean | null;
  detections_unclassified?: number | null;
  unclassified_types?: string[] | null;
  detections_without_count?: number | null;
};

function readSensitivityFacts(
  sens: DataCatalogSummary['sensitivity'] | undefined,
): MacieSensitivityFacts | null {
  if (!sens) return null;
  const extra = sens as typeof sens & NewSensitivityFields;
  return {
    live: sens.live,
    coverage: readCoverage(sens),
    buckets_analyzed: sens.buckets_analyzed,
    verdict_states_measured: sens.verdict_states_measured,
    buckets_with_findings: extra.buckets_with_findings ?? null,
    buckets_with_findings_is_floor: extra.buckets_with_findings_is_floor === true,
    detections_unclassified: extra.detections_unclassified ?? null,
    unclassified_types: extra.unclassified_types ?? [],
    detections_without_count: extra.detections_without_count ?? null,
  };
}

// Tab definitions matching FinOps style
type Tab = 'dashboard' | 'lineage' | 'quality' | 'knowledge' | 'knowledgebases' | 'assessment';

const TABS: { id: Tab; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'lineage', label: 'Lineage' },
  { id: 'quality', label: 'Quality' },
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'knowledgebases', label: 'Knowledge Bases' },
  { id: 'assessment', label: 'Assessment' },
];

// Module definitions
const PRIMARY_MODULES: { id: string; path: string; label: string; description: string; icon: IconName; color: string }[] = [
  { id: 'agents', path: '/govern/data/agents', label: 'Agent Data Profiles', description: 'Data sources, guardrails, and protection status', icon: 'cpu-chip', color: 'indigo' },
  { id: 'lineage', path: '/govern/data/lineage', label: 'Data Lineage', description: 'Track data provenance and flow visualization', icon: 'link', color: 'blue' },
  { id: 'access', path: '/govern/data/access', label: 'Access Control', description: 'Service approvals and permission tracking', icon: 'finger-print', color: 'rose' },
  { id: 'quality', path: '/govern/data/quality', label: 'Data Quality', description: 'Quality rules and validation monitoring', icon: 'check-circle', color: 'emerald' },
  { id: 'inventory', path: '/govern/data/inventory', label: 'AI Estate Inventory', description: 'Tagged AWS resources behind the AI estate', icon: 'server-stack', color: 'violet' },
];

const KNOWLEDGE_MODULES: { id: string; path: string; label: string; description: string; icon: IconName; color: string }[] = [
  { id: 'graphrag', path: '/govern/data/graphrag', label: 'GraphRAG', description: 'Knowledge graph-enhanced retrieval', icon: 'sparkles', color: 'purple' },
  { id: 'ontology', path: '/govern/data/ontology', label: 'Data Ontology', description: 'Semantic layer for AI agents', icon: 'circle-stack', color: 'indigo' },
  { id: 'taxonomy', path: '/govern/data/taxonomy', label: 'Data Taxonomy', description: 'Hierarchical classification schemas', icon: 'folder', color: 'emerald' },
  { id: 'glossary', path: '/govern/data/glossary', label: 'Business Glossary', description: 'Standardized terminology', icon: 'book-open', color: 'blue' },
];

const ASSESSMENT_MODULES: { id: string; path: string; label: string; description: string; icon: IconName; color: string }[] = [
  { id: 'readiness', path: '/govern/data/readiness', label: 'AI Readiness', description: '7-dimension derived scorecard (0-100)', icon: 'viewfinder-circle', color: 'cyan' },
  { id: 'maturity', path: '/govern/data/maturity', label: 'Maturity Journey', description: 'Improvement roadmap', icon: 'chart-line', color: 'amber' },
  { id: 'metadata', path: '/govern/data/metadata', label: 'Metadata Management', description: 'RAG metadata schemas', icon: 'tag', color: 'violet' },
];

const colorClasses: Record<string, { bg: string; border: string; text: string; iconBg: string }> = {
  emerald: { bg: 'from-emerald-50 to-green-50', border: 'border-emerald-200/60', text: 'text-emerald-800', iconBg: 'bg-emerald-500' },
  violet: { bg: 'from-violet-50 to-purple-50', border: 'border-violet-200/60', text: 'text-violet-800', iconBg: 'bg-violet-500' },
  purple: { bg: 'from-purple-50 to-fuchsia-50', border: 'border-purple-200/60', text: 'text-purple-800', iconBg: 'bg-purple-500' },
  cyan: { bg: 'from-cyan-50 to-blue-50', border: 'border-cyan-200/60', text: 'text-cyan-800', iconBg: 'bg-cyan-500' },
  blue: { bg: 'from-blue-50 to-indigo-50', border: 'border-blue-200/60', text: 'text-blue-800', iconBg: 'bg-blue-500' },
  amber: { bg: 'from-amber-50 to-yellow-50', border: 'border-amber-200/60', text: 'text-amber-800', iconBg: 'bg-amber-500' },
  indigo: { bg: 'from-indigo-50 to-violet-50', border: 'border-indigo-200/60', text: 'text-indigo-800', iconBg: 'bg-indigo-500' },
  rose: { bg: 'from-rose-50 to-pink-50', border: 'border-rose-200/60', text: 'text-rose-800', iconBg: 'bg-rose-500' },
};

/**
 * Neutral badge for a DERIVED value: computed from live counts via a heuristic,
 * so it must not be presented as a live measurement.
 */
function DerivedBadge({ detail }: { detail?: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300 cursor-help"
      title={detail || 'Derived from live counts via a heuristic — not a direct measurement'}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
      Derived
    </span>
  );
}

// ─────────────────────────── Main Component ───────────────────────────

export default function DataGovernanceLanding() {
  const [activeTab, setActiveTab] = useState<Tab>(() => {
    const saved = localStorage.getItem('data-governance-tab');
    return (saved as Tab) || 'dashboard';
  });

  useEffect(() => {
    localStorage.setItem('data-governance-tab', activeTab);
  }, [activeTab]);

  const dg = useDataGovernance();
  // The module's single CONTROL READINESS ladder (0-100, derived from AWS control-plane
  // signals, with `scored`/`live`/`target` gating). The landing page reads the same hook
  // the /govern/data/readiness page does, so both surfaces show one readiness number on
  // one scale instead of two contradicting ladders.
  const readiness = useDataReadiness();
  const [catalog, setCatalog] = useState<DataCatalogSummary | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const { updateSource } = useDataSources();

  useEffect(() => {
    let cancelled = false;
    setCatalogLoading(true);
    governDataCatalogApi.summary()
      .then(data => {
        if (!cancelled) {
          setCatalog(data);
          // Report aws-glue status if catalog data came from Glue
          if (data?.catalog?.live) {
            updateSource('aws-glue', {
              name: 'Glue Data Catalog',
              provider: 'aws',
              status: 'live',
              lastFetch: Date.now(),
              description: 'Data catalog and quality rules',
            });
          }
        }
      })
      .catch(err => {
        console.warn('Data catalog fetch failed:', err);
        if (!cancelled) {
          updateSource('aws-glue', {
            name: 'Glue Data Catalog',
            provider: 'aws',
            status: 'error',
            error: 'API unavailable',
            description: 'Data catalog and quality rules',
          });
        }
      })
      .finally(() => { if (!cancelled) setCatalogLoading(false); });
    return () => { cancelled = true; };
  }, [updateSource]);

  // ── Chart data computations ──
  //
  // LIVENESS IS A PROPERTY OF THE RESPONSE, NOT OF A ROW.
  // These memos used to stamp an `isLive` flag onto every array ELEMENT, and the
  // provenance chips below then tested `chartData[0]?.isLive` — the first element's
  // copy of a response-level fact standing in for the whole chart. Two problems:
  // an EMPTY array read `SAMPLE` no matter what the payload said, and the shape
  // implied per-row flags that could disagree when in fact both branches wrote the
  // same value to every row. Each memo now returns `{ live, rows }` once, so the chip
  // and the rows it describes are derived from the same branch decision.
  // `table_count` IS NULLABLE and the null reaches this memo. A database whose
  // `glue:GetTables` call was refused sends null, not 0. Feeding that straight into
  // `datasets` put a null in a Recharts `<Bar>`, which draws NOTHING — visually identical
  // to a measured zero and the most reassuring possible reading of a permission error.
  //
  // Unmeasured domains are therefore EXCLUDED from the plotted rows and counted, with the
  // count stated under the chart. Same shape as `sensitivityDisclosures` below, which
  // already does this for the rows Macie never classified. A measured 0 keeps its row and
  // plots as a zero-height bar, because that is a real answer.
  const domainChart = useMemo(() => {
    if (catalog?.catalog.live && catalog.catalog.domains.length > 0) {
      // Pure, and unit-tested in `test_unmeasured_numerics.test.ts`.
      const basis = domainTableCountBasis(
        catalog.catalog.domains.slice(0, 8),
        name => name.split('_')[0].substring(0, 12),
      );
      return { live: true, ...basis };
    }
    return {
      live: false,
      rows: DATA_DOMAINS.map(d => ({ name: d.name.split(' ')[0], datasets: d.datasets })),
      unknownNames: [] as string[],
      attempted: DATA_DOMAINS.length,
    };
  }, [catalog]);

  const sensitivityChart = useMemo(() => {
    const sens = catalog?.sensitivity;

    // 1) Measured DETECTIONS. The honest first choice when Macie has findings.
    if (sens?.live && sens.sensitivity_breakdown.length > 0) {
      return {
        live: true,
        kind: 'detections' as const,
        rows: sens.sensitivity_breakdown.map(b => ({ name: b.category, value: b.count, color: b.color })),
      };
    }

    // 2) No detections, but Macie's BUCKET COVERAGE was measured. This branch exists
    // because the backend used to fabricate a "Public" slice here, colouring every
    // monitored bucket emerald on the strength of Macie reporting zero findings — a
    // claim nobody measured, and indistinguishable from Macie never having scanned.
    // Macie's own four states are a real measurement, so render those instead.
    const cov = readCoverage(sens);
    if (sens?.live && cov) {
      const rows = COVERAGE_ORDER
        .map(key => ({ key, value: cov[key] }))
        // `typeof === 'number'` and not a truthiness test: null means that state was
        // never measured and must be omitted, while 0 is a real measured zero.
        .filter((r): r is { key: CoverageKey; value: number } => typeof r.value === 'number' && r.value > 0)
        .map(r => ({ name: COVERAGE_STYLE[r.key].label, value: r.value, color: COVERAGE_STYLE[r.key].color }));
      if (rows.length > 0) {
        return { live: true, kind: 'coverage' as const, rows };
      }
    }

    // 3) Nothing measured. Badge-gated sample mix.
    const counts = AI_DATASETS.reduce<Record<string, number>>((acc, d) => {
      const k = sensitivityBucket(d.classification);
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
    return {
      live: false,
      kind: 'mock' as const,
      rows: Object.entries(counts).map(([name, value]) => ({ name, value, color: SENSITIVITY_COLORS[name] ?? '#94a3b8' })),
    };
  }, [catalog]);

  /**
   * EVERY exclusion the sensitivity pie makes, stated in words under the chart.
   *
   * This used to be one sentence about bucket coverage — the count the fabricated
   * "Public" slice hid. The chart drops three different kinds of row now, so the
   * disclosure is a LIST and the derivation moved to a pure, value-tested module
   * (`macieSensitivityDisclosure.ts`, gated by
   * `src/tests/test_macie_sensitivity_disclosure.test.ts`). `tsc` cannot catch a
   * `?? 0` or a flipped null test, which is the only reason that extraction is worth
   * the indirection.
   *
   * It also prints the TWO bucket counts side by side. The backend published the
   * findings-sweep count under both `buckets_analyzed` and `buckets_with_sensitive`,
   * so one card said 2 while the coverage block beside it said 46. Both numbers are
   * correct; they answer different questions, and the surface now says so.
   */
  const sensitivityDisclosures = useMemo(
    () => deriveSensitivityDisclosures(readSensitivityFacts(catalog?.sensitivity)),
    [catalog],
  );

  /**
   * THREE ARMS, because `total_quality_rules` is now `number | null`.
   *
   * The old guard was `catalog.catalog.total_quality_rules > 0`. `null > 0` is `false`, so
   * a REFUSED `glue:ListDataQualityRulesets` walk fell into the seeded-sample arm and the
   * card rendered a 75%-passing pie built out of `QUALITY_RULES` — under a Mock badge, but
   * sitting next to a backend `note` that said the rule count was unreadable. Worse, with
   * the old backend it fell there carrying `total: 0`, which drove the "No quality rules"
   * empty state: a verdict about the customer's data-governance maturity assembled from a
   * permission error.
   *
   * `measured` is the gate, and it is `quality_rules_measured` / an explicit `!== null` —
   * never `total > 0`, which cannot separate "unreadable" from "none configured".
   *   measured === false -> `total: null`, no pie, no pass rate, no setup guide.
   *   measured, total 0  -> `total: 0`, the honest "No quality rules" empty state.
   *   measured, total >0 -> the division runs.
   */
  const qualityChart = useMemo(() => qualityRuleBasis({
    live: !!catalog?.catalog.live,
    total: catalog?.catalog.total_quality_rules ?? null,
    passing: catalog?.catalog.quality_rules_passing ?? null,
    // Trust the explicit backend gate when it is present; `qualityRuleBasis` falls back
    // to the two null tests when an older payload omits it.
    measuredFlag: catalog?.catalog.quality_rules_measured,
    sample: {
      total: QUALITY_RULES.length,
      passing: QUALITY_RULES.filter(r => r.status === 'pass').length,
    },
  }), [catalog]);

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <Link to="/govern" className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium">
          ← Govern
        </Link>

        {/* Header */}
        <div className="flex items-end justify-between mt-3 mb-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">Data Governance</h1>
              <CoreBadge module="data" />
            </div>
            <p className="text-slate-500 mt-1 max-w-2xl">
              Govern the data behind your AI — quality controls, PII sensitivity, lineage, access, and knowledge-base oversight.
            </p>
          </div>
        </div>

        {/* Tab navigation - matches FinOps style */}
        <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl mb-6 w-fit" role="tablist" aria-label="Data Governance sections">
          {TABS.map(tab => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={activeTab === tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${
                activeTab === tab.id
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Tab Content */}
        {activeTab === 'dashboard' && (
          <DashboardTab
            dg={dg}
            readiness={readiness}
            catalogLoading={catalogLoading}
            catalog={catalog}
            domainChart={domainChart}
            sensitivityChart={sensitivityChart}
            sensitivityDisclosures={sensitivityDisclosures}
            qualityChart={qualityChart}
          />
        )}

        {activeTab === 'lineage' && <LineageTab />}
        {activeTab === 'quality' && <QualityTab />}
        {activeTab === 'knowledge' && <KnowledgeTab />}
        {activeTab === 'knowledgebases' && <KnowledgeBaseGovernance />}
        {activeTab === 'assessment' && <AssessmentTab />}
      </div>
    </div>
  );
}

// ─────────────────────────── Dashboard Tab ───────────────────────────

interface DashboardTabProps {
  dg: ReturnType<typeof useDataGovernance>;
  readiness: ReturnType<typeof useDataReadiness>;
  catalogLoading: boolean;
  catalog: DataCatalogSummary | null;
  // `live` sits on the chart, not on its rows — see the memos above.
  // `unknownNames` are the domains EXCLUDED from `rows` because their table count was
  // refused, out of `attempted`. `rows.length + unknownNames.length === attempted`.
  domainChart: {
    live: boolean;
    rows: { name: string; datasets: number }[];
    unknownNames: string[];
    attempted: number;
  };
  // `kind` distinguishes what the pie is actually counting, and the old comment here got
  // the unit wrong: 'detections' does NOT count Macie findings. It sums
  // `sensitiveData[].detections[].count`, which Macie documents as the number of
  // OCCURRENCES of a sensitive-data type — one finding can contribute thousands, and one
  // detection type is a third, much smaller number again. 'coverage' counts BUCKETS by
  // Macie's own sensitivity state; 'mock' is the badge-gated sample. Three different
  // units, and the card labels itself accordingly.
  sensitivityChart: {
    live: boolean;
    kind: 'detections' | 'coverage' | 'mock';
    rows: { name: string; value: number; color: string }[];
  };
  // Every row the pie EXCLUDES, in words: buckets Macie never classified, detections it
  // published no category for, and detections it reported no occurrence count for. Also
  // the two bucket counts side by side, because they legitimately differ. Empty when the
  // response is not live — there is then no measurement on screen to qualify.
  sensitivityDisclosures: string[];
  // `measured` is the gate, NOT `total`. `total: null` + `measured: false` means the Glue
  // ruleset walk was refused; `total: 0` + `measured: true` means Glue answered and there
  // are none. `passRate` is null whenever the ratio is undefined (no rules) or unmeasured.
  qualityChart: QualityRuleBasis;
}

/**
 * Provenance chip for one dashboard chart, in the module's shared badge vocabulary.
 *
 * These three chips used to be raw spans with hand-rolled emerald/slate classes and
 * the literal text `GLUE` / `MACIE` / `GLUE DQ` vs `SAMPLE` — no tooltip, no
 * `integration=` setup guidance, no shared vocabulary, and no in-flight state. The same
 * file already used the contract correctly ~50 lines earlier, so the inconsistency was
 * intra-file.
 */
function ChartProvenanceBadge({
  provenance,
  source,
  integration,
}: {
  provenance: ChartProvenance;
  source: string;
  integration: string;
}) {
  if (provenance === 'pending') return <PendingDataBadge api={source} />;
  if (provenance === 'live') return <LiveDataBadge source={source} />;
  return <MockDataBadge integration={integration} />;
}

function DashboardTab({ dg, readiness, catalogLoading, catalog, domainChart, sensitivityChart, sensitivityDisclosures, qualityChart }: DashboardTabProps) {
  // Respect the readiness ladder's own `scored` gate: dimensions that are not actually
  // measured (e.g. Data Quality without Glue DQ) are excluded rather than scored 0.
  const scoredDimensions = readiness.dimensions.filter(d => d.scored !== false);
  const notMeasured = readiness.dimensions.filter(d => d.scored === false);

  // Whether the guardrail TEMPLATE STORE was read at all. Every guardrail-derived count
  // below is null exactly when this is false, so the tiles gate on the STATE and never on
  // the number — `0` is a real finding and must still print.
  const gMeasured = dg.templateStore.state === 'measured';
  /**
   * ONE sentence for why a guardrail figure is withheld, built once per file so two tiles
   * cannot disagree about the reason.
   *
   * `templateStore.note` passes through VERBATIM: it is the backend's own sentence and it
   * names the table and the region searched, which is the actionable half. The fallback
   * names NO cause — an unanswered provenance read is not evidence of a missing table.
   */
  const gWhy = gMeasured
    ? null
    : dg.templateStore.note
      ?? 'The guardrail template read has not answered, so there is no count to report.';

  return (
    <div className="space-y-6">
      {/* Hero KPIs */}
      {dg.loading ? (
        <div className="flex items-center justify-center h-24">
          <div className="w-6 h-6 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
        </div>
      ) : !dg.error && (
        <div>
          <div className="flex items-center gap-2 mb-3">
            <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Live Governance Metrics</span>
            {/* The badge names only what it can attest. It listed Guardrails
                unconditionally, which read as a measurement of the two guardrail tiles
                below even when their store was never read. */}
            <LiveDataBadge source={gMeasured
              ? 'Guardrails, Deployments, CloudWatch'
              : 'Deployments, CloudWatch'} />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          {[
            // Sub-line reports the CONFIGURED estate, which now includes deleted
            // templates. It used to read `${totalGuardrails} total configured` off a list
            // the loader had already pruned of deleted templates, so numerator and
            // denominator were the same array and this tile read "7 · 7 total configured"
            // for an account holding 11. The deleted count is named outright rather than
            // left as an unexplained gap between the two numbers.
            //
            // AND THE WHOLE TILE IS NOW GATED ON WHETHER THE TEMPLATE STORE WAS READ.
            // `GET /guardrails` answers `[]` for an empty table and for a table it could
            // not read, so this tile published "0 · of 0 configured" under a Live badge
            // over a store nothing had reached. A measured 0 still prints — an account that
            // configured nothing is a real finding — and only an unread store withholds.
            {
              label: 'Guardrails Active',
              value: typeof dg.summary.activeGuardrails === 'number'
                ? dg.summary.activeGuardrails
                : NOT_MEASURED,
              sub: dg.summary.totalGuardrails === null
                ? 'guardrail template store not read'
                : dg.summary.deletedGuardrails !== null && dg.summary.deletedGuardrails > 0
                  ? `of ${dg.summary.totalGuardrails} configured · ${dg.summary.deletedGuardrails} deleted`
                  : `of ${dg.summary.totalGuardrails} configured`,
              note: gWhy,
              tone: dg.summary.activeGuardrails === null
                ? 'text-slate-400'
                : dg.summary.activeGuardrails > 0 ? 'text-emerald-600' : 'text-amber-600',
            },
            {
              label: 'PII Types Protected',
              value: dg.summary.uniquePiiTypes === null
                ? NOT_MEASURED
                : dg.summary.uniquePiiTypes.length,
              sub: dg.summary.uniquePiiTypes === null
                ? 'guardrail template store not read'
                : dg.summary.uniquePiiTypes.slice(0, 3).join(', ')
                  + (dg.summary.uniquePiiTypes.length > 3 ? '…' : '') || 'none configured',
              note: gWhy,
              tone: dg.summary.uniquePiiTypes === null
                ? 'text-slate-400'
                : dg.summary.uniquePiiTypes.length > 0 ? 'text-violet-600' : 'text-slate-400',
            },
            // Sub-line now reports the resolved guardrail binding (see the summary memo).
            // It used to say "no guardrail params" whenever `agentsWithGuardrails` was 0,
            // which was permanently the case because that counter's `includes('guardrail')`
            // test never matched `GUARDRAIL_ID` — and it also claimed a fact about
            // deployment parameters when there are no deployments at all.
            //
            // The deployment COUNT is measured without the guardrail store; only the
            // binding breakdown in the sub-line is not. So the value stands and the
            // sub-line withholds — `${null} guardrailed` would have rendered the string
            // "null guardrailed", and `?? 0` would have claimed none were.
            {
              label: 'Deployments',
              value: dg.summary.totalAgents,
              sub: dg.summary.totalAgents === 0
                ? 'none deployed'
                : dg.summary.agentsWithGuardrails === null
                  ? 'guardrail binding not measured'
                  : [
                      `${dg.summary.agentsWithGuardrails} guardrailed`,
                      dg.summary.agentsWithUnresolvedGuardrails !== null
                        && dg.summary.agentsWithUnresolvedGuardrails > 0
                        ? `${dg.summary.agentsWithUnresolvedGuardrails} unresolved`
                        : null,
                    ].filter(Boolean).join(' · '),
              note: dg.summary.totalAgents > 0 && dg.summary.agentsWithGuardrails === null
                ? gWhy
                : null,
              tone: dg.summary.totalAgents > 0 ? 'text-blue-600' : 'text-slate-400',
            },
            {
              // Gated on last24hEventsLive. These four counters are zero both when the
              // telemetry read FAILED and when no guardrail exists to generate traffic,
              // and a bare 0 under this tile read as "nothing was blocked today".
              // `last24hEventsStatus` separates the two non-live cases, because
              // "we could not look" and "there is no guardrail to look at" are
              // different findings with different fixes.
              label: 'Events (24h)',
              value: dg.summary.last24hEventsLive
                && typeof dg.summary.last24hEvents.total === 'number'
                ? dg.summary.last24hEvents.total
                : NOT_MEASURED,
              // `blocked` is NULL whenever AWS did not report InvocationsBlocked, which
              // is always — there is no such series. It used to interpolate as the
              // string "0 blocked", a measured-looking claim that nothing was refused.
              // Anonymized IS measured (SensitiveInformationPolicy), so it still prints —
              // but only when the TEMPLATE JOIN behind it exists, since the per-template
              // metrics map is empty over an unread store.
              sub: dg.summary.last24hEventsLive
                ? `${dg.summary.last24hEvents.blocked === null ? 'refusals not measured' : `${dg.summary.last24hEvents.blocked} blocked`} · ${dg.summary.last24hEvents.anonymized === null ? 'masking not measured' : `${dg.summary.last24hEvents.anonymized} anonymized`}`
                // 'no-active-guardrails' is only reachable now when the store ANSWERED and
                // holds no active guardrail. The store-unreadable case used to report it
                // too, asserting as a measurement the one thing an unread store cannot
                // establish.
                : dg.summary.last24hEventsStatus === 'no-active-guardrails'
                  ? 'no active guardrail to report on'
                  : dg.summary.last24hEventsStatus === 'guardrails-unreadable'
                    ? 'guardrail template store not read'
                    : 'guardrail telemetry unavailable',
              note: dg.summary.last24hEventsStatus === 'guardrails-unreadable' ? gWhy : null,
              // Amber only on a MEASURED non-zero. `null > 0` is false in JS, but relying
              // on that would be an accident rather than a decision.
              tone: dg.summary.last24hEventsLive
                && dg.summary.last24hEvents.blocked !== null
                && dg.summary.last24hEvents.blocked > 0
                ? 'text-amber-600'
                : 'text-slate-400',
            },
            {
              label: 'Data Readiness',
              note: null,
              // Same hook, same 0-100 scale, same scored/target gating as the AI Data
              // Readiness page. No rescaling into another ladder's units.
              // `== null` covers the error-with-no-data path too, not just loading: the
              // readiness hook now returns a null score when every dimension is excluded
              // as unmeasured, and `${null}/100` would have rendered "null/100".
              value: readiness.loading || readiness.overallScore == null
                ? '—'
                : `${readiness.overallScore}/100`,
              sub: readiness.loading
                ? 'loading AWS signals…'
                : `${scoredDimensions.length} of ${readiness.dimensions.length} dimensions scored · target ${readiness.overallTarget}`,
              tone: readiness.status === 'ai-ready' ? 'text-emerald-600' : readiness.status === 'partially-ready' ? 'text-amber-600' : 'text-rose-600',
            },
          ].map(k => (
            <div key={k.label} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide flex items-center gap-1.5">
                {k.label}
                {k.label === 'Data Readiness' && (
                  <DerivedBadge detail={`Derived scorecard: heuristic 0-100 dimension scores computed from AWS control-plane signals (${readiness.liveSourcesCount}/${readiness.totalSourcesCount} signals live) — not a direct measurement`} />
                )}
              </div>
              <div className={`text-2xl font-semibold mt-1 ${k.tone}`}>{k.value}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">{k.sub}</div>
              {/* The reason the number is withheld, carrying the backend's own sentence —
                  which names the table and the region it searched. A tile that only shows
                  an em dash makes the absence look like a bug in this page. */}
              {k.note && (
                <div className="mt-1.5">
                  <NotMeasuredChip title={k.note} />
                </div>
              )}
            </div>
          ))}
          </div>
        </div>
      )}

      {/* Readiness Radar + Quality by Domain — neither depends on useDataGovernance, so
          a failure of that hook must not hide the readiness scorecard. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-900">Control Readiness by Dimension</h3>
                {/* This counter sat OUTSIDE the `readiness.loading` gate below, so it
                    asserted "0/7 signals live" for the whole ~50s the readiness hook spends
                    fetching — a measured-sounding zero published before anything had been
                    looked at. `liveSourcesCount` starts at 0 and only rises as feeds land,
                    so during loading it is not a reading, it is an initial value. */}
                {readiness.loading ? (
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-400 border border-slate-200 font-medium">
                    checking signals…
                  </span>
                ) : (
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-medium" title="Underlying AWS signals fetched live. The 0-100 scores computed from them are derived.">
                    {readiness.liveSourcesCount}/{readiness.totalSourcesCount} signals live
                  </span>
                )}
              </div>
              <DerivedBadge detail="Heuristic 0-100 dimension scores derived from live AWS control-plane signals — not direct measurements" />
            </div>
            {readiness.loading ? (
              <div className="flex items-center justify-center h-[240px]">
                <div className="w-5 h-5 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
              </div>
            ) : readiness.error ? (
              <div className="flex items-center justify-center h-[240px] text-xs text-rose-600">
                Readiness signals unavailable: {readiness.error}
              </div>
            ) : (
              <>
                {/* Scores are plotted on their native 0-100 scale — no rescaling. */}
                <ResponsiveContainer width="100%" height={240}>
                  <RadarChart data={scoredDimensions.map(d => ({ dimension: d.name, score: d.score, target: d.target }))} outerRadius="70%">
                    <PolarGrid stroke="#e2e8f0" />
                    <PolarAngleAxis dataKey="dimension" tick={{ fill: '#64748b', fontSize: 9 }} />
                    <PolarRadiusAxis domain={[0, 100]} tick={{ fill: '#94a3b8', fontSize: 9 }} />
                    <Radar name="Score" dataKey="score" stroke="#3b82f6" fill="#3b82f6" fillOpacity={0.35} />
                    <Radar name="Target" dataKey="target" stroke="#d97706" fill="none" strokeDasharray="5 5" />
                    <Tooltip contentStyle={tooltipStyle} />
                  </RadarChart>
                </ResponsiveContainer>
                <div className="flex items-start justify-between gap-3 mt-1">
                  <div className="text-[10px] text-slate-500">
                    Dashed ring = per-dimension target.{' '}
                    <Link to="/govern/data/readiness" className="text-blue-600 hover:text-blue-700 font-medium">Full scorecard →</Link>
                  </div>
                  {notMeasured.length > 0 && (
                    <div className="text-[10px] text-slate-400 text-right" title="Excluded from the radar and the overall score because the underlying signal is not measured">
                      Not measured: {notMeasured.map(d => d.name).join(', ')}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-900">Data Quality by Domain</h3>
              <MockDataBadge integration="Glue Data Quality per-domain scores" />
            </div>
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={DATA_DOMAINS.map(d => ({ name: d.name, quality: d.qualityScore }))} layout="vertical" margin={{ left: 20, right: 12 }}>
                <CartesianGrid horizontal={false} strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis type="number" domain={[0, 100]} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                <YAxis type="category" dataKey="name" width={120} tick={{ fill: '#475569', fontSize: 10 }} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="quality" radius={[0, 4, 4, 0]} name="Quality Score">
                  {DATA_DOMAINS.map((d, i) => (
                    <Cell key={i} fill={d.qualityScore >= 90 ? '#10b981' : d.qualityScore >= 75 ? '#f59e0b' : '#ef4444'} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
      </div>

      {/* Data Catalog, Sensitivity, Quality Rules */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Data Catalog */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900">Data Catalog</h3>
            {/* Derived from the catalog response's own `live` flag via the same
                predicate the rows came from — never `rows[0]?.isLive`. */}
            <ChartProvenanceBadge
              provenance={chartProvenance({ loading: catalogLoading, live: domainChart.live, hasRows: domainChart.rows.length > 0 })}
              source="Glue Data Catalog"
              integration="Glue Data Catalog — no live catalog summary for this account, so sample domains are shown"
            />
          </div>
          {catalogLoading ? (
            <div className="flex items-center justify-center h-[200px]">
              <div className="w-5 h-5 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
            </div>
          ) : catalog?.catalog.setup_guidance && !catalog.catalog.live ? (
            <SetupGuidanceCard guidance={catalog.catalog.setup_guidance} compact />
          ) : domainChart.rows.length === 0 ? (
            /* Every domain's table listing was refused. An empty BarChart here would be a
               blank plot that reads as "no tables anywhere", so the refusal is stated
               instead. Reached only when `attempted > 0` and nothing was measured. */
            <div className="flex flex-col items-center justify-center h-[200px] text-center px-2">
              <Icon name="information-circle" className="w-5 h-5 text-slate-400 mb-1.5" strokeWidth={2} />
              <div className="text-xs text-slate-500 leading-snug">
                Table counts unavailable for all {domainChart.attempted} Glue domain(s) — the
                <code className="mx-1 text-slate-600">glue:GetTables</code> call was refused.
                Unknown, not zero.
              </div>
            </div>
          ) : (
            <>
              <ResponsiveContainer width="100%" height={200}>
                <BarChart data={domainChart.rows} margin={{ left: 4, right: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="name" tick={{ fill: '#94a3b8', fontSize: 9 }} interval={0} angle={-20} textAnchor="end" height={40} />
                  <YAxis allowDecimals={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="datasets" fill="#3b82f6" radius={[4, 4, 0, 0]} name="Tables" />
                </BarChart>
              </ResponsiveContainer>
              {/* The excluded domains, named. Without this the chart silently narrows its
                  own scope and reads as if it covered the whole catalog. */}
              {domainChart.unknownNames.length > 0 && (
                <p className="text-[10px] text-slate-500 mt-1 text-center leading-snug">
                  {domainChart.unknownNames.length} of {domainChart.attempted} domains excluded —
                  table count refused for {domainChart.unknownNames.slice(0, 3).join(', ')}
                  {domainChart.unknownNames.length > 3 ? ` +${domainChart.unknownNames.length - 3} more` : ''}.
                  Unknown, not zero.
                </p>
              )}
            </>
          )}
        </div>

        {/* Data Sensitivity */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900">
              {sensitivityChart.kind === 'coverage' ? 'Data Sensitivity — bucket coverage' : 'Data Sensitivity'}
            </h3>
            <ChartProvenanceBadge
              provenance={chartProvenance({ loading: catalogLoading, live: sensitivityChart.live, hasRows: sensitivityChart.rows.length > 0 })}
              source={sensitivityChart.kind === 'coverage' ? 'Amazon Macie — GetBucketStatistics' : 'Amazon Macie'}
              integration="Amazon Macie sensitive-data discovery — no live classification for this account, so a sample mix is shown"
            />
          </div>
          {catalogLoading ? (
            <div className="flex items-center justify-center h-[160px]">
              <div className="w-5 h-5 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
            </div>
          ) : catalog?.sensitivity.setup_guidance && !catalog.sensitivity.live ? (
            <SetupGuidanceCard guidance={catalog.sensitivity.setup_guidance} compact />
          ) : (
            <>
              <ResponsiveContainer width="100%" height={160}>
                <PieChart>
                  <Pie data={sensitivityChart.rows} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={40} outerRadius={65} paddingAngle={2}>
                    {sensitivityChart.rows.map(d => <Cell key={d.name} fill={d.color} />)}
                  </Pie>
                  <Tooltip contentStyle={tooltipStyle} />
                </PieChart>
              </ResponsiveContainer>
              <div className="flex flex-wrap justify-center gap-x-3 gap-y-1 mt-1">
                {sensitivityChart.rows.map(d => (
                  <span key={d.name} className="flex items-center gap-1 text-[10px] text-slate-600">
                    <span className="w-2 h-2 rounded-full" style={{ background: d.color }} />{d.name}
                  </span>
                ))}
              </div>
              {/* Every exclusion, stated. A chart that silently drops the buckets Macie
                  never scanned — or the detections it published no category for — reads
                  as if it covered the whole estate. Derived by a pure, value-tested
                  function so a `?? 0` cannot quietly reintroduce a fabricated zero. */}
              {sensitivityDisclosures.length > 0 && (
                <div className="mt-2 space-y-0.5">
                  {sensitivityDisclosures.map(line => (
                    <p key={line} className="text-[10px] text-slate-500 text-center leading-snug">{line}</p>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Quality Rules */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900">Quality Rules</h3>
            {/* `hasRows` is the PLOTTED-ROW test, so the unmeasured arm (data: []) badges
                as Mock rather than claiming a Live reading of nothing. A measured zero
                also has no rows and also badges Mock, which is correct: there is no
                measurement on screen to attribute to Glue either way — the sentence in
                the empty state carries the finding. */}
            <ChartProvenanceBadge
              provenance={chartProvenance({ loading: catalogLoading, live: qualityChart.live, hasRows: qualityChart.data.length > 0 })}
              source="Glue Data Quality"
              integration="Glue Data Quality rule results — no live rule evaluations for this account, so sample rules are shown"
            />
          </div>
          {catalogLoading ? (
            <div className="flex items-center justify-center h-[160px]">
              <div className="w-5 h-5 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
            </div>
          ) : !qualityChart.measured ? (
            /* UNMEASURED. Tested BEFORE the zero arm, because the old `total === 0` test
               caught both and published "No quality rules" plus a setup link for a read
               that was refused — telling the reader to go create rulesets they may well
               already have. No number is shown at all here. */
            <div className="flex flex-col items-center justify-center h-[160px] text-center px-2">
              <Icon name="information-circle" className="w-5 h-5 text-slate-400 mb-1.5" strokeWidth={2} />
              <div className="text-xs text-slate-500 leading-snug">
                Rule count unavailable — the
                <code className="mx-1 text-slate-600">glue:ListDataQualityRulesets</code>
                call was refused. Unknown, not zero.
              </div>
              {catalog?.catalog.note && (
                <div className="text-[10px] text-slate-400 mt-1.5 leading-snug">{catalog.catalog.note}</div>
              )}
            </div>
          ) : qualityChart.total === 0 ? (
            /* A MEASURED zero: Glue answered and there are no rulesets. The absence IS the
               finding, so the setup link is earned here and only here. */
            <div className="flex flex-col items-center justify-center h-[160px] text-center">
              <div className="text-slate-400 text-sm mb-2">No quality rules</div>
              <div className="text-[10px] text-slate-400 mb-2">0 rulesets — measured, not unknown</div>
              <a href="https://docs.aws.amazon.com/glue/latest/dg/data-quality.html" target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 hover:text-blue-700">
                Set up Glue Data Quality →
              </a>
            </div>
          ) : (
            <>
              <ResponsiveContainer width="100%" height={160}>
                <PieChart>
                  <Pie data={qualityChart.data} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={40} outerRadius={65} paddingAngle={2}>
                    {qualityChart.data.map(d => <Cell key={d.name} fill={d.color} />)}
                  </Pie>
                  <Tooltip contentStyle={tooltipStyle} />
                </PieChart>
              </ResponsiveContainer>
              <div className="text-center text-[11px] text-slate-500 mt-1">
                {/* `=== null` rather than `||`: a real 0% must print as 0%, and
                    `0 || '—'` would have swallowed it. */}
                {qualityChart.passRate === null ? '—' : `${qualityChart.passRate}%`} of {qualityChart.total} rules passing
              </div>
            </>
          )}
        </div>
      </div>

      {/* Sensitive Data Discovery (live Amazon Macie: PII/PCI/PHI by finding type + severity + affected buckets) */}
      <DataSensitivity />

      {/* Data Protection Coverage */}
      {!dg.loading && !dg.error && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-900">Data Protection Coverage</span>
            </div>
          </div>
          {/* PROVENANCE IS PER TILE, NOT PER CARD.
              This card used to carry one MockDataBadge naming two gaps at once
              ("Bedrock agent guardrail associations + PII coverage baseline"). The first
              is fixed — the guardrail binding is now joined from each deployment's own
              GUARDRAIL_ID — but the second is not: the PII tile's denominator is still
              PII_COVERAGE_TARGET, a hardcoded constant rather than a measured set of
              expected PII types. A single card-level badge cannot say that, and keeping it
              Mock would under-claim two tiles that are now measured. So each tile carries
              its own badge below. */}
          <div className="text-[11px] text-slate-500 mb-4">
            Agents with active guardrails protecting PII, PHI, PCI, and harmful content.
          </div>
          {/* THE DANGLING-REFERENCE BANNER MAY ONLY RENDER OVER A STORE THAT ANSWERED.
              "matches no known template" is a CAUSE, and over an unreadable store every
              referencing deployment would be charged with it — the integrity defect
              reported for an estate that may have none. `=== null` on purpose: `null > 0`
              is false in JS, but relying on that would be an accident, and `tsc` refuses
              the comparison anyway. */}
          {dg.summary.agentsWithUnresolvedGuardrails !== null
            && dg.summary.agentsWithUnresolvedGuardrails > 0 && (
            <div className="text-[11px] text-amber-700 mb-3">
              {dg.summary.agentsWithUnresolvedGuardrails} deployment
              {dg.summary.agentsWithUnresolvedGuardrails === 1 ? '' : 's'} reference a guardrail that matches no
              known template, so they are excluded from the Guardrail Coverage denominator — neither protected nor
              unprotected is measured for them.
            </div>
          )}
          {/* The store-unreadable disclosure, in its place. It states what was measured
              (nothing, on this axis) and names no cause of its own — `gWhy` is the
              backend's sentence verbatim. */}
          {gWhy !== null && (
            <div className="text-[11px] text-slate-500 mb-3 flex items-start gap-2">
              <NotMeasuredChip title={gWhy} />
              <span>
                Guardrail coverage and the active-template ratio are withheld: the guardrail template store was
                not read, so an empty list cannot be told apart from a table nothing could reach.
              </span>
            </div>
          )}
          {/* Protection-coverage counters only. The former 4th tile showed the pooled
              7-dimension readiness score divided by 20 and labelled it a "Use Case
              Readiness" level — a silent rescale of one ladder into the other's units.
              Adoption maturity now has its own card below, in its own 0-5 units. */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[
              {
                label: 'Guardrail Coverage',
                protected: dg.summary.agentsWithGuardrails,
                // Denominator is the MEASURED population only: deployments whose guardrail
                // reference resolved, plus those that name none at all. Deployments with a
                // dangling reference are excluded from both sides — counting them in the
                // denominator would charge an unknown against coverage as a failure.
                //
                // NULL propagates through the denominator too: `null + 3` is `3` in JS, so
                // an unresolvable numerator over a real denominator would have rendered
                // "0 of 3 agents protected" — the plausible wrong answer, not a blank.
                total: dg.summary.agentsWithGuardrails === null
                  ? null
                  : dg.summary.agentsWithGuardrails + dg.summary.agentsWithoutGuardrails,
                icon: 'shield-check' as IconName,
                unit: 'agents',
                // The numerator is deployments whose own GUARDRAIL_ID resolves to a known
                // guardrail template. It used to come from a case-SENSITIVE
                // `k.includes('guardrail')` test against a parameter spelled GUARDRAIL_ID,
                // which never matched, so this tile rendered 0% for a guardrailed account.
                //
                // `live` is now GATED: resolution runs against the template store, so with
                // that store unread there is no measurement here to badge.
                badge: <LiveDataBadge live={gMeasured} source="Deployment GUARDRAIL_ID → Bedrock guardrail templates" />,
              },
              {
                label: 'PII Detection',
                protected: dg.summary.uniquePiiTypes === null
                  ? null
                  : Math.min(dg.summary.uniquePiiTypes.length, PII_COVERAGE_TARGET),
                total: PII_COVERAGE_TARGET as number | null,
                icon: 'finger-print' as IconName,
                unit: 'types',
                actualCount: dg.summary.uniquePiiTypes === null
                  ? null
                  : dg.summary.uniquePiiTypes.length,
                // STILL DEMO, and for a reason the guardrail join does not touch: the
                // numerator is measured (distinct PII entity types across the live guardrail
                // catalog) but the DENOMINATOR is PII_COVERAGE_TARGET, a hardcoded constant.
                // A percentage whose denominator is invented is not a measurement.
                badge: <MockDataBadge integration="PII coverage baseline — the denominator is the PII_COVERAGE_TARGET constant, not a measured set of expected PII types" />,
              },
              {
                label: 'Active Guardrails',
                protected: dg.summary.activeGuardrails,
                // Denominator is the CONFIGURED estate, deleted templates included.
                //
                // TWO things used to pin this tile at a structural 100%. The loader pruned
                // deleted templates before anything counted them, so `totalGuardrails`
                // equalled `activeGuardrails`; and the `|| activeGuardrails` fallback below
                // guaranteed the ratio was 1 even in the degenerate case. Neither side
                // could move independently of the other, so no data could have made this
                // read anything but 100% — while `/quality` and `/readiness`, which read
                // the unfiltered list, both correctly said "7 / 11".
                //
                // The fallback is gone too: `pct === null` already renders an em dash for
                // an empty estate, which is the honest answer when there is no denominator.
                total: dg.summary.totalGuardrails,
                icon: 'shield' as IconName,
                unit: 'guardrails',
                // Both sides are counts of real guardrail templates from
                // `guardrailsApi.list()`. This tile never depended on the agent binding —
                // it depends entirely on the STORE behind that list, so `live` is gated on
                // the store having answered. With `live={false}` this renders as a
                // MockDataBadge by design, which is what stops an emerald pill sitting over
                // a withheld ratio.
                badge: <LiveDataBadge live={gMeasured} source="Bedrock guardrail templates (guardrails/list)" detail="Active templates over every template configured in the account, deleted ones included." />,
              },
            ].map(c => {
              // An empty denominator is NOT 0%, and an UNREAD one is not 0% either. With no
              // deployments (or no guardrail templates) there is nothing to be a percentage
              // OF, and a rose "0%" reads as a measured failure of coverage rather than an
              // empty estate. A null on either side is the second case: not measured at all.
              const pct = c.protected === null || c.total === null || c.total <= 0
                ? null
                : Math.min(100, Math.round((c.protected / c.total) * 100));
              return (
                <div key={c.label} className="border border-slate-100 rounded-lg p-3">
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-xs font-medium text-slate-700 flex items-center gap-1.5"><Icon name={c.icon} className="w-3.5 h-3.5" />{c.label}</span>
                    {pct === null ? (
                      <span
                        className="text-xs font-bold text-slate-400"
                        title={c.protected === null
                          ? `This ratio is not 0% — its ${c.unit} were never read. ${gWhy ?? ''}`.trim()
                          : `No ${c.unit} to measure, so this is not 0% — there is no denominator.`}
                      >{NOT_MEASURED}</span>
                    ) : (
                      <span className={`text-xs font-bold ${pct >= 80 ? 'text-emerald-600' : pct >= 50 ? 'text-amber-600' : 'text-rose-600'}`}>{pct}%</span>
                    )}
                  </div>
                  <div className="mb-2 flex items-center gap-1.5 flex-wrap">
                    {c.badge}
                    {/* The reason, beside the badge rather than instead of it. */}
                    {c.protected === null && gWhy !== null && <NotMeasuredChip title={gWhy} />}
                  </div>
                  <div className="h-2 bg-slate-100 rounded-full overflow-hidden flex">
                    {/* `pct ?? 0` paints an EMPTY bar for both the no-denominator and the
                        not-read case, which is correct: an empty bar is the absence of a
                        fill, not a measured zero, and the figure above it says which. */}
                    <div className="h-full bg-emerald-500 transition-all" style={{ width: `${pct ?? 0}%` }} />
                  </div>
                  <div className="flex justify-between text-[10px] mt-1.5">
                    {/* Both ends are em-dashed on an unread store. `{null}` renders as
                        NOTHING in React, which looks like a layout bug rather than a
                        withheld measurement — so the dash is explicit. */}
                    <span className="text-emerald-600">
                      {(() => {
                        const shown = 'actualCount' in c && c.actualCount !== c.protected
                          ? c.actualCount
                          : c.protected;
                        return shown === null ? NOT_MEASURED : `${shown} ${c.unit}`;
                      })()}
                    </span>
                    <span className="text-slate-400">
                      {c.total === null ? NOT_MEASURED : c.total > 0 ? `${c.total} ${c.unit}` : `no ${c.unit}`}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Adoption Maturity — the surviving 0-5 ladder, kept separate from readiness */}
      {!dg.loading && !dg.error && <AdoptionMaturityCard maturity={dg.adoptionMaturity} />}

      {/* Recent Protection Events panel DELETED - it was structurally unreachable.
          It guarded on `dg.recentDataEvents.length > 0`, but that array can never be
          non-empty: `guardrailTelemetryMetrics.ts` hardcodes `recent_events: []`, the
          backend model declares it `default_factory=list`, and nothing in the service
          layer ever assigns it. /govern/guardrails/telemetry is a CloudWatch METRIC
          rollup with no per-request records, so there is no per-event source behind it
          at all.

          To build this for real you need Bedrock model-invocation logs, which carry a
          per-request guardrail assessment. CloudWatch metrics never will. Until then an
          empty panel is the honest state, and a panel that cannot render is just dead
          markup implying a capability. */}
    </div>
  );
}

// ─────────────────────────── Adoption Maturity ───────────────────────────

/**
 * Adoption Maturity — the three genuinely-different signals that used to be mixed into
 * a second "7-dimension AI Readiness" ladder on a 0-5 scale. They measure adoption and
 * self-assessed maturity, NOT control effectiveness, so they are shown separately, in
 * their own 0-5 level units, and are never converted into the readiness percentage.
 * Dimensions with no underlying signal are labelled "not assessed" and excluded from
 * the pooled figure rather than counted as level 0.
 */
function AdoptionMaturityCard({ maturity }: { maturity: ReturnType<typeof useDataGovernance>['adoptionMaturity'] }) {
  const assessed = maturity.levelsPossible > 0;
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-slate-900">Adoption Maturity</span>
          <span
            className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300 cursor-help"
            title="Self-reported maturity survey, human use-case scoring, and platform deployment inventory — not an AWS control measurement"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
            Self-reported + inventory
          </span>
        </div>
        {assessed && (
          <span className="text-xs font-semibold text-slate-700">
            {maturity.levelsAchieved} / {maturity.levelsPossible} levels
            <span className="text-slate-400 font-normal"> ({maturity.pooledPct}%)</span>
          </span>
        )}
      </div>
      <div className="text-[11px] text-slate-500 mb-4">
        How far along adoption is, scored 0-5 per dimension. Separate from the control-readiness
        score above and deliberately not comparable to it.
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {maturity.dimensions.map(d => {
          const pct = d.measured && d.maxScore > 0 ? Math.min(100, Math.round((d.score / d.maxScore) * 100)) : 0;
          return (
            <div key={d.id} className="border border-slate-100 rounded-lg p-3">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-medium text-slate-700 flex items-center gap-1.5">
                  <Icon name="chart-bar" className="w-3.5 h-3.5" />{d.name}
                </span>
                {d.measured ? (
                  <span className={`text-xs font-bold ${d.score >= 4 ? 'text-emerald-600' : d.score >= 2 ? 'text-amber-600' : 'text-rose-600'}`}>
                    Level {d.score}/{d.maxScore}
                  </span>
                ) : (
                  <span className="text-[10px] font-medium text-slate-400">Not assessed</span>
                )}
              </div>
              <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all ${d.measured ? 'bg-indigo-500' : 'bg-transparent'}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="flex justify-between gap-2 text-[10px] mt-1.5">
                <span className="text-slate-500">{d.source}</span>
              </div>
              <div className="text-[10px] text-slate-400">{d.sourceDetail}</div>
            </div>
          );
        })}
      </div>
      {!assessed && (
        <div className="text-[11px] text-slate-400 mt-3">
          No maturity signals available yet — submit the self-assessment below or score use-case data readiness in Prioritization.
        </div>
      )}
    </div>
  );
}

// ─────────────────────────── Lineage Tab ───────────────────────────

function LineageTab() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <ModuleCard mod={PRIMARY_MODULES.find(m => m.id === 'lineage')!} />
        <ModuleCard mod={PRIMARY_MODULES.find(m => m.id === 'agents')!} />
        <ModuleCard mod={PRIMARY_MODULES.find(m => m.id === 'inventory')!} />
      </div>
      <div className="p-4 bg-blue-50 border border-blue-200 rounded-xl">
        <p className="text-xs text-blue-800">
          <strong>Data Lineage</strong> tracks how data flows through your AI systems — from source through processing to output.
          View caller origins, guardrail checkpoints, model inference, and response paths. The
          <strong> AI Estate Inventory</strong> lists the tagged AWS resources those flows run on.
        </p>
      </div>
    </div>
  );
}

// ─────────────────────────── Quality Tab ───────────────────────────

function QualityTab() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <ModuleCard mod={PRIMARY_MODULES.find(m => m.id === 'quality')!} />
        <ModuleCard mod={PRIMARY_MODULES.find(m => m.id === 'access')!} />
      </div>
      <div className="p-4 bg-blue-50 border border-blue-200 rounded-xl">
        <p className="text-xs text-blue-800">
          <strong>Data Quality</strong> monitors validation rules from Bedrock Guardrails, AWS Config, and Glue Data Quality.
          Track pass rates, identify failing rules, and ensure data meets quality thresholds.
        </p>
      </div>
    </div>
  );
}

// ─────────────────────────── Knowledge Tab ───────────────────────────

function KnowledgeTab() {
  return (
    <div className="space-y-6">
      {/* Knowledge Sources from Operate Module */}
      <KnowledgeSources />

      {/* RAG Security Controls */}
      <div className="pt-4 border-t border-slate-200">
        <div className="flex items-center gap-2 mb-3">
          <h3 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">RAG Security</h3>
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-medium">OWASP LLM08</span>
        </div>
        <RagSecurityControls />
      </div>

      {/* Knowledge Architecture Modules */}
      <div className="pt-4 border-t border-slate-200">
        <div className="flex items-center gap-2 mb-3">
          <h3 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">Knowledge Architecture</h3>
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 font-medium">Semantic Layer</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          {KNOWLEDGE_MODULES.map(mod => (
            <ModuleCard key={mod.id} mod={mod} />
          ))}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Assessment Tab ───────────────────────────

function AssessmentTab() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {ASSESSMENT_MODULES.map(mod => (
          <ModuleCard key={mod.id} mod={mod} />
        ))}
      </div>
      <MaturityAssessment />
      <div className="pt-4 border-t border-slate-200">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-medium text-slate-500">Related:</span>
          <Link to="/govern/compliance" className="text-xs px-3 py-1.5 bg-slate-100 rounded-lg hover:bg-blue-100 hover:text-blue-700 transition-colors">Compliance Center</Link>
          <Link to="/govern/finops" className="text-xs px-3 py-1.5 bg-slate-100 rounded-lg hover:bg-blue-100 hover:text-blue-700 transition-colors">Cost & FinOps</Link>
          <Link to="/govern/audit" className="text-xs px-3 py-1.5 bg-slate-100 rounded-lg hover:bg-blue-100 hover:text-blue-700 transition-colors">Audit & Incidents</Link>
        </div>
      </div>
    </div>
  );
}

function ModuleCard({ mod }: { mod: { id: string; path: string; label: string; description: string; icon: IconName; color: string } }) {
  const colors = colorClasses[mod.color] || colorClasses.blue;
  return (
    <Link
      to={mod.path}
      className={`bg-white/80 backdrop-blur-sm rounded-xl border ${colors.border} shadow-sm p-4 hover:shadow-md transition-shadow group`}
    >
      <div className="flex items-center gap-3 mb-2">
        <div className={`w-10 h-10 rounded-lg ${colors.iconBg} flex items-center justify-center text-white shadow-sm flex-shrink-0`}>
          <Icon name={mod.icon} className="w-5 h-5" />
        </div>
        <div>
          <div className={`text-sm font-semibold ${colors.text} group-hover:underline`}>{mod.label}</div>
        </div>
      </div>
      <p className="text-xs text-slate-600">{mod.description}</p>
    </Link>
  );
}

// ─────────────────────────── Maturity Assessment ───────────────────────────

function MaturityAssessment() {
  const [answers, setAnswers] = useState<Record<number, number>>({});
  const [expanded, setExpanded] = useState(false);

  // Shared readiness/maturity engine: ONE consistent avgScore + level computation.
  const { answered, total, avgScore, level: maturityLevel } = computeMaturityAssessment(answers);

  return (
    <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-slate-50 transition-colors"
      >
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-500 to-blue-600 flex items-center justify-center">
            <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
          </div>
          <div className="text-left">
            <span className="text-sm font-semibold text-slate-800">Data Governance Maturity Self-Assessment</span>
            {answered === total && (
              <span className="ml-2 text-[10px] px-2 py-0.5 rounded font-semibold text-white" style={{ backgroundColor: maturityLevel.color }}>
                {maturityLevel.level}
              </span>
            )}
            <div className="text-xs text-slate-500">{expanded ? 'Click to collapse' : 'Click to expand and assess your governance maturity'}</div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-slate-500">{answered}/{total} answered</span>
          <div className="w-20 h-1.5 bg-slate-200 rounded-full">
            <div className="h-1.5 bg-blue-500 rounded-full transition-all" style={{ width: `${(answered / total) * 100}%` }} />
          </div>
          <svg className={`w-4 h-4 text-slate-500 transition-transform ${expanded ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>

      {expanded && (
        <div className="px-4 pb-4 border-t border-slate-200">
          <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 mt-3">
            {MATURITY_QUESTIONS.map((q, qi) => (
              <div
                key={qi}
                className="p-3 bg-slate-50 rounded-lg"
                style={{ borderLeft: `3px solid ${answers[qi] ? answers[qi] >= 3 ? '#10b981' : answers[qi] >= 2 ? '#f59e0b' : '#ef4444' : '#cbd5e1'}` }}
              >
                <div className="text-[11px] font-semibold text-slate-800 mb-1">{q.dimension}</div>
                <div className="text-[10px] text-slate-600 mb-2">{q.question}</div>
                <div className="space-y-1">
                  {q.options.map((opt, oi) => (
                    <button
                      key={oi}
                      onClick={() => setAnswers(prev => ({ ...prev, [qi]: opt.score }))}
                      className={`w-full text-left px-2 py-1.5 text-[10px] rounded transition-colors ${
                        answers[qi] === opt.score ? 'bg-blue-100 border border-blue-400 text-slate-800' : 'bg-white border border-slate-200 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {answered === total && (
            <div className="mt-4 p-4 bg-slate-50 rounded-lg border" style={{ borderColor: `${maturityLevel.color}40` }}>
              <div className="grid grid-cols-[120px_1fr] gap-4">
                <div className="text-center">
                  <div className="text-4xl font-bold" style={{ color: maturityLevel.color }}>{avgScore.toFixed(1)}</div>
                  <div className="text-xs font-semibold" style={{ color: maturityLevel.color }}>{maturityLevel.level}</div>
                  <div className="text-[10px] text-slate-500 mt-1">of 4.0</div>
                </div>
                <div>
                  <p className="text-sm text-slate-700 mb-2">{maturityLevel.desc}</p>
                  <div className="text-xs text-blue-600 font-semibold mb-1">Priority Actions:</div>
                  {maturityLevel.actions.map((a, i) => (
                    <div key={i} className="text-xs text-slate-600 mb-0.5 pl-2">• {a}</div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
