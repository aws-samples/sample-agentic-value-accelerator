/**
 * OpsMetrics - DORA-style metrics dashboard for AI platform operations.
 *
 * THREE live sources, counted and never ORed into one pill:
 *   /operations/metrics/summary   -> every headline KPI on DORA / Availability /
 *                                    Incidents / Alerts / Changes / SLA
 *   /operations/metrics/trends    -> the Trends tab series
 *   /operations/oncall/current    -> the On-Call tab roster + `shifts_defined`
 *
 * READ THIS BEFORE ADDING A TILE. Almost every field this dashboard wants is
 * unmeasured in this platform, and the summary reports that honestly by sending
 * null - `mttr_minutes`, `mttd_minutes`, `cfr_pct`, `fleet_health_pct` and
 * `sla_compliance_pct` are all Optional, and currently all null. Two failure modes
 * follow, and both have already shipped once:
 *
 *   1. `null <= 30` is `true` in JS, so a missing metric graded as a green
 *      "Excellent". Every threshold helper here takes `number | null` and returns
 *      'unmeasured' for null. Never widen one back to `(m: number)`.
 *   2. A measured ZERO is the normal answer, not a broken page. The operations store
 *      legitimately holds no incidents, no changes, no SLAs and no shifts. So each
 *      tab has an explicit live branch that renders a NoDataPanel naming what would
 *      populate it, rather than the illustrative content that used to sit there -
 *      six agents with 1-4 incidents each directly contradicted a measured incident
 *      count of 0, and a Demo badge does not repair a contradiction.
 *
 * The illustrative branches are reached only when a source is NOT live, and the
 * page badge marks that. Unmeasured renders an em dash in slate: never a success
 * colour, never an alarm colour, never a 0.
 */

import { seededRandom } from '../seededRandom';
import { useState } from 'react';
import {
  LineChart, Line, BarChart, Bar, AreaChart, Area, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, Legend, ComposedChart, Cell, PieChart, Pie,
} from 'recharts';
import type { Formatter, ValueType, NameType } from 'recharts/types/component/DefaultTooltipContent';
import { Icon } from '../icons';
import type { IconName } from '../icons';
import { MockDataBadge, LiveDataBadge } from '../DataSourceIndicator';
import { useOpsMetrics, useOpsTrends, useOnCall } from './useOperationsApi';
import type { OperationsMetricsSummary, MetricsTrend, OnCallResponse } from '../../../api/client';

// ─── Types ───────────────────────────────────────────────────────────────────

type TimeRange = '7d' | '30d' | '90d' | '1y';
// 'unmeasured' is not a performance grade: it means nothing in this system
// produces the metric, so it must never be styled or labelled like a good result.
type MetricStatus = 'excellent' | 'good' | 'warning' | 'critical' | 'unmeasured';
type TabId = 'dora' | 'availability' | 'incidents' | 'alerts' | 'changes' | 'oncall' | 'sla' | 'trends';

interface DORAMetric {
  name: string;
  shortName: string;
  current: number;
  target: number;
  unit: string;
  trend: number; // % change from previous period
  status: MetricStatus;
  sparkline: number[];
}

interface AgentAvailability {
  agentName: string;
  availabilityPct: number;
  uptimeMinutes: number;
  downtimeMinutes: number;
  incidentCount: number;
  slaTarget: number;
  slaAchieved: boolean;
}

interface IncidentSeverity {
  severity: 'critical' | 'high' | 'medium' | 'low';
  count: number;
  avgResolutionMinutes: number;
  color: string;
}

interface AlertMetric {
  ruleName: string;
  alertCount: number;
  incidentCount: number;
  falsePositiveRate: number;
  avgAckMinutes: number;
}

interface ChangeMetric {
  date: string;
  total: number;
  successful: number;
  failed: number;
  rolledBack: number;
}

interface OnCallShift {
  person: string;
  shiftDate: string;
  pagesReceived: number;
  avgResponseMinutes: number;
  escalations: number;
  afterHoursPages: number;
}

interface SLAMetric {
  agentName: string;
  target: number;
  actual: number;
  breaches: number;
  errorBudgetRemaining: number;
  errorBudgetBurnRate: number;
}

// ─── Mock Data Generators ────────────────────────────────────────────────────

// All generators below are seeded-deterministic ILLUSTRATIVE data (stable across
// renders/reloads). They are not measured and must not be relabelled as such.
const generateSparkline = (base: number, variance: number, length: number, improving: boolean): number[] => {
  const rand = seededRandom(`spark:${base}:${variance}:${length}:${improving}`);
  return Array.from({ length }, (_, i) => {
    const noise = (rand() - 0.5) * variance;
    const trend = improving ? -(i * variance / length / 3) : (i * variance / length / 3);
    return Math.max(0, base + noise + trend);
  });
};

const generateDailyTrend = (days: number, baseValue: number, variance: number, improving: boolean = true) => {
  const today = new Date('2026-08-11');
  const rand = seededRandom(`daily:${days}:${baseValue}:${variance}:${improving}`);
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() - (days - 1 - i));
    const noise = (rand() - 0.5) * variance;
    const trend = improving ? -(i * variance / days / 2) : (i * variance / days / 2);
    return {
      date: date.toISOString().split('T')[0],
      value: Math.max(0, Math.round((baseValue + noise + trend) * 100) / 100),
    };
  });
};

const generateWeeklyTrend = (weeks: number, metrics: Record<string, { base: number; variance: number; improving: boolean }>) => {
  const today = new Date('2026-08-11');
  const currentWeek = Math.floor((today.getTime() - new Date(today.getFullYear(), 0, 1).getTime()) / (7 * 24 * 60 * 60 * 1000));

  const rands: Record<string, () => number> = {};
  Object.keys(metrics).forEach(key => { rands[key] = seededRandom(`weekly:${key}:${weeks}`); });

  return Array.from({ length: weeks }, (_, i) => {
    const weekNum = currentWeek - weeks + 1 + i;
    const result: Record<string, string | number> = { week: `W${weekNum}` };

    Object.entries(metrics).forEach(([key, config]) => {
      const noise = (rands[key]() - 0.5) * config.variance;
      const trend = config.improving ? -(i * config.variance / weeks / 2) : (i * config.variance / weeks / 2);
      result[key] = Math.max(0, Math.round((config.base + noise + trend) * 100) / 100);
    });

    return result;
  });
};

// ─── Mock Data ───────────────────────────────────────────────────────────────

const DORA_METRICS: DORAMetric[] = [
  {
    name: 'Mean Time To Recovery',
    shortName: 'MTTR',
    current: 38,
    target: 30,
    unit: 'min',
    trend: -12,
    status: 'warning',
    sparkline: generateSparkline(45, 15, 14, true),
  },
  // Placeholder only. DORATab replaces the MTTD entry with an explicitly-unmeasured
  // card in both the live and the illustrative branch, so these numbers are never
  // rendered; the entry is kept so the illustrative branch still lays out four cards.
  // Do not "restore" a fabricated MTTD value here: detection latency has no source
  // in this platform.
  {
    name: 'Mean Time To Detection',
    shortName: 'MTTD',
    current: 0,
    target: 15,
    unit: 'min',
    trend: 0,
    status: 'unmeasured',
    sparkline: [],
  },
  {
    name: 'Change Failure Rate',
    shortName: 'CFR',
    current: 8.2,
    target: 5,
    unit: '%',
    trend: -5,
    status: 'warning',
    sparkline: generateSparkline(10, 4, 14, true),
  },
  {
    name: 'Deployment Frequency',
    shortName: 'DF',
    current: 4.2,
    target: 3,
    unit: '/day',
    trend: 15,
    status: 'excellent',
    sparkline: generateSparkline(3.5, 1.5, 14, false),
  },
];

const AGENT_AVAILABILITY: AgentAvailability[] = [
  { agentName: 'KYC Verification Agent', availabilityPct: 99.95, uptimeMinutes: 43177, downtimeMinutes: 23, incidentCount: 1, slaTarget: 99.9, slaAchieved: true },
  { agentName: 'Fraud Detection Agent', availabilityPct: 99.87, uptimeMinutes: 43142, downtimeMinutes: 58, incidentCount: 3, slaTarget: 99.9, slaAchieved: false },
  { agentName: 'Customer Service Bot', availabilityPct: 99.98, uptimeMinutes: 43191, downtimeMinutes: 9, incidentCount: 1, slaTarget: 99.5, slaAchieved: true },
  { agentName: 'Trading Assistant', availabilityPct: 99.72, uptimeMinutes: 43079, downtimeMinutes: 121, incidentCount: 4, slaTarget: 99.9, slaAchieved: false },
  { agentName: 'Document Processor', availabilityPct: 99.91, uptimeMinutes: 43161, downtimeMinutes: 39, incidentCount: 2, slaTarget: 99.5, slaAchieved: true },
  { agentName: 'Claims Management', availabilityPct: 99.89, uptimeMinutes: 43152, downtimeMinutes: 48, incidentCount: 2, slaTarget: 99.9, slaAchieved: false },
];

const INCIDENT_SEVERITY: IncidentSeverity[] = [
  { severity: 'critical', count: 3, avgResolutionMinutes: 28, color: '#ef4444' },
  { severity: 'high', count: 8, avgResolutionMinutes: 45, color: '#f97316' },
  { severity: 'medium', count: 15, avgResolutionMinutes: 72, color: '#eab308' },
  { severity: 'low', count: 12, avgResolutionMinutes: 180, color: '#22c55e' },
];

const INCIDENT_TREND = generateWeeklyTrend(8, {
  incidents: { base: 10, variance: 4, improving: true },
  mttr: { base: 50, variance: 15, improving: true },
  repeatRate: { base: 12, variance: 5, improving: true },
});

const ALERT_METRICS: AlertMetric[] = [
  { ruleName: 'High Error Rate', alertCount: 45, incidentCount: 8, falsePositiveRate: 82.2, avgAckMinutes: 3.2 },
  { ruleName: 'Latency Threshold', alertCount: 38, incidentCount: 5, falsePositiveRate: 86.8, avgAckMinutes: 4.1 },
  { ruleName: 'Token Budget Exceeded', alertCount: 22, incidentCount: 12, falsePositiveRate: 45.5, avgAckMinutes: 2.8 },
  { ruleName: 'Memory Pressure', alertCount: 18, incidentCount: 2, falsePositiveRate: 88.9, avgAckMinutes: 5.5 },
  { ruleName: 'Guardrail Violation', alertCount: 15, incidentCount: 6, falsePositiveRate: 60.0, avgAckMinutes: 1.8 },
  { ruleName: 'Model Response Timeout', alertCount: 12, incidentCount: 4, falsePositiveRate: 66.7, avgAckMinutes: 2.2 },
];

const ALERT_TREND = generateWeeklyTrend(8, {
  totalAlerts: { base: 180, variance: 40, improving: true },
  incidents: { base: 12, variance: 4, improving: true },
  avgAckMinutes: { base: 4, variance: 2, improving: true },
});

// Seeded-deterministic ILLUSTRATIVE data; not measured, do not relabel as live.
const changeRand = seededRandom('change-metrics');
const CHANGE_METRICS: ChangeMetric[] = Array.from({ length: 14 }, (_, i) => {
  const date = new Date('2026-08-11');
  date.setDate(date.getDate() - (13 - i));
  const total = Math.floor(4 + changeRand() * 6);
  const failed = changeRand() < 0.15 ? Math.floor(1 + changeRand() * 2) : 0;
  const rolledBack = failed > 0 && changeRand() < 0.7 ? Math.min(failed, Math.floor(1 + changeRand())) : 0;
  return {
    date: date.toISOString().split('T')[0],
    total,
    successful: total - failed,
    failed,
    rolledBack,
  };
});

const ONCALL_SHIFTS: OnCallShift[] = [
  { person: 'Alice Chen', shiftDate: '2026-08-10', pagesReceived: 8, avgResponseMinutes: 2.4, escalations: 1, afterHoursPages: 3 },
  { person: 'Bob Martinez', shiftDate: '2026-08-09', pagesReceived: 5, avgResponseMinutes: 3.1, escalations: 0, afterHoursPages: 2 },
  { person: 'Carol Singh', shiftDate: '2026-08-08', pagesReceived: 12, avgResponseMinutes: 1.8, escalations: 2, afterHoursPages: 6 },
  { person: 'David Kim', shiftDate: '2026-08-07', pagesReceived: 6, avgResponseMinutes: 2.9, escalations: 0, afterHoursPages: 1 },
  { person: 'Eva Johnson', shiftDate: '2026-08-06', pagesReceived: 9, avgResponseMinutes: 2.2, escalations: 1, afterHoursPages: 4 },
  { person: 'Frank Liu', shiftDate: '2026-08-05', pagesReceived: 4, avgResponseMinutes: 3.5, escalations: 0, afterHoursPages: 0 },
];

const ONCALL_TREND = generateWeeklyTrend(8, {
  pagesPerShift: { base: 8, variance: 4, improving: true },
  avgResponseMin: { base: 3, variance: 1.5, improving: true },
  escalationRate: { base: 15, variance: 8, improving: true },
  afterHoursRate: { base: 35, variance: 12, improving: true },
});

const SLA_METRICS: SLAMetric[] = [
  { agentName: 'KYC Verification Agent', target: 99.9, actual: 99.95, breaches: 0, errorBudgetRemaining: 85, errorBudgetBurnRate: 0.5 },
  { agentName: 'Fraud Detection Agent', target: 99.9, actual: 99.87, breaches: 2, errorBudgetRemaining: 42, errorBudgetBurnRate: 1.9 },
  { agentName: 'Customer Service Bot', target: 99.5, actual: 99.98, breaches: 0, errorBudgetRemaining: 96, errorBudgetBurnRate: 0.1 },
  { agentName: 'Trading Assistant', target: 99.9, actual: 99.72, breaches: 4, errorBudgetRemaining: 0, errorBudgetBurnRate: 3.8 },
  { agentName: 'Document Processor', target: 99.5, actual: 99.91, breaches: 0, errorBudgetRemaining: 82, errorBudgetBurnRate: 0.6 },
  { agentName: 'Claims Management', target: 99.9, actual: 99.89, breaches: 1, errorBudgetRemaining: 68, errorBudgetBurnRate: 1.1 },
];

const SLA_TREND = generateWeeklyTrend(8, {
  complianceRate: { base: 88, variance: 8, improving: true },
  breaches: { base: 3, variance: 2, improving: true },
  avgBurnRate: { base: 1.5, variance: 0.8, improving: true },
});

const AVAILABILITY_TREND = generateDailyTrend(30, 99.88, 0.15, true);

const DOWNTIME_BREAKDOWN = [
  { category: 'Planned Maintenance', minutes: 45, pct: 32, color: '#3b82f6' },
  { category: 'Unplanned Outages', minutes: 68, pct: 48, color: '#ef4444' },
  { category: 'Degraded Performance', minutes: 28, pct: 20, color: '#f59e0b' },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Format a percentage the backend may report as null. `sla_compliance_pct` is
 * null when no SLAs are defined: there is nothing to measure, so callers render
 * an em dash instead of 0% (reads as total non-compliance) or 100% (reads as
 * perfect compliance) under a Live badge. Returns null when there is no value,
 * so the caller can also drop the "healthy" green styling.
 */
function formatOptionalPct(value: number | null | undefined, digits = 0): string | null {
  return typeof value === 'number' ? `${value.toFixed(digits)}%` : null;
}

// ─── Helper Components ───────────────────────────────────────────────────────

const tooltipStyle = {
  contentStyle: { backgroundColor: 'white', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '12px' },
  labelStyle: { color: '#64748b', marginBottom: '4px' },
};

const statusColors: Record<MetricStatus, { bg: string; text: string; border: string }> = {
  excellent: { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200' },
  good: { bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200' },
  warning: { bg: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200' },
  critical: { bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200' },
  // Neutral slate, never emerald: an unmeasured metric is an absence of data, not
  // a pass. Matches the "-" / text-slate-400 treatment used for SLA compliance.
  unmeasured: { bg: 'bg-slate-100', text: 'text-slate-500', border: 'border-slate-200' },
};

const statusLabels: Record<MetricStatus, string> = {
  excellent: 'Excellent',
  good: 'On Track',
  warning: 'Needs Work',
  critical: 'Critical',
  unmeasured: 'Not Measured',
};

function MiniSparkline({ data, color }: { data: number[]; color: string }) {
  const chartData = data.map((value, index) => ({ index, value }));
  return (
    <div className="h-8 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={chartData}>
          <Area type="monotone" dataKey="value" stroke={color} fill={`${color}20`} strokeWidth={1.5} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

function TrendIndicator({ value, inverse = false }: { value: number; inverse?: boolean }) {
  const isPositive = inverse ? value < 0 : value > 0;
  const absValue = Math.abs(value);
  return (
    <span className={`flex items-center gap-1 text-xs font-medium ${isPositive ? 'text-emerald-600' : 'text-rose-600'}`}>
      <Icon name={isPositive ? 'arrow-trending-up' : 'arrow-trending-up'} className={`w-3.5 h-3.5 ${!isPositive ? 'rotate-180' : ''}`} />
      {absValue}%
    </span>
  );
}

/**
 * The single muted panel used everywhere a block has no measurement behind it.
 *
 * Two distinct situations both land here, and both are slate - never emerald
 * (an absence of data is not a pass) and never rose (it is not an outage either):
 *
 *   1. MEASURED ZERO - the source answered and holds no rows. `detail` names the
 *      window that was actually searched, so "0 incidents" reads as "we looked and
 *      found none", not as "this page is broken".
 *   2. NO SOURCE - nothing in this platform produces the quantity. `message` names
 *      what would have to be connected, so the block reads as a wiring gap.
 *
 * It replaces the illustrative chart/table that used to render in these slots
 * whenever the live summary is present: a fabricated 6-agent table sitting under a
 * measured zero contradicts the measurement, which is worse than showing nothing.
 */
function NoDataPanel({
  title,
  message,
  detail,
  icon = 'minus-circle',
}: {
  title: string;
  message: string;
  detail?: string;
  icon?: IconName;
}) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6">
      <div className="flex items-start gap-3">
        <Icon name={icon} className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" />
        <div className="min-w-0">
          <div className="text-sm font-semibold text-slate-700">{title}</div>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">{message}</p>
          {detail && <p className="text-[11px] text-slate-400 mt-1.5">{detail}</p>}
        </div>
      </div>
    </div>
  );
}

/**
 * A count the backend actually measured.
 *
 * Deliberately slate at every value including zero. A measured 0 is a real,
 * correct answer here (the operations store holds no incidents and no changes),
 * and both of the obvious colourings lie about it: emerald reads as "great, no
 * incidents!" when nothing may ever have been recorded, and rose reads as an
 * outage. The caption carries the window instead.
 */
function MeasuredCountTile({ label, value, caption, live }: { label: string; value: number; caption: string; live: boolean }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-medium text-slate-500 uppercase">{label}</div>
        {/* `live` is REQUIRED on this prop type, deliberately. This badge previously had no
            `live=` at all, and LiveDataBadge degrades only on an explicit `live={false}` —
            so it was green unconditionally and its honesty was a property of the two call
            sites happening to sit inside `if (summary)` branches. A tile named
            "MeasuredCountTile" that cannot report an unmeasured count is the same defect
            class as a typecheck that checks zero files. */}
        <LiveDataBadge live={live} source="operations store" />
      </div>
      <div className="text-3xl font-semibold text-slate-900 mt-1">{value}</div>
      <div className="text-xs text-slate-500 mt-1">{caption}</div>
    </div>
  );
}

// ─── Tab Content Components ──────────────────────────────────────────────────

// DORA status thresholds (lower is better for MTTR/MTTD/CFR). Used to classify
// the live summary values into the shared MetricStatus buckets.
// Accepts null and returns 'unmeasured' for it, same reasoning as mttdStatus below:
// the backend sends mttr_minutes as null when no incident was resolved in the window,
// and `m <= 30` on a null coerces to true in JS, which graded "nothing was resolved"
// as a green "Excellent".
const mttrStatus = (m: number | null): MetricStatus =>
  m === null ? 'unmeasured' : m <= 30 ? 'excellent' : m <= 60 ? 'good' : m <= 120 ? 'warning' : 'critical';
/**
 * MTTD status. Accepts null and returns 'unmeasured' for it, so an absent value can
 * never be graded: the previous `(m: number) => m <= 15 ? 'excellent' : ...` turned
 * the backend's unmeasured MTTD (which arrived as 0) into a green "Excellent".
 */
const mttdStatus = (m: number | null): MetricStatus =>
  m === null ? 'unmeasured' : m <= 15 ? 'excellent' : m <= 30 ? 'good' : m <= 60 ? 'warning' : 'critical';
// Null when no change was recorded in the window, so the rate has no denominator.
// 0% is the most flattering value this metric can take, and it was exactly what an
// untracked-changes window used to produce.
const cfrStatus = (p: number | null): MetricStatus =>
  p === null ? 'unmeasured' : p <= 5 ? 'excellent' : p <= 10 ? 'good' : p <= 15 ? 'warning' : 'critical';

/**
 * Detection latency has no source in this platform. Nothing writes an incident's
 * `ttd_minutes` (incidents are created by a manual POST, and `detected_at` is
 * stamped at creation time), so the backend reports `mttd_minutes` as null and there
 * is no illustrative value worth showing either. Same treatment as the MTTA note in
 * useIncidents.ts: render "-" rather than a number that measures nothing.
 */
const MTTD_UNMEASURED_NOTE = 'Not measured - no detection-latency source';

/** No incident was resolved in the window, so there is no resolution time to average. */
const MTTR_UNMEASURED_NOTE = 'Not measured - no incident resolved in the window';

/** No change was recorded in the window, so the failure rate has no denominator. */
const CFR_UNMEASURED_NOTE = 'Not measured - no change recorded in the window';

/**
 * Deployment frequency has no source. Nothing deploys through AVA, and the metrics
 * summary carries no deployment count at all - so the previous live-branch card, which
 * reused the illustrative 4.2/day and painted it emerald "Excellent", was asserting the
 * single most flattering DORA figure on the page from thin air. It is now unmeasured in
 * the live branch and the classification sentence below names it as excluded.
 */
const DF_UNMEASURED_NOTE = 'Not measured - no deployment feed';

function DORATab({ summary }: { summary: OperationsMetricsSummary | null }) {
  type Card = Omit<DORAMetric, 'current'> & {
    /** null when nothing measures the metric: renders "-", never 0. */
    current: number | null;
    live: boolean;
    /** Replaces the "Target: N" line; used to explain an unmeasured metric. */
    footnote?: string;
  };

  // The backend sends mttd_minutes as null when detection latency is not measured.
  const measuredMttd: number | null =
    summary && typeof summary.mttd_minutes === 'number' ? summary.mttd_minutes : null;

  // Same treatment for MTTR and CFR, which are now Optional on the backend too:
  // null means "no resolved incident" / "no change recorded", not a value of zero.
  const measuredMttr: number | null =
    summary && typeof summary.mttr_minutes === 'number' ? summary.mttr_minutes : null;
  const measuredCfr: number | null =
    summary && typeof summary.cfr_pct === 'number' ? summary.cfr_pct : null;

  // MTTD is unmeasured in both branches, so it is built once. It is only badged
  // "live" when a real value actually arrives.
  const mttdCard: Card = {
    name: 'Mean Time To Detection',
    shortName: 'MTTD',
    current: measuredMttd === null ? null : Math.round(measuredMttd),
    target: 15,
    unit: 'min',
    trend: 0,
    status: mttdStatus(measuredMttd),
    sparkline: [],
    live: measuredMttd !== null,
    footnote: measuredMttd === null ? MTTD_UNMEASURED_NOTE : undefined,
  };

  // When the live summary is present, MTTR/CFR come straight from it (no fabricated
  // sparkline/trend) and Deployment Frequency renders as unmeasured - nothing in the
  // summary counts deployments. Without a summary the rest of the tab is mock.
  const cards: Card[] = summary
    ? [
        {
          name: 'Mean Time To Recovery',
          shortName: 'MTTR',
          current: measuredMttr === null ? null : Math.round(measuredMttr),
          target: 30,
          unit: 'min',
          trend: 0,
          status: mttrStatus(measuredMttr),
          sparkline: [],
          live: measuredMttr !== null,
          footnote: measuredMttr === null ? MTTR_UNMEASURED_NOTE : undefined,
        },
        mttdCard,
        {
          name: 'Change Failure Rate',
          shortName: 'CFR',
          current: measuredCfr === null ? null : Math.round(measuredCfr * 10) / 10,
          target: 5,
          unit: '%',
          trend: 0,
          status: cfrStatus(measuredCfr),
          sparkline: [],
          live: measuredCfr !== null,
          footnote: measuredCfr === null ? CFR_UNMEASURED_NOTE : undefined,
        },
        {
          name: 'Deployment Frequency',
          shortName: 'DF',
          current: null,
          target: 3,
          unit: '/day',
          trend: 0,
          status: 'unmeasured',
          sparkline: [],
          live: false,
          footnote: DF_UNMEASURED_NOTE,
        },
      ]
    : DORA_METRICS.map(m => (m.shortName === 'MTTD' ? mttdCard : { ...m, live: false }));

  return (
    <div className="space-y-6">
      {/* Hero DORA Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {cards.map(metric => (
          <div
            key={metric.shortName}
            className={`bg-white/80 backdrop-blur-sm rounded-xl border shadow-sm p-4 ${statusColors[metric.status].border}`}
          >
            <div className="flex items-center justify-between mb-2">
              <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">{metric.name}</div>
              <div className="flex items-center gap-1">
                {/* An unmeasured metric is not demo data, so it carries no Demo badge -
                    the "Not Measured" pill plus its own footnote says it. On the live
                    path every card is now either measured or explicitly unmeasured, so
                    there is no card left that needs a Demo pill here. */}
                {metric.live && <LiveDataBadge live={metric.live} source="operations store" />}
                <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${statusColors[metric.status].bg} ${statusColors[metric.status].text}`}>
                  {statusLabels[metric.status]}
                </span>
              </div>
            </div>
            <div className="flex items-baseline gap-2">
              <span className={`text-3xl font-semibold ${
                metric.status === 'unmeasured' ? 'text-slate-400' :
                metric.status === 'excellent' ? 'text-emerald-600' :
                metric.status === 'good' ? 'text-blue-600' :
                metric.status === 'warning' ? 'text-amber-600' : 'text-rose-600'
              }`}>
                {metric.current ?? '—'}
              </span>
              {metric.current !== null && <span className="text-sm text-slate-400">{metric.unit}</span>}
            </div>
            <div className="flex items-center justify-between mt-1">
              <span className="text-xs text-slate-500">{metric.footnote ?? `Target: ${metric.target}${metric.unit}`}</span>
              {metric.sparkline.length > 0 && <TrendIndicator value={metric.trend} inverse={metric.shortName !== 'DF'} />}
            </div>
            {metric.sparkline.length > 0 && (
              <div className="mt-3">
                <MiniSparkline
                  data={metric.sparkline}
                  color={metric.status === 'excellent' ? '#10b981' : metric.status === 'good' ? '#3b82f6' : metric.status === 'warning' ? '#f59e0b' : '#ef4444'}
                />
              </div>
            )}
          </div>
        ))}
      </div>

      {/* DORA Performance Summary */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <h3 className="text-sm font-semibold text-slate-900 mb-4">DORA Performance Classification</h3>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          {[
            { level: 'Elite', df: '>1/day', ltc: '<1 hour', cfr: '0-15%', mttr: '<1 hour' },
            { level: 'High', df: '1/day-1/week', ltc: '1 day-1 week', cfr: '16-30%', mttr: '<1 day' },
            { level: 'Medium', df: '1/week-1/month', ltc: '1 week-1 month', cfr: '16-30%', mttr: '<1 week' },
            { level: 'Low', df: '<1/month', ltc: '>6 months', cfr: '16-30%', mttr: '>6 months' },
          ].map((tier, idx) => {
            // The emerald highlight on "Elite" reads as "this is you". On the live path
            // no DORA metric is measured, so no tier can be claimed and every tier stays
            // neutral. Only the illustrative branch, whose narrative does assert a
            // High-to-Elite placing, highlights one.
            const claimed = idx === 0 && !summary;
            return (
            <div
              key={tier.level}
              className={`p-3 rounded-lg border ${claimed ? 'bg-emerald-50 border-emerald-200' : 'bg-slate-50 border-slate-200'}`}
            >
              <div className={`text-sm font-semibold mb-2 ${claimed ? 'text-emerald-700' : 'text-slate-700'}`}>
                {tier.level} Performer
              </div>
              <div className="space-y-1 text-[10px]">
                <div className="flex justify-between">
                  <span className="text-slate-500">Deploy Freq</span>
                  <span className="text-slate-700 font-medium">{tier.df}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Lead Time</span>
                  <span className="text-slate-700 font-medium">{tier.ltc}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">CFR</span>
                  <span className="text-slate-700 font-medium">{tier.cfr}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">MTTR</span>
                  <span className="text-slate-700 font-medium">{tier.mttr}</span>
                </div>
              </div>
            </div>
            );
          })}
        </div>
        <div className="mt-4 p-3 bg-blue-50 rounded-lg border border-blue-100">
          <div className="text-xs text-blue-800">
            <span className="font-semibold">Current Classification: </span>
            {/* Only cite figures that are actually measured. MTTD was previously
                narrated as a live number while the backend was sending an
                unmeasured 0; MTTR and CFR are now Optional for the same reason, so
                the sentence is assembled from whatever actually has a value and
                names the rest as excluded. */}
            {summary ? (
              (() => {
                const cited: string[] = [];
                if (measuredMttr !== null) cited.push(`MTTR (${Math.round(measuredMttr)}m)`);
                if (measuredMttd !== null) cited.push(`MTTD (${Math.round(measuredMttd)}m)`);
                if (measuredCfr !== null) cited.push(`CFR (${Math.round(measuredCfr * 10) / 10}%)`);

                const excluded: string[] = [];
                if (measuredMttr === null) excluded.push('MTTR (no incident was resolved in the window, so there is no resolution time to average)');
                if (measuredMttd === null) excluded.push('MTTD (nothing in this platform measures detection latency)');
                if (measuredCfr === null) excluded.push('CFR (no change was recorded in the window, so the rate has no denominator)');
                // DF is always excluded on the live path: the summary carries no
                // deployment count, so there is never a measured value to cite.
                excluded.push('DF (no deployment feed - nothing counts deployments)');

                // The "cannot be classified" wording is the honest empty state, and it
                // has to say the read SUCCEEDED or it reads as a broken page. The two
                // counts below are genuinely measured, including when they are zero.
                const head = cited.length > 0
                  ? `Based on live ${cited.join(', ')} measured over the last ${summary.measurement_period_days} days.`
                  : `No DORA metric has a measured value over the last ${summary.measurement_period_days} days, so this fleet cannot be classified. The operations store was read successfully and holds ${summary.incident_count_30d} incident(s) and ${summary.change_count_30d} change(s) in that window - the metrics above are absent because there is nothing to average, not because the read failed.`;
                return excluded.length > 0 ? `${head} Excluded: ${excluded.join('; ')}.` : head;
              })()
            ) : (
              <>Based on MTTR (38m), CFR (8.2%), and DF (4.2/day), this fleet is performing at the <span className="font-semibold">High to Elite</span> level across most metrics. Focus area: reduce Change Failure Rate to below 5%. MTTD is excluded: nothing in this platform measures detection latency.</>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function AvailabilityTab({ summary }: { summary: OperationsMetricsSummary | null }) {
  const totalUptime = AGENT_AVAILABILITY.reduce((s, a) => s + a.uptimeMinutes, 0);
  const totalDowntime = AGENT_AVAILABILITY.reduce((s, a) => s + a.downtimeMinutes, 0);
  const mockFleetAvailability = (totalUptime / (totalUptime + totalDowntime) * 100).toFixed(2);
  const mockSlaAchievement = (AGENT_AVAILABILITY.filter(a => a.slaAchieved).length / AGENT_AVAILABILITY.length * 100).toFixed(0);
  // Headline cards come from the live summary when present; per-agent detail,
  // downtime breakdown and availability history stay illustrative (badged).
  // Live path: the backend's `fleet_health_pct` is a snapshot share of agents reporting
  // healthy, and it is null when nothing was measured (no agents discovered, or every
  // agent's health is UNKNOWN). It is NOT uptime over a window, so it gets a different
  // label and caption from the illustrative fallback below, which genuinely is computed
  // from uptime/downtime minutes.
  const fleetHealth = summary ? formatOptionalPct(summary.fleet_health_pct, 2) : null;
  // null when the backend has no SLAs to measure -> render "-", never 0%.
  const slaAchievementRate = summary
    ? formatOptionalPct(summary.sla_compliance_pct)
    : `${mockSlaAchievement}%`;

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        {/* Four separate claims used to be wrong on this one tile: it called a
            point-in-time healthy-agent ratio "Fleet Availability", captioned it with a
            measurement window the number does not cover, painted it emerald
            unconditionally - so an all-UNKNOWN fleet rendered a green 0.00% - and then,
            once null was handled, still painted ANY non-null value emerald, so a
            genuinely measured 20%-healthy fleet would have read as success. The colour
            now follows the value; null stays slate. */}
        <div className={`bg-white/80 backdrop-blur-sm rounded-xl border shadow-sm p-4 ${
          !summary ? 'border-emerald-200'
            : summary.fleet_health_pct === null ? 'border-slate-200/60'
            : summary.fleet_health_pct >= 99 ? 'border-emerald-200'
            : summary.fleet_health_pct >= 90 ? 'border-amber-200' : 'border-rose-200'
        }`}>
          <div className="flex items-center justify-between">
            <div className="text-[11px] font-medium text-slate-500 uppercase">
              {summary ? 'Fleet Health' : 'Fleet Availability'}
            </div>
            {/* Badge only when there is a measurement. `live={false}` would degrade to a
                "Demo" pill, and an em dash is not demo data - it is an absence. Same
                treatment as the unmeasured DORA cards above. */}
            {summary && summary.fleet_health_pct !== null && (
              <LiveDataBadge live={summary.fleet_health_pct !== null} source="agent health probe" />
            )}
          </div>
          <div
            className={`text-3xl font-semibold mt-1 ${
              !summary ? 'text-emerald-600'
                : summary.fleet_health_pct === null ? 'text-slate-400'
                : summary.fleet_health_pct >= 99 ? 'text-emerald-600'
                : summary.fleet_health_pct >= 90 ? 'text-amber-600' : 'text-rose-600'
            }`}
            title={
              summary
                ? fleetHealth
                  ? 'Share of discovered agents reporting healthy right now. A snapshot, not uptime: nothing in this platform samples agent health over time, so it carries no measurement window.'
                  : 'Fleet health was not measured - either no agents were discovered, or every agent health check resolved to UNKNOWN. Shown as no data rather than 0%.'
                : undefined
            }
          >
            {summary ? (fleetHealth ?? '—') : `${mockFleetAvailability}%`}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {summary
              ? (fleetHealth ? 'healthy agents, right now' : 'health not measured for any agent')
              : '30-day rolling average'}
          </div>
        </div>
        {/* Downtime has no source at all: nothing samples agent health over time, so
            there are no down-minutes to sum. It used to render the illustrative
            298m in ALARM ROSE next to live tiles - an outage figure invented whole.
            Unmeasured is slate and an em dash, per the same rule as MTTD above. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Total Downtime</div>
          <div
            className={`text-3xl font-semibold mt-1 ${summary ? 'text-slate-400' : 'text-rose-600'}`}
            title={summary ? 'Not measured. Agent health is only ever read as a snapshot, so no down-minutes are accumulated for any agent.' : undefined}
          >
            {summary ? '—' : `${totalDowntime}m`}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {summary ? 'not measured - no downtime accumulation' : 'Across all agents'}
          </div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">SLA Compliance</div>
          <div className={`text-3xl font-semibold mt-1 ${slaAchievementRate ? 'text-blue-600' : 'text-slate-400'}`}>
            {slaAchievementRate ?? '—'}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {summary
              ? (slaAchievementRate ? 'fleet SLA compliance' : 'no SLAs defined - nothing to measure')
              : `${AGENT_AVAILABILITY.filter(a => a.slaAchieved).length}/${AGENT_AVAILABILITY.length} agents`}
          </div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="flex items-center justify-between">
            <div className="text-[11px] font-medium text-slate-500 uppercase">Total Incidents</div>
            {summary && <LiveDataBadge live={summary !== null} source="operations store" />}
          </div>
          {/* Stays slate at zero. A measured 0 is a correct answer, but emerald would
              read as "no incidents, great" when it also covers "no incident has ever
              been recorded here". */}
          <div className="text-3xl font-semibold text-slate-900 mt-1">{summary ? summary.incident_count_30d : AGENT_AVAILABILITY.reduce((s, a) => s + a.incidentCount, 0)}</div>
          <div className="text-xs text-slate-500 mt-1">
            {summary
              ? (summary.incident_count_30d === 0
                  ? `none recorded in the last ${summary.measurement_period_days} days`
                  : `Last ${summary.measurement_period_days} days`)
              : 'Impacting availability'}
          </div>
        </div>
      </div>

      {/* Below the headline tiles, EVERY block is per-agent or per-interval, and the
          platform measures neither: agent health is a snapshot and no history is kept.
          Badging the illustrative versions "Demo" was not enough, because their content
          contradicted the live tiles above them - six agents each carrying 1-4 incidents
          sat directly under a measured incident count that can be zero. On the live path
          they are replaced with panels that name the missing source. */}
      {summary ? (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <NoDataPanel
              icon="chart-line"
              title="No availability history"
              message="Nothing in this platform samples agent health over time, so there is no per-interval series to plot. A CloudWatch availability metric per agent, sampled on a schedule, would populate this chart."
              detail="Fleet Health above is a single snapshot taken when this page loaded."
            />
            <NoDataPanel
              icon="chart-pie"
              title="No downtime categorization"
              message="Downtime is never accumulated and never attributed, so it cannot be split into planned maintenance, unplanned outages and degradation. A maintenance-window feed plus per-agent down-minutes would populate this breakdown."
            />
          </div>
          <NoDataPanel
            icon="table-cells"
            title="No per-agent availability breakdown"
            message={`Per-agent uptime, down-minutes and SLA attainment have no source: health is read as a snapshot per agent with no history, and ${summary.sla_compliance_pct === null ? 'no SLA targets are defined to attain' : 'SLA targets are only evaluated fleet-wide'}. Per-agent CloudWatch availability metrics and per-agent SLA targets would populate this table.`}
            detail={`The operations store recorded ${summary.incident_count_30d} incident(s) in the last ${summary.measurement_period_days} days, so there is also nothing to attribute to an agent.`}
          />
        </>
      ) : (
        <>
      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Availability Trend */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Availability Trend (30 days)</h3>
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={AVAILABILITY_TREND}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="date" tick={{ fontSize: 10 }} stroke="#94a3b8" tickFormatter={d => d.slice(5)} />
                <YAxis domain={[99.5, 100]} tick={{ fontSize: 10 }} stroke="#94a3b8" />
                <Tooltip {...tooltipStyle} formatter={((v: number) => `${v.toFixed(2)}%`) as Formatter<ValueType, NameType>} />
                <Line type="monotone" dataKey="value" name="Availability" stroke="#10b981" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Downtime Breakdown */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Downtime Analysis</h3>
          </div>
          <div className="flex items-center gap-6">
            <div className="w-40 h-40">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={DOWNTIME_BREAKDOWN}
                    dataKey="minutes"
                    nameKey="category"
                    cx="50%"
                    cy="50%"
                    innerRadius={35}
                    outerRadius={60}
                  >
                    {DOWNTIME_BREAKDOWN.map((entry, i) => (
                      <Cell key={i} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip {...tooltipStyle} formatter={((v: number) => `${v} minutes`) as Formatter<ValueType, NameType>} />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <div className="flex-1 space-y-3">
              {DOWNTIME_BREAKDOWN.map(d => (
                <div key={d.category}>
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded" style={{ backgroundColor: d.color }} />
                      <span className="text-slate-600">{d.category}</span>
                    </span>
                    <span className="text-slate-500">{d.minutes}m ({d.pct}%)</span>
                  </div>
                  <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${d.pct}%`, backgroundColor: d.color }} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Per-Agent Availability Table */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">Per-Agent Availability</h3>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th className="text-left py-2.5 px-4 font-medium">Agent</th>
              <th className="text-center py-2.5 px-3 font-medium">Availability</th>
              <th className="text-center py-2.5 px-3 font-medium">Downtime</th>
              <th className="text-center py-2.5 px-3 font-medium">Incidents</th>
              <th className="text-center py-2.5 px-3 font-medium">SLA Target</th>
              <th className="text-center py-2.5 px-3 font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {AGENT_AVAILABILITY.map(agent => (
              <tr key={agent.agentName} className="border-t border-slate-100 hover:bg-slate-50/60">
                <td className="py-2.5 px-4 font-medium text-slate-900">{agent.agentName}</td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`font-semibold ${agent.availabilityPct >= 99.9 ? 'text-emerald-600' : agent.availabilityPct >= 99.5 ? 'text-amber-600' : 'text-rose-600'}`}>
                    {agent.availabilityPct}%
                  </span>
                </td>
                <td className="py-2.5 px-3 text-center text-slate-600">{agent.downtimeMinutes}m</td>
                <td className="py-2.5 px-3 text-center text-slate-600">{agent.incidentCount}</td>
                <td className="py-2.5 px-3 text-center text-slate-500">{agent.slaTarget}%</td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                    agent.slaAchieved ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'
                  }`}>
                    {agent.slaAchieved ? 'SLA Met' : 'SLA Breach'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
        </>
      )}
    </div>
  );
}

function IncidentsTab({ summary }: { summary: OperationsMetricsSummary | null }) {
  const totalIncidents = INCIDENT_SEVERITY.reduce((s, i) => s + i.count, 0);
  const avgResolution = Math.round(INCIDENT_SEVERITY.reduce((s, i) => s + i.avgResolutionMinutes * i.count, 0) / totalIncidents);
  const postmortemRate = 85; // Mock
  const repeatRate = 8; // Mock %

  // Live path. `incident_count_30d` is a real count off the operations store and can
  // legitimately be 0 - the store currently holds no incident rows at all. A measured
  // zero makes every illustrative block on this tab actively wrong rather than merely
  // decorative: a 38-incident severity split, a 62-minute average resolution and an
  // 85% postmortem rate would all contradict the count sitting next to them. So the
  // live branch claims only what the summary measures and names the rest.
  if (summary) {
    const measuredMttr = typeof summary.mttr_minutes === 'number' ? summary.mttr_minutes : null;
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <MeasuredCountTile
            label="Total Incidents"
            live={summary !== null}
            value={summary.incident_count_30d}
            caption={
              summary.incident_count_30d === 0
                ? `none recorded in the last ${summary.measurement_period_days} days`
                : `last ${summary.measurement_period_days} days`
            }
          />
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="flex items-center justify-between">
              <div className="text-[11px] font-medium text-slate-500 uppercase">Avg Resolution</div>
              {measuredMttr !== null && <LiveDataBadge live={measuredMttr !== null} source="operations store" />}
            </div>
            <div className={`text-3xl font-semibold mt-1 ${measuredMttr === null ? 'text-slate-400' : 'text-blue-600'}`}>
              {measuredMttr === null ? '—' : `${Math.round(measuredMttr)}m`}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {measuredMttr === null ? MTTR_UNMEASURED_NOTE : 'mean time to resolve, resolved incidents only'}
            </div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-[11px] font-medium text-slate-500 uppercase">Repeat Rate</div>
            <div className="text-3xl font-semibold text-slate-400 mt-1">—</div>
            <div className="text-xs text-slate-500 mt-1">not measured - incidents carry no root-cause key</div>
          </div>
        </div>

        {summary.incident_count_30d === 0 ? (
          <NoDataPanel
            icon="inbox-stack"
            title={`No incident has been recorded in the last ${summary.measurement_period_days} days`}
            message="The operations store was read successfully and holds no incident rows for this window, so there is no severity split, no resolution-time distribution and no weekly trend to draw. Declaring an incident (Operations -> Incidents) or bridging CloudWatch alarms into incident records would populate this tab."
            detail="This is a measured zero, not a failed read."
          />
        ) : (
          <NoDataPanel
            icon="chart-bar"
            title="No severity or resolution breakdown in this summary"
            message="The metrics summary reports a total and a mean resolution time only. Severity counts, per-severity resolution times, repeat rate and postmortem completion are not part of it - the per-incident list endpoint carries severity, and nothing records postmortems or root-cause links at all."
            detail={`${summary.incident_count_30d} incident(s) were counted in the last ${summary.measurement_period_days} days. Operations -> Incidents lists them individually.`}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Total Incidents</div>
          <div className="text-3xl font-semibold text-slate-900 mt-1">{totalIncidents}</div>
          <div className="text-xs text-slate-500 mt-1">Last 30 days</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Critical/High</div>
          <div className="text-3xl font-semibold text-rose-600 mt-1">{INCIDENT_SEVERITY[0].count + INCIDENT_SEVERITY[1].count}</div>
          <div className="text-xs text-slate-500 mt-1">Requiring immediate action</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Avg Resolution</div>
          <div className="text-3xl font-semibold text-blue-600 mt-1">{avgResolution}m</div>
          <div className="text-xs text-slate-500 mt-1">Across all severities</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Repeat Rate</div>
          <div className="text-3xl font-semibold text-amber-600 mt-1">{repeatRate}%</div>
          <div className="text-xs text-slate-500 mt-1">Same root cause</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-emerald-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Postmortem Rate</div>
          <div className="text-3xl font-semibold text-emerald-600 mt-1">{postmortemRate}%</div>
          <div className="text-xs text-slate-500 mt-1">Completed reviews</div>
        </div>
      </div>

      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Severity Distribution */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <h3 className="text-sm font-semibold text-slate-900 mb-4">Incidents by Severity</h3>
          <div className="grid grid-cols-4 gap-3 mb-4">
            {INCIDENT_SEVERITY.map(s => (
              <div key={s.severity} className="text-center">
                <div className="text-2xl font-semibold" style={{ color: s.color }}>{s.count}</div>
                <div className="text-[10px] text-slate-500 uppercase capitalize">{s.severity}</div>
                <div className="text-[10px] text-slate-400 mt-0.5">Avg: {s.avgResolutionMinutes}m</div>
              </div>
            ))}
          </div>
          <div className="flex gap-1 h-3 rounded-full overflow-hidden">
            {INCIDENT_SEVERITY.map(s => (
              <div
                key={s.severity}
                className="h-full"
                style={{ backgroundColor: s.color, flex: s.count }}
              />
            ))}
          </div>
        </div>

        {/* Weekly Trend */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <h3 className="text-sm font-semibold text-slate-900 mb-4">Weekly Incident Trend</h3>
          <div className="h-48">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={INCIDENT_TREND}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="week" tick={{ fontSize: 11 }} stroke="#94a3b8" />
                <YAxis yAxisId="left" tick={{ fontSize: 10 }} stroke="#94a3b8" />
                <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10 }} stroke="#94a3b8" />
                <Tooltip {...tooltipStyle} />
                <Legend wrapperStyle={{ fontSize: '11px' }} />
                <Bar yAxisId="left" dataKey="incidents" name="Incidents" fill="#f97316" radius={[4, 4, 0, 0]} />
                <Line yAxisId="right" type="monotone" dataKey="mttr" name="MTTR (min)" stroke="#3b82f6" strokeWidth={2} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Resolution Time Distribution */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <h3 className="text-sm font-semibold text-slate-900 mb-4">Resolution Time by Severity</h3>
        <div className="h-48">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={INCIDENT_SEVERITY} layout="vertical">
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 10 }} stroke="#94a3b8" unit=" min" />
              <YAxis type="category" dataKey="severity" tick={{ fontSize: 11 }} stroke="#94a3b8" width={80} />
              <Tooltip {...tooltipStyle} formatter={((v: number) => `${v} minutes`) as Formatter<ValueType, NameType>} />
              <Bar dataKey="avgResolutionMinutes" name="Avg Resolution Time" radius={[0, 4, 4, 0]}>
                {INCIDENT_SEVERITY.map((entry, i) => (
                  <Cell key={i} fill={entry.color} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}

function AlertsTab({ summary }: { summary: OperationsMetricsSummary | null }) {
  const totalAlerts = ALERT_METRICS.reduce((s, a) => s + a.alertCount, 0);
  const totalIncidents = ALERT_METRICS.reduce((s, a) => s + a.incidentCount, 0);
  const overallNoiseRatio = ((1 - totalIncidents / totalAlerts) * 100).toFixed(1);
  const avgAck = (ALERT_METRICS.reduce((s, a) => s + a.avgAckMinutes * a.alertCount, 0) / totalAlerts).toFixed(1);

  // Live path. One caveat that the field name actively hides: `alert_count_24h` is NOT
  // a 24-hour count. The backend fills it from get_active_alerts(), which is
  // describe_alarms(StateValue="ALARM") - the number of CloudWatch alarms in ALARM
  // state at this instant (govern_operations_service.py:2647, :1185). Labelling it
  // "Total Alerts - last 30 days" would assert a volume over a window from a snapshot,
  // so the tile says what the number is instead.
  //
  // Everything else on this tab (per-rule volume, false-positive rate, ack latency,
  // alert-to-incident ratio) needs alarm HISTORY and an acknowledgement clock. AVA
  // stores acks but never times them, and no alarm state-transition history is read,
  // so none of it can be computed.
  if (summary) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="flex items-center justify-between">
              <div className="text-[11px] font-medium text-slate-500 uppercase">Alarms In ALARM State</div>
              <LiveDataBadge live={summary !== null} source="CloudWatch describe_alarms" />
            </div>
            <div
              className="text-3xl font-semibold text-slate-900 mt-1"
              title="A point-in-time count of CloudWatch alarms currently in ALARM state. The backend field is named alert_count_24h, but nothing reads alarm history, so it is a snapshot and not a 24-hour volume."
            >
              {summary.alert_count_24h}
            </div>
            <div className="text-xs text-slate-500 mt-1">right now - a snapshot, not a 24h volume</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-[11px] font-medium text-slate-500 uppercase">Avg Time To Ack</div>
            <div className="text-3xl font-semibold text-slate-400 mt-1">—</div>
            <div className="text-xs text-slate-500 mt-1">not measured - acks are stored without a clock</div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-[11px] font-medium text-slate-500 uppercase">Alert-To-Incident Ratio</div>
            <div className="text-3xl font-semibold text-slate-400 mt-1">—</div>
            <div className="text-xs text-slate-500 mt-1">not measured - alarms are not linked to incidents</div>
          </div>
        </div>

        {summary.alert_count_24h === 0 ? (
          <NoDataPanel
            icon="bell"
            title="No CloudWatch alarm is in ALARM state"
            message="The alarm list was read successfully and every alarm is OK or INSUFFICIENT_DATA right now. Alarm volume over time, per-rule noise and false-positive rates need alarm state-transition history, which nothing in this platform reads."
            detail="This is a measured zero, not a failed read."
          />
        ) : (
          <NoDataPanel
            icon="chart-bar"
            title="No alert history, noise or acknowledgement analytics"
            message="Per-rule volume, false-positive rate and time-to-acknowledge all need alarm state-transition history plus a timestamped acknowledgement, and neither is recorded. Reading CloudWatch alarm history and stamping acks with a time would populate this tab."
            detail={`${summary.alert_count_24h} alarm(s) are in ALARM state right now. Operations -> Alerts lists them individually.`}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Total Alerts</div>
          <div className="text-3xl font-semibold text-slate-900 mt-1">{totalAlerts}</div>
          <div className="text-xs text-slate-500 mt-1">Last 30 days</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Alert-to-Incident Ratio</div>
          <div className="text-3xl font-semibold text-rose-600 mt-1">{(totalAlerts / totalIncidents).toFixed(1)}:1</div>
          <div className="text-xs text-slate-500 mt-1">{overallNoiseRatio}% noise</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Avg Time to Ack</div>
          <div className="text-3xl font-semibold text-blue-600 mt-1">{avgAck}m</div>
          <div className="text-xs text-slate-500 mt-1">Target: &lt;5 minutes</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-emerald-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">True Positive Rate</div>
          <div className="text-3xl font-semibold text-emerald-600 mt-1">{(100 - parseFloat(overallNoiseRatio)).toFixed(1)}%</div>
          <div className="text-xs text-slate-500 mt-1">{totalIncidents} actionable alerts</div>
        </div>
      </div>

      {/* Alert Trend */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <h3 className="text-sm font-semibold text-slate-900 mb-4">Alert Volume Trend</h3>
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={ALERT_TREND}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} stroke="#94a3b8" />
              <YAxis yAxisId="left" tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <Tooltip {...tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: '11px' }} />
              <Bar yAxisId="left" dataKey="totalAlerts" name="Total Alerts" fill="#94a3b8" radius={[4, 4, 0, 0]} />
              <Bar yAxisId="left" dataKey="incidents" name="Incidents" fill="#f97316" radius={[4, 4, 0, 0]} />
              <Line yAxisId="right" type="monotone" dataKey="avgAckMinutes" name="Avg Ack (min)" stroke="#3b82f6" strokeWidth={2} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Noisiest Rules Table */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100">
          <h3 className="text-sm font-semibold text-slate-900">Alert Rules Analysis</h3>
          <p className="text-xs text-slate-500 mt-0.5">Sorted by false positive rate - highest noise first</p>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th className="text-left py-2.5 px-4 font-medium">Rule</th>
              <th className="text-center py-2.5 px-3 font-medium">Alerts</th>
              <th className="text-center py-2.5 px-3 font-medium">Incidents</th>
              <th className="text-center py-2.5 px-3 font-medium">False Positive %</th>
              <th className="text-center py-2.5 px-3 font-medium">Avg Ack Time</th>
              <th className="text-center py-2.5 px-3 font-medium">Noise Level</th>
            </tr>
          </thead>
          <tbody>
            {[...ALERT_METRICS].sort((a, b) => b.falsePositiveRate - a.falsePositiveRate).map(alert => (
              <tr key={alert.ruleName} className="border-t border-slate-100 hover:bg-slate-50/60">
                <td className="py-2.5 px-4 font-medium text-slate-900">{alert.ruleName}</td>
                <td className="py-2.5 px-3 text-center text-slate-600">{alert.alertCount}</td>
                <td className="py-2.5 px-3 text-center text-slate-600">{alert.incidentCount}</td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`font-semibold ${alert.falsePositiveRate > 80 ? 'text-rose-600' : alert.falsePositiveRate > 60 ? 'text-amber-600' : 'text-emerald-600'}`}>
                    {alert.falsePositiveRate.toFixed(1)}%
                  </span>
                </td>
                <td className="py-2.5 px-3 text-center text-slate-600">{alert.avgAckMinutes}m</td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                    alert.falsePositiveRate > 80 ? 'bg-rose-100 text-rose-700' :
                    alert.falsePositiveRate > 60 ? 'bg-amber-100 text-amber-700' :
                    'bg-emerald-100 text-emerald-700'
                  }`}>
                    {alert.falsePositiveRate > 80 ? 'Very Noisy' : alert.falsePositiveRate > 60 ? 'Noisy' : 'Healthy'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ChangesTab({ summary }: { summary: OperationsMetricsSummary | null }) {
  const totals = CHANGE_METRICS.reduce((acc, c) => ({
    total: acc.total + c.total,
    successful: acc.successful + c.successful,
    failed: acc.failed + c.failed,
    rolledBack: acc.rolledBack + c.rolledBack,
  }), { total: 0, successful: 0, failed: 0, rolledBack: 0 });

  const successRate = ((totals.successful / totals.total) * 100).toFixed(1);
  const rollbackRate = ((totals.rolledBack / totals.total) * 100).toFixed(1);
  const avgLeadTime = 4.2; // Mock hours

  // Live path. `change_count_30d` is measured and `cfr_pct` is the only derived rate the
  // backend will compute - it is null precisely when the count is 0, because the rate
  // then has no denominator. Success rate is deliberately NOT shown as "100% minus CFR":
  // CFR counts rolled-back changes only, so pending and rejected changes would silently
  // be scored as successes. Lead time has no source at all - changes carry no commit
  // timestamp to measure from.
  if (summary) {
    const measuredCfr = typeof summary.cfr_pct === 'number' ? summary.cfr_pct : null;
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <MeasuredCountTile
            label="Total Changes"
            live={summary !== null}
            value={summary.change_count_30d}
            caption={
              summary.change_count_30d === 0
                ? `none recorded in the last ${summary.measurement_period_days} days`
                : `last ${summary.measurement_period_days} days`
            }
          />
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="flex items-center justify-between">
              <div className="text-[11px] font-medium text-slate-500 uppercase">Change Failure Rate</div>
              {measuredCfr !== null && <LiveDataBadge live={measuredCfr !== null} source="operations store" />}
            </div>
            <div className={`text-3xl font-semibold mt-1 ${
              measuredCfr === null ? 'text-slate-400'
                : measuredCfr <= 5 ? 'text-emerald-600'
                : measuredCfr <= 15 ? 'text-amber-600' : 'text-rose-600'
            }`}>
              {measuredCfr === null ? '—' : `${Math.round(measuredCfr * 10) / 10}%`}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {measuredCfr === null ? CFR_UNMEASURED_NOTE : 'share of changes rolled back'}
            </div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-[11px] font-medium text-slate-500 uppercase">Lead Time</div>
            <div className="text-3xl font-semibold text-slate-400 mt-1">—</div>
            <div className="text-xs text-slate-500 mt-1">not measured - changes carry no commit timestamp</div>
          </div>
        </div>

        {summary.change_count_30d === 0 ? (
          <NoDataPanel
            icon="inbox-stack"
            title={`No change has been recorded in the last ${summary.measurement_period_days} days`}
            message="The operations store was read successfully and holds no change rows for this window. With no changes there is no daily volume, no success rate, no rollback count and no change-to-incident correlation to draw. Raising a change request (Operations -> Changes) or feeding a deployment pipeline into the change feed would populate this tab."
            detail="This is a measured zero, not a failed read."
          />
        ) : (
          <NoDataPanel
            icon="chart-bar"
            title="No daily volume or change-type breakdown in this summary"
            message="The metrics summary reports a total and a failure rate only. Daily volume, per-type distribution and change-to-incident correlation are not part of it, and nothing links a change to the incident that followed it."
            detail={`${summary.change_count_30d} change(s) were counted in the last ${summary.measurement_period_days} days. Operations -> Changes lists them individually.`}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Total Changes</div>
          <div className="text-3xl font-semibold text-slate-900 mt-1">{totals.total}</div>
          <div className="text-xs text-slate-500 mt-1">Last 14 days</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-emerald-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Success Rate</div>
          <div className="text-3xl font-semibold text-emerald-600 mt-1">{successRate}%</div>
          <div className="text-xs text-slate-500 mt-1">{totals.successful} successful</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Failed Changes</div>
          <div className="text-3xl font-semibold text-rose-600 mt-1">{totals.failed}</div>
          <div className="text-xs text-slate-500 mt-1">{(totals.failed / totals.total * 100).toFixed(1)}% failure rate</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Rollbacks</div>
          <div className="text-3xl font-semibold text-amber-600 mt-1">{totals.rolledBack}</div>
          <div className="text-xs text-slate-500 mt-1">{rollbackRate}% rollback rate</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Lead Time</div>
          <div className="text-3xl font-semibold text-blue-600 mt-1">{avgLeadTime}h</div>
          <div className="text-xs text-slate-500 mt-1">Avg commit to deploy</div>
        </div>
      </div>

      {/* Change Volume Chart */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <h3 className="text-sm font-semibold text-slate-900 mb-4">Daily Change Volume</h3>
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={CHANGE_METRICS}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="date" tick={{ fontSize: 10 }} stroke="#94a3b8" tickFormatter={d => d.slice(5)} />
              <YAxis tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <Tooltip {...tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: '11px' }} />
              <Bar dataKey="successful" name="Successful" stackId="a" fill="#10b981" />
              <Bar dataKey="failed" name="Failed" stackId="a" fill="#ef4444" />
              <Bar dataKey="rolledBack" name="Rolled Back" stackId="a" fill="#f59e0b" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Change-Related Incidents */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <h3 className="text-sm font-semibold text-slate-900 mb-4">Change-Related Incidents</h3>
          <div className="space-y-3">
            {[
              { change: 'Model version upgrade v2.3.1', incident: 'Latency spike on Fraud Agent', time: '2h ago', severity: 'high' },
              { change: 'Guardrail policy update', incident: 'False positive rate increase', time: '1d ago', severity: 'medium' },
              { change: 'Infrastructure scaling', incident: 'Cold start timeouts', time: '3d ago', severity: 'low' },
            ].map((item, i) => (
              <div key={i} className="flex items-start gap-3 p-3 bg-slate-50 rounded-lg">
                <Icon name="exclamation-triangle" className={`w-4 h-4 mt-0.5 ${item.severity === 'high' ? 'text-rose-500' : item.severity === 'medium' ? 'text-amber-500' : 'text-slate-400'}`} />
                <div className="flex-1">
                  <div className="text-xs font-medium text-slate-900">{item.incident}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Caused by: {item.change}</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">{item.time}</div>
                </div>
                <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full capitalize ${
                  item.severity === 'high' ? 'bg-rose-100 text-rose-700' :
                  item.severity === 'medium' ? 'bg-amber-100 text-amber-700' :
                  'bg-slate-100 text-slate-700'
                }`}>
                  {item.severity}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <h3 className="text-sm font-semibold text-slate-900 mb-4">Change Type Distribution</h3>
          <div className="h-48">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={[
                    { name: 'Model Updates', value: 35, color: '#3b82f6' },
                    { name: 'Config Changes', value: 28, color: '#8b5cf6' },
                    { name: 'Infrastructure', value: 22, color: '#10b981' },
                    { name: 'Guardrail Updates', value: 15, color: '#f59e0b' },
                  ]}
                  dataKey="value"
                  nameKey="name"
                  cx="50%"
                  cy="50%"
                  innerRadius={40}
                  outerRadius={70}
                >
                  {[
                    { name: 'Model Updates', value: 35, color: '#3b82f6' },
                    { name: 'Config Changes', value: 28, color: '#8b5cf6' },
                    { name: 'Infrastructure', value: 22, color: '#10b981' },
                    { name: 'Guardrail Updates', value: 15, color: '#f59e0b' },
                  ].map((entry, i) => (
                    <Cell key={i} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip {...tooltipStyle} />
                <Legend wrapperStyle={{ fontSize: '11px' }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * On-call tab.
 *
 * The live source here is `/operations/oncall/current`, which is NOT a metrics source:
 * it reports who is on call now plus `shifts_defined`, the number of shift rows in the
 * store. Nothing counts pages, times a response, or flags an after-hours page, so every
 * KPI this tab used to show is unmeasurable, not merely unwired.
 *
 * `shifts_defined` is the field that decides the colour, and it is the whole reason this
 * tab reads a second endpoint rather than guessing from `primary == null`:
 *   0     -> no rotation was ever configured. NEUTRAL. Not a coverage gap.
 *   > 0   -> rotations exist and none covers this hour. A REAL gap: amber is correct.
 *   null  -> the source cannot count shifts. Unknown, so neutral. Never treated as 0.
 */
function OnCallTab({ onCall, live }: { onCall: OnCallResponse | null; live: boolean }) {
  if (live && onCall) {
    const shiftsDefined = typeof onCall.shifts_defined === 'number' ? onCall.shifts_defined : null;
    const covered = Boolean(onCall.primary);
    // Amber ONLY for the real gap: rotations are defined and none covers right now.
    const realGap = !covered && shiftsDefined !== null && shiftsDefined > 0;

    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="flex items-center justify-between">
              <div className="text-[11px] font-medium text-slate-500 uppercase">On Call Now</div>
              <LiveDataBadge live={live} source={onCall.source} detail={onCall.note ?? undefined} />
            </div>
            <div className={`text-2xl font-semibold mt-1 ${covered ? 'text-slate-900' : realGap ? 'text-amber-600' : 'text-slate-400'}`}>
              {onCall.primary ? onCall.primary.name : realGap ? 'Nobody' : '—'}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {covered
                ? (onCall.schedule_name ? `primary - ${onCall.schedule_name}` : 'primary')
                : realGap
                  ? 'no shift covers this hour'
                  : 'no rotation configured'}
            </div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-[11px] font-medium text-slate-500 uppercase">Shifts Defined</div>
            <div className="text-3xl font-semibold text-slate-900 mt-1">{shiftsDefined ?? '—'}</div>
            <div className="text-xs text-slate-500 mt-1">
              {shiftsDefined === null
                ? 'the source cannot report a shift count'
                : shiftsDefined === 0
                  ? 'no rotation has ever been configured'
                  : 'shift rows in the rotation store'}
            </div>
          </div>
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="text-[11px] font-medium text-slate-500 uppercase">Pages Per Shift</div>
            <div className="text-3xl font-semibold text-slate-400 mt-1">—</div>
            <div className="text-xs text-slate-500 mt-1">not measured - nothing counts pages</div>
          </div>
        </div>

        {shiftsDefined === 0 ? (
          <NoDataPanel
            icon="users"
            title="No on-call rotation is configured"
            message="The rotation store was read successfully and holds no shifts, so there is no roster to report against and no shift to attribute a page to. Defining a rotation (Operations -> On-Call) or connecting a PagerDuty / Opsgenie schedule would populate this tab."
            detail="This is a measured zero, not a failed read. It is not a coverage gap either - nobody is expected to be on call."
          />
        ) : realGap ? (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
            <div className="flex items-start gap-3">
              <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500 mt-0.5" />
              <div>
                <div className="text-sm font-semibold text-amber-800">Coverage gap right now</div>
                <div className="text-xs text-amber-700 mt-1">
                  {shiftsDefined} shift(s) are defined and none of them covers the current hour, so a page raised now would reach nobody.
                </div>
              </div>
            </div>
          </div>
        ) : !covered ? (
          /* shiftsDefined is null and nobody is on call. This is the one case that must
             NOT be coloured: without a shift count there is no way to tell an
             unconfigured rotation from a real coverage gap, so it is stated as unknown. */
          <NoDataPanel
            icon="information-circle"
            title="Coverage cannot be determined"
            message="Nobody is on call right now, but the source did not report how many shifts are defined - so this is either a rotation that was never configured or a real gap in an existing one, and there is no way to tell which from here."
            detail="Not coloured as an alarm for that reason."
          />
        ) : null}

        <NoDataPanel
          icon="chart-bar"
          title="No on-call load or response metrics"
          message="Pages per shift, time to respond, escalation rate and after-hours share all need a paging record per shift. Nothing in this platform pages anyone or records a response, so none of these can be computed from the rotation alone. A PagerDuty / Opsgenie incident-and-notification feed would populate them."
        />
      </div>
    );
  }

  return <OnCallIllustrative />;
}

function OnCallIllustrative() {
  const totals = ONCALL_SHIFTS.reduce((acc, s) => ({
    pages: acc.pages + s.pagesReceived,
    escalations: acc.escalations + s.escalations,
    afterHours: acc.afterHours + s.afterHoursPages,
    responseSum: acc.responseSum + s.avgResponseMinutes * s.pagesReceived,
  }), { pages: 0, escalations: 0, afterHours: 0, responseSum: 0 });

  const avgPagesPerShift = (totals.pages / ONCALL_SHIFTS.length).toFixed(1);
  const avgResponseTime = (totals.responseSum / totals.pages).toFixed(1);
  const afterHoursRate = ((totals.afterHours / totals.pages) * 100).toFixed(0);
  const escalationRate = ((totals.escalations / totals.pages) * 100).toFixed(0);

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Avg Pages/Shift</div>
          <div className="text-3xl font-semibold text-slate-900 mt-1">{avgPagesPerShift}</div>
          <div className="text-xs text-slate-500 mt-1">Target: &lt;10</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-emerald-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Avg Response Time</div>
          <div className="text-3xl font-semibold text-emerald-600 mt-1">{avgResponseTime}m</div>
          <div className="text-xs text-slate-500 mt-1">Target: &lt;5 minutes</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">After-Hours Rate</div>
          <div className="text-3xl font-semibold text-amber-600 mt-1">{afterHoursRate}%</div>
          <div className="text-xs text-slate-500 mt-1">{totals.afterHours} of {totals.pages} pages</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Escalation Rate</div>
          <div className="text-3xl font-semibold text-blue-600 mt-1">{escalationRate}%</div>
          <div className="text-xs text-slate-500 mt-1">{totals.escalations} escalations</div>
        </div>
      </div>

      {/* On-Call Trend */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <h3 className="text-sm font-semibold text-slate-900 mb-4">On-Call Metrics Trend</h3>
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={ONCALL_TREND}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} stroke="#94a3b8" />
              <YAxis yAxisId="left" tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10 }} stroke="#94a3b8" domain={[0, 50]} />
              <Tooltip {...tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: '11px' }} />
              <Bar yAxisId="left" dataKey="pagesPerShift" name="Pages/Shift" fill="#3b82f6" radius={[4, 4, 0, 0]} />
              <Line yAxisId="right" type="monotone" dataKey="afterHoursRate" name="After-Hours %" stroke="#f59e0b" strokeWidth={2} />
              <Line yAxisId="right" type="monotone" dataKey="escalationRate" name="Escalation %" stroke="#ef4444" strokeWidth={2} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Recent Shifts Table */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100">
          <h3 className="text-sm font-semibold text-slate-900">Recent On-Call Shifts</h3>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th className="text-left py-2.5 px-4 font-medium">Engineer</th>
              <th className="text-center py-2.5 px-3 font-medium">Date</th>
              <th className="text-center py-2.5 px-3 font-medium">Pages</th>
              <th className="text-center py-2.5 px-3 font-medium">Avg Response</th>
              <th className="text-center py-2.5 px-3 font-medium">Escalations</th>
              <th className="text-center py-2.5 px-3 font-medium">After-Hours</th>
              <th className="text-center py-2.5 px-3 font-medium">Load</th>
            </tr>
          </thead>
          <tbody>
            {ONCALL_SHIFTS.map(shift => (
              <tr key={`${shift.person}-${shift.shiftDate}`} className="border-t border-slate-100 hover:bg-slate-50/60">
                <td className="py-2.5 px-4 font-medium text-slate-900">{shift.person}</td>
                <td className="py-2.5 px-3 text-center text-slate-600">{shift.shiftDate}</td>
                <td className="py-2.5 px-3 text-center text-slate-600">{shift.pagesReceived}</td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`${shift.avgResponseMinutes < 3 ? 'text-emerald-600' : shift.avgResponseMinutes < 5 ? 'text-amber-600' : 'text-rose-600'}`}>
                    {shift.avgResponseMinutes}m
                  </span>
                </td>
                <td className="py-2.5 px-3 text-center text-slate-600">{shift.escalations}</td>
                <td className="py-2.5 px-3 text-center text-slate-600">{shift.afterHoursPages}</td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                    shift.pagesReceived > 10 ? 'bg-rose-100 text-rose-700' :
                    shift.pagesReceived > 6 ? 'bg-amber-100 text-amber-700' :
                    'bg-emerald-100 text-emerald-700'
                  }`}>
                    {shift.pagesReceived > 10 ? 'Heavy' : shift.pagesReceived > 6 ? 'Moderate' : 'Light'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Coverage Gaps Alert */}
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
        <div className="flex items-start gap-3">
          <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500 mt-0.5" />
          <div>
            <div className="text-sm font-semibold text-amber-800">Coverage Gap Detected</div>
            <div className="text-xs text-amber-700 mt-1">
              Weekend coverage (Aug 16-17) has only 1 engineer assigned. Consider adding backup coverage or adjusting rotation.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function SLATab({ summary }: { summary: OperationsMetricsSummary | null }) {
  const mockCompliance = (SLA_METRICS.filter(s => s.actual >= s.target).length / SLA_METRICS.length * 100).toFixed(0);
  // SLA compliance headline comes from the live summary; breaches / burn rate /
  // per-agent detail have no live source and stay illustrative (badged).
  // null when the backend has no SLAs to measure -> render "-" in neutral slate,
  // never 0% under an emerald "healthy" card.
  const overallCompliance = summary ? formatOptionalPct(summary.sla_compliance_pct) : `${mockCompliance}%`;
  const totalBreaches = SLA_METRICS.reduce((s, m) => s + m.breaches, 0);
  const avgBurnRate = (SLA_METRICS.reduce((s, m) => s + m.errorBudgetBurnRate, 0) / SLA_METRICS.length).toFixed(1);
  const budgetExhausted = SLA_METRICS.filter(s => s.errorBudgetRemaining === 0).length;

  // Live path. The summary carries exactly one SLA number - fleet compliance - and it is
  // null when no SLA target is defined, which is the current state. Breaches, error
  // budget and burn rate are all DERIVED FROM A TARGET, so with no target they are not
  // "unwired", they are undefined: there was nothing to breach. Rendering the
  // illustrative 7 breaches in alarm rose beside a "no SLAs defined" tile stated an
  // outright contradiction, which a Demo badge does not repair.
  if (summary) {
    const compliance = summary.sla_compliance_pct;
    const noTargets = compliance === null;
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div className={`bg-white/80 backdrop-blur-sm rounded-xl border shadow-sm p-4 ${
            noTargets ? 'border-slate-200/60' : compliance >= 99 ? 'border-emerald-200' : 'border-amber-200'
          }`}>
            <div className="flex items-center justify-between">
              <div className="text-[11px] font-medium text-slate-500 uppercase">SLA Compliance</div>
              {!noTargets && <LiveDataBadge live={!noTargets} source="operations store" />}
            </div>
            <div className={`text-3xl font-semibold mt-1 ${
              noTargets ? 'text-slate-400' : compliance >= 99 ? 'text-emerald-600' : 'text-amber-600'
            }`}>
              {overallCompliance ?? '—'}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              {noTargets ? 'no SLAs defined - nothing to measure' : 'fleet SLA compliance'}
            </div>
          </div>
          {/* All three are functions of an SLA target. With no target they have no
              value at all, so they are slate em dashes and not a rose 7 / amber 1.3x. */}
          {[
            { label: 'Total Breaches', why: noTargets ? 'no SLA target to breach' : 'not measured - breaches are not counted per target' },
            { label: 'Avg Burn Rate', why: noTargets ? 'no error budget without a target' : 'not measured - no error-budget accounting' },
            { label: 'Budget Exhausted', why: noTargets ? 'no error budget without a target' : 'not measured - no error-budget accounting' },
          ].map(tile => (
            <div key={tile.label} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
              <div className="text-[11px] font-medium text-slate-500 uppercase">{tile.label}</div>
              <div className="text-3xl font-semibold text-slate-400 mt-1">—</div>
              <div className="text-xs text-slate-500 mt-1">{tile.why}</div>
            </div>
          ))}
        </div>

        {noTargets ? (
          <NoDataPanel
            icon="scale"
            title="No SLA target is defined"
            message="The SLA store was read successfully and holds no targets, so there is no compliance percentage, no breach count, no error budget and no per-agent attainment to report. Defining an SLA target per agent (Operations -> SLA) would populate this tab."
            detail="This is a measured zero, not a failed read. It is also why SLA Compliance reads as no data rather than 0% or 100%."
          />
        ) : (
          <NoDataPanel
            icon="chart-line"
            title="No SLA history or per-agent attainment"
            message="The summary reports one fleet-wide compliance figure. Compliance over time, breach counts and error-budget burn per agent need a sampled attainment history per target, and nothing records one."
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      {/* Illustrative branch only - reached when the metrics summary is not live, in
          which case the page-level badge above already reads Demo for the whole tab. */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-emerald-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">SLA Compliance</div>
          <div className="text-3xl font-semibold mt-1 text-emerald-600">{overallCompliance ?? '—'}</div>
          <div className="text-xs text-slate-500 mt-1">
            {`${SLA_METRICS.filter(s => s.actual >= s.target).length}/${SLA_METRICS.length} agents`}
          </div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Total Breaches</div>
          <div className="text-3xl font-semibold text-rose-600 mt-1">{totalBreaches}</div>
          <div className="text-xs text-slate-500 mt-1">Last 30 days</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Avg Burn Rate</div>
          <div className="text-3xl font-semibold text-amber-600 mt-1">{avgBurnRate}x</div>
          <div className="text-xs text-slate-500 mt-1">Error budget consumption</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase">Budget Exhausted</div>
          <div className="text-3xl font-semibold text-slate-900 mt-1">{budgetExhausted}</div>
          <div className="text-xs text-slate-500 mt-1">Agents at risk</div>
        </div>
      </div>

      {/* SLA Trend */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-semibold text-slate-900">SLA Compliance Trend</h3>
        </div>
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={SLA_TREND}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} stroke="#94a3b8" />
              <YAxis yAxisId="left" domain={[70, 100]} tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <Tooltip {...tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: '11px' }} />
              <Area yAxisId="left" type="monotone" dataKey="complianceRate" name="Compliance %" fill="#10b98120" stroke="#10b981" strokeWidth={2} />
              <Bar yAxisId="right" dataKey="breaches" name="Breaches" fill="#ef4444" radius={[4, 4, 0, 0]} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Per-Agent SLA Table */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">Per-Agent SLA Performance</h3>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th className="text-left py-2.5 px-4 font-medium">Agent</th>
              <th className="text-center py-2.5 px-3 font-medium">Target</th>
              <th className="text-center py-2.5 px-3 font-medium">Actual</th>
              <th className="text-center py-2.5 px-3 font-medium">Breaches</th>
              <th className="text-center py-2.5 px-3 font-medium">Error Budget</th>
              <th className="text-center py-2.5 px-3 font-medium">Burn Rate</th>
              <th className="text-center py-2.5 px-3 font-medium">Status</th>
            </tr>
          </thead>
          <tbody>
            {SLA_METRICS.map(sla => (
              <tr key={sla.agentName} className="border-t border-slate-100 hover:bg-slate-50/60">
                <td className="py-2.5 px-4 font-medium text-slate-900">{sla.agentName}</td>
                <td className="py-2.5 px-3 text-center text-slate-500">{sla.target}%</td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`font-semibold ${sla.actual >= sla.target ? 'text-emerald-600' : 'text-rose-600'}`}>
                    {sla.actual}%
                  </span>
                </td>
                <td className="py-2.5 px-3 text-center">
                  <span className={sla.breaches > 0 ? 'text-rose-600 font-medium' : 'text-slate-400'}>
                    {sla.breaches}
                  </span>
                </td>
                <td className="py-2.5 px-3 text-center">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          sla.errorBudgetRemaining > 50 ? 'bg-emerald-500' :
                          sla.errorBudgetRemaining > 20 ? 'bg-amber-500' : 'bg-rose-500'
                        }`}
                        style={{ width: `${sla.errorBudgetRemaining}%` }}
                      />
                    </div>
                    <span className="text-[10px] text-slate-500 w-8">{sla.errorBudgetRemaining}%</span>
                  </div>
                </td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`${sla.errorBudgetBurnRate > 2 ? 'text-rose-600' : sla.errorBudgetBurnRate > 1 ? 'text-amber-600' : 'text-slate-600'}`}>
                    {sla.errorBudgetBurnRate}x
                  </span>
                </td>
                <td className="py-2.5 px-3 text-center">
                  <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${
                    sla.errorBudgetRemaining === 0 ? 'bg-rose-100 text-rose-700' :
                    sla.actual >= sla.target ? 'bg-emerald-100 text-emerald-700' :
                    'bg-amber-100 text-amber-700'
                  }`}>
                    {sla.errorBudgetRemaining === 0 ? 'At Risk' : sla.actual >= sla.target ? 'Healthy' : 'Warning'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TrendsTab({ timeRange, trends, isTrendsLive }: { timeRange: TimeRange; trends: MetricsTrend[] | null; isTrendsLive: boolean }) {
  // `trends.length > 0` was the wrong gate. /operations/metrics/trends ALWAYS returns two
  // series - incident_count and mttr - built by bucketing the incident list
  // (govern_operations_service.py:2714, :2736). With no incidents both series come back
  // with `points: []`, so the old check passed and rendered two Recharts panels containing
  // nothing but an axis-less grid: a blank chart that reads as a rendering bug rather than
  // as "the window is empty". Gate on POINTS, not on series, and say so in words.
  const plottable = isTrendsLive && trends ? trends.filter(s => s.points.length > 0) : [];
  const emptySeriesNames = isTrendsLive && trends
    ? trends.filter(s => s.points.length === 0).map(s => s.metric_name.replace(/_/g, ' '))
    : [];

  if (isTrendsLive && trends && plottable.length === 0) {
    return (
      <div className="space-y-6">
        {/* The measured-empty state. Every series answered and every one is empty. */}
        <NoDataPanel
          icon="chart-line"
          title={`No datapoint in the last ${timeRange === '7d' ? 7 : timeRange === '90d' || timeRange === '1y' ? 90 : 30} days`}
          message={
            trends.length === 0
              ? 'The trends API answered and returned no series at all. Every series it can build is bucketed from the incident feed, so recording an incident is what populates this tab; there is no separate trend store to connect.'
              : `The trends API answered and returned ${trends.length} series - ${trends.map(s => s.metric_name.replace(/_/g, ' ')).join(' and ')} - each with zero points. They are bucketed from the incident feed, so recording an incident is what populates them; there is no separate trend store to connect.`
          }
          detail="This is a measured-empty window, not a failed read. Nothing is plotted because a chart of zero points would be a blank grid."
        />
        {timeRange === '1y' && (
          <NoDataPanel
            icon="information-circle"
            title="1y is served as 90 days"
            message="The trends endpoint clamps its window to 7-90 days, so the 1y button reads the same 90-day window as 90d. No year of history exists to request."
          />
        )}
      </div>
    );
  }

  // Live metric-trend series when the trends API reports live data — one chart per
  // series that actually has points, driven entirely by the backend (no fabricated data).
  if (isTrendsLive && plottable.length > 0) {
    return (
      <div className="space-y-6">
        {emptySeriesNames.length > 0 && (
          <div className="text-xs text-slate-500">
            Not plotted: {emptySeriesNames.join(', ')} - the series returned zero points in this window.
          </div>
        )}
        {timeRange === '1y' && (
          <div className="text-xs text-slate-500">
            Showing 90 days: the trends endpoint clamps its window to 7-90 days, so 1y has no wider history to read.
          </div>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {plottable.map(series => {
            const data = series.points.map(p => ({
              t: p.label || new Date(p.timestamp).toISOString().slice(5, 10),
              value: p.value,
            }));
            return (
              <div key={series.metric_name} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-sm font-semibold text-slate-900 capitalize">{series.metric_name.replace(/_/g, ' ')}</h3>
                  <span className="text-[10px] text-slate-400">{series.unit}</span>
                </div>
                <div className="h-56">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={data}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="t" tick={{ fontSize: 10 }} stroke="#94a3b8" />
                      <YAxis tick={{ fontSize: 10 }} stroke="#94a3b8" />
                      <Tooltip {...tooltipStyle} />
                      <Area type="monotone" dataKey="value" name={series.metric_name} stroke="#3b82f6" fill="#3b82f620" strokeWidth={2} />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // Fallback: illustrative period comparison + combined trend, badged as demo.
  const periods = timeRange === '7d' ? 'week' : timeRange === '30d' ? 'month' : timeRange === '90d' ? 'quarter' : 'year';

  const comparisonData = {
    mttr: { current: 38, previous: 45, change: -15.6 },
    mttd: { current: 6, previous: 8, change: -25.0 },
    cfr: { current: 8.2, previous: 9.8, change: -16.3 },
    availability: { current: 99.88, previous: 99.82, change: 0.06 },
    incidents: { current: 38, previous: 48, change: -20.8 },
    alertNoise: { current: 75.2, previous: 82.4, change: -8.7 },
  };

  return (
    <div className="space-y-6">
      <div><MockDataBadge integration="Historical metric trend series" /></div>
      {/* Period Comparison Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-6 gap-4">
        {Object.entries(comparisonData).map(([key, data]) => {
          const labels: Record<string, string> = {
            mttr: 'MTTR',
            mttd: 'MTTD',
            cfr: 'Change Failure Rate',
            availability: 'Availability',
            incidents: 'Incidents',
            alertNoise: 'Alert Noise',
          };
          const units: Record<string, string> = {
            mttr: 'm',
            mttd: 'm',
            cfr: '%',
            availability: '%',
            incidents: '',
            alertNoise: '%',
          };
          const improving = key === 'availability' ? data.change > 0 : data.change < 0;

          return (
            <div key={key} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-3">
              <div className="text-[10px] font-medium text-slate-500 uppercase">{labels[key]}</div>
              <div className="flex items-baseline gap-1 mt-1">
                <span className="text-xl font-semibold text-slate-900">{data.current}{units[key]}</span>
              </div>
              <div className="flex items-center gap-1 mt-1">
                <span className={`text-[10px] ${improving ? 'text-emerald-600' : 'text-rose-600'}`}>
                  {data.change > 0 ? '+' : ''}{data.change.toFixed(1)}%
                </span>
                <span className="text-[10px] text-slate-400">vs last {periods}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Combined Trend Chart */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <h3 className="text-sm font-semibold text-slate-900 mb-4">Key Metrics Trend ({timeRange})</h3>
        <div className="h-72">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={INCIDENT_TREND}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="week" tick={{ fontSize: 11 }} stroke="#94a3b8" />
              <YAxis yAxisId="left" tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10 }} stroke="#94a3b8" />
              <Tooltip {...tooltipStyle} />
              <Legend wrapperStyle={{ fontSize: '11px' }} />
              <Bar yAxisId="left" dataKey="incidents" name="Incidents" fill="#f97316" radius={[4, 4, 0, 0]} />
              <Line yAxisId="right" type="monotone" dataKey="mttr" name="MTTR (min)" stroke="#3b82f6" strokeWidth={2} />
              <Line yAxisId="right" type="monotone" dataKey="repeatRate" name="Repeat Rate %" stroke="#8b5cf6" strokeWidth={2} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Export Section */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Export Report</h3>
            <p className="text-xs text-slate-500 mt-0.5">Generate a comprehensive operations report for the selected time range</p>
          </div>
          <div className="flex gap-2">
            <button className="px-3 py-1.5 text-xs font-medium rounded-lg bg-white text-slate-600 border border-slate-200 hover:border-slate-300 transition-colors">
              Export CSV
            </button>
            <button className="px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 transition-colors">
              Generate PDF
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Main Component ──────────────────────────────────────────────────────────

export default function OpsMetrics() {
  const [timeRange, setTimeRange] = useState<TimeRange>('30d');
  const [activeTab, setActiveTab] = useState<TabId>('dora');

  // Live data hooks. Three independent sources, deliberately NOT collapsed into one
  // boolean: the metrics summary, the historical trend series, and the on-call rotation.
  // The trends endpoint clamps its window to 7-90 days, so '1y' reads the 90-day window
  // and TrendsTab says so rather than silently relabelling it.
  const trendsPeriod = timeRange === '1y' ? '90d' : timeRange;
  const { data: metricsData, loading: metricsLoading, live: isMetricsLive, error: metricsError } = useOpsMetrics();
  const { data: trendsData, loading: trendsLoading, live: isTrendsLive, error: trendsError } = useOpsTrends(trendsPeriod);
  const { data: onCallData, loading: onCallLoading, live: isOnCallLive, error: onCallError } = useOnCall();

  // The metrics summary drives every headline KPI. It is only consulted when the payload
  // said live: with no summary each tab falls back to its illustrative branch, which the
  // page badge below marks Demo.
  const summary = isMetricsLive ? (metricsData?.summary ?? null) : null;
  const isLoading = metricsLoading || trendsLoading || onCallLoading;

  // The page badge COUNTS its sources rather than ORing them. ORing would have let one
  // live source paint a green pill over two dead ones; ANDing would have hidden a live
  // summary behind an unconfigured rotation. Each row states its own state, and the
  // header pill states how many of the three actually answered live.
  const sources = [
    { label: 'metrics summary', live: isMetricsLive, error: metricsError, note: metricsData?.note ?? null, source: metricsData?.source ?? null },
    { label: 'metric trends', live: isTrendsLive, error: trendsError, note: trendsData?.note ?? null, source: trendsData?.source ?? null },
    { label: 'on-call rotation', live: isOnCallLive, error: onCallError, note: onCallData?.note ?? null, source: onCallData?.source ?? null },
  ];
  const liveCount = sources.filter(s => s.live).length;

  const tabs: { id: TabId; label: string }[] = [
    { id: 'dora', label: 'DORA Metrics' },
    { id: 'availability', label: 'Availability' },
    { id: 'incidents', label: 'Incidents' },
    { id: 'alerts', label: 'Alerts' },
    { id: 'changes', label: 'Changes' },
    { id: 'oncall', label: 'On-Call' },
    { id: 'sla', label: 'SLA' },
    { id: 'trends', label: 'Trends' },
  ];

  const renderTabContent = () => {
    switch (activeTab) {
      case 'dora': return <DORATab summary={summary} />;
      case 'availability': return <AvailabilityTab summary={summary} />;
      case 'incidents': return <IncidentsTab summary={summary} />;
      case 'alerts': return <AlertsTab summary={summary} />;
      case 'changes': return <ChangesTab summary={summary} />;
      case 'oncall': return <OnCallTab onCall={onCallData} live={isOnCallLive} />;
      case 'sla': return <SLATab summary={summary} />;
      case 'trends': return <TrendsTab timeRange={timeRange} trends={trendsData?.trends ?? null} isTrendsLive={isTrendsLive} />;
      default: return <DORATab summary={summary} />;
    }
  };

  return (
    <div className="space-y-6">
      {/* Data Source Badge and Time Range Controls */}
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            {liveCount > 0 && (
              <LiveDataBadge
                live={liveCount > 0}
                source={`${liveCount} of ${sources.length} sources`}
                detail={sources.filter(s => s.live).map(s => `${s.label} (${s.source ?? 'live'})`).join(' · ')}
              />
            )}
            {liveCount < sources.length && (
              <MockDataBadge
                integration={sources.filter(s => !s.live).map(s => s.label).join(', ')}
              />
            )}
          </div>
          {/* Per-source provenance. Spelled out because the counted pill above cannot say
              WHICH source is missing, and "Demo" on its own has been read as "the whole
              page is fake" when in fact one of three reads was degraded. */}
          <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[10px] text-slate-400">
            {sources.map(s => (
              <span key={s.label}>
                {s.label}:{' '}
                <span className={s.live ? 'text-emerald-600' : s.error ? 'text-rose-500' : 'text-slate-500'}>
                  {s.live ? `live${s.source ? ` (${s.source})` : ''}` : s.error ? 'read failed' : 'not live'}
                </span>
                {s.note ? ` - ${s.note}` : ''}
              </span>
            ))}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="flex gap-2">
            {(['7d', '30d', '90d', '1y'] as const).map(range => (
              <button
                key={range}
                onClick={() => setTimeRange(range)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                  timeRange === range
                    ? 'bg-slate-900 text-white'
                    : 'bg-white text-slate-600 border border-slate-200 hover:border-slate-300'
                }`}
              >
                {range}
              </button>
            ))}
          </div>
          {/* The range only reaches the trends endpoint. Every KPI on the other tabs comes
              from /metrics/summary, which has a fixed server-side window and ignores this
              control - so the buttons used to look as though they re-scoped the whole page. */}
          <div className="text-[10px] text-slate-400 mt-1">
            Trends tab only{summary ? ` · KPIs are fixed at ${summary.measurement_period_days} days` : ''}
          </div>
        </div>
      </div>

      {/* Tab Navigation. Rendered whether or not the reads have landed: gating it on
          `isLoading` blanked the whole page on every refetch, and on a failed read left
          nothing but a stale spinner frame. */}
      <div className="flex flex-wrap gap-2 mb-6">
        {tabs.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              activeTab === tab.id
                ? 'bg-slate-900 text-white'
                : 'bg-white text-slate-600 border border-slate-200 hover:border-slate-300'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-8">
          <Icon name="spinner" className="w-6 h-6 text-indigo-600 animate-spin" />
          <span className="ml-2 text-sm text-slate-600">Loading metrics data...</span>
        </div>
      ) : (
        <div className="space-y-4">
          {/* A failed read is stated, not silently downgraded to "Demo". Without this,
              an unreachable backend and a genuinely unmeasured fleet looked identical. */}
          {sources.some(s => s.error) && (
            <div className="bg-rose-50 border border-rose-200 rounded-xl p-4">
              <div className="flex items-start gap-3">
                <Icon name="exclamation-triangle" className="w-5 h-5 text-rose-500 mt-0.5 shrink-0" />
                <div>
                  <div className="text-sm font-semibold text-rose-800">A data source could not be read</div>
                  <ul className="text-xs text-rose-700 mt-1 space-y-0.5">
                    {sources.filter(s => s.error).map(s => (
                      <li key={s.label}>{s.label}: {s.error}</li>
                    ))}
                  </ul>
                  <div className="text-[11px] text-rose-600 mt-1.5">
                    Anything below that depends on a failed source falls back to illustrative content, badged Demo.
                  </div>
                </div>
              </div>
            </div>
          )}
          {renderTabContent()}
        </div>
      )}
    </div>
  );
}
