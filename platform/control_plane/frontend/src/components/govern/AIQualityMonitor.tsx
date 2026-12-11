/**
 * AIQualityMonitor — Real-time AI quality KPIs for operational health.
 *
 * Monitors error rates, guardrail interventions, safety scores, latency,
 * and drift — enabling intervention when output quality degrades.
 *
 * Integrates with existing live data hooks:
 * - useLiveKPIs for runtime metrics, guardrail telemetry, cost
 * - governModelsApi for model-level metrics
 * - governGuardrailsApi for guardrail interventions
 *
 * Features:
 * - 6 quality KPIs with configurable thresholds (green/amber/red)
 * - Trend visualization over time
 * - Intervention recommendations (non-LLM based)
 * - Drill-down per metric
 * - Compact mode for embedding in Command Center
 *
 * Migrated from AI Trust Tool with adaptations for AVA's live data architecture.
 *
 * ── WHERE THE SENTENCES LIVE, AFTER THE 2026-11-09 PROSE PASS ──────────────────────────
 * This surface rendered FOUR paragraphs. All four were RELOCATED, none deleted:
 *
 *   the header subtitle          -> `title=` on the `h3`. The badge beside it already names
 *                                   WHICH sources are live, which is the useful half.
 *   the LLM-quality provenance   -> `LLM_QUALITY_PROVENANCE`, rendered as the section
 *                                   heading's `title=` AND as the `title=` of a visible
 *                                   "proxy, not per-response" chip. The chip exists because
 *                                   that clause is what stops a reader quoting a number from
 *                                   the dimension grid as a per-response measurement — a
 *                                   caveat behind a hover alone would not survive that.
 *                                   One const, two sites, so the two cannot drift apart.
 *   the drill-down KPI definition -> `title=` on the drill-down heading, which names the KPI
 *                                   it defines. The green / amber / red threshold numbers it
 *                                   sat above are untouched and still render as the legend.
 *   `intervention.description`   -> `title=` on the button it describes. It was a `<p>`
 *                                   INSIDE a `<button>`, which is invalid HTML as well as
 *                                   dense, so the move fixes the nesting too.
 *
 * NOTHING HERE CLAIMED THE ABOVE-A-WRITE-CONTROL EXCEPTION, because this surface performs no
 * write: the interventions panel's only action, "View Runbook", has no handler, and
 * `requiresApproval` is a label rather than a gate. The two `llmSnap.note` arms and the
 * static fallback sentence were already `div`s and are untouched — the server's own note is
 * the one thing here that says WHICH degrade arm was taken.
 */
import { seededRandom } from './seededRandom';
import { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer,
} from 'recharts';
import { useLiveKPIs } from './useLiveKPIs';
import { Icon, type IconName } from './icons';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from './DataSourceIndicator';
import {
  governLlmQualityApi,
  type LlmQualitySnapshot, type LlmQualityTrend, type LlmQualityDimension,
} from '../../api/client';

// ─────────────────────────── Quality Thresholds ───────────────────────────

interface QualityThreshold {
  green: number;
  amber: number;
  label: string;
  unit: string;
  icon: IconName;
  invert?: boolean; // True if higher is better (e.g., safety score)
  description: string;
}

const QUALITY_THRESHOLDS: Record<string, QualityThreshold> = {
  errorRate: {
    green: 0.5,
    amber: 2,
    label: 'Error Rate',
    unit: '%',
    icon: 'exclamation-circle',
    description: 'Percentage of Bedrock invocations returning errors',
  },
  guardrailIntervention: {
    green: 5,
    amber: 15,
    label: 'Guardrail Interventions',
    unit: '%',
    icon: 'shield-check',
    description: 'Percentage of requests blocked or modified by guardrails',
  },
  safetyScore: {
    green: 98,
    amber: 95,
    label: 'Safety Score',
    unit: '%',
    icon: 'check-circle',
    invert: true,
    description: 'Percentage of invocations passing all safety checks',
  },
  latencyP99: {
    green: 3,
    amber: 5,
    label: 'Latency P99',
    unit: 's',
    icon: 'clock',
    description: '99th percentile response latency in seconds',
  },
  costPerInvocation: {
    green: 0.01,
    amber: 0.05,
    label: 'Cost per Invocation',
    unit: '$',
    icon: 'currency-dollar',
    // The description states the two windows because this tile is the only one on the
    // grid whose value is a ratio of two differently-windowed sources. "Average cost per
    // model invocation" implied one period and one measurement.
    description: 'Average cost per model invocation. Cost (Cost Explorer, trailing 3 calendar months) and invocations (CloudWatch, trailing 7 days) cover different periods, so each is reduced to a daily rate before dividing.',
  },
  complianceScore: {
    green: 95,
    amber: 85,
    label: 'Compliance Score',
    unit: '%',
    icon: 'clipboard-document-check',
    invert: true,
    description: 'Percentage of AWS Config rules in compliance',
  },
};

// Navigation links for each metric
const METRIC_LINKS: Record<string, { to: string; label: string }> = {
  errorRate: { to: '/govern/audit?tab=metrics', label: 'Audit Metrics' },
  // /govern/guardrails is NOT a route. It fell through App.tsx's catch-all
  // `Navigate to="/"`, so clicking this ejected the user out of Govern onto the AVA
  // home page - verified live. The guardrail surface lives under Secure.
  guardrailIntervention: { to: '/secure/guardrails', label: 'Guardrails' },
  safetyScore: { to: '/govern/safety', label: 'AI Safety' },
  latencyP99: { to: '/govern/fleet', label: 'Fleet Health' },
  costPerInvocation: { to: '/govern/finops', label: 'FinOps' },
  complianceScore: { to: '/govern/compliance', label: 'Compliance' },
};

// Illustrative fallbacks shown only when the KPI's underlying AWS source is not
// live. Kept at module scope so they're stable across renders.
const ILLUSTRATIVE_KPIS = {
  errorRate: 0.4,
  guardrailIntervention: 5.2,
  latencyP99: 2.4,
  costPerInvocation: 0.012,
  complianceScore: 94,
};

/**
 * The house chip. A sentence relocated off this surface lands in the `title=` of one of
 * these, which keeps the half a reader must not miss on screen and the full method one
 * hover away — the same shape `drift/ModelDriftPanel.tsx` and `dossier/ModelList.tsx` use.
 */
const CHIP = 'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]';

type QualityStatus = 'green' | 'amber' | 'red';

/** Classify a MEASURED value. Callers must not pass null.
 *
 *  Deliberately NOT widened to accept null: returning `QualityStatus | null` pushes
 *  nulls into object-index positions across the colour maps below. The null check
 *  belongs at the call site, where the surface can say "not measured" in words.
 */
const getStatus = (value: number, threshold: QualityThreshold): QualityStatus => {
  if (threshold.invert) {
    if (value >= threshold.green) return 'green';
    if (value >= threshold.amber) return 'amber';
    return 'red';
  }
  if (value <= threshold.green) return 'green';
  if (value <= threshold.amber) return 'amber';
  return 'red';
};

const STATUS_COLORS: Record<QualityStatus, string> = {
  green: '#10b981', // emerald-500
  amber: '#f59e0b', // amber-500
  red: '#ef4444',   // red-500
};

const STATUS_BG: Record<QualityStatus, string> = {
  green: 'bg-emerald-50 border-emerald-200',
  amber: 'bg-amber-50 border-amber-200',
  red: 'bg-red-50 border-red-200',
};

const STATUS_TEXT: Record<QualityStatus, string> = {
  green: 'text-emerald-700',
  amber: 'text-amber-700',
  red: 'text-red-700',
};

// ─────────────────────────── Intervention Definitions ───────────────────────────

interface Intervention {
  id: string;
  label: string;
  icon: IconName;
  severity: 'Low' | 'Medium' | 'High' | 'Critical';
  description: string;
  impact: { item: string; change: string; scope: string }[];
  triggerConditions: string[];
  affectedScope: string;
  rollback: string;
  requiresApproval: boolean;
}

const INTERVENTIONS: Intervention[] = [
  {
    id: 'tighten',
    label: 'Tighten Guardrails',
    icon: 'shield-check',
    severity: 'Medium',
    description: 'Escalate Bedrock Guardrail content filters to HIGH. Enable additional PII detection. Add denied topics.',
    impact: [
      { item: 'Content filters', change: 'All categories → HIGH', scope: 'All guardrails' },
      { item: 'PII detection', change: 'Enable all 14+ PII types with BLOCK', scope: 'All guardrails' },
      { item: 'Denied topics', change: 'Add harmful content to deny list', scope: 'All guardrails' },
    ],
    triggerConditions: ['Guardrail intervention rate > 15%', 'Safety score < 95%'],
    affectedScope: 'All models with active guardrails',
    rollback: 'Revert guardrail configuration to previous version',
    requiresApproval: false,
  },
  {
    id: 'throttle',
    label: 'Throttle Invocations',
    icon: 'pause-circle',
    severity: 'High',
    description: 'Reduce invocation rate by 50%. Queue excess requests. Prioritize critical use cases.',
    impact: [
      { item: 'Throughput', change: 'Reduced by 50%', scope: 'All models' },
      { item: 'Latency', change: 'Increased due to queuing', scope: 'Non-critical UCs' },
      { item: 'Cost', change: 'Reduced proportionally', scope: 'All models' },
    ],
    triggerConditions: ['Error rate > 2%', 'Latency P99 > 5s', 'Cost anomaly detected'],
    affectedScope: 'All deployed models',
    rollback: 'Restore normal invocation rate',
    requiresApproval: true,
  },
  {
    id: 'pause',
    label: 'Pause Model',
    icon: 'stop-circle',
    severity: 'Critical',
    description: 'Activate circuit breaker. Stop all model invocations. Route to fallback responses.',
    impact: [
      { item: 'Model invocations', change: 'BLOCKED — all calls rejected', scope: 'All models' },
      { item: 'User experience', change: 'Fallback responses served', scope: 'Consumer-facing UCs' },
      { item: 'Agent operations', change: 'Cedar forbid-all policy', scope: 'All agents' },
    ],
    triggerConditions: ['Error rate > 5%', 'Safety score < 90%', 'Critical security finding'],
    affectedScope: 'All active Bedrock models',
    rollback: 'Remove circuit breaker, restore normal operation',
    requiresApproval: true,
  },
  {
    id: 'human',
    label: 'Route to Human',
    icon: 'users',
    severity: 'High',
    description: 'Enable human-in-the-loop for all AI decisions. Queue outputs for human review.',
    impact: [
      { item: 'Response latency', change: 'Increased by 5-15 min per decision', scope: 'All UCs' },
      { item: 'Throughput', change: 'Reduced to human review capacity', scope: 'All UCs' },
      { item: 'Accuracy', change: 'Improved — human verification', scope: 'All UCs' },
    ],
    triggerConditions: ['Compliance score < 85%', 'Multiple amber KPIs'],
    affectedScope: 'All consumer-facing decisions',
    rollback: 'Disable HITL flag, restore automated delivery',
    requiresApproval: true,
  },
];

// ─────────────────────────── Mock Trend Data Generator ───────────────────────────

interface TrendPoint {
  time: string;
  // Only latencyP99 can be real (live overlay); the rest exist only on the
  // illustrative base series and are absent from live-overlay points.
  errorRate?: number;
  guardrailIntervention?: number;
  safetyScore?: number;
  latencyP99: number;
  costPerInvocation?: number;
  complianceScore?: number;
}

// Seeded-deterministic ILLUSTRATIVE data (stable across renders/reloads); not
// measured and must not be relabelled as such.
const generateTrendData = (hours = 24): TrendPoint[] => {
  const rand = seededRandom('ai-quality-trend');
  const data: TrendPoint[] = [];
  const now = new Date();

  for (let i = hours; i >= 0; i--) {
    const time = new Date(now.getTime() - i * 60 * 60 * 1000);
    // Add some realistic variation
    const baseError = 0.3 + rand() * 0.4;
    const baseGuardrail = 4 + rand() * 3;

    data.push({
      time: time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      errorRate: Math.round(baseError * 100) / 100,
      guardrailIntervention: Math.round(baseGuardrail * 10) / 10,
      safetyScore: Math.round((97 + rand() * 2.5) * 10) / 10,
      latencyP99: Math.round((2 + rand() * 1.5) * 100) / 100,
      costPerInvocation: Math.round((0.008 + rand() * 0.004) * 1000) / 1000,
      complianceScore: Math.round((92 + rand() * 6) * 10) / 10,
    });
  }

  return data;
};

// LLM output-quality dimensions surfaced from the live snapshot that have no
// dedicated KPI tile (latency/error already have tiles). Rendered live-only.
/**
 * ONE string, TWO render sites (the section heading's `title=` and the chip's), so the
 * provenance a reader is given cannot differ between them. It was a paragraph above the
 * dimension grid until 2026-11-09.
 */
// ONE UNBROKEN LITERAL, deliberately, even though it is a long line. Written first as three
// concatenated fragments, which put the clause breaks MID-PHRASE: `not a direct per-response
// measurement` then existed nowhere in the source, so a grep for it returned nothing and any
// future source-text gate on it would be unfailable. The string a reader sees should be
// findable in the file that renders it.
const LLM_QUALITY_PROVENANCE = 'Derived from Bedrock guardrail + invocation telemetry and Bedrock evaluation jobs — a governance-grade proxy, not a direct per-response measurement.';

const LLM_QUALITY_DIMS: LlmQualityDimension[] = [
  'groundedness', 'relevance', 'coherence', 'citation_accuracy',
  'harmful_rate', 'refusal_rate', 'tokens_per_response',
];

/**
 * KPI tile -> the CloudWatch series its 24h trend can be drawn from.
 *
 * ── EXACTLY ONE OF THE SIX IS DRAWABLE, AND THAT IS A MEASUREMENT ────────────────────
 * Measured 2026-11-16 by listing the namespace
 * (`aws cloudwatch list-metrics --namespace AVA/LLMQuality --region us-east-1`): it holds
 * FOUR metrics -- `groundedness_score`, `relevance_score`, `coherence_score`,
 * `harmful_rate` -- and each carries `Dimensions: []`, i.e. no ModelId breakdown.
 *
 *   safetyScore           -> `harmful_rate`, inverted. REAL series: 365 five-minute
 *                            datapoints over the trailing 3 days, and 48 daily points
 *                            back to 2026-09-14 with genuine movement
 *                            (98.28 -> 98.56 -> 98.62). This one is wired.
 *   latencyP99            -> would need `latency_p99_ms`. NOT in the namespace; the
 *                            trend endpoint returns `live: false, source: "no-series"`.
 *   errorRate             -> no custom metric, and AWS/Bedrock publishes no error series
 *                            for these models (`error_rate_pct` null on 10 of 10 rows).
 *   guardrailIntervention -> no custom metric.
 *   costPerInvocation     -> Cost Explorer, which is not a 24h time series and bills per
 *                            request. Deliberately not fetched on a drill-down click.
 *   complianceScore       -> AWS Config, no CloudWatch series.
 *
 * A KPI absent from this map does not get a fetch. That is the point: the map is the
 * reason the other five charts stay illustrative, written as data rather than prose, so
 * adding a producer for one of them is a one-line change here.
 */
const KPI_TREND_SOURCE: Partial<Record<string, { dimension: LlmQualityDimension; invert?: boolean }>> = {
  safetyScore: { dimension: 'harmful_rate', invert: true },
};

/** Why a KPI has no live 24h series. Rendered as the MockDataBadge's reason. */
const NO_TREND_REASON: Record<string, string> = {
  errorRate: 'no error-rate series exists: AVA/LLMQuality has no error metric and AWS/Bedrock returned no InvocationClientErrors/InvocationServerErrors datapoint for these models',
  guardrailIntervention: 'no guardrail-intervention series is published to AVA/LLMQuality',
  latencyP99: 'AVA/LLMQuality holds no latency_p99_ms metric, so GetMetricStatistics returns an empty series for it',
  costPerInvocation: 'cost comes from Cost Explorer, which bills per request and is not a 24h series — it is deliberately not fetched on a drill-down click',
  complianceScore: 'compliance comes from AWS Config rule evaluations, which publish no CloudWatch time series',
};

// ─────────────────────────── Component Props ───────────────────────────

interface AIQualityMonitorProps {
  compact?: boolean;
  className?: string;
}

// ─────────────────────────── Component ───────────────────────────

export default function AIQualityMonitor({ compact = false, className = '' }: AIQualityMonitorProps) {
  const { kpis, liveFlags, liveSources, refresh } = useLiveKPIs(30000); // 30s polling
  const [drillDown, setDrillDown] = useState<string | null>(null);
  const [showInterventions, setShowInterventions] = useState(false);
  const [selectedIntervention, setSelectedIntervention] = useState<Intervention | null>(null);
  // Live LLM output-quality snapshot + latency-P99 trend (CloudWatch custom
  // metrics / Bedrock Guardrails). Graceful: a failed fetch leaves these null so
  // the KPIs and trend fall back to clearly-badged illustrative values.
  const [llmSnap, setLlmSnap] = useState<LlmQualitySnapshot | null>(null);
  /**
   * The drilled KPI's live trend, or null. Keyed by KPI so a stale response for a
   * previously-open drill-down cannot be plotted under the newly-opened one's heading.
   */
  const [kpiTrend, setKpiTrend] = useState<{ key: string; trend: LlmQualityTrend } | null>(null);

  useEffect(() => {
    let cancelled = false;
    governLlmQualityApi.metrics()
      .then(v => { if (!cancelled) setLlmSnap(v); })
      .catch(() => { if (!cancelled) setLlmSnap(null); });
    return () => { cancelled = true; };
  }, []);

  /**
   * Fetch a trend ONLY for a KPI that has a CloudWatch series, and only once it is
   * drilled into. The previous version fetched `latency_p99` unconditionally on mount --
   * a metric that does not exist in the namespace, so every page load paid a
   * GetMetricStatistics call to be told "no datapoints" and then drew a seeded line.
   */
  useEffect(() => {
    const src = drillDown ? KPI_TREND_SOURCE[drillDown] : undefined;
    if (!drillDown || !src) { setKpiTrend(null); return; }
    let cancelled = false;
    governLlmQualityApi.trend(src.dimension, 24)
      .then(v => { if (!cancelled) setKpiTrend({ key: drillDown, trend: v }); })
      .catch(() => { if (!cancelled) setKpiTrend(null); });
    return () => { cancelled = true; };
  }, [drillDown]);

  const llmLive = !!llmSnap?.live;

  /**
   * Measured / unmeasured / stale, taken from the SERVER'S OWN accounting rather than
   * re-derived here.
   *
   * `measured_dimensions` is asserted by the backend to be exactly the dimensions in
   * `metrics`, so deriving it from `metrics.map(m => m.dimension)` would be equivalent
   * TODAY — and would silently diverge the moment the two disagreed, with this surface
   * having no way to notice. Reading the published field means a backend that breaks its
   * own invariant shows up here instead of being papered over.
   *
   * The fallbacks exist because the three fields are optional on the wire: a container
   * running an older build returns the snapshot without them. `unmeasured` falling back
   * to the dimensions NOT present in `metrics` keeps the grid honest against that older
   * shape too, and `measured` falling back to what `metrics` actually carries never
   * over-claims.
   */
  const measuredDims = useMemo<LlmQualityDimension[]>(
    () => llmSnap?.measured_dimensions ?? llmSnap?.metrics.map(m => m.dimension) ?? [],
    [llmSnap],
  );
  const unmeasuredDims = useMemo<LlmQualityDimension[]>(
    () => llmSnap?.unmeasured_dimensions
      ?? LLM_QUALITY_DIMS.filter(d => !llmSnap?.metrics.some(m => m.dimension === d)),
    [llmSnap],
  );
  const staleDims = useMemo<LlmQualityDimension[]>(() => llmSnap?.stale_dimensions ?? [], [llmSnap]);

  /**
   * Coverage SCOPED TO THE GRID BELOW, which is not the same as the namespace's coverage.
   *
   * Caught by driving the page: the badge read "3 of 8 quality dimensions measured in
   * AVA/LLMQuality" over a grid showing SEVEN tiles, two of them populated. Both halves
   * were off:
   *   · The denominator was the API's eight dimensions, but `LLM_QUALITY_DIMS` renders
   *     seven -- `latency_p99` has its own KPI tile and is deliberately not in this grid.
   *     So a reader counting the tiles got a different answer from the badge.
   *   · "in AVA/LLMQuality" was wrong for one of the three. `latency_p99` is read from
   *     AWS/Bedrock `InvocationLatency`, not from the custom namespace, so attributing
   *     all three to AVA/LLMQuality mis-stated the source of the number.
   *
   * The whole-namespace accounting is still published -- it is the server's `note`, which
   * renders under the grid. This is the figure that must match the tiles a reader can see.
   */
  const gridCoverage = useMemo(() => {
    const measured = LLM_QUALITY_DIMS.filter(d => measuredDims.includes(d));
    return { measured: measured.length, total: LLM_QUALITY_DIMS.length };
  }, [measuredDims]);

  /**
   * The drilled KPI's series, live ONLY when it belongs to the KPI now open AND came
   * back with datapoints. `live && datapoints.length > 0` rather than `live` alone:
   * a live-but-empty series would otherwise render an empty chart under a Live badge,
   * which reads as "measured, and flat at nothing".
   */
  const liveTrend = useMemo(() => {
    if (!drillDown || kpiTrend?.key !== drillDown) return null;
    const t = kpiTrend.trend;
    return t.live && t.datapoints.length > 0 ? t : null;
  }, [drillDown, kpiTrend]);

  // Real safety score = 100 − harmful-output rate (Bedrock Guardrails custom
  // metric). Null when the LLM-quality feed is not live or lacks the dimension.
  const safetyLive = useMemo<number | null>(() => {
    if (!llmSnap?.live) return null;
    const m = llmSnap.metrics.find(x => x.dimension === 'harmful_rate');
    if (!m) return null;
    const pct = m.unit?.includes('%') ? m.value : (m.value <= 1 ? m.value * 100 : m.value);
    return Math.max(0, Math.min(100, +(100 - pct).toFixed(1)));
  }, [llmSnap]);

  /**
   * The drill-down chart's series.
   *
   * ── A LIVE SERIES REPLACES THE WHOLE DATASET, IT DOES NOT OVERLAY IT ────────────────
   * The old version mapped a live latency series into points carrying ONLY `latencyP99`
   * and returned them for every KPI -- while the chart's `dataKey` is `{drillDown}`. So
   * a live latency trend silently blanked the other five charts: drilling into errorRate
   * plotted `point.errorRate`, which did not exist on any point. It never bit only
   * because `latency_p99_ms` has no datapoints, so the live arm was unreachable.
   *
   * Now the series carries exactly one key -- the KPI being drilled -- and the
   * illustrative fallback is returned only when that KPI has no live series. The two
   * datasets are never mixed inside one point.
   */
  const trendData = useMemo<TrendPoint[]>(() => {
    if (!drillDown || !liveTrend) return generateTrendData(24);
    const src = KPI_TREND_SOURCE[drillDown];
    return liveTrend.datapoints.map(dp => ({
      time: new Date(dp.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      // `invert` turns a harmful-rate percentage into a safety score. Clamped because a
      // rate above 100 would otherwise render a negative score.
      [drillDown]: src?.invert
        ? +Math.max(0, Math.min(100, 100 - dp.value)).toFixed(2)
        : +dp.value.toFixed(2),
    })) as unknown as TrendPoint[];
  }, [drillDown, liveTrend]);

  // Per-KPI liveness. A KPI is only "live" when its underlying AWS source is
  // live — gating on the flag (not on truthiness) means a genuine live 0 (e.g. a
  // 0% error rate) is preserved instead of being overwritten by the constant.
  // safetyScore is a derived heuristic (fabricated coefficient, no direct AWS
  // metric), so it is never presented as live.
  const kpiLive = useMemo<Record<string, boolean>>(() => ({
    errorRate: liveFlags.runtime,
    guardrailIntervention: liveFlags.guardrails,
    safetyScore: safetyLive !== null,
    latencyP99: liveFlags.runtime,
    costPerInvocation: liveFlags.cost && liveFlags.runtime && kpis.totalInvocations > 0,
    complianceScore: liveFlags.config,
  }), [liveFlags, kpis.totalInvocations, safetyLive]);

/**
 * Cost per invocation, with both operands reduced to a per-DAY rate first.
 *
 * Returns 0 when a window or the invocation count is missing, which the caller renders
 * against the same thresholds as any other value. 0 is used rather than null only
 * because this KPI grid has no unmeasured state today; the liveness gate
 * (`kpiLive.costPerInvocation`) is what decides whether a real value or the
 * illustrative constant is shown, so an unmeasured source never reaches this function.
 */
function costPerInvocationDaily(
  totalCost: number,
  costWindowDays: number,
  totalInvocations: number,
  runtimeWindowDays: number,
): number {
  if (costWindowDays <= 0 || runtimeWindowDays <= 0 || totalInvocations <= 0) return 0;
  const costPerDay = totalCost / costWindowDays;
  const invocationsPerDay = totalInvocations / runtimeWindowDays;
  if (invocationsPerDay <= 0) return 0;
  return costPerDay / invocationsPerDay;
}

  // Compute KPI values. Live sources feed real numbers (including real zeros);
  // otherwise fall back to a clearly-badged illustrative constant.
  const kpiValues = useMemo(() => ({
    errorRate: kpiLive.errorRate ? kpis.fleetErrorRatePct : ILLUSTRATIVE_KPIS.errorRate,
    guardrailIntervention: kpiLive.guardrailIntervention ? kpis.interventionRatePct : ILLUSTRATIVE_KPIS.guardrailIntervention,
    safetyScore: safetyLive !== null
      ? safetyLive
      : 100 - (liveFlags.guardrails ? kpis.interventionRatePct : ILLUSTRATIVE_KPIS.guardrailIntervention) * 0.3, // Live 100−harmful%, else derived heuristic
    latencyP99: kpiLive.latencyP99 ? kpis.avgLatencyMs / 1000 : ILLUSTRATIVE_KPIS.latencyP99,
    // Both operands normalised to a DAILY rate before dividing.
    //
    // `totalCost` is a THREE-CALENDAR-MONTH Cost Explorer total (useLiveKPIs now calls
    // governCostApi.byModel(COMMAND_CENTER_COST_MONTHS), and reports the span it actually
    // got as `kpis.costWindowDays`) while `totalInvocations` is a 7-DAY CloudWatch count
    // (runtimeMetrics(7)). The windows are still different, so the normalisation is still
    // required: the previous `totalCost / totalInvocations` divided a quarter of spend by a
    // week of traffic. The window is read from `kpis.costWindowDays` rather than named
    // here, so this stays correct if the shared window changes again.
    costPerInvocation: kpiLive.costPerInvocation
      ? costPerInvocationDaily(kpis.totalCost, kpis.costWindowDays, kpis.totalInvocations, kpis.runtimeWindowDays)
      : ILLUSTRATIVE_KPIS.costPerInvocation,
    complianceScore: kpiLive.complianceScore ? kpis.configCompliancePct : ILLUSTRATIVE_KPIS.complianceScore,
  }), [kpis, kpiLive, liveFlags, safetyLive]);

  const allKpisLive = useMemo(() => Object.values(kpiLive).every(Boolean), [kpiLive]);

  /**
   * The KPIs currently showing an illustrative constant, BY NAME.
   *
   * The aggregate badge was already honest — it goes Mock whenever any tile is not live
   * — but its reason, "Some KPIs illustrative until their AWS source is live", named
   * neither which ones nor how many, so a reader could not tell a surface with one
   * un-sourced tile from one with six. The per-tile badges have always carried that
   * detail; this lifts the roll-up to the header where the aggregate claim is made.
   *
   * Derived from `kpiLive`, the same record the tiles and `allKpisLive` read, so the
   * header cannot name a different set than the grid shows.
   */
  const illustrativeKpis = useMemo(
    () => Object.entries(kpiLive)
      .filter(([, live]) => !live)
      .map(([key]) => QUALITY_THRESHOLDS[key]?.label ?? key),
    [kpiLive],
  );

  // Count status by severity
  const statusCounts = useMemo(() => {
    const counts = { green: 0, amber: 0, red: 0 };
    Object.entries(kpiValues).forEach(([key, value]) => {
      const threshold = QUALITY_THRESHOLDS[key];
      // An unmeasured KPI is counted in NO status bucket, so the buckets sum to the
      // measured population rather than to every KPI. Counting null as green would
      // inflate the healthy tally on the strength of a number nobody read.
      if (threshold && value !== null) {
        counts[getStatus(value, threshold)]++;
      }
    });
    return counts;
  }, [kpiValues]);

  // Determine if any interventions are recommended
  const recommendedInterventions = useMemo(() => {
    const recommended: Intervention[] = [];

    if (statusCounts.red > 0) {
      recommended.push(INTERVENTIONS.find(i => i.id === 'pause')!);
    }
    if (statusCounts.amber >= 2 || kpiValues.guardrailIntervention > 15) {
      recommended.push(INTERVENTIONS.find(i => i.id === 'tighten')!);
    }
    // `null > 2` is false, so an unmeasured error rate silently withheld this
    // recommendation before — which is the correct outcome but for the wrong reason.
    // Stated explicitly: we do not recommend throttling on a number we never read.
    if ((kpiValues.errorRate !== null && kpiValues.errorRate > 2) || kpiValues.latencyP99 > 5) {
      recommended.push(INTERVENTIONS.find(i => i.id === 'throttle')!);
    }

    return recommended;
  }, [statusCounts, kpiValues]);

  // ─────────────────────────── Compact View ───────────────────────────

  if (compact) {
    return (
      <div className={`${className}`}>
        {/* Status summary — severity counts (the section's ZoneHeader supplies the "AI Quality" title) */}
        <div className="flex items-center justify-end mb-3">
          <div className="flex items-center gap-1.5">
            {statusCounts.red > 0 && (
              <span className="px-1.5 py-0.5 text-xs font-medium bg-red-100 text-red-700 rounded">
                {statusCounts.red} Critical
              </span>
            )}
            {statusCounts.amber > 0 && (
              <span className="px-1.5 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 rounded">
                {statusCounts.amber} Warning
              </span>
            )}
            {statusCounts.green > 0 && statusCounts.red === 0 && statusCounts.amber === 0 && (
              <span className="px-1.5 py-0.5 text-xs font-medium bg-emerald-100 text-emerald-700 rounded">
                All Healthy
              </span>
            )}
          </div>
        </div>

        {/* Compact KPI Grid */}
        <div className="grid grid-cols-3 gap-2">
          {Object.entries(kpiValues).slice(0, 6).map(([key, value]) => {
            const threshold = QUALITY_THRESHOLDS[key];
            const link = METRIC_LINKS[key];
            if (!threshold) return null;
            // An unmeasured KPI renders neutral with the words, not a status colour and
            // not a number. Green here would assert a healthy metric from an absent one.
            if (value === null) {
              return (
                <Link
                  key={key}
                  to={link?.to ?? '/govern'}
                  className="p-2 rounded border bg-slate-50 border-slate-200 hover:opacity-80 hover:shadow-sm transition-all block"
                  title="Not measured — no series for this metric, so the value is unknown rather than zero."
                >
                  <div className="text-[11px] font-semibold italic text-slate-400">not measured</div>
                  <div className="text-[10px] text-slate-500 uppercase tracking-wide truncate">
                    {threshold.label}
                  </div>
                  <div className="text-[9px] text-blue-600 mt-0.5">{link?.label ?? 'View'} →</div>
                </Link>
              );
            }
            const status = getStatus(value, threshold);
            return (
              <Link
                key={key}
                to={link?.to ?? '/govern'}
                className={`p-2 rounded border ${STATUS_BG[status]} hover:opacity-80 hover:shadow-sm transition-all block`}
              >
                <div className={`text-lg font-bold font-mono ${STATUS_TEXT[status]}`}>
                  {typeof value === 'number' ? value.toFixed(value < 1 ? 3 : 1) : value}
                  <span className="text-xs font-normal">{threshold.unit}</span>
                </div>
                <div className="text-[10px] text-slate-500 uppercase tracking-wide truncate">
                  {threshold.label}
                </div>
                <div className="text-[9px] text-blue-600 mt-0.5">
                  {link?.label ?? 'View'} →
                </div>
              </Link>
            );
          })}
        </div>

        {/* Data Source Indicator — only claim "Live" when every KPI is genuinely
            live; otherwise the panel mixes live and illustrative values. */}
        <div className="mt-2 flex justify-end">
          {allKpisLive
            ? <LiveDataBadge detail={liveSources.length ? `Live sources: ${liveSources.join(', ')}` : undefined} />
            : <MockDataBadge integration={`${illustrativeKpis.length} of ${Object.keys(kpiLive).length} KPIs illustrative until their AWS source is live: ${illustrativeKpis.join(', ')}`} />}
        </div>
      </div>
    );
  }

  // ─────────────────────────── Full View ───────────────────────────

  return (
    <div className={`bg-white rounded-lg border border-slate-200 ${className}`}>
      {/* Header */}
      <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-violet-50 rounded-lg">
            <Icon name="chart-bar" className="w-5 h-5 text-violet-600" />
          </div>
          <div>
            {/* The subtitle qualifies the title, and the badge to its right already names
                WHICH sources are live, so it is a `title=` and not a second header line. */}
            <h3
              className="text-base font-semibold text-slate-900 cursor-help"
              title="Operational health metrics — live where connected."
            >
              AI Quality Monitor
            </h3>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {allKpisLive
            ? <LiveDataBadge detail={liveSources.length ? `Live sources: ${liveSources.join(', ')}` : undefined} />
            : <MockDataBadge integration={`${illustrativeKpis.length} of ${Object.keys(kpiLive).length} KPIs illustrative until their AWS source is live: ${illustrativeKpis.join(', ')}`} />}
          <button
            onClick={refresh}
            className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded transition-colors"
            title="Refresh"
          >
            <Icon name="arrow-path" className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Status Summary Bar */}
      <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
            <span className="text-xs text-slate-600">{statusCounts.green} Healthy</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded-full bg-amber-500" />
            <span className="text-xs text-slate-600">{statusCounts.amber} Warning</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded-full bg-red-500" />
            <span className="text-xs text-slate-600">{statusCounts.red} Critical</span>
          </div>
        </div>
        {recommendedInterventions.length > 0 && (
          <button
            onClick={() => setShowInterventions(!showInterventions)}
            className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-amber-700 bg-amber-100 rounded hover:bg-amber-200 transition-colors"
          >
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5" />
            {recommendedInterventions.length} Intervention{recommendedInterventions.length > 1 ? 's' : ''} Recommended
          </button>
        )}
      </div>

      {/* KPI Cards */}
      <div className="p-4">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          {Object.entries(QUALITY_THRESHOLDS).map(([key, threshold]) => {
            const value = kpiValues[key as keyof typeof kpiValues];
            const isExpanded = drillDown === key;

            /*
             * THE UNMEASURED ARM, AND IT WAS THE ONLY CONSUMER IN THIS FILE MISSING IT.
             *
             * This line was `kpiValues[...] ?? 0`, and measured 2026-11-12 by driving
             * `/govern/models/operate` in a browser it rendered `0.000%` ERROR RATE, badged
             * "Healthy" in emerald, under a LiveDataBadge, against `Target: <0.5%`. Three
             * compounding claims from one `?? 0`: a fabricated value, a health verdict
             * derived from it, and live provenance stamped on both.
             *
             * THE BACKEND HAD ALREADY REFUSED TO SEND THAT ZERO, in the payload, in words.
             * `GET /govern/models/runtime-metrics?days=7` returns `live: true` with
             * `fleet_error_rate_pct: null`, `error_rate_pct` null on 10 of 10 rows, and a
             * note reading: "Error rate NOT MEASURED: 0 of 22 InvocationClientErrors/
             * InvocationServerErrors reads returned a datapoint, so AWS/Bedrock publishes no
             * error series for these models. Reported as null, NOT as 0% - a 0% error rate
             * is the most flattering reading." So the honesty decision was taken correctly
             * at the source and this `??` undid it one layer up.
             *
             * WHY THE LIVE FLAG DOES NOT ANSWER THIS. `kpiLive.errorRate` is
             * `liveFlags.runtime` — whether the ENDPOINT answered, not whether the FIELD was
             * measured. Those are independent: a live response can carry a null field, which
             * is exactly the live-and-unmeasured state the tile had no arm for. The comment
             * on `kpiLive` is right that gating on the flag preserves a genuine live 0; it
             * just never anticipated a live null.
             *
             * THE CORRECT PATTERN WAS ALREADY IN THIS FILE, ~120 lines up: the compact grid
             * has had a `value === null` arm rendering "not measured" in slate since it was
             * written, and `statusCounts` and `recommendedInterventions` both exclude null
             * explicitly with comments saying why. Three of four consumers were right. That
             * is the `ModelDenyPlanPanel` shape — a component defeating its own correct
             * handling a hundred lines away — so this arm is deliberately a near-copy of the
             * compact one rather than a new invention.
             */
            if (value === null || value === undefined) {
              return (
                <div
                  key={key}
                  className="p-3 rounded-lg border-2 bg-slate-50 border-slate-200 cursor-pointer transition-all"
                  onClick={() => setDrillDown(isExpanded ? null : key)}
                  title={'Not measured — AWS publishes no series for this metric over the '
                    + 'measured window, so the value is unknown rather than zero. A 0 here '
                    + 'would be the most flattering available reading.'}
                >
                  <div className="flex items-center justify-between mb-1">
                    <Icon name={threshold.icon} className="w-4 h-4 text-slate-400" />
                    <div className="w-2 h-2 rounded-full bg-slate-300" />
                  </div>
                  <div className="text-base font-semibold italic text-slate-400 py-1">
                    not measured
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">{threshold.label}</div>
                  <div className="mt-2 flex flex-wrap items-center gap-1">
                    {/*
                      NOT a LiveDataBadge and NOT a MockDataBadge. The source IS connected
                      and answered, so "illustrative" would be false; the field was not
                      measured, so "Live" would be the original defect. Pending is the
                      third state and the only honest one here.
                    */}
                    <PendingDataBadge api="CloudWatch AWS/Bedrock — source connected, no datapoint for this metric" />
                  </div>
                </div>
              );
            }

            const status = getStatus(value, threshold);

            return (
              <div
                key={key}
                className={`p-3 rounded-lg border-2 cursor-pointer transition-all ${
                  isExpanded ? 'ring-2 ring-violet-300 border-violet-300' : STATUS_BG[status]
                }`}
                onClick={() => setDrillDown(isExpanded ? null : key)}
              >
                <div className="flex items-center justify-between mb-1">
                  <Icon name={threshold.icon} className={`w-4 h-4 ${STATUS_TEXT[status]}`} />
                  <div
                    className="w-2 h-2 rounded-full"
                    style={{ backgroundColor: STATUS_COLORS[status] }}
                  />
                </div>
                <div className={`text-2xl font-bold font-mono ${STATUS_TEXT[status]}`}>
                  {typeof value === 'number' ? value.toFixed(value < 1 ? 3 : 1) : value}
                  <span className="text-sm font-normal ml-0.5">{threshold.unit}</span>
                </div>
                <div className="text-xs text-slate-500 mt-0.5">{threshold.label}</div>
                <div className="mt-2 flex flex-wrap items-center gap-1">
                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${
                    status === 'green' ? 'bg-emerald-100 text-emerald-700' :
                    status === 'amber' ? 'bg-amber-100 text-amber-700' :
                    'bg-red-100 text-red-700'
                  }`}>
                    {status === 'green' ? 'Healthy' : status === 'amber' ? 'Warning' : 'Critical'}
                  </span>
                  {/* A5. `safetyScore`'s reason WAS FALSE and false in the flattering
                      direction — it claimed "no direct AWS safety metric" while
                      `harmful_rate` is a real CloudWatch metric in AVA/LLMQuality that
                      `safetyLive` already reads and inverts (100 − rate). It is not a
                      heuristic and the coefficient is not fabricated. So this arm is now
                      reachable only when that metric returns no datapoint, and it says
                      so — naming the metric, which is the actionable half. */}
                  {kpiLive[key]
                    ? <LiveDataBadge
                        source={key === 'safetyScore' ? 'CloudWatch' : undefined}
                        detail={key === 'safetyScore'
                          ? 'Derived from the AVA/LLMQuality harmful_rate metric as 100 − rate. Fleet-wide: the metric carries no ModelId dimension, so this is not per-model.'
                          : undefined}
                      />
                    : <MockDataBadge integration={key === 'safetyScore'
                        ? 'CloudWatch returned no harmful_rate datapoint in AVA/LLMQuality for this window, so the safety score is unknown rather than low'
                        : 'Live source not connected — illustrative value'} />}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* LLM Output Quality — real per-dimension signals (CloudWatch custom
          metrics / Bedrock Guardrails) for dimensions without a dedicated KPI
          tile. Renders live values when the feed is emitting, else an honest note. */}
      <div className="px-4 pb-4">
        <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
          {/* Provenance: these dimensions are DERIVED from governance telemetry (a
              governance-grade proxy), not measured on every model response.
              The full sentence is the heading's `title=`. The half that stops a number in
              the grid below being quoted as a per-response measurement stays ON SCREEN as
              the chip, because that is the claim a reader would otherwise make. */}
          <div className="flex items-center gap-2 mb-2 flex-wrap">
            <Icon name="chart-bar" className="w-4 h-4 text-violet-500" />
            <h4
              className="text-xs font-semibold text-slate-700 cursor-help"
              title={LLM_QUALITY_PROVENANCE}
            >
              LLM Output Quality
            </h4>
            {/* A3. The badge now counts MEASURED dimensions against the dimensions ASKED
                FOR, which is the denominator a reader needs. It used to say
                `${llmSnap.metrics.length} dimensions` — and `metrics` was total over the
                enum, server-filled from a `_MOCK_VALUES` table, so it ALWAYS said 8 and
                the count was the same whether 8 or 1 had been measured. */}
            {llmLive
              ? <LiveDataBadge
                  source="CloudWatch"
                  detail={`${gridCoverage.measured} of the ${gridCoverage.total} dimensions below measured`
                    + ` · read from ${llmSnap?.namespace ?? 'AVA/LLMQuality'}, which publishes no ModelId dimension, so these are fleet-wide`
                    + `${staleDims.length ? ` · ${staleDims.length} stale` : ''}`}
                />
              : <MockDataBadge integration={`no quality dimension was measured — ${llmSnap?.note ?? 'the AVA/LLMQuality read did not come back live'}`} />}
            <span
              className={`${CHIP} bg-slate-100 text-slate-500 border-slate-200/70 cursor-help`}
              title={LLM_QUALITY_PROVENANCE}
            >
              proxy, not per-response
            </span>
          </div>
          {llmLive && llmSnap && llmSnap.metrics.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {LLM_QUALITY_DIMS.map(dim => {
                const m = llmSnap.metrics.find(x => x.dimension === dim);
                const unit = m?.unit && m.unit !== 'None' ? (m.unit.includes('%') ? '%' : ` ${m.unit}`) : '';
                const stale = !!m && staleDims.includes(dim);
                /*
                 * AN ABSENT DIMENSION IS NOW A STATEMENT, NOT AN EM DASH.
                 *
                 * This grid always rendered seven tiles and did `metrics.find(dim)`, with
                 * `—` for a miss. The `find` never missed, because the server made
                 * `metrics` total over the enum by filling the gaps from `_MOCK_VALUES`.
                 * So the em-dash arm was effectively dead code and the tiles it was
                 * written to protect showed `relevance 92.3` and `coherence 89.1` — the
                 * table's literals — under the Live badge beside this heading.
                 *
                 * With the server emitting only measured dimensions the miss arm is live
                 * for the first time, and `—` alone is too weak for it: a dash reads as
                 * "zero-ish" or "loading". It says "not measured" in words, in slate, and
                 * names the CloudWatch metric that would have to publish.
                 */
                return (
                  <div key={dim} className={`rounded border p-2 ${m ? 'bg-white border-slate-100' : 'bg-slate-100/70 border-slate-200'}`}>
                    <div className="text-[10px] text-slate-400 uppercase tracking-wide truncate">{dim.replace(/_/g, ' ')}</div>
                    {m ? (
                      <div className="flex items-baseline gap-1">
                        <span className="text-sm font-bold font-mono text-slate-800">{m.value}{unit}</span>
                        {stale && (
                          <span
                            className="text-[9px] font-semibold text-amber-600 cursor-help"
                            title={`Measured, but the newest datapoint for ${m.metric_name ?? dim} is ${Math.round((m.age_seconds ?? 0) / 3600)}h old — older than the ${Math.round((llmSnap.stale_after_seconds ?? 3600) / 60)}min staleness horizon. The value is real and it is not current.`}
                          >
                            STALE
                          </span>
                        )}
                      </div>
                    ) : (
                      <div
                        className="text-[11px] font-medium italic text-slate-400 cursor-help"
                        title={unmeasuredDims.includes(dim)
                          /* The server NAMED this dimension as unmeasured, so the absence
                             is its own statement rather than our inference from a `.find()`
                             miss. Those are different confidences and the tooltip says
                             which one the reader is getting. */
                          ? `Not measured: the server reports no datapoint for ${llmSnap.namespace ?? 'AVA/LLMQuality'}/${dim} in the trailing ${llmSnap.period_minutes}min window. Unknown rather than zero — nothing publishes it yet.`
                          : `Not present in this response. The server did not list ${dim} as either measured or unmeasured, so its state is unknown; treat it as unmeasured rather than zero.`}
                      >
                        not measured
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            /* The server's own `note` first, and the static sentence only as a fallback.
               LlmQualitySnapshot carries `note` and this panel discarded it, so the one thing
               shown here was a hardcoded sentence asserting a single cause — "once custom metrics
               are emitting" — for a state with several. That is a confidently-wrong diagnosis
               whenever the real reason is something else (wrong namespace, an access denial, or
               live=true with zero dimensions returned, which this same branch also catches). The
               note is where the backend says which it actually was. */
            <div className="text-[11px] text-slate-500">
              {llmSnap?.note
                ? llmSnap.note
                : 'Groundedness, relevance, coherence, harmful/refusal rate & citation accuracy populate once LLM output-quality custom metrics are emitting to CloudWatch.'}
            </div>
          )}
          {/* Also shown when the feed IS live: a live read can still carry a caveat (a partial
              window, a dimension that returned no datapoints), and that caveat is exactly what a
              reader needs before quoting a number from the grid above. */}
          {llmLive && llmSnap?.note && (
            <div className="text-[10px] text-slate-500 mt-2">{llmSnap.note}</div>
          )}
        </div>
      </div>

      {/* Drill-Down Panel */}
      {drillDown && (
        <div className="mx-4 mb-4 p-4 bg-slate-50 rounded-lg border border-slate-200">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Icon name={QUALITY_THRESHOLDS[drillDown].icon} className="w-5 h-5 text-violet-600" />
              {/* The KPI's definition qualifies the KPI this panel is drilling into, so it
                  is the heading's `title=`. The thresholds it used to sit above still render
                  below as the green / amber / red legend, with their numbers. */}
              <h4
                className="font-medium text-slate-900 cursor-help"
                title={QUALITY_THRESHOLDS[drillDown].description}
              >
                {QUALITY_THRESHOLDS[drillDown].label} — 24h Trend
              </h4>
              {/* A4. WIRED for the one KPI that has a CloudWatch series, and the reason
                  is NAMED for the five that do not. The old pair claimed the live arm for
                  `latencyP99` — the one dimension measurably absent from the namespace —
                  and its mock reason, "historical KPI series not wired", was wrong about
                  the cause: the series is not un-wired, it does not exist. `trend()` is
                  the same wire for both, and it answers `live: true` with 365 real
                  datapoints for harmful_rate. */}
              {liveTrend
                ? <LiveDataBadge
                    source="CloudWatch"
                    detail={`${liveTrend.datapoints.length} datapoints from AVA/LLMQuality/${liveTrend.metric_name ?? KPI_TREND_SOURCE[drillDown]?.dimension}`
                      + `${KPI_TREND_SOURCE[drillDown]?.invert ? ', inverted to a score (100 − rate)' : ''}`
                      + ` over the trailing ${liveTrend.period_hours}h`}
                  />
                : <MockDataBadge integration={`illustrative 24h series — ${NO_TREND_REASON[drillDown] ?? 'no CloudWatch series exists for this KPI'}`} />}
            </div>
            <button
              onClick={() => setDrillDown(null)}
              className="p-1 text-slate-400 hover:text-slate-600"
            >
              <Icon name="x-mark" className="w-4 h-4" />
            </button>
          </div>
          {/* Threshold Legend */}
          <div className="flex items-center gap-4 mb-3 text-xs">
            <div className="flex items-center gap-1">
              <div className="w-3 h-0.5 bg-emerald-500" />
              <span className="text-slate-500">Green: ≤{QUALITY_THRESHOLDS[drillDown].green}{QUALITY_THRESHOLDS[drillDown].unit}</span>
            </div>
            <div className="flex items-center gap-1">
              <div className="w-3 h-0.5 bg-amber-500" />
              <span className="text-slate-500">Amber: ≤{QUALITY_THRESHOLDS[drillDown].amber}{QUALITY_THRESHOLDS[drillDown].unit}</span>
            </div>
            <div className="flex items-center gap-1">
              <div className="w-3 h-0.5 bg-red-500" />
              <span className="text-slate-500">Red: &gt;{QUALITY_THRESHOLDS[drillDown].amber}{QUALITY_THRESHOLDS[drillDown].unit}</span>
            </div>
          </div>

          {/* THE SERVER'S GAP CAVEAT, on screen rather than on a hover. CloudWatch omits
              periods with no data instead of zero-filling, so a Recharts line joins
              straight across an outage — measured on this namespace, `groundedness_score`
              returned 6 points for a 24h/1h window, not 24. A reader looking at a
              continuous line needs to know the x-axis is not continuous. */}
          {liveTrend?.note && (
            <div className="flex items-start gap-1.5 text-[10px] text-amber-700 bg-amber-50/60 border border-amber-200 rounded px-2 py-1.5 mb-2">
              <Icon name="information-circle" className="w-3.5 h-3.5 mt-px shrink-0" />
              <span>{liveTrend.note}</span>
            </div>
          )}

          {/* Trend Chart */}
          <div className="h-48">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trendData} margin={{ top: 5, right: 5, left: 0, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="time" tick={{ fontSize: 10 }} stroke="#94a3b8" />
                <YAxis tick={{ fontSize: 10 }} stroke="#94a3b8" />
                <Tooltip
                  contentStyle={{ fontSize: 11, background: '#fff', border: '1px solid #e2e8f0' }}
                />
                <defs>
                  <linearGradient id="colorMetric" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#8b5cf6" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#8b5cf6" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <Area
                  type="monotone"
                  dataKey={drillDown}
                  stroke="#8b5cf6"
                  strokeWidth={2}
                  fill="url(#colorMetric)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* Interventions Panel */}
      {showInterventions && (
        <div className="mx-4 mb-4 p-4 bg-amber-50 rounded-lg border border-amber-200">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600" />
              <h4 className="font-medium text-slate-900">Recommended Interventions</h4>
            </div>
            <button
              onClick={() => setShowInterventions(false)}
              className="p-1 text-slate-400 hover:text-slate-600"
            >
              <Icon name="x-mark" className="w-4 h-4" />
            </button>
          </div>

          <div className="space-y-2">
            {INTERVENTIONS.map(intervention => {
              const isRecommended = recommendedInterventions.some(r => r.id === intervention.id);
              const isSelected = selectedIntervention?.id === intervention.id;

              return (
                <div key={intervention.id}>
                  {/* The description qualifies the intervention this button selects, so it
                      is the button's own `title=`. It was a `<p>` INSIDE the `<button>`,
                      which is also invalid HTML — a button takes phrasing content, so the
                      relocation fixes the nesting as well as the density. No write happens
                      from this panel (the one action, View Runbook, has no handler), so the
                      above-a-write-control exception does not apply here. */}
                  <button
                    onClick={() => setSelectedIntervention(isSelected ? null : intervention)}
                    title={intervention.description}
                    className={`w-full text-left p-3 rounded-lg border transition-all ${
                      isRecommended
                        ? 'bg-white border-amber-300 hover:border-amber-400'
                        : 'bg-slate-50 border-slate-200 hover:border-slate-300 opacity-60'
                    } ${isSelected ? 'ring-2 ring-violet-300' : ''}`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Icon name={intervention.icon} className={`w-4 h-4 ${
                          intervention.severity === 'Critical' ? 'text-red-600' :
                          intervention.severity === 'High' ? 'text-amber-600' :
                          'text-slate-600'
                        }`} />
                        <span className="font-medium text-slate-900">{intervention.label}</span>
                        <span className={`text-xs px-1.5 py-0.5 rounded ${
                          intervention.severity === 'Critical' ? 'bg-red-100 text-red-700' :
                          intervention.severity === 'High' ? 'bg-amber-100 text-amber-700' :
                          intervention.severity === 'Medium' ? 'bg-blue-100 text-blue-700' :
                          'bg-slate-100 text-slate-700'
                        }`}>
                          {intervention.severity}
                        </span>
                        {intervention.requiresApproval && (
                          <span className="text-xs px-1.5 py-0.5 rounded bg-violet-100 text-violet-700">
                            Approval Required
                          </span>
                        )}
                      </div>
                      {isRecommended && (
                        <span className="text-xs font-medium text-amber-600">Recommended</span>
                      )}
                    </div>
                  </button>

                  {/* Expanded Details */}
                  {isSelected && (
                    <div className="mt-2 ml-6 p-3 bg-white rounded border border-slate-200">
                      <h5 className="text-xs font-medium text-slate-700 mb-2">Impact Analysis</h5>
                      <div className="space-y-1">
                        {intervention.impact.map((impact, i) => (
                          <div key={i} className="flex text-xs">
                            <span className="w-24 text-slate-500">{impact.item}:</span>
                            <span className="text-slate-700">{impact.change}</span>
                            <span className="ml-auto text-slate-400">{impact.scope}</span>
                          </div>
                        ))}
                      </div>

                      <h5 className="text-xs font-medium text-slate-700 mt-3 mb-1">Trigger Conditions</h5>
                      <ul className="text-xs text-slate-500 list-disc list-inside">
                        {intervention.triggerConditions.map((cond, i) => (
                          <li key={i}>{cond}</li>
                        ))}
                      </ul>

                      <div className="mt-3 flex items-center justify-between text-xs">
                        <span className="text-slate-500">Rollback: {intervention.rollback}</span>
                        <button className="px-3 py-1.5 bg-violet-600 text-white rounded hover:bg-violet-700 transition-colors">
                          View Runbook
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Footer */}
      <div className="px-4 py-2 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
        <span>Last updated: {new Date().toLocaleTimeString()}</span>
        <span>Polling every 30s</span>
      </div>
    </div>
  );
}
