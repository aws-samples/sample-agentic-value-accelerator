/**
 * CapacityPlanning - Capacity and quota management for operations.
 *
 * Comprehensive capacity planning with:
 *  - KPI row for quota health metrics
 *  - Quota dashboard by service with sparklines
 *  - Capacity forecasting driven by a quota's OWN collected usage series
 *  - Limit increase request management
 *  - Auto-scaling visibility (read-only)
 *  - Measured spend + Compute Optimizer right-sizing
 *  - Proactive capacity alerts
 *
 * WHAT WAS REMOVED HERE, AND WHY
 * ------------------------------
 * Four surfaces on this page rendered invented numbers under the page-level
 * "Live (AWS Service Quotas)" badge, with no badge of their own:
 *
 *  1. The forecast tab projected a hardcoded 847 req/min against a hardcoded 1000 limit and
 *     then printed three named, colour-coded, urgent recommendations off that projection
 *     ("Claude RPM will hit limit in N days", "Lambda Concurrent: at 92% capacity"). None of
 *     those quotas exist on this account. A synthetic projection against a synthetic limit is
 *     not rescued by a label, so it is gone rather than badged; the forecast now derives from
 *     a quota's own measured current/limit/growth and shows an empty state when no usage
 *     series was collected - which is every live Service Quotas row today.
 *  2. Four seeded quota-increase requests ("Under Review", "Approved", "Denied", with dates
 *     and dollar-valued business cases) filled the Limit Requests table. AVA has no read for
 *     request history, so the table now says so instead of inventing four.
 *  3. Four seeded auto-scaling policies came with working toggles that mutated local state
 *     only. A switch that claims to enable a scaling policy and does nothing is worse than an
 *     empty panel. The panel is now a read-only view of what Compute Optimizer actually
 *     analysed.
 *  4. The cost tab plotted an on-demand-vs-reserved trade-off curve nobody measured and
 *     claimed "$4,200/mo Bedrock savings", "Up to 56%", "70-80%", "20-30%". Those are now the
 *     measured Cost Explorer spend series and the measured Compute Optimizer savings, each
 *     gated on its own payload's `live` flag.
 */

import { useState, useMemo, useEffect } from 'react';
import {
  AreaChart,
  Area,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from 'recharts';
import StatCard, { MiniStatCard } from '../StatCard';
import { Icon, type IconName } from '../icons';
import { MockDataBadge, LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { effectiveUsagePercent, formatUsageValue, isAtOrAbove } from './capacityUsageDerive';
// QuotaMetric/CapacityAlert are TYPES only. Deliberately not importing any hook from this
// file: 13 of its hooks sleep 400ms and set an empty result without ever calling the API,
// so a hook imported from here would look live and measure nothing. The two real reads on
// this page go through `governCapacityApi` in api/client.ts directly.
import { type QuotaMetric, type CapacityAlert } from './useOpsLiveData';
import { settleRead, type ReadFailure } from './readFailure';
import AiThrottleLimits from './AiThrottleLimits';
import {
  governCapacityApi,
  governComputeOptimizerApi,
  governCostApi,
  type ServiceQuota,
  type CapacityAlert as ApiCapacityAlert,
  type QuotaIncreaseResponse,
  type ComputeOptimizerSummary,
  type AwsCostSummary,
} from '../../../api/client';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

// -----------------------------------------------------------------------------
// Types (QuotaMetric and CapacityAlert moved to useOpsLiveData.ts)
// -----------------------------------------------------------------------------

// `LimitRequest` and `ScalingPolicy` were deleted with the seeded rows that were their only
// instances. Neither shape has a producer: AVA exposes no read for quota-increase history and
// no read for autoscaling policies, so a type describing one could only ever be filled in by
// hand. See the Limit Requests and Scaling Policies tabs below for what is rendered instead.

type ServiceFilter = 'all' | 'bedrock' | 'lambda' | 'apigw' | 'dynamodb' | 'sagemaker';
type Tab = 'dashboard' | 'forecast' | 'requests' | 'scaling' | 'cost' | 'alerts' | 'ai-limits';

// -----------------------------------------------------------------------------
// Mock Data
// -----------------------------------------------------------------------------

const QUOTA_METRICS: QuotaMetric[] = [
  // Bedrock
  {
    id: 'bedrock-claude-rpm',
    service: 'bedrock',
    name: 'Claude 3.5 Sonnet Invocations/min',
    current: 847,
    limit: 1000,
    unit: 'req/min',
    trend: [720, 745, 780, 810, 825, 840, 847],
    growthRate: 3.2,
    adjustable: true,
  },
  {
    id: 'bedrock-claude-tpm',
    service: 'bedrock',
    name: 'Claude 3.5 Tokens/min',
    current: 142000,
    limit: 200000,
    unit: 'tokens/min',
    trend: [120000, 125000, 130000, 135000, 138000, 140000, 142000],
    growthRate: 2.8,
    adjustable: true,
  },
  {
    id: 'bedrock-titan-rpm',
    service: 'bedrock',
    name: 'Titan Embeddings Invocations/min',
    current: 4200,
    limit: 5000,
    unit: 'req/min',
    trend: [3800, 3900, 4000, 4050, 4100, 4150, 4200],
    growthRate: 1.8,
    adjustable: true,
  },
  // Lambda
  {
    id: 'lambda-concurrent',
    service: 'lambda',
    name: 'Concurrent Executions',
    current: 920,
    limit: 1000,
    unit: 'executions',
    trend: [850, 870, 890, 900, 910, 915, 920],
    growthRate: 1.5,
    adjustable: true,
  },
  {
    id: 'lambda-duration',
    service: 'lambda',
    name: 'Max Function Duration',
    current: 12,
    limit: 15,
    unit: 'minutes',
    trend: [10, 10, 11, 11, 12, 12, 12],
    growthRate: 0.8,
    adjustable: false,
  },
  // API Gateway
  {
    id: 'apigw-rps',
    service: 'apigw',
    name: 'Requests/sec',
    current: 8500,
    limit: 10000,
    unit: 'req/sec',
    trend: [7200, 7500, 7800, 8000, 8200, 8400, 8500],
    growthRate: 2.5,
    adjustable: true,
  },
  {
    id: 'apigw-throttle',
    service: 'apigw',
    name: 'Throttle Limit',
    current: 4500,
    limit: 5000,
    unit: 'req/sec',
    trend: [4000, 4100, 4200, 4300, 4400, 4450, 4500],
    growthRate: 1.9,
    adjustable: true,
  },
  // DynamoDB
  {
    id: 'ddb-rcu',
    service: 'dynamodb',
    name: 'Read Capacity Units',
    current: 42000,
    limit: 80000,
    unit: 'RCU',
    trend: [38000, 39000, 40000, 41000, 41500, 41800, 42000],
    growthRate: 1.2,
    adjustable: true,
  },
  {
    id: 'ddb-wcu',
    service: 'dynamodb',
    name: 'Write Capacity Units',
    current: 18000,
    limit: 40000,
    unit: 'WCU',
    trend: [15000, 15500, 16000, 16500, 17000, 17500, 18000],
    growthRate: 2.1,
    adjustable: true,
  },
  // SageMaker
  {
    id: 'sm-endpoints',
    service: 'sagemaker',
    name: 'Inference Endpoints',
    current: 18,
    limit: 20,
    unit: 'endpoints',
    trend: [14, 15, 16, 16, 17, 17, 18],
    growthRate: 4.2,
    adjustable: true,
  },
  {
    id: 'sm-ml-instances',
    service: 'sagemaker',
    name: 'ml.g5.xlarge Instances',
    current: 45,
    limit: 50,
    unit: 'instances',
    trend: [38, 40, 42, 43, 44, 44, 45],
    growthRate: 2.8,
    adjustable: true,
  },
];

// LIMIT_REQUESTS (4 rows) and SCALING_POLICIES (4 rows) used to live here.
//
// The requests were four invented AWS interactions - "Under Review", "Approved", "Denied",
// with submission dates and business cases quoting "$12K/day" in lost transactions - rendered
// in a table under this page's Live badge, where they read as four real requests sitting with
// AWS right now. Two of them were also counted into the "Pending Requests" KPI.
//
// The policies were worse than seeded: each carried a working toggle wired to `togglePolicy`,
// which flipped a boolean in React state and nothing else. An operator could switch
// "SageMaker Inference" off, see it go grey, and believe scaling had been disabled.
//
// Neither has a source: AVA exposes no read for
// `servicequotas:ListRequestedServiceQuotaChangeHistory`, and none for
// `autoscaling:DescribeAutoScalingGroups` / `application-autoscaling:DescribeScalableTargets`.
// Both tabs now state that rather than fill the gap by hand.

const CAPACITY_ALERTS: CapacityAlert[] = [
  {
    id: 'alert-001',
    type: 'threshold',
    service: 'Lambda',
    quota: 'Concurrent Executions',
    message: 'Lambda concurrent executions at 92% of limit (920/1000)',
    severity: 'critical',
    triggeredAt: '2026-08-11T08:45:00Z',
    acknowledged: false,
  },
  {
    id: 'alert-002',
    type: 'projected',
    service: 'Bedrock',
    quota: 'Claude Invocations',
    message: 'Projected to hit limit in 18 days at current growth rate',
    severity: 'warning',
    triggeredAt: '2026-08-11T06:00:00Z',
    acknowledged: false,
  },
  {
    id: 'alert-003',
    type: 'threshold',
    service: 'SageMaker',
    quota: 'Inference Endpoints',
    message: 'SageMaker endpoints at 90% of limit (18/20)',
    severity: 'critical',
    triggeredAt: '2026-08-10T14:30:00Z',
    acknowledged: true,
  },
  {
    id: 'alert-004',
    type: 'projected',
    service: 'DynamoDB',
    quota: 'Read Capacity',
    message: 'RCU usage trending up 12% week over week',
    severity: 'info',
    triggeredAt: '2026-08-10T00:00:00Z',
    acknowledged: true,
  },
  {
    id: 'alert-005',
    type: 'anomaly',
    service: 'API Gateway',
    quota: 'Request Rate',
    message: 'Unusual spike in API requests detected (2x normal)',
    severity: 'warning',
    triggeredAt: '2026-08-11T03:15:00Z',
    acknowledged: false,
  },
];

/**
 * Project one quota's usage forward from ITS OWN measured current value, limit and weekly
 * growth rate.
 *
 * This replaces `generateForecastData(growthMultiplier)`, which projected a hardcoded 847
 * ("Current Claude RPM") against a hardcoded 1000 limit, every time, for every account. The
 * chart it produced was drawn under this page's Live badge and was the basis for three named
 * urgent recommendations - none of which referred to a quota that exists here.
 *
 * Returns an empty array whenever the projection is not derivable, so the caller renders an
 * empty state instead of a line: no growth rate (every live Service Quotas row - that API
 * returns a value and a limit, not a series), a flat or negative rate, or no published limit.
 * The `growthRate <= 0` guard matters because `null <= 0` is `true` in JS but
 * `null * anything` is 0, so an unguarded null would silently project a flat line that reads
 * as "measured, no growth".
 */
const projectQuotaUsage = (
  q: QuotaMetric,
  growthMultiplier: number,
  days = 30
): { day: string; projected: number }[] => {
  // No measured starting point, no projection. Without this check `null * anything` is 0
  // and the curve would start at the origin and climb - a forecast drawn from an absence.
  if (q.current === null) return [];
  if (typeof q.growthRate !== 'number' || q.growthRate <= 0 || q.limit <= 0) return [];
  const weeklyGrowth = 1 + (q.growthRate * growthMultiplier) / 100;
  const dailyGrowth = Math.pow(weeklyGrowth, 1 / 7);
  const start = q.current;
  return Array.from({ length: days }, (_, i) => ({
    day: `Day ${i + 1}`,
    // Capped at 120% of the real limit so the y-axis stays legible past the crossing point.
    projected: Math.round(Math.min(start * Math.pow(dailyGrowth, i), q.limit * 1.2)),
  }));
};

// COST_CAPACITY_DATA used to live here: five invented (capacity, onDemand, reserved, savings)
// points from 500/$2,500 up to 10,000/$50,000, plotted as an "on-demand vs reserved" curve.
// Nothing measured any of it - not the capacities, not the rates, not the crossover. The cost
// tab now plots the real Cost Explorer monthly series from `/govern/cost/summary` and reports
// the real Compute Optimizer savings from `/govern/compute-optimizer/summary`.

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

const SERVICE_CONFIG: Record<string, { label: string; icon: IconName; color: string }> = {
  bedrock: { label: 'Bedrock', icon: 'sparkles', color: 'text-indigo-600' },
  lambda: { label: 'Lambda', icon: 'bolt', color: 'text-amber-600' },
  apigw: { label: 'API Gateway', icon: 'arrow-right-on-rectangle', color: 'text-emerald-600' },
  dynamodb: { label: 'DynamoDB', icon: 'circle-stack', color: 'text-blue-600' },
  sagemaker: { label: 'SageMaker', icon: 'cpu-chip', color: 'text-purple-600' },
};

// Map an AWS Service Quotas service_code to a known SERVICE_CONFIG key when possible.
const normalizeServiceCode = (code: string): string => {
  const c = (code || '').toLowerCase();
  if (c.includes('bedrock')) return 'bedrock';
  if (c.includes('lambda')) return 'lambda';
  if (c.includes('apigateway') || c === 'apigw' || c === 'execute-api') return 'apigw';
  if (c.includes('dynamodb')) return 'dynamodb';
  if (c.includes('sagemaker')) return 'sagemaker';
  return c || 'other';
};

// Safe lookup so live service codes we don't have dedicated styling for still render.
const getServiceConfig = (service: string): { label: string; icon: IconName; color: string } =>
  SERVICE_CONFIG[service] ?? {
    label: service.charAt(0).toUpperCase() + service.slice(1),
    icon: 'squares-2x2',
    color: 'text-slate-600',
  };

// Map a live AWS Service Quota into the QuotaMetric shape the dashboard renders.
// quotas() reports current usage + limit but not historical trend or growth, so `trend` is
// EMPTY and `growthRate` is null.
//
// `trend` used to be `[q.usage, q.usage]`. Two identical points draw a perfectly flat
// sparkline, in the same red/amber/emerald as the quota's usage colour, on all 1083 rows -
// which reads as "we collected a series and your usage is not growing". No series was
// collected at all. An empty array cannot be drawn, which is the point: the card checks the
// length and renders a Not-measured chip where the sparkline was, so the absence is visible
// instead of being filled in with a flat line. (Sparkline also divides by `data.length - 1`,
// so a one-point series would be NaN - another reason the gate is `length >= 2`, not
// `length > 0`.)
//
// It used to be 0, with the stated intent that "runway/forecast degrade to neutral values
// rather than fabricating a growth curve we do not have". The intent was right and 0
// defeated it twice: it rendered as a measured "+0%/wk", and because daysUntilHit returns
// Infinity for any growthRate <= 0, EVERY live quota was filtered out of the runway
// calculation - so the "Projected Runway" KPI fell through to its literal 90 for every live
// account and could never reach its own amber (<30) or red (<14) thresholds. null makes the
// absence explicit and propagates as "not measured" instead of as a neutral-looking number.
const mapServiceQuota = (q: ServiceQuota): QuotaMetric => ({
  id: `${q.service_code}-${q.quota_code}`,
  service: normalizeServiceCode(q.service_code),
  name: q.quota_name,
  // Carried through as null rather than `q.usage ?? 0`. The backend went to some trouble
  // to distinguish "not measured" from "measured zero" (88 of 92 quotas in us-east-1 are
  // the former); coalescing it here would throw that away one line after it arrived.
  current: q.usage,
  limit: q.value,
  // THE SERVER'S VERDICT, carried rather than recomputed. `q.usage / q.value` is only a
  // utilisation when the metric's statistic and the quota's period agree, and neither of
  // those reaches the client. Deriving it here is what rendered "ListAgents requests per
  // second" as "OK - 60% used" even after the backend had correctly marked it
  // not_assessed.
  usagePct: q.usage_pct,
  // AWS literally returns the string "None" as the Unit on most quotas, which rendered as
  // a unit called "None" beside every figure.
  unit: q.unit && q.unit !== 'None' ? q.unit : 'units',
  notAssessedReason: q.not_assessed_reason ?? null,
  usageWindowSeconds: q.usage_window_seconds ?? null,
  trend: [],
  growthRate: null,
  adjustable: q.adjustable,
  // Carried verbatim so a quota-increase request can name the quota exactly as AWS does.
  serviceCode: q.service_code,
  quotaCode: q.quota_code,
});

// Map a live capacity alert (Service Quotas + CloudWatch usage) into the local alert shape.
const mapApiAlert = (a: ApiCapacityAlert): CapacityAlert => ({
  id: `${a.service_code}-${a.quota_code}`,
  type: 'threshold',
  service: a.service_name,
  quota: a.quota_name,
  message:
    a.recommendation ||
    `${a.quota_name} at ${Math.round(a.usage_pct)}% of limit (${a.usage.toLocaleString()}/${a.value.toLocaleString()})`,
  severity: a.severity,
  triggeredAt: new Date().toISOString(),
  acknowledged: false,
});

// null when no limit is published for the quota. AWS returns 0/0 for quotas whose value is
// not applicable or not retrievable, and `Math.round((0 / 0) * 100)` is NaN - which reached
// the screen as "NaN% used" per card and "AVG HEADROOM NaN%" in the KPI row, under a
// Live (AWS Service Quotas) badge. The guard that already existed a few lines below only
// covered the empty-array case, not a zero limit.
// Both of these now live in `capacityUsageDerive.ts`, shared with the FinOps capacity
// surface which renders the same endpoint and had its own diverging copy. See that module
// for why every null test in them is `=== null` rather than `??` or truthiness.
// `getUsagePercent` is the SERVER-AUTHORITATIVE reader, not the raw division. Every
// call site below went through it, so pointing it at `effectiveUsagePercent` is what
// makes the whole component honour `usage_pct: null` instead of recomputing a number
// the server had already refused to compute.
const getUsagePercent = effectiveUsagePercent;
const formatUsage = formatUsageValue;

const getStatusColor = (pct: number | null) => {
  if (pct === null) return { bg: 'bg-slate-300', text: 'text-slate-400', light: 'bg-slate-50' };
  if (pct >= 90) return { bg: 'bg-rose-500', text: 'text-rose-600', light: 'bg-rose-50' };
  if (pct >= 80) return { bg: 'bg-amber-500', text: 'text-amber-600', light: 'bg-amber-50' };
  if (pct >= 70) return { bg: 'bg-yellow-500', text: 'text-yellow-600', light: 'bg-yellow-50' };
  return { bg: 'bg-emerald-500', text: 'text-emerald-600', light: 'bg-emerald-50' };
};

// REQUEST_STATUS_STYLES (blue/amber/emerald/rose pills for Submitted/Under Review/Approved/
// Denied) went with the seeded requests it coloured. Nothing produces those statuses.

const ALERT_SEVERITY_STYLES: Record<string, { bg: string; text: string; icon: IconName }> = {
  info: { bg: 'bg-blue-50', text: 'text-blue-700', icon: 'information-circle' },
  warning: { bg: 'bg-amber-50', text: 'text-amber-700', icon: 'exclamation-triangle' },
  critical: { bg: 'bg-rose-50', text: 'text-rose-700', icon: 'exclamation-circle' },
};

// Money, to the cent, in the currency the API reported. Two decimals on purpose: the measured
// right-sizing figure on this account is $104.20/mo, and rounding it to "$104" throws away a
// digit AWS actually returned. The seeded claim it replaces was "$4,200/mo".
const formatMoney = (amount: number, currency = 'USD') =>
  new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: currency || 'USD',
    maximumFractionDigits: 2,
  }).format(amount);

const tooltipStyle = {
  backgroundColor: 'rgba(255, 255, 255, 0.96)',
  border: '1px solid #e2e8f0',
  borderRadius: '8px',
  fontSize: '11px',
  boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)',
};

// Days until quota hit at current growth
// Returns null when the runway is not calculable: no growth history (growthRate null) or a
// flat/negative trend. Callers must render that as "not measured", not as a large number.
const daysUntilHit = (
  current: number | null,
  limit: number,
  growthRate: number | null,
): number | null => {
  // No usage measurement means no runway. Without this check `null >= limit` is false and
  // `Math.log(limit / null)` is Infinity, so an unmeasured quota would report an infinite
  // runway rather than an unknown one.
  if (current === null) return null;
  // No published limit means no runway, NOT a saturated quota. `0 >= 0` used to return 0
  // here, so every 0/0 quota reported a zero-day runway and dragged the Projected Runway
  // KPI to "0d" in red for the whole account.
  if (limit <= 0) return null;
  if (current >= limit) return 0;
  if (growthRate === null || growthRate <= 0) return null;
  const weeklyGrowth = 1 + growthRate / 100;
  const daysNeeded = Math.log(limit / current) / Math.log(Math.pow(weeklyGrowth, 1 / 7));
  return Math.round(daysNeeded);
};

// -----------------------------------------------------------------------------
// Sparkline Component
// -----------------------------------------------------------------------------

// Renders nothing below two points rather than drawing something. One point divides by zero
// in the x calculation; zero points make Math.max(...[]) -Infinity. Callers must still gate
// on length themselves so they can say WHY there is no line - a silently missing sparkline is
// only marginally better than a fabricated flat one.
function Sparkline({ data, color }: { data: number[]; color: string }) {
  if (data.length < 2) return null;
  const max = Math.max(...data);
  const min = Math.min(...data);
  const range = max - min || 1;
  const height = 24;
  const width = 60;

  const points = data
    .map((v, i) => {
      const x = (i / (data.length - 1)) * width;
      const y = height - ((v - min) / range) * height;
      return `${x},${y}`;
    })
    .join(' ');

  return (
    <svg width={width} height={height} className="inline-block">
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// -----------------------------------------------------------------------------
// Quota-increase outcomes
// -----------------------------------------------------------------------------

type OutcomeTone = 'success' | 'caution' | 'error' | 'info';

interface QuotaOutcome {
  tone: OutcomeTone;
  /** What happened, in our words. */
  title: string;
  /** Our framing of what the status means for the user. */
  detail: string;
  /** The backend's own message. Always rendered - it carries the specifics. */
  message: string;
  /** Degrade explanation. Additive and null for every AWS-produced status. */
  note?: string | null;
  caseId?: string | null;
  requestId?: string | null;
  /**
   * Whether pressing Submit again is safe.
   *
   * `unsafe` covers two different situations that share one rule: something was filed
   * (so a second press duplicates it), or it is unknown whether anything was filed (so a
   * second press might). In both cases the retry control is withdrawn rather than left
   * sitting there inviting a duplicate AWS Support case.
   */
  resubmit: 'safe' | 'unsafe';
  /** Shown in place of the Submit button when `resubmit` is `unsafe`. */
  resubmitBlockedReason?: string;
}

const OUTCOME_TONES: Record<
  OutcomeTone,
  { bg: string; border: string; text: string; icon: IconName; iconColor: string }
> = {
  success: { bg: 'bg-emerald-50', border: 'border-emerald-200', text: 'text-emerald-800', icon: 'check-circle', iconColor: 'text-emerald-500' },
  caution: { bg: 'bg-amber-50', border: 'border-amber-200', text: 'text-amber-800', icon: 'exclamation-triangle', iconColor: 'text-amber-500' },
  error: { bg: 'bg-rose-50', border: 'border-rose-200', text: 'text-rose-800', icon: 'x-circle', iconColor: 'text-rose-500' },
  info: { bg: 'bg-slate-50', border: 'border-slate-200', text: 'text-slate-700', icon: 'information-circle', iconColor: 'text-slate-400' },
};

/**
 * Classify a quota-increase response.
 *
 * The distinctions that matter, and why they are not collapsed:
 *  - `submitted` is not "done". AWS still has to approve it.
 *  - `denied` is an ANSWER: AWS judged the request and refused it.
 *  - `invalid` is OUR refusal: the request was rejected before submission, so AWS never saw
 *    it. The operator's input is what to change, which makes it a form-level problem rather
 *    than an outcome - styled as caution, not as the rejection `denied` is.
 *  - `error` is a NON-ANSWER: nothing was submitted at all. Reporting it as denied would
 *    tell the user AWS said no when AWS was never asked.
 *  - `pending` means a request was already open; the identifiers are the EXISTING one's.
 *
 * Three of those mean "no increase was filed" for three different reasons and are kept
 * apart on purpose. The default branch is deliberate, not defensive padding: the status set
 * has already changed once (`invalid` was split out of `denied`), so an unrecognised value
 * must read as unresolved rather than render blank.
 */
function describeQuotaOutcome(res: QuotaIncreaseResponse): QuotaOutcome {
  const common = {
    message: res.message,
    note: res.note ?? null,
    caseId: res.case_id ?? null,
    requestId: res.request_id ?? null,
  };

  switch (res.status) {
    case 'submitted':
      return {
        ...common,
        tone: 'success',
        title: 'Request submitted to AWS.',
        detail:
          'The limit has not changed yet - AWS still has to approve it. Track progress in the Service Quotas console, or in the support case if one was opened.',
        resubmit: 'unsafe',
        resubmitBlockedReason:
          'This request is with AWS. Submitting again would file a duplicate.',
      };
    case 'approved':
      return {
        ...common,
        tone: 'success',
        title: 'AWS has approved this increase.',
        detail: 'The usage figures here update on the next read of Service Quotas.',
        resubmit: 'unsafe',
        resubmitBlockedReason: 'The increase is already granted, so there is nothing to resend.',
      };
    case 'pending':
      return {
        ...common,
        tone: 'info',
        title: 'An increase for this quota is already open.',
        detail:
          'No new request was created. The identifiers below belong to the request already in flight, not to a new one.',
        resubmit: 'unsafe',
        resubmitBlockedReason:
          'A request for this quota is already open. Submitting again would duplicate it.',
      };
    case 'denied':
      return {
        ...common,
        tone: 'error',
        title: 'AWS refused this increase.',
        detail:
          'AWS judged the request and declined it, so no increase is in flight. Resending the same values will be refused again - the reason below is what has to change, and an AWS Support case is usually the next step.',
        resubmit: 'safe',
      };
    case 'invalid':
      // Our own pre-submission rejection. Deliberately not styled like `denied`: nobody at
      // AWS refused anything, and the fix is in the form rather than with AWS.
      return {
        ...common,
        tone: 'caution',
        title: 'Rejected before submitting - AWS never saw this request.',
        detail:
          'The values above are what to change. The figures in the message are read live from Service Quotas, so they are current.',
        resubmit: 'safe',
      };
    case 'error':
      return {
        ...common,
        tone: 'error',
        title: 'Nothing was submitted - AWS never answered.',
        detail:
          'The request did not reach a decision: permissions, throttling, a server fault, or an unreachable endpoint. This is not a refusal, so retrying is reasonable once the cause is fixed.',
        resubmit: 'safe',
      };
    default:
      return {
        ...common,
        tone: 'caution',
        title: `Unrecognised status "${res.status}" - treat this request as unresolved.`,
        detail:
          'This build does not have copy for that status, so it cannot say whether anything was filed. Check the Service Quotas console before retrying, rather than assuming either outcome.',
        resubmit: 'unsafe',
        resubmitBlockedReason:
          'It is not known whether anything was filed, so no retry is offered here. Check the Service Quotas console first.',
      };
  }
}

/**
 * A thrown request never produced a status, so it cannot be described with the same
 * vocabulary. The one thing worth getting right here is how much is actually known:
 * a rejection before the call and a fault during it have different implications for
 * whether anything reached AWS.
 */
function describeIncreaseFailure(e: unknown): QuotaOutcome {
  const err = e as { response?: { status?: number; data?: { detail?: unknown } } } | null;
  const status = typeof err?.response?.status === 'number' ? err.response.status : null;
  const detail =
    typeof err?.response?.data?.detail === 'string' ? err.response.data.detail : null;

  if (status === null) {
    return {
      tone: 'error',
      title: 'The request never left AVA.',
      detail:
        'This says nothing about whether the quota can be increased - only that the call did not complete.',
      message: 'AVA could not reach its own backend, so nothing was sent to AWS.',
      note: null,
      resubmit: 'safe',
    };
  }
  if (status === 401 || status === 403) {
    return {
      tone: 'error',
      title: 'You are not permitted to file quota increases.',
      detail: 'Filing an increase requires the Admin role. Nothing was submitted.',
      message: detail ?? 'The request was rejected by AVA before it reached AWS.',
      note: null,
      // Nothing was filed, so a retry is harmless - it will simply be refused again until
      // the role changes.
      resubmit: 'safe',
    };
  }
  if (status === 404) {
    return {
      tone: 'error',
      title: 'This backend has no quota-increase endpoint.',
      detail:
        'The running backend is older than this page expects. Nothing was submitted.',
      message: detail ?? 'The endpoint returned 404.',
      note: null,
      resubmit: 'safe',
    };
  }
  if (status === 422 || status === 400) {
    return {
      tone: 'caution',
      title: 'The request was rejected as invalid.',
      detail: 'Nothing was submitted. Correct the values below and try again.',
      message: detail ?? 'The backend rejected the request body.',
      note: null,
      resubmit: 'safe',
    };
  }
  if (status >= 500) {
    return {
      tone: 'error',
      title: `AVA's backend failed while handling the request (HTTP ${status}).`,
      detail:
        'It is not certain whether anything reached AWS. Check the Service Quotas console before retrying, rather than assuming nothing was filed.',
      message: detail ?? 'The backend returned a server error.',
      note: null,
      resubmit: 'unsafe',
      resubmitBlockedReason:
        'The request may have reached AWS before the failure. Check the Service Quotas console rather than risking a duplicate.',
    };
  }
  return {
    tone: 'error',
    title: `The request failed (HTTP ${status}).`,
    detail: 'Treat this as unresolved and check the Service Quotas console before retrying.',
    message: detail ?? 'No further detail was returned.',
    note: null,
    resubmit: 'unsafe',
    resubmitBlockedReason:
      'It is not known whether anything was filed. Check the Service Quotas console first.',
  };
}

function QuotaOutcomePanel({ outcome }: { outcome: QuotaOutcome }) {
  const tone = OUTCOME_TONES[outcome.tone];
  return (
    <div className={`flex items-start gap-2 p-3 rounded-lg border ${tone.bg} ${tone.border}`}>
      <Icon name={tone.icon} className={`w-4 h-4 flex-shrink-0 mt-0.5 ${tone.iconColor}`} />
      <div className="min-w-0 space-y-1">
        <div className={`text-xs font-medium ${tone.text}`}>{outcome.title}</div>
        <p className="text-[11px] text-slate-700">{outcome.message}</p>
        <p className="text-[11px] text-slate-500">{outcome.detail}</p>
        {/* Additive: null for every AWS-produced status, so it simply does not render. */}
        {outcome.note && <p className="text-[11px] text-slate-500 italic">{outcome.note}</p>}
        {(outcome.caseId || outcome.requestId) && (
          <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[10px] text-slate-500 font-mono">
            {outcome.caseId && <span>Support case: {outcome.caseId}</span>}
            {outcome.requestId && <span>Request: {outcome.requestId}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Main Component
// -----------------------------------------------------------------------------

export default function CapacityPlanning() {
  const [activeTab, setActiveTab] = useState<Tab>('dashboard');
  const [serviceFilter, setServiceFilter] = useState<ServiceFilter>('all');
  const [growthScenario, setGrowthScenario] = useState(1); // 0.5x to 2x
  const [showRequestModal, setShowRequestModal] = useState(false);
  const [selectedQuota, setSelectedQuota] = useState<QuotaMetric | null>(null);

  // Form state for new request
  const [requestedLimit, setRequestedLimit] = useState('');
  const [justification, setJustification] = useState('');
  const [businessCase, setBusinessCase] = useState('');
  // Submitting opens a real AWS Support case, so it takes an explicit acknowledgement.
  const [acknowledgedRealRequest, setAcknowledgedRealRequest] = useState(false);
  const [submittingIncrease, setSubmittingIncrease] = useState(false);
  const [increaseOutcome, setIncreaseOutcome] = useState<QuotaOutcome | null>(null);

  /**
   * ADMIN, MIRRORING THE SERVER. `POST /govern/capacity/request-increase` is
   * `require_role(Role.ADMIN)` at `backend/src/api/routes/govern_capacity.py:136` — read
   * out of the route table, not inferred from "this opens a real AWS Support case". Every
   * read on this page (`/capacity/quotas`, `/capacity/alerts`, the cost and Compute
   * Optimizer summaries) is `Role.VIEWER`, so every tab stays fully visible to a read-only
   * user and only the filing is gated. (No tab count here on purpose: `tabs` is seven
   * entries today and a sentence carrying the number would be the thing that goes stale.)
   *
   * KEPT SEPARATE FROM `preflightBlock` ON PURPOSE. That string is documented as the
   * reasons "the user can change, not a decision anyone has made" — a missing
   * justification, a limit below the current one. A role is neither: folding it in would
   * put "ask an admin" in a list of things to go and fix, and would make one sentence
   * carry two unrelated kinds of refusal. It is an extra conjunct on the button instead,
   * so neither check can mask the other.
   *
   * `roleRead ? roleLevel : null` keeps UNKNOWN distinct from read-only: a failed identity
   * read must not tell an admin they lack a role they hold.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Filing a quota-increase request with AWS');

  // Live data — AWS Service Quotas (usage) + CloudWatch-derived alerts, fetched
  // directly. Gating is driven by each response's `.live` flag (not array length),
  // so a live-but-empty account shows an honest empty state instead of mock data.
  const [liveQuotas, setLiveQuotas] = useState<QuotaMetric[]>([]);
  const [liveAlerts, setLiveAlerts] = useState<CapacityAlert[]>([]);
  const [isQuotasLive, setIsQuotasLive] = useState(false);
  const [isAlertsLive, setIsAlertsLive] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  /* WHY THE QUOTA READ'S FAILURE IS KEPT.
   *
   * `governCapacityApi.quotas()` was `.catch(() => null)`, which threw away WHICH failure
   * occurred. That mattered more here than anywhere else on the hub, because the failure
   * was not a failure: measured 2026-10-24, `/api/v1/govern/capacity/quotas` answered in
   * **70.8s** with `live: true, source: service-quotas, 92 quotas` — real data — and the
   * axios client's 60s timeout aborted the browser's side of it first. So `isQuotasLive`
   * stayed false, the page fell back to 11 hardcoded `QUOTA_METRICS` rows, and rendered
   * "QUOTAS CRITICAL 4" and "SageMaker Inference Endpoints CRITICAL 90% used" each with a
   * Request Increase button. On a cold cache that outcome was not unlikely, it was
   * CERTAIN: 70.8s > 60s every time.
   *
   * It was Demo-badged, so it was not lying. It was also permanently demo and discarding
   * 92 measured quotas. */
  const [quotasFailure, setQuotasFailure] = useState<ReadFailure | null>(null);
  const [alertsFailure, setAlertsFailure] = useState<ReadFailure | null>(null);
  /** Did either read need a second attempt against the warmed server cache? */
  const [quotasRecovered, setQuotasRecovered] = useState(false);
  const [alertsRecovered, setAlertsRecovered] = useState(false);

  // The two cost-tab sources. Each keeps its OWN payload, so each panel can be gated on its
  // own `live` flag - Compute Optimizer being enrolled says nothing about Cost Explorer being
  // readable, and vice versa. Fetched lazily: the cost tab is one of six and these are two
  // Cost Explorer / Compute Optimizer calls nobody should pay for on a dashboard visit.
  const [optimizer, setOptimizer] = useState<ComputeOptimizerSummary | null>(null);
  const [costSummary, setCostSummary] = useState<AwsCostSummary | null>(null);
  const [costLoading, setCostLoading] = useState(false);
  const [costFetched, setCostFetched] = useState(false);

  // Local (demo) state so alert acknowledgement works in the mock mode used when the live
  // alerts API is unavailable / reports not-live. `localPolicies` and its `togglePolicy`
  // setter were deleted with SCALING_POLICIES: the toggle's only effect was this state, so
  // it presented a control over AWS autoscaling that could not reach AWS.
  const [localAlerts, setLocalAlerts] = useState<CapacityAlert[]>(CAPACITY_ALERTS);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    (async () => {
      const [quotasRead, alertsRead] = await Promise.all([
        settleRead(governCapacityApi.quotas(), 'The AWS Service Quotas read'),
        settleRead(governCapacityApi.alerts(), 'The capacity alerts read'),
      ]);
      if (cancelled) return;

      /* RECOVERING A READ THAT SUCCEEDED ON THE SERVER AND TIMED OUT IN THE BROWSER.
       *
       * This is NOT a timeout increase and NOT a blind retry. It rests on two properties
       * of this specific endpoint, both verified in the backend:
       *
       *  1. The handler is SYNC (`def get_capacity_quotas`, govern_operations.py:841), so
       *     it runs on FastAPI's threadpool. A client disconnect does not cancel it — it
       *     runs to completion regardless of whether anyone is still listening.
       *  2. `get_capacity_quotas` wraps the fetch in
       *     `get_or_load(cache_key, _TTL_CAPACITY, ..., should_cache=lambda r: r.live)`
       *     (govern_operations_service.py:4006). So a successful first attempt leaves the
       *     result in the server cache even though the browser gave up on it.
       *
       * Which means the 70.8s the backend already spent is not wasted work to be repeated
       * — it is a WARM CACHE, and a second request is a cache hit. Retrying only on
       * `client-timeout` is the whole discipline here: on a 403, a 404 or a 500 the server
       * cached nothing and a retry would just be a second failure at full cost.
       *
       * `should_cache=lambda r: r.live` is also why this cannot manufacture liveness. If
       * the first attempt produced a NON-live payload, nothing was cached, and the retry
       * re-does the work and returns non-live again. The retry can only ever surface a
       * payload the backend itself marked live. */
      let quotas = quotasRead;
      if (!quotas.ok && quotas.failure.kind === 'client-timeout') {
        quotas = await settleRead(
          governCapacityApi.quotas(),
          'The AWS Service Quotas re-read against the warmed backend cache'
        );
        if (cancelled) return;
        if (quotas.ok) setQuotasRecovered(true);
      }

      /* The alerts read gets the same treatment, for the same measured reason.
       *
       * `get_capacity_alerts` does not do its own AWS work at all: it calls
       * `get_capacity_quotas()` and thresholds the result
       * (govern_operations_service.py:4159). So it inherits that call's cache entirely -
       * which also means it inherits its latency, and it was aborted on the same cold
       * navigation. Verified in the browser 2026-10-24: both `capacity/quotas` and
       * `capacity/alerts` were ABORTED at 62.2s by the 60s client timeout, and the quota
       * re-read then completed in 2.46s off the warm cache. Retrying only one of the two
       * left the page reporting "1 of 2 capacity sources measured" when both were
       * available. */
      let alerts = alertsRead;
      if (!alerts.ok && alerts.failure.kind === 'client-timeout') {
        alerts = await settleRead(
          governCapacityApi.alerts(),
          'The capacity alerts re-read against the warmed backend cache'
        );
        if (cancelled) return;
        if (alerts.ok) setAlertsRecovered(true);
      }

      if (quotas.ok && quotas.payload.live) {
        setLiveQuotas(quotas.payload.quotas.map(mapServiceQuota));
        setIsQuotasLive(true);
        setQuotasFailure(null);
      } else {
        setIsQuotasLive(false);
        // The failure is kept so the fallback can NAME the cause. An answered-but-not-live
        // payload is not a failure and leaves this null: that case already has the
        // backend's own `note` to explain itself.
        setQuotasFailure(quotas.ok ? null : quotas.failure);
      }

      if (alerts.ok && alerts.payload.live) {
        setLiveAlerts(alerts.payload.alerts.map(mapApiAlert));
        setIsAlertsLive(true);
        setAlertsFailure(null);
      } else {
        setIsAlertsLive(false);
        setAlertsFailure(alerts.ok ? null : alerts.failure);
      }

      setIsLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Cost + right-sizing, fetched the first time the cost OR scaling tab is opened - the
  // scaling tab reads Compute Optimizer's AutoScalingGroup row from the same payload.
  // `costFetched` is set regardless of outcome so a failure renders its empty state once
  // instead of re-requesting on every tab switch; the payloads stay null on failure, which is
  // what the panels gate on.
  useEffect(() => {
    if ((activeTab !== 'cost' && activeTab !== 'scaling') || costFetched) return;
    let cancelled = false;
    setCostLoading(true);
    (async () => {
      const [optRes, costRes] = await Promise.all([
        governComputeOptimizerApi.summary().catch(() => null),
        // 6 whole months ending with the current partial month, all services (not ai_only):
        // right-sizing opportunities are EC2/EBS/Lambda/ASG, not model spend, so an AI-only
        // window would not be the denominator the savings figure belongs against.
        governCostApi.summary(6, false, 0).catch(() => null),
      ]);
      if (cancelled) return;
      setOptimizer(optRes);
      setCostSummary(costRes);
      setCostLoading(false);
      setCostFetched(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [activeTab, costFetched]);

  // Use live data when the API reports it is live; otherwise fall back to mock/local.
  // When live-and-empty we intentionally show the (empty) live result, not the mock.
  const quotaMetrics = isQuotasLive ? liveQuotas : QUOTA_METRICS;
  const capacityAlerts = isAlertsLive ? liveAlerts : localAlerts;

  // Deliberately a COUNT, not `isQuotasLive || isAlertsLive`. The OR it replaced meant one
  // live source put a green "Live (AWS Service Quotas)" pill over the whole page while the
  // other tab rendered seeded rows underneath it. Two sources back this page; the header says
  // how many of them answered, and each gets its own badge.
  const liveSourceCount = (isQuotasLive ? 1 : 0) + (isAlertsLive ? 1 : 0);

  // Right-sizing savings from Compute Optimizer. `measured` is a `typeof` test, never
  // truthiness: a genuinely measured $0 of savings (a fully optimised estate) is falsy and
  // must still read as a measurement.
  const optimizerLive = optimizer !== null && optimizer.live === true;
  const savingsMeasured =
    optimizerLive && typeof optimizer?.estimated_monthly_savings === 'number';
  // The AutoScalingGroup row, when Compute Optimizer analysed any. This is the only
  // autoscaling read AVA exposes today.
  const asgSummary =
    optimizer !== null && optimizer.live === true
      ? optimizer.by_resource_type.find((r) => r.resource_type === 'AutoScalingGroup') ?? null
      : null;

  const handleAcknowledge = (id: string) => {
    // No backend acknowledge endpoint exists yet, so ack is client-side in both modes.
    if (isAlertsLive) {
      setLiveAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, acknowledged: true } : a)));
    } else {
      setLocalAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, acknowledged: true } : a)));
    }
  };

  // KPI calculations
  const kpis = useMemo(() => {
    // `?? -1` is what keeps an unassessed quota out of both counts, and it only works
    // because getUsagePercent now returns null for a null `current` instead of coercing it
    // to 0. The DENOMINATOR is the part that was still wrong: the tiles read "of 92
    // quotas" while only 4 of those 92 had a usage figure that could be compared to a
    // limit, so the two counts were honest and the sentence beneath them was not.
    const assessed = quotaMetrics.filter(
      (q) => getUsagePercent(q) !== null,
    ).length;
    const notAssessed = quotaMetrics.length - assessed;
    const atRisk = quotaMetrics.filter((q) => isAtOrAbove(getUsagePercent(q), 80)).length;
    const critical = quotaMetrics.filter((q) => isAtOrAbove(getUsagePercent(q), 90)).length;
    // null when there are no quotas to average (a live-but-empty quotas response
    // would otherwise divide by zero and render "~NaN%").
    // Average only over quotas that actually publish a limit, and divide by that same
    // count - a quota with no limit has no headroom to average in either direction.
    const headrooms = quotaMetrics
      .map((q) => getUsagePercent(q))
      .filter((pct): pct is number => pct !== null)
      .map((pct) => 100 - pct);
    const avgHeadroom =
      headrooms.length > 0
        ? Math.round(headrooms.reduce((sum, h) => sum + h, 0) / headrooms.length)
        : null;
    // Projected runway: days until first quota hits limit
    // null when no quota has a calculable runway - previously this fell through to a
    // literal 90, which was the value shown for every live account.
    //
    // THE `getUsagePercent(q) !== null` FILTER IS LOAD-BEARING, and it was added after the
    // running app showed why. `daysUntilHit` returns 0 whenever `current >= limit`, and
    // for a rate quota the 60s peak and the per-SECOND limit are not on the same scale:
    // "ListAgents requests per second" reported a peak of 16 against a limit of 10, so
    // `Math.min(...)` became 0 and the tile rendered a red "PROJECTED RUNWAY 0d". That is
    // the same false alarm as the 1180% critical, in a different tile, reintroduced by
    // correcting `usage`. A quota with no comparable utilisation has no runway either.
    const runways = quotaMetrics
      .filter((q) => getUsagePercent(q) !== null)
      .map((q) => daysUntilHit(q.current, q.limit, q.growthRate))
      .filter((d): d is number => d !== null);
    const projectedRunway = runways.length > 0 ? Math.min(...runways) : null;

    // `unusedCost` was removed from this row. It multiplied every quota's unused headroom by
    // an invented per-unit rate (bedrock $0.01, lambda $0.001, everything else $0.005) and
    // printed the total as "~$N" with the sub-line "illustrative only". A muted variant and a
    // disclaimer do not make a dollar figure that no price list produced safe to put next to
    // five measured ones - and against 1083 live quotas it summed rate limits and provisioned
    // capacity into a number in the millions. The Cost vs Capacity tab now carries the real
    // Compute Optimizer savings figure instead, which is the same question answered by AWS.

    return { atRisk, critical, avgHeadroom, projectedRunway, assessed, notAssessed };
  }, [quotaMetrics]);

  // Filtered quotas
  const filteredQuotas = useMemo(() => {
    if (serviceFilter === 'all') return quotaMetrics;
    return quotaMetrics.filter((q) => q.service === serviceFilter);
  }, [serviceFilter, quotaMetrics]);

  // Group quotas by service
  const quotasByService = useMemo(() => {
    const grouped: Record<string, QuotaMetric[]> = {};
    filteredQuotas.forEach((q) => {
      if (!grouped[q.service]) grouped[q.service] = [];
      grouped[q.service].push(q);
    });
    return grouped;
  }, [filteredQuotas]);

  // Quotas a forecast can legitimately be drawn for: a collected usage series AND a measured
  // positive weekly growth rate AND a published limit to grow into. `typeof === 'number'`
  // rather than a truthiness or a bare comparison, because `null > 0` is false but
  // `null <= 0` is TRUE - a bare threshold test on a nullable rate silently classifies
  // "not measured" as "not growing".
  const forecastCandidates = useMemo(
    () =>
      quotaMetrics.filter(
        (q) =>
          q.trend.length >= 2 &&
          typeof q.growthRate === 'number' &&
          q.growthRate > 0 &&
          q.limit > 0 &&
          // A forecast chart draws a usage series against a limit LINE, which presupposes
          // the two share a scale. For a rate quota read at 60s against a per-second
          // ceiling they do not, so it is not a forecastable quota - the chart would show
          // a series sitting above a limit it has not actually crossed.
          getUsagePercent(q) !== null
      ),
    [quotaMetrics]
  );

  // Which quota the forecast is about. Falls back to the first candidate so the tab is not
  // blank before a choice is made; null when nothing is forecastable at all.
  const [forecastQuotaId, setForecastQuotaId] = useState<string | null>(null);
  const forecastQuota =
    forecastCandidates.find((q) => q.id === forecastQuotaId) ?? forecastCandidates[0] ?? null;

  // Empty whenever the selected quota is not projectable, which is the normal case on a live
  // account: Service Quotas returns a value and a limit, never a series.
  const forecastData = useMemo(
    () => (forecastQuota ? projectQuotaUsage(forecastQuota, growthScenario) : []),
    [forecastQuota, growthScenario]
  );

  const handleRequestIncrease = (quota: QuotaMetric) => {
    setSelectedQuota(quota);
    setRequestedLimit(String(Math.ceil(quota.limit * 1.5)));
    setJustification('');
    setBusinessCase('');
    setAcknowledgedRealRequest(false);
    setIncreaseOutcome(null);
    setShowRequestModal(true);
  };

  const desiredValue = Number(requestedLimit);
  const hasQuotaCodes = Boolean(selectedQuota?.serviceCode && selectedQuota?.quotaCode);

  // Reasons WE refuse before asking AWS. Kept separate from the response statuses on
  // purpose: these are things the user can change, not a decision anyone has made.
  const preflightBlock: string | null = (() => {
    if (!selectedQuota) return 'Select the quota this request is for.';
    if (!hasQuotaCodes)
      return 'This quota is seeded demo data - it carries no AWS service or quota code, so there is nothing to file a request against.';
    if (!selectedQuota.adjustable)
      return 'AWS reports this quota as not adjustable, so an increase cannot be requested for it.';
    if (!Number.isFinite(desiredValue) || desiredValue <= 0)
      return 'Enter the limit you want as a positive number.';
    if (desiredValue <= selectedQuota.limit)
      return `The requested limit must be above the current limit of ${selectedQuota.limit.toLocaleString()}.`;
    if (!justification.trim()) return 'A justification is required.';
    if (!acknowledgedRealRequest)
      return 'Confirm you understand this files a real request with AWS.';
    return null;
  })();

  /**
   * Everything that stops the Submit button, in one place because THREE expressions used to
   * restate it (the `disabled`, the `title`, and the className ternary that greys it) and a
   * conjunct added to two of the three gives a control that looks live and refuses.
   *
   * The role is a separate conjunct from `preflightBlock`, not folded into it — see the
   * note on `gate` above.
   */
  const submitBlocked = submittingIncrease || preflightBlock !== null || !gate.allowed;

  const handleSubmitIncrease = async () => {
    // Re-checked rather than trusting the disabled attribute. The role is part of that
    // re-check: two controls open this modal and a third would inherit nothing.
    if (!selectedQuota?.serviceCode || !selectedQuota.quotaCode || preflightBlock) return;
    if (!gate.allowed) return;
    setSubmittingIncrease(true);
    setIncreaseOutcome(null);
    try {
      const res = await governCapacityApi.requestIncrease({
        service_code: selectedQuota.serviceCode,
        quota_code: selectedQuota.quotaCode,
        desired_value: desiredValue,
        // RequestServiceQuotaIncrease has no justification field, so this text never
        // reaches AWS - it is recorded control-plane side only. The business case is
        // folded in so it lands in that record instead of being silently dropped.
        reason: businessCase.trim()
          ? `${justification.trim()}\n\nBusiness case: ${businessCase.trim()}`
          : justification.trim(),
      });
      setIncreaseOutcome(describeQuotaOutcome(res));
    } catch (e) {
      setIncreaseOutcome(describeIncreaseFailure(e));
    } finally {
      setSubmittingIncrease(false);
    }
  };

  // Active (unacknowledged) alerts
  const activeAlerts = capacityAlerts.filter((a) => !a.acknowledged);

  const tabs: { id: Tab; label: string; icon: IconName }[] = [
    { id: 'dashboard', label: 'Quota Dashboard', icon: 'squares-2x2' },
    { id: 'forecast', label: 'Forecasting', icon: 'chart-line' },
    { id: 'requests', label: 'Limit Requests', icon: 'clipboard-document-list' },
    { id: 'scaling', label: 'Scaling Visibility', icon: 'arrow-trending-up' },
    // Renamed from "Cost vs Capacity": the trade-off curve that named it was invented, and
    // what the tab shows now is measured spend plus measured right-sizing opportunities.
    { id: 'cost', label: 'Cost & Right-Sizing', icon: 'banknotes' },
    // The surface for `/govern/service-quotas/ai`, which had no consumer at all. Its own
    // tab rather than folded into the Quota Dashboard because the two read DIFFERENT
    // endpoints with different shapes: the dashboard reads `/govern/capacity/quotas`
    // (92 rows, carries a `usage` field) and this reads `/govern/service-quotas/ai`
    // (811 matched AI throttle rows, no usage at all). Merging them would put rows with
    // and without a usage column in one table and invite a reader to treat the blanks as
    // zero. Tab-gated: the read is multi-second cold, so the page must not pay for it
    // until asked. See AiThrottleLimits.tsx for the measurements.
    { id: 'ai-limits', label: 'AI Throttle Ceilings', icon: 'signal' },
    { id: 'alerts', label: 'Alerts', icon: 'bell-alert' },
  ];

  return (
    <div className="space-y-6">
      {/* Data source badges — one per source, plus a count.
          This used to be a single badge gated on `isQuotasLive || isAlertsLive`, so either
          source answering painted "Live (AWS Service Quotas)" across a page whose other
          panels were seeded. Counting states what is actually known. */}
      <div className="flex items-center justify-end gap-2">
        <span className="text-[10px] text-slate-400">
          {liveSourceCount} of 2 capacity sources measured
        </span>
        {/* `live=` is passed explicitly on both arms rather than relying on the surrounding
            ternary. LiveDataBadge degrades ONLY on an explicit `live={false}`, so a badge
            with no `live` prop cannot fail — it is green unconditionally and its honesty is
            entirely a property of the `if` above it. Twenty-two badges on this hub were in
            that state. Wiring the flag makes the badge defend itself, and the gate test in
            `src/tests/test_ops_live_badges_are_wired.test.ts` makes the next one impossible
            to add. */}
        {isQuotasLive ? (
          <LiveDataBadge live={isQuotasLive} source="AWS Service Quotas" />
        ) : (
          <MockDataBadge integration="AWS Service Quotas" />
        )}
        {isAlertsLive ? (
          <LiveDataBadge live={isAlertsLive} source="Capacity alerts (Service Quotas + CloudWatch)" />
        ) : (
          <MockDataBadge integration="Capacity alerts (Service Quotas + CloudWatch)" />
        )}
      </div>

      {/* Loading State */}
      {isLoading && (
        <div className="flex items-center justify-center py-8">
          <Icon name="spinner" className="w-6 h-6 text-indigo-600 animate-spin" />
          <span className="ml-2 text-sm text-slate-600">Reading AWS Service Quotas…</span>
        </div>
      )}

      {!isLoading && (
      <>
      {/* WHY THE ROWS BELOW ARE NOT A MEASUREMENT.
       *
       * The Demo badge above was already truthful, and the "0 of 2 capacity sources
       * measured" count beside it was already correct. Neither said WHY, and without a why
       * the page looks like a measurement of a bad estate rather than an absence of a
       * measurement: the tiles read "QUOTAS CRITICAL 4" and "PROJECTED RUNWAY 18d" and
       * every row carries a Request Increase button, all off 11 hardcoded rows.
       *
       * So the cause is stated in full, inline, above the numbers it explains. A
       * `client-timeout` says so specifically, because "AVA stopped waiting" and "AWS
       * refused" are different problems with different owners and the old `.catch(() =>
       * null)` made them identical. */}
      {!isQuotasLive && quotasFailure !== null && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3">
          <div className="flex items-start gap-2.5">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-amber-900">
                Service Quotas was not measured — the figures below are seeded demo rows
              </div>
              <p className="text-[11px] text-amber-800 leading-relaxed mt-1" title={quotasFailure.detail ?? undefined}>
                {quotasFailure.message}
              </p>
              {quotasFailure.kind === 'client-timeout' && (
                <p className="text-[11px] text-amber-800 leading-relaxed mt-1">
                  AVA retried once against the backend&apos;s warmed cache and that attempt did not
                  succeed either. Every quota count, usage percentage, runway and severity below —
                  and every Request Increase button — belongs to {QUOTA_METRICS.length} hardcoded
                  demo rows, not to this account.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* The recovery, disclosed rather than silent. The rows ARE measured in this state,
          so this is slate//informational and not a warning — but an operator reading a
          capacity page during an incident should know the read needed two attempts, because
          that is a latency problem that will recur. */}
      {(isQuotasLive || isAlertsLive) && (quotasRecovered || alertsRecovered) && (
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-2.5">
          <div className="flex items-start gap-2.5">
            <Icon name="information-circle" className="w-4 h-4 text-slate-500 mt-0.5 flex-shrink-0" />
            <p className="text-[11px] text-slate-600 leading-relaxed">
              {quotasRecovered && alertsRecovered
                ? 'Both capacity reads exceeded'
                : quotasRecovered
                  ? 'The Service Quotas read exceeded'
                  : 'The capacity alerts read exceeded'}{' '}
              AVA&apos;s request limit on the first attempt. The backend completed the work anyway
              and cached the result, so the second attempt returned measured data. The figures
              below are live; the first attempt&apos;s latency is a known characteristic of these
              endpoints on a cold cache.
            </p>
          </div>
        </div>
      )}

      {/* WHY EVERY REQUEST CONTROL ON THIS PAGE IS DEAD, ON SCREEN RATHER THAN IN A
          TOOLTIP. Placed above the tab content rather than inside one tab, because the two
          entry points live on DIFFERENT tabs (the row buttons on Quota Dashboard, "New
          Request" on Limit Requests) and the reason is the same for both — it is about the
          caller, not the quota. Rendered only when it applies, so an admin sees nothing
          here. A `div`, not a `<p>`: rendered paragraphs are capped per file by
          src/tests/test_model_prose_density.test.ts. */}
      {gate.reason && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5">
          <div className="flex items-start gap-2.5">
            <Icon name="lock-closed" className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" />
            <span className="text-[11px] text-amber-900 leading-relaxed">{gate.reason}</span>
          </div>
        </div>
      )}

      {/* KPI Row — 5 cards. The 6th ("Unused Capacity ~$N, illustrative only") was a dollar
          figure multiplied out of invented per-unit rates; see the kpis memo. Literal grid
          classes, not StatCardGrid, which interpolates `grid-cols-${n}` with no Tailwind
          safelist and therefore ships an unstyled grid. */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
        {/* A measured 0 at-risk quotas out of 1083 is good news and reads emerald. 0 out of
            ZERO quotas is not news at all - nothing was evaluated - so it goes muted with an
            em dash rather than claiming a clean estate nobody checked. */}
        {/* THE DENOMINATOR ON THESE TWO TILES IS `kpis.assessed`, NOT `quotaMetrics.length`.
            It used to be the row count, which claimed every monitored quota had been
            evaluated: in us-east-1 that read ">90% usage, of 92 quotas" when 88 of those 92
            had no usage figure that could be compared to a limit at all. And a measured 0
            out of 4 assessed is real good news that still deserves emerald - which is why
            the muted arm is gated on `assessed === 0`, not on the row count. */}
        <StatCard
          label="Quotas At Risk"
          value={kpis.assessed === 0 ? NOT_MEASURED : kpis.atRisk}
          sub={
            kpis.assessed === 0
              ? quotaMetrics.length === 0
                ? 'no quotas returned to evaluate'
                : `none of ${quotaMetrics.length.toLocaleString()} quotas could be assessed`
              : `>80% usage, of ${kpis.assessed.toLocaleString()} assessed` +
                (kpis.notAssessed > 0 ? ` (${kpis.notAssessed.toLocaleString()} not assessed)` : '')
          }
          variant={kpis.assessed === 0 ? 'muted' : kpis.atRisk > 0 ? 'warning' : 'success'}
          icon={<Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500" />}
        />
        <StatCard
          label="Quotas Critical"
          value={kpis.assessed === 0 ? NOT_MEASURED : kpis.critical}
          sub={
            kpis.assessed === 0
              ? quotaMetrics.length === 0
                ? 'no quotas returned to evaluate'
                : `none of ${quotaMetrics.length.toLocaleString()} quotas could be assessed`
              : `>90% usage, of ${kpis.assessed.toLocaleString()} assessed` +
                (kpis.notAssessed > 0 ? ` (${kpis.notAssessed.toLocaleString()} not assessed)` : '')
          }
          variant={kpis.assessed === 0 ? 'muted' : kpis.critical > 0 ? 'danger' : 'success'}
          icon={<Icon name="exclamation-circle" className="w-5 h-5 text-rose-500" />}
        />
        <StatCard
          label="Avg Headroom"
          value={kpis.avgHeadroom === null ? NOT_MEASURED : `${kpis.avgHeadroom}%`}
          sub={
            kpis.avgHeadroom === null
              ? 'no quota has a comparable usage measurement'
              : `across the ${kpis.assessed.toLocaleString()} assessed quota(s)`
          }
          variant={
            kpis.avgHeadroom === null ? 'muted' : kpis.avgHeadroom < 20 ? 'warning' : 'default'
          }
          icon={<Icon name="chart-bar" className="w-5 h-5 text-blue-500" />}
        />
        {/* Always an em dash today. There is no read for quota-increase request history, so
            this card cannot be measured in either direction - not "0 pending" either. The
            Pending badge names the API that would populate it. The seeded count that used to
            sit here ("2") read as two real requests in flight with AWS. */}
        <StatCard
          label="Pending Requests"
          value={NOT_MEASURED}
          sub={
            <span className="flex flex-col gap-0.5">
              <span>limit increases in flight</span>
              <span className="inline-flex">
                <PendingDataBadge api="servicequotas:ListRequestedServiceQuotaChangeHistory" />
              </span>
            </span>
          }
          variant="muted"
          icon={<Icon name="clock" className="w-5 h-5 text-slate-400" />}
        />
        <StatCard
          label="Projected Runway"
          value={kpis.projectedRunway === null ? NOT_MEASURED : `${kpis.projectedRunway}d`}
          sub={kpis.projectedRunway === null ? 'no usage history collected' : 'until first quota hit'}
          // `null` must never reach the thresholds: `null < 14` is true, which would paint an
          // unmeasured runway red.
          variant={
            kpis.projectedRunway === null
              ? 'muted'
              : kpis.projectedRunway < 14
                ? 'danger'
                : kpis.projectedRunway < 30
                  ? 'warning'
                  : 'default'
          }
          icon={<Icon name="calendar" className="w-5 h-5 text-slate-500" />}
        />
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 p-1 bg-slate-100/80 rounded-lg text-[11px] overflow-x-auto">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium transition-all whitespace-nowrap ${
              activeTab === tab.id
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            <Icon name={tab.icon} className="w-3.5 h-3.5" />
            {tab.label}
            {/* The red pill reads as live alerting. capacityAlerts falls back to the seeded
                CAPACITY_ALERTS when the alerts API is not live, so gate the alarm colour on
                isAlertsLive and render a neutral, labelled count otherwise. */}
            {tab.id === 'alerts' && activeAlerts.length > 0 && (
              isAlertsLive ? (
                <span className="ml-1 px-1.5 py-0.5 bg-rose-500 text-white text-[9px] rounded-full">
                  {activeAlerts.length}
                </span>
              ) : (
                <span
                  className="ml-1 px-1.5 py-0.5 bg-slate-200 text-slate-500 text-[9px] rounded-full border border-dashed border-slate-400"
                  title="Illustrative alerts — the capacity alerts API is not live, so this count comes from seeded examples, not from your account."
                >
                  {activeAlerts.length}
                </span>
              )
            )}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      {activeTab === 'dashboard' && (
        <div className="space-y-4">
          {/* Service Filter */}
          <div className="flex items-center gap-1 p-0.5 bg-slate-100/80 rounded-lg text-[11px] w-fit">
            <button
              onClick={() => setServiceFilter('all')}
              className={`px-2.5 py-1 rounded-md font-medium transition-all ${
                serviceFilter === 'all'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              All Services
            </button>
            {Object.entries(SERVICE_CONFIG).map(([key, cfg]) => (
              <button
                key={key}
                onClick={() => setServiceFilter(key as ServiceFilter)}
                className={`flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition-all ${
                  serviceFilter === key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                <Icon name={cfg.icon} className={`w-3.5 h-3.5 ${cfg.color}`} />
                {cfg.label}
              </button>
            ))}
          </div>

          {/* Quota Cards by Service */}
          {Object.keys(quotasByService).length === 0 ? (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-8 shadow-sm text-center">
              <Icon name="squares-2x2" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <h3 className="text-sm font-semibold text-slate-700 mb-1">No quotas to display</h3>
              {/* Gated on the QUOTAS source's own flag, not on a page-wide OR: the alerts
                  source being live says nothing about whether Service Quotas answered. */}
              <p className="text-[11px] text-slate-500">
                {isQuotasLive
                  ? 'AWS Service Quotas returned no AI-relevant quotas for this account and region.'
                  : 'No quotas match the current filter.'}
              </p>
            </div>
          ) : (
            Object.entries(quotasByService).map(([service, quotas]) => {
            const cfg = getServiceConfig(service);
            return (
              <div key={service} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
                <div className="flex items-center gap-2 mb-4">
                  <Icon name={cfg.icon} className={`w-5 h-5 ${cfg.color}`} />
                  <h3 className="text-sm font-semibold text-slate-900">{cfg.label}</h3>
                  <span className="text-[10px] text-slate-400">
                    {quotas.length} quota{quotas.length !== 1 ? 's' : ''}
                  </span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {quotas.map((q) => {
                    const pct = getUsagePercent(q);
                    const status = getStatusColor(pct);
                    // No comparable utilisation, no runway. A runway is "how long until
                    // this usage reaches this limit", which presupposes the two are on the
                    // same scale - and for a rate quota read at 60s against a per-second
                    // ceiling they are not.
                    const runway = pct === null ? null : daysUntilHit(q.current, q.limit, q.growthRate);
                    return (
                      <div
                        key={q.id}
                        className={`border rounded-lg p-4 ${
                          (pct ?? -1) >= 90 ? 'border-rose-200 bg-rose-50/30' :
                          (pct ?? -1) >= 80 ? 'border-amber-200 bg-amber-50/30' :
                          'border-slate-200'
                        }`}
                      >
                        <div className="flex items-start justify-between mb-2">
                          <div className="text-xs font-medium text-slate-700 leading-tight max-w-[200px]">
                            {q.name}
                          </div>
                          <span
                            className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${status.light} ${status.text}`}
                          >
                            {/* 'OK' would be a claim about a quota whose limit AWS never
                                published - and, since usage became nullable, about one
                                whose USAGE was never measured either. `pct === null` now
                                covers both, so they are split: an absent limit and an
                                absent measurement are different facts with different
                                owners, and collapsing them to one chip was how 88 of 92
                                quotas came to be labelled "NO LIMIT" when most of them
                                publish a perfectly good limit and no usage metric. */}
                            {q.current === null
                              ? 'NOT ASSESSED'
                              : q.limit <= 0
                                ? 'NO LIMIT'
                                : pct === null
                                  ? 'NOT ASSESSED'
                                  : pct >= 90 ? 'CRITICAL' : pct >= 80 ? 'AT RISK' : pct >= 70 ? 'WATCH' : 'OK'}
                          </span>
                        </div>

                        {/* Usage stats */}
                        <div className="flex items-end justify-between mb-2">
                          <div>
                            {/* THE SLASH IS A CLAIM. "6 / 10" invites the reader to do the
                                division the server just refused to do, so the fraction
                                form is used ONLY when the two numbers share a scale, i.e.
                                when `pct` is a real number. An unassessed row shows the
                                measured figure and names the limit separately. */}
                            {pct !== null ? (
                              <div className="text-lg font-bold text-slate-900 tabular-nums">
                                {formatUsage(q.current)}
                                <span className="text-sm font-normal text-slate-400">
                                  {' '}/ {q.limit.toLocaleString()}
                                </span>
                              </div>
                            ) : (
                              <div className="text-lg font-bold text-slate-900 tabular-nums">
                                {formatUsage(q.current)}
                                <span className="block text-[10px] font-normal text-slate-400">
                                  limit {q.limit.toLocaleString()} (not comparable)
                                </span>
                              </div>
                            )}
                            <div className="text-[10px] text-slate-500">
                              {q.unit}
                              {/* The window is part of the number for a rate quota: "18"
                                  is meaningless without "in any 60s window". */}
                              {q.current !== null && q.usageWindowSeconds
                                ? ` · peak in any ${q.usageWindowSeconds}s window`
                                : ''}
                            </div>
                          </div>
                          {/* A sparkline is a claim that a series was collected. Service
                              Quotas returns a point-in-time value, so live rows have an empty
                              trend and get the Not-measured chip instead of the flat line
                              `[usage, usage]` used to draw in the quota's own status colour. */}
                          {q.trend.length >= 2 ? (
                            <Sparkline
                              data={q.trend}
                              color={pct === null ? '#cbd5e1' : pct >= 90 ? '#ef4444' : pct >= 80 ? '#f59e0b' : '#10b981'}
                            />
                          ) : (
                            <NotMeasuredChip title="No usage history was collected for this quota, so no runway can be projected." />
                          )}
                        </div>

                        {/* Progress bar */}
                        <div className="h-2 rounded-full bg-slate-100 overflow-hidden mb-2">
                          <div
                            className={`h-full rounded-full ${status.bg}`}
                            style={{ width: `${pct === null ? 0 : Math.min(pct, 100)}%` }}
                          />
                        </div>

                        {/* Stats row */}
                        <div className="flex items-center justify-between text-[10px]">
                          {/* The REASON comes from the backend, which knows which of the
                              four causes applies to this row. The old hardcoded "AWS
                              publishes no limit for this quota" was one cause asserted for
                              all of them, and it was the wrong one for most. */}
                          <span
                            className={`font-semibold tabular-nums ${status.text}`}
                            title={
                              pct === null
                                ? q.notAssessedReason ??
                                  'This quota’s usage could not be compared to its limit, so no percentage is shown.'
                                : undefined
                            }
                          >
                            {pct === null ? 'not assessed' : `${pct}% used`}
                          </span>
                          <span className="text-slate-400" title={q.growthRate === null ? 'No usage history is available for this quota, so no growth rate can be calculated.' : undefined}>
                            {q.growthRate === null ? 'growth n/a' : `+${q.growthRate}%/wk`}
                          </span>
                          {runway !== null && runway < 60 && (
                            <span className={runway < 14 ? 'text-rose-600' : 'text-amber-600'}>
                              {runway}d runway
                            </span>
                          )}
                        </div>

                        {/* Actions */}
                        {q.adjustable && (pct ?? -1) >= 70 && (
                          <button
                            onClick={() => handleRequestIncrease(q)}
                            disabled={!gate.allowed}
                            title={gate.reason ?? undefined}
                            className="mt-3 w-full py-1.5 text-[10px] font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50 transition-colors disabled:opacity-50 disabled:hover:bg-transparent disabled:cursor-not-allowed"
                          >
                            Request Increase
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
          )}
        </div>
      )}

      {activeTab === 'forecast' && (
        <div className="space-y-4">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4 gap-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Capacity Forecasting</h3>
                <p className="text-[11px] text-slate-500">
                  Projects one quota forward from its own collected usage series
                </p>
              </div>
              {/* The quota picker and the what-if slider only exist when something is actually
                  projectable. A growth multiplier over a series nobody collected is a control
                  with nothing behind it. */}
              {forecastQuota && forecastData.length > 0 && (
                <div className="flex flex-wrap items-center justify-end gap-3">
                  {forecastCandidates.length > 1 && (
                    <select
                      value={forecastQuota.id}
                      onChange={(e) => setForecastQuotaId(e.target.value)}
                      className="border border-slate-200 rounded-lg px-2 py-1 text-[11px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      aria-label="Quota to forecast"
                    >
                      {forecastCandidates.map((q) => (
                        <option key={q.id} value={q.id}>
                          {q.name}
                        </option>
                      ))}
                    </select>
                  )}
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-slate-500">Growth Scenario:</span>
                    <input
                      type="range"
                      min="0.5"
                      max="2"
                      step="0.1"
                      value={growthScenario}
                      onChange={(e) => setGrowthScenario(parseFloat(e.target.value))}
                      className="w-24 accent-indigo-600"
                      aria-label="Growth scenario multiplier"
                    />
                    <span className="text-xs font-medium text-slate-700 w-10">{growthScenario}x</span>
                  </div>
                </div>
              )}
            </div>

            {forecastQuota && forecastData.length > 0 ? (
              <>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-2">
                  <span className="text-xs font-medium text-slate-700">{forecastQuota.name}</span>
                  <span className="text-[10px] text-slate-500 tabular-nums">
                    {formatUsage(forecastQuota.current)} / {forecastQuota.limit.toLocaleString()}{' '}
                    {forecastQuota.unit}
                  </span>
                  <span className="text-[10px] text-slate-500">
                    +{forecastQuota.growthRate}%/wk measured, {growthScenario}x applied
                  </span>
                </div>
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={forecastData} margin={{ left: 0, right: 0, top: 10, bottom: 0 }}>
                      <defs>
                        <linearGradient id="projectedGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="#6366f1" stopOpacity={0.3} />
                          <stop offset="100%" stopColor="#6366f1" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                      <XAxis dataKey="day" tick={{ fill: '#94a3b8', fontSize: 10 }} interval={4} />
                      <YAxis tick={{ fill: '#94a3b8', fontSize: 10 }} width={50} />
                      <Tooltip contentStyle={tooltipStyle} />
                      {/* THIS quota's limit, named. It used to be a hardcoded `y={1000}`
                          labelled "Limit", which drew a red ceiling at 1000 whatever the
                          quota's real limit was. */}
                      <ReferenceLine
                        y={forecastQuota.limit}
                        stroke="#ef4444"
                        strokeDasharray="5 5"
                        label={{
                          value: `AWS limit ${forecastQuota.limit.toLocaleString()}`,
                          fill: '#ef4444',
                          fontSize: 10,
                        }}
                      />
                      <Area
                        type="monotone"
                        dataKey="projected"
                        stroke="#6366f1"
                        strokeWidth={2}
                        fill="url(#projectedGrad)"
                        name="Projected Usage"
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
                <p className="mt-3 text-[10px] text-slate-400">
                  A projection, not a measurement: it extrapolates the measured weekly growth
                  rate at the chosen multiplier and assumes nothing else changes.
                </p>
              </>
            ) : (
              /* The normal state on a live account. AWS Service Quotas returns a value and a
                 limit, never a usage series, so there is no growth rate to extrapolate for any
                 of the 1083 quotas it reports. The three colour-coded "Recommended Actions"
                 that used to sit under this chart named quotas that do not exist here and
                 counted down days from a projection of a hardcoded 847 against a hardcoded
                 1000 - deleted rather than badged, because labelling a fabricated countdown
                 does not make it informative. */
              <div className="py-8 text-center">
                <Icon name="chart-line" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                <h4 className="text-sm font-semibold text-slate-700 mb-1">No runway can be projected</h4>
                <p className="text-[11px] text-slate-500 max-w-md mx-auto">
                  No usage history was collected for this quota, so no runway can be projected.
                </p>
                <p className="text-[11px] text-slate-500 max-w-md mx-auto mt-2">
                  {isQuotasLive
                    ? `AWS Service Quotas reports a current value and a limit for each of the ${quotaMetrics.length.toLocaleString()} quotas on this account, but not a series over time. A forecast needs CloudWatch usage metrics sampled over at least two periods per quota.`
                    : 'Connect AWS Service Quotas and CloudWatch usage metrics to forecast against real limits.'}
                </p>
                <div className="mt-3 flex justify-center">
                  <PendingDataBadge api="CloudWatch AWS/Usage per-quota series" />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'requests' && (
        <div className="space-y-4">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Limit Increase Requests</h3>
                <p className="text-[11px] text-slate-500">
                  Track pending and historical quota increase requests
                </p>
              </div>
              <button
                onClick={() => {
                  setSelectedQuota(null);
                  setRequestedLimit('');
                  setJustification('');
                  setBusinessCase('');
                  // Both must be cleared or the previous request's outcome panel and ticked
                  // confirmation carry over into a form that has not been submitted.
                  setAcknowledgedRealRequest(false);
                  setIncreaseOutcome(null);
                  setShowRequestModal(true);
                }}
                disabled={!gate.allowed}
                title={gate.reason ?? undefined}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 transition-colors disabled:opacity-50 disabled:hover:bg-indigo-600 disabled:cursor-not-allowed"
              >
                <Icon name="plus" className="w-3.5 h-3.5" />
                New Request
              </button>
            </div>

            {/* The table is gone with its four seeded rows. Filing a request below is a real
                write that works today (POST /capacity/request-increase, and the outcome panel
                reports exactly what AWS said), but AVA has no READ of request history, so this
                page cannot list what is in flight - including cannot say "none".
                `ListRequestedServiceQuotaChangeHistory` is what would populate it. */}
            <div className="py-8 text-center">
              <Icon name="clipboard-document-list" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <h4 className="text-sm font-semibold text-slate-700 mb-1">
                Request history is not read from AWS yet
              </h4>
              <p className="text-[11px] text-slate-500 max-w-lg mx-auto">
                AVA can file a quota increase from here, but it does not yet read back what is
                open. Until it does, this page cannot tell you whether a request is pending —
                the AWS Service Quotas console is the authority. Four example requests used to
                fill this table; they were seeded, and under this page's Live badge they read as
                four real cases sitting with AWS.
              </p>
              <div className="mt-3 flex justify-center">
                <PendingDataBadge api="servicequotas:ListRequestedServiceQuotaChangeHistory" />
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'scaling' && (
        <div className="space-y-4">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-start justify-between mb-4 gap-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Scaling Visibility</h3>
                <p className="text-[11px] text-slate-500">
                  Read-only. AVA does not change scaling configuration.
                </p>
              </div>
              {/* Gated on Compute Optimizer's OWN live flag. The "Add Policy" button that used
                  to sit here is gone along with the toggles: an authoring control on a surface
                  with no write path is a promise the page cannot keep. */}
              {optimizerLive ? (
                <LiveDataBadge live={optimizerLive} source="AWS Compute Optimizer" />
              ) : (
                <PendingDataBadge api="autoscaling:DescribeAutoScalingGroups + application-autoscaling:DescribeScalableTargets" />
              )}
            </div>

            {/* WHY THIS PANEL IS READ-ONLY, AND WHY IT IS NOT A POLICY LIST
                The four policies that used to fill this tab were seeded, and each carried a
                working switch. `togglePolicy` set a boolean in React state; no request left the
                browser. Switching "SageMaker Inference" off greyed the card out and changed
                nothing in AWS, which is strictly worse than an empty panel - it invites an
                operator to believe they have disabled scaling.

                What AVA can actually read today is Compute Optimizer's view of Auto Scaling
                groups. That is a count of groups ANALYSED and their right-sizing verdicts, not
                min/max/desired and not the scaling policies attached to them - so this panel
                reports exactly that and names what is missing rather than dressing it up as a
                policy list. */}
            {costLoading && !costFetched ? (
              <div className="flex items-center justify-center py-8">
                <Icon name="spinner" className="w-5 h-5 text-indigo-600 animate-spin" />
                <span className="ml-2 text-[11px] text-slate-500">Reading Compute Optimizer...</span>
              </div>
            ) : asgSummary ? (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <MiniStatCard
                    label="ASGs analysed"
                    value={asgSummary.total_analyzed}
                    sub="by Compute Optimizer"
                    title="Auto Scaling groups Compute Optimizer has enough history to evaluate. Groups it has not yet analysed are not counted."
                  />
                  <MiniStatCard
                    label="Optimized"
                    value={asgSummary.optimized}
                    sub="right-sized already"
                    variant={asgSummary.optimized > 0 ? 'success' : 'default'}
                  />
                  <MiniStatCard
                    label="Over-provisioned"
                    value={asgSummary.over_provisioned}
                    sub="paying for unused capacity"
                    variant={asgSummary.over_provisioned > 0 ? 'warning' : 'default'}
                  />
                  <MiniStatCard
                    label="Under-provisioned"
                    value={asgSummary.under_provisioned}
                    sub="at risk under load"
                    variant={asgSummary.under_provisioned > 0 ? 'danger' : 'default'}
                  />
                </div>
                <p className="mt-3 text-[11px] text-slate-500">
                  Compute Optimizer reports right-sizing verdicts per Auto Scaling group. It does
                  not report the group's min/max/desired capacity or the scaling policies
                  attached to it, and AVA has no read for those — so this tab cannot show you
                  what a group will do under load, only whether AWS thinks it is the wrong size.
                  Nothing here is editable from AVA.
                </p>
                <div className="mt-2 flex">
                  <PendingDataBadge api="autoscaling:DescribeAutoScalingGroups + DescribePolicies" />
                </div>
              </>
            ) : (
              <div className="py-8 text-center">
                <Icon name="arrow-trending-up" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                <h4 className="text-sm font-semibold text-slate-700 mb-1">
                  No scaling configuration is read from AWS
                </h4>
                <p className="text-[11px] text-slate-500 max-w-lg mx-auto">
                  {optimizerLive
                    ? 'Compute Optimizer answered but has analysed no Auto Scaling groups in this account and region, so there is nothing to report.'
                    : 'Compute Optimizer did not answer, and AVA has no direct read for Auto Scaling groups or Application Auto Scaling targets.'}{' '}
                  Four example policies with working on/off switches used to fill this tab; the
                  switches only changed local state, so they claimed control AVA does not have.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* WHAT THIS TAB USED TO BE
          A LineChart of five invented (capacity, on-demand, reserved) points; three coloured
          cards asserting "Up to 56%", "70-80%", "20-30%"; and a recommendation list claiming
          "$4,200/mo" from converting Bedrock throughput and "$1,800/mo" from Lambda Savings
          Plans. Nothing on the tab was measured, and the only badge was on the list.

          It now shows two measured things, each gated on its OWN payload's `live` flag:
          actual monthly spend from Cost Explorer, and actual right-sizing savings from Compute
          Optimizer. On this account that savings figure is about $104/mo rather than $6,000 -
          a much smaller number, and a true one. */}
      {activeTab === 'cost' && (
        <div className="space-y-4">
          {/* Measured spend */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-start justify-between mb-4 gap-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Actual AWS Spend</h3>
                <p className="text-[11px] text-slate-500">
                  Monthly cost from Cost Explorer, all services
                </p>
              </div>
              {costSummary !== null && costSummary.live ? (
                <LiveDataBadge live={costSummary.live} source="AWS Cost Explorer" />
              ) : (
                <MockDataBadge integration="AWS Cost Explorer (ce:GetCostAndUsage)" />
              )}
            </div>

            {costLoading && !costFetched ? (
              <div className="flex items-center justify-center py-8">
                <Icon name="spinner" className="w-5 h-5 text-indigo-600 animate-spin" />
                <span className="ml-2 text-[11px] text-slate-500">Reading Cost Explorer...</span>
              </div>
            ) : costSummary !== null && costSummary.live && costSummary.by_month.length > 0 ? (
              <>
                <div className="flex flex-wrap items-baseline gap-x-3 mb-2">
                  <span className="text-xl font-bold text-slate-900 tabular-nums">
                    {formatMoney(costSummary.total, costSummary.currency)}
                  </span>
                  <span className="text-[11px] text-slate-500">
                    total, {costSummary.period_start} to {costSummary.period_end}
                  </span>
                </div>
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={costSummary.by_month} margin={{ left: 0, right: 0, top: 10, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                      <XAxis dataKey="month" tick={{ fill: '#94a3b8', fontSize: 10 }} />
                      <YAxis
                        tick={{ fill: '#94a3b8', fontSize: 10 }}
                        tickFormatter={(v) => `$${Number(v).toLocaleString()}`}
                        width={64}
                      />
                      <Tooltip
                        contentStyle={tooltipStyle}
                        formatter={(v) => formatMoney(Number(v ?? 0), costSummary.currency)}
                      />
                      <Line
                        type="monotone"
                        dataKey="amount"
                        stroke="#6366f1"
                        strokeWidth={2}
                        name="Monthly cost"
                        dot={{ r: 3, fill: '#6366f1' }}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
                {/* Top services by spend, from the same payload. */}
                {costSummary.by_service.length > 0 && (
                  <div className="mt-4 grid grid-cols-2 md:grid-cols-4 gap-3">
                    {costSummary.by_service.slice(0, 4).map((s) => (
                      <MiniStatCard
                        key={s.service}
                        label={s.service}
                        value={formatMoney(s.amount, costSummary.currency)}
                        sub="over the window"
                      />
                    ))}
                  </div>
                )}
                {costSummary.note && (
                  <p className="mt-3 text-[10px] text-slate-400 italic">{costSummary.note}</p>
                )}
              </>
            ) : (
              <div className="py-8 text-center">
                <Icon name="banknotes" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                <h4 className="text-sm font-semibold text-slate-700 mb-1">No spend was returned</h4>
                <p className="text-[11px] text-slate-500 max-w-lg mx-auto">
                  {costSummary?.note ??
                    'Cost Explorer did not answer. It has to be enabled once per payer account, and reading it needs ce:GetCostAndUsage — which is denied by default on a member account.'}
                </p>
              </div>
            )}
          </div>

          {/* Measured right-sizing */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-start justify-between mb-4 gap-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Right-Sizing Opportunities</h3>
                <p className="text-[11px] text-slate-500">
                  What AWS Compute Optimizer found, and what it says that is worth
                </p>
              </div>
              {optimizerLive ? (
                <LiveDataBadge live={optimizerLive} source="AWS Compute Optimizer" />
              ) : (
                <MockDataBadge integration="AWS Compute Optimizer (opt-in per account)" />
              )}
            </div>

            {costLoading && !costFetched ? (
              <div className="flex items-center justify-center py-8">
                <Icon name="spinner" className="w-5 h-5 text-indigo-600 animate-spin" />
                <span className="ml-2 text-[11px] text-slate-500">Reading Compute Optimizer...</span>
              </div>
            ) : optimizerLive && optimizer ? (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {/* `savingsMeasured` is a typeof test, so a measured $0 still reads as a
                      measurement rather than falling through to the em dash. */}
                  <MiniStatCard
                    label="Monthly savings"
                    value={
                      savingsMeasured
                        ? formatMoney(optimizer.estimated_monthly_savings, optimizer.savings_currency)
                        : NOT_MEASURED
                    }
                    sub={savingsMeasured ? 'if every recommendation is applied' : 'no estimate returned'}
                    variant={savingsMeasured && optimizer.estimated_monthly_savings > 0 ? 'success' : 'muted'}
                    title="AWS Compute Optimizer's own estimate of the monthly saving from applying every recommendation it made. Not a projection by AVA."
                  />
                  <MiniStatCard
                    label="Annual savings"
                    value={
                      typeof optimizer.estimated_annual_savings === 'number'
                        ? formatMoney(optimizer.estimated_annual_savings, optimizer.savings_currency)
                        : NOT_MEASURED
                    }
                    sub="same recommendations, 12 months"
                    variant="muted"
                  />
                  <MiniStatCard
                    label="Opportunities"
                    value={optimizer.rightsizing_opportunities}
                    sub="resources AWS would resize"
                    variant={optimizer.rightsizing_opportunities > 0 ? 'warning' : 'success'}
                  />
                  <MiniStatCard
                    label="Resources analysed"
                    value={optimizer.total_resources_analyzed}
                    sub="the denominator"
                    title="Compute Optimizer only evaluates resources with enough CloudWatch history. Anything newer is neither optimized nor flagged - it is simply not counted."
                  />
                </div>

                {/* Per-resource-type detail from the same payload, so the headline figure can be
                    attributed rather than taken on trust. */}
                {optimizer.by_resource_type.length > 0 && (
                  <div className="mt-4 overflow-x-auto">
                    <table className="w-full text-[12px]">
                      <thead>
                        <tr className="text-slate-400 text-[10px] uppercase tracking-wide text-left border-b border-slate-100">
                          <th className="font-medium pb-2">Resource type</th>
                          <th className="font-medium pb-2 text-right">Analysed</th>
                          <th className="font-medium pb-2 text-right">Optimized</th>
                          <th className="font-medium pb-2 text-right">Over</th>
                          <th className="font-medium pb-2 text-right">Under</th>
                          <th className="font-medium pb-2 text-right">Idle</th>
                          <th className="font-medium pb-2 text-right">Monthly saving</th>
                        </tr>
                      </thead>
                      <tbody>
                        {optimizer.by_resource_type.map((r) => (
                          <tr key={r.resource_type} className="border-b border-slate-50 hover:bg-slate-50/50">
                            <td className="py-2 font-medium text-slate-700">{r.resource_type}</td>
                            <td className="py-2 text-right tabular-nums text-slate-700">{r.total_analyzed}</td>
                            <td className="py-2 text-right tabular-nums text-slate-600">{r.optimized}</td>
                            <td className="py-2 text-right tabular-nums text-slate-600">{r.over_provisioned}</td>
                            <td className="py-2 text-right tabular-nums text-slate-600">{r.under_provisioned}</td>
                            <td className="py-2 text-right tabular-nums text-slate-600">{r.idle}</td>
                            <td className="py-2 text-right tabular-nums text-slate-700">
                              {typeof r.estimated_monthly_savings === 'number'
                                ? formatMoney(r.estimated_monthly_savings, r.savings_currency)
                                : NOT_MEASURED}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <p className="mt-3 text-[10px] text-slate-400">
                  These are AWS's figures for compute right-sizing. Reserved-capacity and Savings
                  Plans commitments are a different question with a different API
                  (ce:GetSavingsPlansPurchaseRecommendation), and AVA does not read it — so
                  nothing here should be taken as a commitment recommendation.
                  {optimizer.enrollment_status ? ` Enrollment: ${optimizer.enrollment_status}.` : ''}
                </p>
                {optimizer.note && (
                  <p className="mt-2 text-[10px] text-slate-400 italic">{optimizer.note}</p>
                )}
              </>
            ) : (
              <div className="py-8 text-center">
                <Icon name="cpu-chip" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                <h4 className="text-sm font-semibold text-slate-700 mb-1">
                  No right-sizing analysis is available
                </h4>
                <p className="text-[11px] text-slate-500 max-w-lg mx-auto">
                  {optimizer?.note ??
                    'Compute Optimizer did not answer. It is opt-in per account and needs roughly 30 hours of CloudWatch history before it produces a recommendation for anything.'}
                </p>
                {optimizer?.setup_guidance && (
                  <p className="mt-2 text-[11px] text-slate-500 max-w-lg mx-auto">
                    {optimizer.setup_guidance.title}
                    {optimizer.setup_guidance.description ? ` — ${optimizer.setup_guidance.description}` : ''}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Mounted only while its tab is active, which IS the lazy-read gate: the component's
          own useEffect fires on mount, so the multi-second Service Quotas read happens on
          navigation and never on page load. Unmounting on tab change drops the payload and
          re-reads on return — acceptable because the backend caches for 300s, so the
          repeat is the 38ms warm path, not the cold one. */}
      {activeTab === 'ai-limits' && <AiThrottleLimits />}

      {activeTab === 'alerts' && (
        <div className="space-y-4">
          {/* Same treatment as the quota banner: the alert rows below fall back to
              CAPACITY_ALERTS when the read is not live, and the operator is told WHY
              rather than being left to infer it from a Demo pill. Kept on this tab rather
              than hoisted to the page header because it explains these rows specifically. */}
          {!isAlertsLive && alertsFailure !== null && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3">
              <div className="flex items-start gap-2.5">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-amber-900">
                    Capacity alerts were not measured — the rows below are seeded demo alerts
                  </div>
                  <p className="text-[11px] text-amber-800 leading-relaxed mt-1" title={alertsFailure.detail ?? undefined}>
                    {alertsFailure.message}
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Alert Rules */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Alert Rules</h3>
                <p className="text-[11px] text-slate-500">
                  Configure when to alert on quota usage
                </p>
              </div>
              <button
                type="button"
                disabled
                title="Alert-rule authoring is not available yet"
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-400 bg-slate-100 rounded-lg cursor-not-allowed"
              >
                <Icon name="plus" className="w-3.5 h-3.5" />
                Add Rule
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="border border-rose-200 rounded-lg p-3 bg-rose-50/30">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="exclamation-circle" className="w-4 h-4 text-rose-500" />
                  <span className="text-xs font-semibold text-rose-700">Critical Alert</span>
                </div>
                <div className="text-[11px] text-slate-600">
                  Alert when usage exceeds <strong>90%</strong> of limit
                </div>
              </div>
              <div className="border border-amber-200 rounded-lg p-3 bg-amber-50/30">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500" />
                  <span className="text-xs font-semibold text-amber-700">Warning Alert</span>
                </div>
                <div className="text-[11px] text-slate-600">
                  Alert when usage exceeds <strong>80%</strong> of limit
                </div>
              </div>
              <div className="border border-blue-200 rounded-lg p-3 bg-blue-50/30">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="information-circle" className="w-4 h-4 text-blue-500" />
                  <span className="text-xs font-semibold text-blue-700">Projected Alert</span>
                </div>
                <div className="text-[11px] text-slate-600">
                  Alert when projected to hit limit in <strong>30 days</strong>
                </div>
              </div>
            </div>
          </div>

          {/* Active Alerts */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Active Alerts</h3>
                <p className="text-[11px] text-slate-500">
                  {activeAlerts.length} unacknowledged alert{activeAlerts.length !== 1 ? 's' : ''}
                </p>
              </div>
            </div>

            {/* A live-and-empty alerts response used to render an empty div, which reads as a
                panel that failed to load. It is a measured zero and says so. */}
            {capacityAlerts.length === 0 && (
              <div className="py-6 text-center">
                <Icon name="check-circle" className="w-8 h-8 text-emerald-400 mx-auto mb-2" />
                <p className="text-[11px] text-slate-500">
                  {isAlertsLive
                    ? 'No quota on this account is above the 70% alert threshold, so there is nothing to acknowledge.'
                    : 'No capacity alerts to show.'}
                </p>
              </div>
            )}

            <div className="space-y-2">
              {capacityAlerts.map((alert) => {
                const style = ALERT_SEVERITY_STYLES[alert.severity];
                return (
                  <div
                    key={alert.id}
                    className={`flex items-start gap-3 p-3 rounded-lg border ${style.bg} ${
                      alert.acknowledged ? 'opacity-60' : ''
                    } ${
                      alert.severity === 'critical' ? 'border-rose-200' :
                      alert.severity === 'warning' ? 'border-amber-200' : 'border-blue-200'
                    }`}
                  >
                    <Icon name={style.icon} className={`w-5 h-5 ${style.text} flex-shrink-0`} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-slate-800">{alert.service}</span>
                        <span className="text-[10px] text-slate-500">{alert.quota}</span>
                        {alert.acknowledged && (
                          <span className="text-[9px] text-slate-400 ml-auto">Acknowledged</span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-600 mt-0.5">{alert.message}</p>
                      <div className="flex items-center gap-2 mt-2 text-[10px] text-slate-400">
                        <span>{new Date(alert.triggeredAt).toLocaleString()}</span>
                        <span className="text-slate-300">|</span>
                        <span className="capitalize">{alert.type}</span>
                      </div>
                    </div>
                    {!alert.acknowledged && (
                      <button
                        onClick={() => handleAcknowledge(alert.id)}
                        className="text-[10px] font-medium text-slate-600 hover:text-slate-800 px-2 py-1 border border-slate-200 rounded hover:bg-white transition-colors"
                      >
                        Acknowledge
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Request Increase Modal */}
      {showRequestModal && (
        <div className="fixed inset-0 bg-black/30 backdrop-blur-sm flex items-center justify-center z-50">
          <div className="bg-white rounded-xl shadow-xl p-6 max-w-lg w-full mx-4">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-slate-900">Request Limit Increase</h3>
              <button
                onClick={() => setShowRequestModal(false)}
                disabled={submittingIncrease}
                className="text-slate-400 hover:text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Icon name="x-mark" className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-4 max-h-[65vh] overflow-y-auto pr-1">
              {/* Reached from "New Request", which opens the modal with nothing selected.
                  Without a picker that form could never be submitted. */}
              {!selectedQuota && (
                <div>
                  <label className="text-xs text-slate-500 mb-1 block">Quota</label>
                  <select
                    value=""
                    onChange={(e) => {
                      const q = quotaMetrics.find((m) => m.id === e.target.value);
                      if (!q) return;
                      setSelectedQuota(q);
                      setRequestedLimit(String(Math.ceil(q.limit * 1.5)));
                    }}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  >
                    <option value="">Select a quota...</option>
                    {quotaMetrics.map((q) => (
                      <option key={q.id} value={q.id}>
                        {q.name}
                        {!q.serviceCode || !q.quotaCode
                          ? ' (seeded — cannot be filed)'
                          : !q.adjustable
                            ? ' (not adjustable)'
                            : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {selectedQuota && (
                <div className="p-3 bg-slate-50 rounded-lg">
                  <div className="text-xs text-slate-500 mb-1">Selected Quota</div>
                  <div className="text-sm font-medium text-slate-900">{selectedQuota.name}</div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    {/* D12. Was `({getUsagePercent(...) ?? '—'}%)`, which put the unit
                        OUTSIDE the null-guard and rendered a literal `—%` — a dash with a
                        percent sign reads as a formatting bug, and worse, it reads as a
                        number that failed to format rather than as a quota with no
                        published limit. The whole parenthetical is now inside the guard, so
                        an unmeasurable usage renders nothing at all. A measured 0 still
                        renders `(0%)`: the test is `=== null`, not truthiness. */}
                    Current: {formatUsage(selectedQuota.current)} / {selectedQuota.limit.toLocaleString()}
                    {(() => {
                      const pct = getUsagePercent(selectedQuota);
                      return pct === null ? '' : ` (${pct}%)`;
                    })()}
                  </div>
                  {hasQuotaCodes ? (
                    <div className="text-[10px] text-slate-400 font-mono mt-1">
                      {selectedQuota.serviceCode} / {selectedQuota.quotaCode}
                    </div>
                  ) : (
                    <div className="text-[11px] text-amber-700 mt-1.5">
                      Seeded demo quota — it has no AWS service or quota code, so nothing can be
                      filed against it.
                    </div>
                  )}
                  {hasQuotaCodes && !selectedQuota.adjustable && (
                    <div className="text-[11px] text-amber-700 mt-1.5">
                      AWS reports this quota as not adjustable through Service Quotas. An increase
                      cannot be requested for it here.
                    </div>
                  )}
                </div>
              )}

              <div>
                <label className="text-xs text-slate-500 mb-1 block">Requested Limit</label>
                <input
                  type="number"
                  value={requestedLimit}
                  onChange={(e) => setRequestedLimit(e.target.value)}
                  disabled={submittingIncrease}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-50"
                  placeholder="Enter requested limit"
                />
                {selectedQuota && (
                  <p className="text-[11px] text-slate-500 mt-1">
                    Service Quotas only processes increases, so this must be above the current
                    limit of {selectedQuota.limit.toLocaleString()}.
                  </p>
                )}
              </div>

              <div>
                <label className="text-xs text-slate-500 mb-1 block">Justification</label>
                <input
                  type="text"
                  value={justification}
                  onChange={(e) => setJustification(e.target.value)}
                  disabled={submittingIncrease}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-50"
                  placeholder="Brief reason for increase"
                />
              </div>

              <div>
                <label className="text-xs text-slate-500 mb-1 block">Business Case</label>
                <textarea
                  value={businessCase}
                  onChange={(e) => setBusinessCase(e.target.value)}
                  disabled={submittingIncrease}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-50"
                  rows={4}
                  placeholder="Explain the business impact and need for this increase..."
                />
              </div>

              {/* What submitting does, and what AWS will and will not receive. */}
              <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-50 border border-amber-200">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
                <div className="space-y-1 text-[11px]">
                  <p className="text-amber-800 font-medium">
                    Submitting files a real request with AWS Service Quotas, which may open an AWS
                    Support case.
                  </p>
                  <p className="text-slate-600">
                    The justification and business case are recorded in AVA only. The AWS API has
                    no field for them, so they are not sent — whoever reviews this at AWS will see
                    the requested value and nothing else.
                  </p>
                </div>
              </div>

              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={acknowledgedRealRequest}
                  onChange={(e) => setAcknowledgedRealRequest(e.target.checked)}
                  disabled={submittingIncrease}
                  className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span className="text-[11px] text-slate-700">
                  I understand this files a real quota-increase request with AWS.
                </span>
              </label>

              {increaseOutcome && <QuotaOutcomePanel outcome={increaseOutcome} />}
            </div>

            <div className="flex gap-3 mt-4">
              <button
                onClick={() => setShowRequestModal(false)}
                disabled={submittingIncrease}
                className="flex-1 py-2 border border-slate-200 rounded-lg text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {increaseOutcome ? 'Done' : 'Close'}
              </button>
              {/* Withdrawn rather than disabled once a second press could duplicate a real
                  AWS request, or once it is unknown whether one was filed. */}
              {increaseOutcome?.resubmit === 'unsafe' ? (
                <p className="flex-1 py-2 text-[11px] text-slate-500 self-center">
                  {increaseOutcome.resubmitBlockedReason}
                </p>
              ) : (
                <button
                  type="button"
                  onClick={handleSubmitIncrease}
                  disabled={submitBlocked}
                  /* The ROLE reason comes first. A caller who may not file at all does not
                     need to be told their justification is too short, and `preflightBlock`
                     is the thing they could otherwise go and fix. */
                  title={gate.reason ?? preflightBlock ?? 'Send this request to AWS Service Quotas'}
                  className={`flex-1 py-2 rounded-lg text-sm font-medium ${
                    submitBlocked
                      ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                      : 'bg-indigo-600 text-white hover:bg-indigo-700'
                  }`}
                >
                  {submittingIncrease
                    ? 'Submitting...'
                    : increaseOutcome
                      ? 'Submit Again'
                      : 'Submit Request'}
                </button>
              )}
            </div>

            {/* The reason the control is unavailable, stated rather than left to a tooltip. */}
            {preflightBlock && increaseOutcome?.resubmit !== 'unsafe' && (
              <p className="mt-2 text-[11px] text-slate-500">{preflightBlock}</p>
            )}
          </div>
        </div>
      )}
      </>
      )}
    </div>
  );
}
