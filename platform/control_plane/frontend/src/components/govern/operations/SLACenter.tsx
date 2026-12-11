/**
 * SLACenter - SLA management for agent operations.
 *
 * Tabs:
 *   - SLA Dashboard      one card per SLA the API returned
 *   - SLA Definitions    templates + a WORKING create form (POST /operations/sla)
 *   - Breach Management  breach records with acknowledge/resolve
 *   - Compliance Reports the report for the selected window
 *   - Error Budget       budget position per SLA, when one is derivable
 *
 * ## HONESTY GATING ON THIS SURFACE
 *
 * Every number here is gated on the provenance of the payload that produced it, never on
 * request success. Four things this file used to do, and no longer does:
 *
 *  1. The KPI row printed "SLAs Meeting: 5" in emerald and "SLAs Breached: 1" in rose from
 *     eight seeded SLAs, on an account with ZERO SLA targets defined. The fabricated ALARM
 *     was the worse half: it sent an operator hunting a breach that cannot exist. The
 *     status tiles are now gated the way the Breaches tile already was - em dash plus a
 *     "Not measured" qualifier - and a measured 0 breached renders neutral, not rose.
 *  2. A 10px local `DataSourceIndicator` printed "Live (demo)" in its own private
 *     vocabulary. Replaced by the shared LiveHeader + LiveDataBadge/MockDataBadge, which a
 *     reader already knows how to read from every other Govern surface.
 *  3. The Create button toasted "SLA created successfully" unconditionally, because the
 *     hook caught every failure and fabricated a local SLA. It now reports what actually
 *     happened, including the case where the backend answered 201 but the DynamoDB write
 *     failed and the definition lives only in process memory.
 *  4. It reported ONE number where there are two. `GET /operations/sla` omits any target it
 *     could not evaluate, so `total` is the EVALUATABLE count - and every panel printed it
 *     under the word "defined", telling a reader with two stored targets "0 SLAs defined" and
 *     "No SLA target is defined. Create one." That is a different lie from the fabricated
 *     ones above: it understates real configuration and invites a third duplicate target.
 *     The response's `targets_defined` now sits beside it as one sentence - "2 targets
 *     defined, 0 evaluatable" - and every empty state checks it before claiming emptiness.
 *
 * Note what did NOT change: the page is still badged not-live while nothing is evaluatable.
 * `live: false` on a response that measured nothing is CORRECT, and a non-zero definition
 * count is not a reason to soften it - existing is not being measured.
 *
 * Nothing on this page is seeded. Where a store is live and empty, the empty state says
 * what would populate it.
 */

import { useState, useMemo, useId, useEffect } from 'react';
import { Icon, type IconName } from '../icons';
// Read directly for ONE field: `targets_defined`. See `useTargetsDefined`.
import { governOperationsApi } from '../../../api/client';
// Explicit imports from the shared primitives. `LiveDataBadge live={false}` deliberately
// renders as a MockDataBadge, so a green Live pill can never sit over non-live data.
import { LiveDataBadge, MockDataBadge, ProvenanceBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, KpiSource, NotMeasuredChip } from '../KpiProvenance';
import StatCard, { MiniStatCard, type StatCardVariant } from '../StatCard';
import LiveHeader from '../LiveHeader';
import {
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  AreaChart, Area,
} from 'recharts';
// Fourteen hook names collide across five files in this directory with opposite contracts.
// These three come from useSLAData.ts, which is the REAL one for SLAs: it calls
// /operations/sla via governOperationsApi and reads each payload's own `live` flag. (It is
// also the file that used to fabricate eight SLAs claiming 99.97%; that is gone.)
import {
  useSLAs,
  useSLABreaches,
  useSLACompliance,
  type Breach,
  type SLAMetric,
  type SLAStatus,
  type MeasurementWindow,
  type BreachSeverity,
  type SLACreateRequest,
} from './useSLAData';

// ════════════════════════════════════════════════════════════════════════════
// SLA Templates (static config)
// ════════════════════════════════════════════════════════════════════════════

const SLA_TEMPLATES = [
  // ── LATENCY CEILINGS ARE IN AGENT TIME, NOT MICROSERVICE TIME ──
  //
  // These were 50 / 200 / 500 / 1000 ms, which are web-service numbers. Measured on the
  // reference fleet 2026-11-24 across 11 live AgentCore runtimes with real p99 data:
  //
  //     min 9,432 ms   median 38,373 ms   max 46,206 ms
  //
  // So EVERY ONE of the old ceilings passed 0 of 11 runtimes -- including Dev/Test at
  // 1000 ms, against a fastest-measured agent of 9.4 SECONDS. A fleet behaving correctly
  // would have read BREACHED on every template, and the first thing an operator learns
  // from that is to distrust the SLA page.
  //
  // An agentic invocation is multi-turn LLM work; tens of seconds is healthy, not degraded.
  // The ladder below was chosen to DISCRIMINATE against the measured distribution rather
  // than to be round: 15s passes 2/11, 30s passes 3/11, 45s passes 10/11, 60s passes 11/11.
  // A tier nothing can meet and a tier everything meets are equally uninformative.
  //
  // AVAILABILITY IS DELIBERATELY UNCHANGED. Its targets are volume-dependent, not
  // workload-dependent: expressing 99.9% needs >=1000 invocations in the window (one
  // failure moves a 38-invocation sample by 2.6 points), and this reference fleet measured
  // 38/month. But that is THIS estate being sparse, not a fact about agents -- a
  // high-traffic fleet genuinely wants 99.9%, and tuning the default down to 95% would
  // overfit the template to one demo. The backend already reports the sample size and
  // flags a target finer than its sample can express, which is the honest handling.
  { id: 'tpl-1', name: 'Production Critical', availability: 99.99, latencyP99: 15000, errorRate: 0.01, window: 'monthly' as MeasurementWindow },
  { id: 'tpl-2', name: 'Production Standard', availability: 99.9, latencyP99: 30000, errorRate: 0.1, window: 'monthly' as MeasurementWindow },
  { id: 'tpl-3', name: 'Dev/Test', availability: 95.0, latencyP99: 60000, errorRate: 1.0, window: 'weekly' as MeasurementWindow },
  { id: 'tpl-4', name: 'Customer-Facing', availability: 99.5, latencyP99: 45000, errorRate: 0.5, window: 'weekly' as MeasurementWindow },
];

/**
 * The four metric types the backend accepts, with the unit each is stored in.
 *
 * A custom (template-less) SLA needs one of these plus a target value, and used to send
 * NEITHER: the create modal collected only a name, description and window, so
 * `metrics: []` went out and the request was rejected before it ever reached the API. The
 * Create button validated and then did nothing, which is why this list exists.
 */
const CUSTOM_METRICS = {
  availability: { name: 'Availability', unit: '%', label: 'Availability (%)', placeholder: '99.9' },
  // 30000, not 200. A placeholder is the number an operator reaches for, so a
  // microservice-shaped hint produces a microservice-shaped target against a workload that
  // measures 9-46 SECONDS. See the template block above for the measurement.
  latency: { name: 'Latency P99', unit: 'ms', label: 'Latency P99 (ms)', placeholder: '30000' },
  error_rate: { name: 'Error Rate', unit: '%', label: 'Error rate (%)', placeholder: '0.1' },
  // PER HOUR, and 1 rather than 1000 per SECOND. The reference fleet measured 38
  // invocations in a MONTH (2026-11-24) -- governed agents are invoked at human cadence,
  // not request cadence, so `1000 req/s` was off by roughly nine orders of magnitude and
  // would have marked every agent as missing its floor. per_hour is also a unit the
  // throughput evaluator accepts; `req/s` mapped to a rate this fleet cannot produce.
  throughput: { name: 'Throughput', unit: 'per_hour', label: 'Throughput (per hour)', placeholder: '1' },
} as const;

type CustomMetricKey = keyof typeof CUSTOM_METRICS;

const MEASUREMENT_WINDOW_OPTIONS: MeasurementWindow[] = ['hourly', 'daily', 'weekly', 'monthly'];

const tooltipStyle = { fontSize: 11, backgroundColor: 'white', border: '1px solid #e2e8f0', borderRadius: 8 };

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** Render an optional percentage, or the shared em dash when there is no measured value. */
function pct(value: number | null | undefined, digits = 2): string {
  return typeof value === 'number' ? `${value.toFixed(digits)}%` : NOT_MEASURED;
}

/** Render an optional minute count, or the em dash when it is not derivable. */
function minutes(value: number | null | undefined): string {
  return typeof value === 'number' ? `${value.toFixed(1)} min` : NOT_MEASURED;
}

/**
 * Whether a lower value is better for a metric. Prefers the explicit `lowerIsBetter` flag;
 * falls back to a unit/name heuristic only when the flag is absent. This avoids
 * mis-classifying rate-style metrics whose target is >= 1 (Error Rate 5.0%) as
 * "higher is better".
 */
function metricIsLowerBetter(metric: Pick<SLAMetric, 'name' | 'unit' | 'lowerIsBetter'>): boolean {
  if (typeof metric.lowerIsBetter === 'boolean') return metric.lowerIsBetter;
  if (metric.unit === 'ms' || metric.unit === 's') return true;
  return /rate|latency|time|error/i.test(metric.name);
}

// ════════════════════════════════════════════════════════════════════════════
// "How many targets EXIST" - the number this page was missing
// ════════════════════════════════════════════════════════════════════════════

/**
 * The count of SLA targets DEFINED, which is not the same number as the count evaluated.
 *
 * `GET /operations/sla` omits any target whose compliance could not be computed, so `slas`
 * (and therefore `total`) is the EVALUATABLE set. With two targets defined and neither
 * measurable, every count on this page was 0 and every empty state said "No SLA target is
 * defined" - which is the opposite of the truth and sends a reader off to create a third
 * target. `targets_defined` is the response's answer to "how many exist", and the two numbers
 * belong in one sentence.
 *
 * WHY THIS READS THE ENDPOINT ITSELF. `useSLAs` (useSLAData.ts) already calls this endpoint but
 * does not forward `targets_defined`, and that hook is outside this change's scope. So this
 * issues one extra GET per mount rather than deriving the number or inferring it from
 * `slas.length`, which cannot distinguish "none defined" from "none measurable". Folding the
 * field into `UseSLAsResult` and deleting this hook is the right follow-up.
 *
 * `count === null` means the response did not carry the field - an older backend - so the
 * definition count is UNKNOWN. Unknown is rendered as unknown: it is not zero, and it is not a
 * licence to fall back to the old "nothing is defined" copy.
 */
interface TargetsDefinedRead {
  /** Targets in the store. `null` when the response could not say (missing field, or the read
   *  failed) - never coerced to 0, which would resurrect the bug this hook exists to fix. */
  count: number | null;
  /**
   * The response's own `overall_compliance_pct`: the share of GRADED targets that are
   * compliant. Read here because this hook already has the response in hand, so it costs
   * nothing, and because the header needed a real compliance figure -- it was previously
   * showing the mean of every row's raw measurement, which with three latency targets read
   * "98147.13%" (a mean of milliseconds labelled a percentage).
   *
   * `null` when the backend evaluated nothing. Never coerced to 0: "no SLA was graded" and
   * "no graded SLA is compliant" are opposite readings and 0 asserts the alarming one.
   */
  overallCompliancePct: number | null;
  loading: boolean;
  /** The request itself failed. Distinguished from "answered without the field" so the copy can
   *  say "could not be read" rather than "not reported". */
  failed: boolean;
}

function useTargetsDefined(refreshToken: number): TargetsDefinedRead {
  const [state, setState] = useState<TargetsDefinedRead>({
    count: null, overallCompliancePct: null, loading: true, failed: false,
  });

  useEffect(() => {
    let cancelled = false;
    governOperationsApi
      .slas()
      .then(response => {
        if (cancelled) return;
        setState({
          // typeof, not `??`: a measured 0 targets is falsy but real, and `response.total ?? 0`
          // style coercion is exactly what produced the misleading zero in the first place.
          count: typeof response.targets_defined === 'number' ? response.targets_defined : null,
          // Same test for the same reason, plus Number.isFinite: a NaN on the wire would
          // pass `typeof === 'number'` and then render as "NaN%".
          overallCompliancePct:
            typeof response.overall_compliance_pct === 'number'
            && Number.isFinite(response.overall_compliance_pct)
              ? response.overall_compliance_pct
              : null,
          loading: false,
          failed: false,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setState({ count: null, overallCompliancePct: null, loading: false, failed: true });
      });
    return () => { cancelled = true; };
  }, [refreshToken]);

  return state;
}

/**
 * The one honest sentence: how many targets exist, and how many of them are gradeable.
 *
 * Deliberately not a StatCard and deliberately never coloured. Neither number is an
 * achievement or an alarm - "2 defined, 0 evaluatable" is a configuration fact, and the moment
 * it is painted green or rose a reader starts treating it as a score.
 */
function TargetsDefinedLine({
  targets,
  evaluatable,
}: {
  targets: TargetsDefinedRead;
  /** Rows GET /sla actually returned, i.e. the ones with a measured compliance value. */
  evaluatable: number;
}) {
  if (targets.loading) {
    return <div className="text-[11px] text-slate-400 px-1">Counting SLA targets…</div>;
  }

  const plural = (n: number) => (n === 1 ? 'target' : 'targets');

  return (
    <div className="text-[11px] text-slate-500 flex items-start gap-1 px-1">
      <Icon name="clipboard-document-list" className="w-3 h-3 mt-0.5 shrink-0" />
      {targets.count === null ? (
        <span>
          {targets.failed
            ? 'The SLA list could not be read, so how many targets are defined is unknown - treat the counts below as unknown too, not as zero.'
            : 'This response does not report how many SLA targets are defined, so the definition count is unknown. The counts below cover only the targets that could be evaluated.'}
        </span>
      ) : (
        <span>
          <span className="font-medium text-slate-700">
            {targets.count} SLA {plural(targets.count)} defined, {evaluatable} evaluatable
          </span>
          {targets.count > 0 && evaluatable === 0 && (
            <>
              {' '}
              - the targets exist, but nothing measures the metrics behind them yet, so none can
              be graded. Every compliance figure on this page is therefore "not measured", which
              is neither a breach nor compliance. Read the badge above for whether the list
              itself was a measurement; it reports that separately and correctly.
            </>
          )}
          {targets.count > evaluatable && evaluatable > 0 && (
            <>
              {' '}
              - {targets.count - evaluatable} defined {plural(targets.count - evaluatable)}{' '}
              {targets.count - evaluatable === 1 ? 'is' : 'are'} omitted from the list below
              because {targets.count - evaluatable === 1 ? 'its' : 'their'} metric has no
              measurement behind it.
            </>
          )}
        </span>
      )}
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
// Loading Skeleton Component
// ════════════════════════════════════════════════════════════════════════════

function LoadingSkeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse bg-slate-200 rounded ${className}`} />;
}

function KPICardSkeleton() {
  return (
    <div className={`${CARD} p-4`}>
      <LoadingSkeleton className="h-3 w-20 mb-2" />
      <LoadingSkeleton className="h-7 w-16 mb-1" />
      <LoadingSkeleton className="h-2.5 w-24" />
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
// Helper Components
// ════════════════════════════════════════════════════════════════════════════

function MiniSparkline({ data, color }: { data: number[]; color: string }) {
  if (!data || data.length === 0) return null;
  const max = Math.max(...data);
  const min = Math.min(...data);
  const range = max - min || 1;
  const denom = data.length > 1 ? data.length - 1 : 1;
  const points = data.map((v, i) => `${(i / denom) * 60},${20 - ((v - min) / range) * 16}`).join(' ');
  return (
    <svg width="60" height="20" className="inline-block">
      <polyline points={points} fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function StatusBadge({ status }: { status: SLAStatus }) {
  const config: Record<SLAStatus, { bg: string; text: string; label: string }> = {
    meeting: { bg: 'bg-emerald-100', text: 'text-emerald-700', label: 'Meeting' },
    'at-risk': { bg: 'bg-amber-100', text: 'text-amber-700', label: 'At Risk' },
    breached: { bg: 'bg-rose-100', text: 'text-rose-700', label: 'Breached' },
    unknown: { bg: 'bg-slate-100', text: 'text-slate-600', label: 'Not Measured' },
  };
  const c = config[status] ?? config.unknown;
  return <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${c.bg} ${c.text}`}>{c.label}</span>;
}

/** Severity is optional on API-sourced breaches - show "unknown" rather than guessing. */
function SeverityBadge({ severity }: { severity?: BreachSeverity }) {
  const config: Record<BreachSeverity, { bg: string; text: string }> = {
    critical: { bg: 'bg-rose-100', text: 'text-rose-700' },
    high: { bg: 'bg-orange-100', text: 'text-orange-700' },
    medium: { bg: 'bg-amber-100', text: 'text-amber-700' },
    low: { bg: 'bg-slate-100', text: 'text-slate-600' },
  };
  const c = severity ? config[severity] : { bg: 'bg-slate-100', text: 'text-slate-500' };
  return <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded uppercase ${c.bg} ${c.text}`}>{severity ?? 'unknown'}</span>;
}

/** Marks a definition this session created that GET /sla cannot return yet. */
function CreatedThisSessionChip() {
  return (
    <span
      className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-600 border border-blue-200 cursor-help"
      title={
        'Created this session and echoed back by POST /operations/sla. GET /operations/sla ' +
        'lists only SLAs whose compliance was evaluated, and nothing measures SLA compliance ' +
        'yet, so this definition is real but will not appear in that list.'
      }
    >
      <Icon name="plus" className="w-2.5 h-2.5" />
      Created this session
    </span>
  );
}

/**
 * The shared empty state for "there is no SLA CARD to show".
 *
 * An empty list here has two completely different causes and they need opposite copy:
 *
 *   no targets defined      -> "create one", the action that changes it.
 *   targets defined, none
 *   evaluatable             -> creating another one changes NOTHING. The gap is measurement,
 *                              not configuration, and the old unconditional "No SLA target is
 *                              defined" told a reader with two live targets the opposite of
 *                              the truth.
 *
 * `targets.count === null` (unknown) gets neither claim: it says the count could not be read
 * and still offers Create, because create is harmless and "nothing is defined" is not asserted.
 */
function NoSlaTargets({
  onCreate,
  note,
  targets,
}: {
  onCreate?: () => void;
  note?: string;
  targets: TargetsDefinedRead;
}) {
  const definedButUnmeasurable = targets.count !== null && targets.count > 0;
  return (
    <div className={`${CARD} p-8 flex flex-col items-center text-center gap-3`}>
      <div className="w-10 h-10 rounded-xl bg-slate-100 flex items-center justify-center">
        <Icon name="clipboard-document-list" className="w-5 h-5 text-slate-400" />
      </div>
      <div className="text-sm font-medium text-slate-700">
        {targets.loading
          ? 'Counting SLA targets…'
          : definedButUnmeasurable
            ? `${targets.count} SLA ${targets.count === 1 ? 'target is' : 'targets are'} defined, and none can be evaluated yet.`
            : targets.count === 0
              ? 'No SLA target is defined. Create one to start measuring.'
              : 'No SLA target could be listed, and how many are defined could not be read.'}
      </div>
      {definedButUnmeasurable && (
        <div className="text-[11px] text-slate-500 max-w-xl">
          The definitions are in the store; what is missing is a measurement for the metric each
          one targets, so there is nothing to grade them against. Creating another target will
          not change that. No card is shown rather than a card reading 0% or 100%, either of
          which would be a made-up score.
        </div>
      )}
      {note && <div className="text-[10px] text-slate-500 max-w-xl">{note}</div>}
      {onCreate && (
        <button
          onClick={onCreate}
          className="mt-1 flex items-center gap-1.5 px-4 py-2 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700"
        >
          <Icon name="plus" className="w-4 h-4" />
          Create SLA
        </button>
      )}
    </div>
  );
}

/** A neutral empty panel for the non-SLA-list stores (breaches, budgets, reports). */
function EmptyPanel({ icon, title, detail }: { icon: IconName; title: string; detail?: string }) {
  return (
    <div className={`${CARD} p-8 flex flex-col items-center text-center gap-2`}>
      <div className="w-10 h-10 rounded-xl bg-slate-100 flex items-center justify-center">
        <Icon name={icon} className="w-5 h-5 text-slate-400" />
      </div>
      <div className="text-sm font-medium text-slate-700">{title}</div>
      {detail && <div className="text-[10px] text-slate-500 max-w-xl">{detail}</div>}
    </div>
  );
}

/** One metric row on an SLA card. `current === null` is the normal case: nothing measures it. */
function MetricTile({ metric }: { metric: SLAMetric }) {
  const current = metric.current;
  // typeof, not truthiness: a genuinely measured 0 (0% error rate) is falsy.
  if (typeof current !== 'number') {
    return (
      <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/60">
        <div className="flex items-center justify-between">
          <span className="text-[10px] text-slate-500">{metric.name}</span>
          <NotMeasuredChip
            title={`No measured ${metric.name} value exists for this window, so it cannot be graded against its target.`}
          />
        </div>
        <div className="flex items-baseline gap-1 mt-0.5">
          <span className="text-sm font-semibold text-slate-400">{NOT_MEASURED}</span>
          <span className="text-[10px] text-slate-400">target {metric.target}{metric.unit}</span>
        </div>
      </div>
    );
  }
  const isMet = metricIsLowerBetter(metric) ? current <= metric.target : current >= metric.target;
  return (
    <div className={`p-2 rounded-lg ${isMet ? 'bg-emerald-50' : 'bg-rose-50'}`}>
      <div className="flex items-center justify-between">
        <span className="text-[10px] text-slate-500">{metric.name}</span>
        <span className={`text-[9px] font-medium ${isMet ? 'text-emerald-600' : 'text-rose-600'}`}>
          {isMet ? 'Met' : 'Miss'}
        </span>
      </div>
      <div className="flex items-baseline gap-1 mt-0.5">
        <span className={`text-sm font-semibold ${isMet ? 'text-emerald-700' : 'text-rose-700'}`}>
          {current}{metric.unit}
        </span>
        <span className="text-[10px] text-slate-400">/ {metric.target}{metric.unit}</span>
      </div>
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
// Main Component
// ════════════════════════════════════════════════════════════════════════════

type Tab = 'dashboard' | 'definitions' | 'breaches' | 'reports' | 'error-budget';

interface CreateForm {
  name: string;
  description: string;
  window: MeasurementWindow;
  metric: CustomMetricKey;
  target: string;
}

const EMPTY_FORM: CreateForm = {
  name: '',
  description: '',
  window: 'monthly',
  metric: 'availability',
  target: '',
};

export default function SLACenter() {
  // Live data hooks
  const {
    slas,
    measuredSlas,
    createdSlas,
    errorBudgets,
    loading: slasLoading,
    error: slasError,
    isLive: slasLive,
    source: slasSource,
    note: slasNote,
    budgetsLive,
    budgetsSource,
    budgetsNote,
    refresh: refreshSlas,
    createSLA,
  } = useSLAs();

  const {
    breaches,
    activeCount: activeBreachCount,
    loading: breachesLoading,
    // The hook already reports whether the breach rows are real; this component was not
    // reading it, so seeded breaches drove the counts and the "N active" caption.
    isLive: breachesLive,
    source: breachesSource,
    note: breachesNote,
    acknowledge: acknowledgeBreach,
    resolve: resolveBreach,
  } = useSLABreaches();

  const {
    reports: complianceReports,
    isLive: reportsLive,
    source: reportsSource,
    note: reportsNote,
  } = useSLACompliance();

  // How many targets EXIST, which `useSLAs` cannot answer (it only sees the evaluatable ones).
  // Bumped after a create so the definition count moves even though GET /sla still will not
  // return the new target.
  const [targetsToken, setTargetsToken] = useState(0);
  const targets = useTargetsDefined(targetsToken);

  // UI state
  const [activeTab, setActiveTab] = useState<Tab>('dashboard');
  const [expandedSla, setExpandedSla] = useState<string | null>(null);
  const [selectedBreach, setSelectedBreach] = useState<Breach | null>(null);
  const [showCreateSla, setShowCreateSla] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState<string | null>(null);
  const [form, setForm] = useState<CreateForm>(EMPTY_FORM);
  const [creating, setCreating] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'info' | 'error' } | null>(null);

  // Form IDs for accessibility
  const slaNameId = useId();
  const slaDescId = useId();
  const slaTemplateId = useId();
  const slaWindowId = useId();
  const slaMetricId = useId();
  const slaTargetId = useId();

  const showToast = (message: string, type: 'success' | 'info' | 'error' = 'info') => {
    setToast({ message, type });
    // Durability warnings are long and matter; give them longer on screen.
    setTimeout(() => setToast(null), type === 'success' ? 3500 : 7000);
  };

  const openCreate = (templateId: string | null = null) => {
    const tpl = templateId ? SLA_TEMPLATES.find(t => t.id === templateId) : null;
    setSelectedTemplate(templateId);
    setForm({ ...EMPTY_FORM, window: tpl?.window ?? 'monthly' });
    setShowCreateSla(true);
  };

  const closeCreate = () => {
    setShowCreateSla(false);
    setSelectedTemplate(null);
    setForm(EMPTY_FORM);
  };

  /**
   * KPIs.
   *
   * Status counts are computed over `measuredSlas` - the rows GET /sla actually evaluated -
   * NOT over `slas`, which also carries definitions created this session whose status is
   * 'unknown' by construction. Counting those would put an unmeasured definition into a
   * graded bucket.
   */
  const kpis = useMemo(() => {
    const meeting = measuredSlas.filter(s => s.status === 'meeting').length;
    const atRisk = measuredSlas.filter(s => s.status === 'at-risk').length;
    const breached = measuredSlas.filter(s => s.status === 'breached').length;
    // THIS AVERAGED INCOMMENSURABLE NUMBERS AND PUBLISHED THE RESULT AS A PERCENTAGE.
    //
    // It was the mean of every row's `overallCompliance`, which at the time carried each
    // row's raw measurement whatever its unit. Measured on the deployed demo 2026-11-24
    // with three latency targets: (201826.9 + 52418.4 + 40166.2) / 3 = 98147.13, rendered
    // as "OVERALL COMPLIANCE 98147.13% · Fleet average" under a LIVE badge. A mean of
    // milliseconds is not a compliance percentage, and no filter could have fixed it -- the
    // inputs were never percentages.
    //
    // The share of graded SLAs that are compliant IS well defined, and the backend already
    // computes it with the same denominator (`overall_compliance_pct`), so it is FORWARDED.
    // Recomputing it here would be a second definition that could drift from the one the
    // compliance report shows on the next tab.
    const graded = measuredSlas.filter(s => s.measuredValue !== null);
    const compliantShare = targets.overallCompliancePct ?? (
      graded.length > 0 ? (meeting / graded.length) * 100 : null
    );
    // Count breaches whose start falls in the current calendar month (YYYY-MM),
    // computed at runtime rather than a hardcoded string.
    const currentMonth = new Date().toISOString().slice(0, 7);
    const breachesThisMonth = breaches.filter(b => b.startTime.startsWith(currentMonth)).length;
    // Averaged over EVERY budget, not just the positive ones. The previous version filtered
    // on `remainingPercent > 0`, which dropped exactly the SLAs in the worst state - an
    // exhausted or overspent budget is a real measurement (remainingPercent goes negative,
    // and the rest of this file treats `<= 0` as "budget exhausted - SLA breached").
    // null, not 0, when there is nothing to average: "no error budgets" and "no budget
    // remaining" are opposite readings and 0 asserts the alarming one.
    const avgErrorBudget = errorBudgets.length > 0
      ? errorBudgets.reduce((sum, e) => sum + e.remainingPercent, 0) / errorBudgets.length
      : null;

    // Average resolution time derived from resolved breaches that have both a start and an
    // end timestamp. null - never "0h 0m" - when none are resolved.
    const resolvedWithTimes = breaches.filter(b => b.status === 'resolved' && b.endTime);
    const avgResolutionLabel = resolvedWithTimes.length > 0
      ? (() => {
          const avgMin = resolvedWithTimes.reduce(
            (sum, b) => sum + (Date.parse(b.endTime as string) - Date.parse(b.startTime)) / 60000,
            0,
          ) / resolvedWithTimes.length;
          return `${Math.floor(avgMin / 60)}h ${Math.round(avgMin % 60)}m`;
        })()
      : null;

    return { meeting, atRisk, breached, compliantShare, gradedCount: graded.length, breachesThisMonth, avgErrorBudget, avgResolutionLabel };
  }, [measuredSlas, breaches, errorBudgets]);

  /**
   * A status count is a finding only when the compliance list is itself a measurement AND
   * it returned rows to count. With zero SLA targets the counts are vacuously 0, and
   * "SLAs Breached: 0" painted in rose grades an empty set.
   */
  const statusCountsMeasured = slasLive && measuredSlas.length > 0;

  /** Colour only when measured, and only when the count is non-zero. */
  const countVariant = (count: number, colour: StatCardVariant): StatCardVariant =>
    !statusCountsMeasured ? 'muted' : count > 0 ? colour : 'default';

  const UNMEASURED_COMPLIANCE =
    'The SLA list answered, but no SLA carries a measured compliance value: the backend ' +
    'compliance calculation returns none for every metric type until CloudWatch/Synthetics ' +
    'is wired in.';
  const UNMEASURED_COUNTS =
    'No SLA target has been evaluated, so there is nothing to bucket as meeting, at risk ' +
    'or breached. This is an empty set, not a count of zero.';
  /**
   * What is actually missing, which depends on the definition count.
   *
   * "SLA targets in the operations store" was the unconditional answer, and it is wrong the
   * moment a target exists: the reader is then told to supply something they already have, and
   * the real gap - nothing measures the metric - goes unnamed.
   */
  const COUNTS_NEED =
    targets.count !== null && targets.count > 0
      ? `a measured value for one of the ${targets.count} defined SLA targets (nothing measures their metrics yet)`
      : 'SLA targets in the operations store';

  const TABS: { id: Tab; label: string; icon: IconName }[] = [
    { id: 'dashboard', label: 'SLA Dashboard', icon: 'squares-2x2' },
    { id: 'definitions', label: 'SLA Definitions', icon: 'clipboard-document-list' },
    { id: 'breaches', label: 'Breach Management', icon: 'exclamation-triangle' },
    { id: 'reports', label: 'Compliance Reports', icon: 'document-check' },
    { id: 'error-budget', label: 'Error Budget', icon: 'chart-bar' },
  ];

  // Combined loading state
  const isLoading = slasLoading || breachesLoading;

  /**
   * Create an SLA target. This posts through `governOperationsApi`, so it carries the
   * Authorization and x-user-email headers the ADMIN guard and the audit trail need, and
   * it reports what the backend actually did:
   *
   *   durable      - read back from DynamoDB. The definition survives a restart.
   *   not-durable  - the API answered 201 but the row is only in process memory, because
   *                  `create_sla` falls back to an in-memory list when the put fails.
   *                  That is a FAILED write and it is reported as an error, not a success.
   *   unverified   - the create succeeded and the read-back did not, so durability is
   *                  unknown. Reported neutrally; a green toast would be a guess.
   */
  const handleCreateSLA = async () => {
    const name = form.name.trim();
    if (!name) {
      showToast('Enter a name for the SLA', 'error');
      return;
    }

    const template = selectedTemplate ? SLA_TEMPLATES.find(t => t.id === selectedTemplate) : null;

    let metrics: SLACreateRequest['metrics'];
    if (template) {
      metrics = [
        { name: 'Availability', target: template.availability, unit: '%', lowerIsBetter: false },
        { name: 'Latency P99', target: template.latencyP99, unit: 'ms', lowerIsBetter: true },
        { name: 'Error Rate', target: template.errorRate, unit: '%', lowerIsBetter: true },
      ];
    } else {
      const target = Number(form.target);
      if (!form.target.trim() || !Number.isFinite(target)) {
        showToast('Enter a numeric target value for the metric', 'error');
        return;
      }
      const metric = CUSTOM_METRICS[form.metric];
      metrics = [{
        name: metric.name,
        target,
        unit: metric.unit,
        lowerIsBetter: form.metric === 'latency' || form.metric === 'error_rate',
      }];
    }

    const request: SLACreateRequest = {
      name,
      description: form.description.trim(),
      templateId: selectedTemplate || undefined,
      measurementWindow: form.window,
      agents: [],
      metrics,
      notificationChannels: [],
    };

    setCreating(true);
    try {
      const outcome = await createSLA(request);
      const count = outcome.created.length;
      const plural = count === 1 ? 'target' : 'targets';
      closeCreate();
      if (outcome.durability === 'durable') {
        showToast(`${count} SLA ${plural} created and persisted to DynamoDB`, 'success');
      } else if (outcome.durability === 'not-durable') {
        showToast(
          `${count} SLA ${plural} accepted but NOT persisted - the operations store reported ` +
          `"${outcome.storeSource}", so the definition is lost when the backend restarts.`,
          'error',
        );
      } else {
        showToast(
          `${count} SLA ${plural} created, but persistence could not be confirmed: ${outcome.note ?? outcome.storeSource}`,
          'info',
        );
      }
      // Re-read the list so its provenance note reflects the new target, and re-count the
      // definitions - a new target raises `targets_defined` even though GET /sla will not list
      // it (nothing measures it), which is precisely the divergence this page now shows.
      refreshSlas();
      setTargetsToken(t => t + 1);
      setActiveTab('definitions');
    } catch (err) {
      showToast(`Create failed: ${err instanceof Error ? err.message : 'unknown error'}`, 'error');
    } finally {
      setCreating(false);
    }
  };

  // Handle breach actions. The hook no longer swallows write failures, so these catch
  // blocks are reachable - they used to be dead code behind a "demo mode" local mutation.
  const handleAcknowledgeBreach = async (breachId: string) => {
    try {
      await acknowledgeBreach(breachId);
      showToast('Breach acknowledged', 'success');
      setSelectedBreach(null);
    } catch (err) {
      showToast(`Failed to acknowledge breach: ${err instanceof Error ? err.message : 'unknown error'}`, 'error');
    }
  };

  const handleResolveBreach = async (breachId: string) => {
    try {
      await resolveBreach(breachId, 'Resolved via SLA Center');
      showToast('Breach marked as resolved', 'success');
      setSelectedBreach(null);
    } catch (err) {
      showToast(`Failed to resolve breach: ${err instanceof Error ? err.message : 'unknown error'}`, 'error');
    }
  };

  return (
    <div className="space-y-6">
      {/* Provenance header. Replaces a local 10px indicator that printed "Live (demo)" in
          its own vocabulary; LiveDataBadge with live={false} renders as a Demo badge.
       *
       * Three arms. The header used to assert the full not-live verdict while the request
       * was still queued: "SLA TARGETS · NOT A MEASUREMENT", caption
       * "GET /operations/sla · unavailable", and a Demo pill — all three read off a
       * `slasLive` that is `false` by default and a `slasSource` that defaulted to the
       * word "unavailable". The body of this very page was already correct
       * (TargetsDefinedLine prints "Counting SLA targets…" while `targets.loading`), so
       * the header contradicted the component directly beneath it. That is the pattern
       * copied here.
       *
       * Note the steady state is NOT a bug: GET /operations/sla genuinely answers
       * `live: false`, so once the read lands "not a measurement" is the honest label and
       * stays. Only the in-flight window changes. */}
      <div>
        <LiveHeader
          live={slasLive}
          pending={slasLoading}
          label={slasLoading
            ? 'Reading SLA targets…'
            : slasLive ? 'Live · SLA targets' : 'SLA targets · not a measurement'}
          caption={slasLoading
            ? 'GET /operations/sla · in flight, no verdict yet'
            : `GET /operations/sla · ${slasSource}`}
          autoRefresh
          right={
            <span className="flex items-center gap-2">
              {slasError && (
                <span className="text-[10px] text-rose-600 flex items-center gap-1" title={slasError}>
                  <Icon name="exclamation-triangle" className="w-3 h-3" />
                  {slasError}
                </span>
              )}
              <ProvenanceBadge
                loading={slasLoading}
                live={slasLive}
                source={slasLoading ? 'GET /operations/sla' : slasSource}
                detail={slasNote}
              />
            </span>
          }
        />
        {/* Defined vs evaluatable, in one sentence, directly under the badge that says the page
            is not a measurement. Without it the badge and a screenful of em dashes read as
            "nothing is configured" instead of "nothing is measured". */}
        <TargetsDefinedLine targets={targets} evaluatable={measuredSlas.length} />
        {slasNote && (
          <div className="text-[10px] text-slate-500 flex items-start gap-1 px-1">
            <Icon name="information-circle" className="w-3 h-3 mt-0.5 shrink-0" />
            <span>{slasNote}</span>
          </div>
        )}
      </div>

      {/* KPI Row */}
      {isLoading ? (
        <div className="grid grid-cols-6 gap-4">
          {[...Array(6)].map((_, i) => <KPICardSkeleton key={i} />)}
        </div>
      ) : (
        <div className="grid grid-cols-6 gap-4">
          <StatCard
            label="Overall Compliance"
            value={pct(kpis.compliantShare)}
            variant={typeof kpis.compliantShare === 'number' ? 'default' : 'muted'}
            sub={
              <KpiSource
                live={slasLive}
                measured={typeof kpis.compliantShare === 'number'}
                sub={kpis.gradedCount > 0 ? `of ${kpis.gradedCount} graded` : 'no graded target'}
                need="SLA compliance measurement (CloudWatch / Synthetics)"
                unmeasured={UNMEASURED_COMPLIANCE}
              />
            }
          />
          <StatCard
            label="SLAs Meeting"
            value={statusCountsMeasured ? kpis.meeting : NOT_MEASURED}
            variant={countVariant(kpis.meeting, 'success')}
            sub={
              <KpiSource
                live={slasLive}
                measured={statusCountsMeasured}
                sub={`of ${measuredSlas.length} evaluated`}
                need={COUNTS_NEED}
                unmeasured={UNMEASURED_COUNTS}
              />
            }
          />
          <StatCard
            label="SLAs At Risk"
            value={statusCountsMeasured ? kpis.atRisk : NOT_MEASURED}
            variant={countVariant(kpis.atRisk, 'warning')}
            sub={
              <KpiSource
                live={slasLive}
                measured={statusCountsMeasured}
                sub="Approaching threshold"
                need={COUNTS_NEED}
                unmeasured={UNMEASURED_COUNTS}
              />
            }
          />
          {/* The tile this whole exercise is about: it printed "1" in rose from seeded
              data on an account with zero SLA targets. A fabricated alarm is worse than a
              fabricated success - it sends an operator after a breach that cannot exist. */}
          <StatCard
            label="SLAs Breached"
            value={statusCountsMeasured ? kpis.breached : NOT_MEASURED}
            variant={countVariant(kpis.breached, 'danger')}
            sub={
              <KpiSource
                live={slasLive}
                measured={statusCountsMeasured}
                sub={kpis.breached > 0 ? 'Requires action' : 'None breached'}
                need={COUNTS_NEED}
                unmeasured={UNMEASURED_COUNTS}
              />
            }
          />
          <StatCard
            label="Breaches This Month"
            value={breachesLive ? kpis.breachesThisMonth : NOT_MEASURED}
            variant={!breachesLive ? 'muted' : kpis.breachesThisMonth > 0 ? 'danger' : 'default'}
            sub={
              <KpiSource
                live={breachesLive}
                measured={breachesLive}
                sub={`${activeBreachCount} active`}
                need="SLA breach records (DynamoDB)"
                unmeasured="The breach store did not report a measurement for this window."
              />
            }
          />
          <StatCard
            label="Avg Error Budget"
            value={budgetsLive && typeof kpis.avgErrorBudget === 'number'
              ? `${kpis.avgErrorBudget.toFixed(1)}%`
              : NOT_MEASURED}
            variant={budgetsLive && typeof kpis.avgErrorBudget === 'number' ? 'info' : 'muted'}
            sub={
              <KpiSource
                live={budgetsLive}
                measured={typeof kpis.avgErrorBudget === 'number'}
                sub="Remaining, all SLAs"
                need="SLA error budgets (GET /operations/sla/error-budgets)"
                unmeasured="No SLA has a derivable error budget, so there is nothing to average."
              />
            }
          />
        </div>
      )}

      {/* Tab Navigation */}
      <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl overflow-x-auto" role="tablist">
        {TABS.map(tab => (
          <button
            key={tab.id}
            role="tab"
            aria-selected={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium transition-all whitespace-nowrap ${
              activeTab === tab.id
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
          >
            <Icon name={tab.icon} className="w-4 h-4" />
            {tab.label}
          </button>
        ))}
      </div>

      {/* ═══════════════════ DASHBOARD TAB ═══════════════════ */}
      {activeTab === 'dashboard' && (
        slas.length === 0 ? (
          <NoSlaTargets onCreate={() => openCreate()} note={slasNote} targets={targets} />
        ) : (
          <div className="grid grid-cols-2 gap-4">
            {slas.map(sla => {
              const isExpanded = expandedSla === sla.id;
              const statusColor = sla.status === 'meeting' ? 'border-emerald-200'
                : sla.status === 'at-risk' ? 'border-amber-200'
                : sla.status === 'breached' ? 'border-rose-200'
                : 'border-slate-200';
              const trendColor = sla.status === 'meeting' ? '#10b981'
                : sla.status === 'at-risk' ? '#f59e0b'
                : sla.status === 'breached' ? '#ef4444'
                : '#94a3b8';

              return (
                <div
                  key={sla.id}
                  className={`bg-white/80 backdrop-blur-sm rounded-xl border-2 ${statusColor} shadow-sm transition-all ${isExpanded ? 'col-span-2' : ''}`}
                >
                  <div className="p-4">
                    <div className="flex items-start justify-between mb-3">
                      <div>
                        <div className="flex items-center gap-2 mb-1 flex-wrap">
                          <span className="text-sm font-semibold text-slate-900">{sla.name}</span>
                          <StatusBadge status={sla.status} />
                          {sla.origin === 'created' && <CreatedThisSessionChip />}
                        </div>
                        {/* Named, not counted. "2 agents assigned" does not tell an
                            operator WHICH runtimes a breach is about, and the names are
                            what they would search for next. Truncated past three so a
                            cohort target cannot push the row open. */}
                        <div
                          className="text-[10px] text-slate-500"
                          title={sla.agents.length > 0 ? sla.agents.join(', ') : undefined}
                        >
                          {sla.agents.length === 0
                            ? 'No agent assigned'
                            : sla.agents.length <= 3
                              ? sla.agents.join(', ')
                              : `${sla.agents.slice(0, 3).join(', ')} +${sla.agents.length - 3} more`}
                        </div>
                      </div>
                      <div className="text-right">
                        {/* THE MEASUREMENT, IN ITS OWN UNIT. This rendered
                            `pct(sla.overallCompliance)` for every metric type, so a
                            201,826.9ms p99 displayed as "201826.90%". Only availability is
                            a percentage; everything else carries the unit the target
                            declared, read from the response rather than inferred. */}
                        <div className={`text-xl font-bold ${sla.measuredValue === null ? 'text-slate-400' : 'text-slate-900'}`}>
                          {sla.measuredValue === null
                            ? NOT_MEASURED
                            : sla.metricType === 'availability'
                              ? pct(sla.measuredValue)
                              : `${sla.measuredValue.toLocaleString(undefined, { maximumFractionDigits: 1 })}${sla.measuredUnit ? ` ${sla.measuredUnit}` : ''}`}
                        </div>
                        {/*
                          THE DENOMINATOR TRAVELS WITH THE RATIO. A ratio is only as fine
                          as its sample: measured 2026-11-23, four live runtimes reported
                          100% availability over 38 invocations, where one failure is 2.63
                          points. The percentage alone reads far stronger than that, so the
                          sample size is shown whenever the backend sends one (latency and
                          throughput are not ratios and send null, so nothing renders).
                        */}
                        {sla.sampleSize !== null && (
                          <div
                            className="text-[10px] text-slate-500 tabular-nums"
                            title={
                              `Measured over ${sla.sampleSize} invocation(s)` +
                              (sla.finestResolvablePct !== null
                                ? `. One failure moves this figure by ${sla.finestResolvablePct}` +
                                  ' percentage point(s), which is the smallest change this' +
                                  ' sample can express.'
                                : '.')
                            }
                          >
                            n={sla.sampleSize}
                          </div>
                        )}
                        {/*
                          Rendered on the NOTE's presence, never derived from sampleSize.
                          The backend sets it only when the target is actually tighter than
                          the sample can express; deriving a threshold here would put a
                          warning on every row and teach readers to skip it.
                        */}
                        {sla.precisionNote && (
                          <div
                            className="mt-0.5 inline-flex items-center gap-1 rounded px-1 py-0.5 bg-amber-50 text-amber-700 text-[10px]"
                            title={sla.precisionNote}
                          >
                            <Icon name="exclamation-triangle" className="w-3 h-3" />
                            <span>target finer than sample</span>
                          </div>
                        )}
                        <MiniSparkline data={sla.metrics[0]?.trend ?? []} color={trendColor} />
                      </div>
                    </div>

                    {/* Key Metrics */}
                    {sla.metrics.length === 0 ? (
                      <div className="mb-3 p-2 rounded-lg bg-slate-50 text-[10px] text-slate-500">
                        This SLA's metric definition is not in the compliance response, so there is
                        nothing to show against a target.
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-2 mb-3">
                        {sla.metrics.slice(0, isExpanded ? sla.metrics.length : 2).map(metric => (
                          <MetricTile key={metric.name} metric={metric} />
                        ))}
                      </div>
                    )}

                    {/* Footer */}
                    <div className="flex items-center justify-between pt-3 border-t border-slate-100">
                      <div className="flex items-center gap-3 text-[10px] text-slate-500">
                        <span>Window: {sla.measurementWindow ?? NOT_MEASURED}</span>
                        <span className="text-slate-300">|</span>
                        <span>
                          {sla.windowRemaining ? `${sla.windowRemaining} remaining` : 'no window countdown'}
                        </span>
                      </div>
                      <button
                        onClick={() => setExpandedSla(isExpanded ? null : sla.id)}
                        className="text-[10px] font-medium text-blue-600 hover:text-blue-700 flex items-center gap-1"
                      >
                        {isExpanded ? 'Collapse' : 'Expand'}
                        <Icon name={isExpanded ? 'chevron-up' : 'chevron-down'} className="w-3 h-3" />
                      </button>
                    </div>

                    {/* Expanded Content */}
                    {isExpanded && (
                      <div className="mt-4 pt-4 border-t border-slate-100 space-y-4">
                        <div>
                          <div className="text-xs font-medium text-slate-700 mb-1">Description</div>
                          <p className="text-xs text-slate-600">{sla.description || 'No description recorded'}</p>
                        </div>
                        <div className="grid grid-cols-2 gap-4">
                          <div>
                            <div className="text-xs font-medium text-slate-700 mb-2">Assigned Agents</div>
                            <div className="flex flex-wrap gap-1">
                              {sla.agents.length === 0
                                ? <span className="text-[10px] text-slate-400">None assigned</span>
                                : sla.agents.map(agent => (
                                    <span key={agent} className="text-[10px] px-2 py-0.5 bg-slate-100 text-slate-600 rounded">{agent}</span>
                                  ))}
                            </div>
                          </div>
                          <div>
                            <div className="text-xs font-medium text-slate-700 mb-2">Notification Channels</div>
                            <div className="flex flex-wrap gap-1">
                              {sla.notificationChannels.length === 0
                                ? <span className="text-[10px] text-slate-400">None configured</span>
                                : sla.notificationChannels.map(ch => (
                                    <span key={ch} className="text-[10px] px-2 py-0.5 bg-blue-50 text-blue-600 rounded">{ch}</span>
                                  ))}
                            </div>
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-4 text-xs">
                          <div>
                            <span className="text-slate-500">Template:</span>
                            <span className="ml-1 font-medium text-slate-700">{sla.template || 'Custom'}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Breach Threshold:</span>
                            <span className="ml-1 font-medium text-slate-700">{pct(sla.breachThreshold, 1)}</span>
                          </div>
                          <div>
                            <span className="text-slate-500">Last Updated:</span>
                            <span className="ml-1 font-medium text-slate-700">{sla.lastUpdated || NOT_MEASURED}</span>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* ═══════════════════ DEFINITIONS TAB ═══════════════════ */}
      {activeTab === 'definitions' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            {/* `slas.length` is what the TABLE below can show (evaluated rows plus this
                session's creates). It is NOT the number defined, and labelling it "defined"
                reported 0 for an account holding two targets. Both numbers, labelled. */}
            <div className="text-sm text-slate-600">
              {targets.loading
                ? 'Counting SLA targets…'
                : targets.count === null
                  ? `definition count not reported · ${slas.length} listed below`
                  : `${targets.count} ${targets.count === 1 ? 'target' : 'targets'} defined · ${slas.length} listed below`}
              {createdSlas.length > 0 && (
                <span className="text-slate-400"> · {createdSlas.length} created this session</span>
              )}
            </div>
            <button
              onClick={() => openCreate()}
              className="flex items-center gap-1.5 px-4 py-2 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700"
            >
              <Icon name="plus" className="w-4 h-4" />
              Create SLA
            </button>
          </div>

          {/* Templates */}
          <div className={`${CARD} p-4`}>
            <div className="flex items-center gap-2 mb-3">
              <div className="text-sm font-semibold text-slate-900">SLA Templates</div>
              {/* These four are static config in this file, not anything AWS reported. */}
              <MockDataBadge integration="template presets are local config, not stored targets" />
            </div>
            <div className="grid grid-cols-4 gap-3">
              {SLA_TEMPLATES.map(tpl => (
                <button
                  key={tpl.id}
                  onClick={() => openCreate(tpl.id)}
                  className="p-3 rounded-lg border border-slate-200 hover:border-blue-300 hover:bg-blue-50/50 text-left transition-colors"
                >
                  <div className="text-xs font-semibold text-slate-900">{tpl.name}</div>
                  <div className="mt-2 space-y-1 text-[10px] text-slate-500">
                    <div>Availability: {tpl.availability}%</div>
                    <div>Latency P99: {tpl.latencyP99}ms</div>
                    <div>Error Rate: {tpl.errorRate}%</div>
                    <div>Window: {tpl.window}</div>
                  </div>
                  <div className="mt-2 text-[9px] text-blue-600">Creates 3 SLA targets</div>
                </button>
              ))}
            </div>
          </div>

          {/* SLA Table */}
          {slas.length === 0 ? (
            <NoSlaTargets onCreate={() => openCreate()} note={slasNote} targets={targets} />
          ) : (
            <div className={`${CARD} overflow-hidden`}>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th scope="col" className="text-left py-3 px-4 font-semibold text-slate-700">SLA Name</th>
                    <th scope="col" className="text-left py-3 px-4 font-semibold text-slate-700">Metric / Target</th>
                    <th scope="col" className="text-center py-3 px-4 font-semibold text-slate-700">Agents</th>
                    <th scope="col" className="text-center py-3 px-4 font-semibold text-slate-700">Window</th>
                    <th scope="col" className="text-center py-3 px-4 font-semibold text-slate-700">Created</th>
                    <th scope="col" className="text-center py-3 px-4 font-semibold text-slate-700">Status</th>
                    <th scope="col" className="text-center py-3 px-4 font-semibold text-slate-700">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {slas.map(sla => (
                    <tr key={sla.id} className="hover:bg-slate-50/50">
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900 flex items-center gap-2">
                          {sla.name}
                          {sla.origin === 'created' && <CreatedThisSessionChip />}
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">
                          {sla.description || 'No description recorded'}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-slate-600">
                        {sla.metrics.length === 0
                          ? NOT_MEASURED
                          : sla.metrics.map(m => `${m.name} ${m.target}${m.unit}`).join(', ')}
                      </td>
                      <td className="py-3 px-4 text-center text-slate-600">{sla.agents.length}</td>
                      <td className="py-3 px-4 text-center text-slate-600 capitalize">
                        {sla.measurementWindow ?? NOT_MEASURED}
                      </td>
                      <td className="py-3 px-4 text-center text-slate-600">{sla.createdDate || NOT_MEASURED}</td>
                      <td className="py-3 px-4 text-center"><StatusBadge status={sla.status} /></td>
                      <td className="py-3 px-4 text-center">
                        {/* Was a button that toasted "Edit SLA (demo)". There is no update
                            route on the operations router - only POST /sla - so a control
                            that looks like it edits is a promise the backend cannot keep. */}
                        <button
                          disabled
                          title="No SLA update route exists on the backend (only POST /operations/sla)."
                          className="text-slate-400 cursor-not-allowed font-medium"
                        >
                          Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ═══════════════════ BREACHES TAB ═══════════════════ */}
      {activeTab === 'breaches' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-slate-600">SLA breach records for the last 30 days</div>
            <LiveDataBadge live={breachesLive} source={breachesSource} detail={breachesNote} />
          </div>

          {/* Active Breaches Summary. When the breach store is not a measurement these are
              counts of nothing, so they render as em dashes rather than as an alarm. */}
          <div className="grid grid-cols-4 gap-4">
            {([
              { label: 'Active Breaches', count: breaches.filter(b => b.status === 'active').length, colour: 'danger' as StatCardVariant },
              { label: 'Acknowledged', count: breaches.filter(b => b.status === 'acknowledged').length, colour: 'warning' as StatCardVariant },
              { label: 'Resolved', count: breaches.filter(b => b.status === 'resolved').length, colour: 'success' as StatCardVariant },
            ]).map(stat => (
              <StatCard
                key={stat.label}
                label={stat.label}
                value={breachesLive ? stat.count : NOT_MEASURED}
                variant={!breachesLive ? 'muted' : stat.count > 0 ? stat.colour : 'default'}
                sub={
                  <KpiSource
                    live={breachesLive}
                    measured={breachesLive}
                    sub="last 30 days"
                    need="SLA breach records (DynamoDB)"
                    unmeasured="The breach store did not report a measurement for this window."
                  />
                }
              />
            ))}
            <StatCard
              label="Avg Resolution"
              value={kpis.avgResolutionLabel ?? NOT_MEASURED}
              variant={kpis.avgResolutionLabel ? 'default' : 'muted'}
              sub={
                <KpiSource
                  live={breachesLive}
                  measured={kpis.avgResolutionLabel !== null}
                  sub="resolved breaches only"
                  need="SLA breach records (DynamoDB)"
                  unmeasured="No breach has both a start and an end timestamp, so there is no duration to average."
                />
              }
            />
          </div>

          {/* Breach list */}
          {breaches.length === 0 ? (
            <EmptyPanel
              icon="check-circle"
              title={breachesLive
                ? 'No SLA breach has been recorded in the last 30 days.'
                : 'The breach store did not report a measurement.'}
              detail={breachesNote ?? (breachesLive
                ? 'A breach row is written when a defined SLA target is measured as missed. With no SLA target defined there is nothing that can breach.'
                : `Source: ${breachesSource}.`)}
            />
          ) : (
            <div className={CARD}>
              <div className="px-4 py-3 border-b border-slate-100">
                <div className="text-sm font-semibold text-slate-900">Active and Recent Breaches</div>
              </div>
              <div className="divide-y divide-slate-100">
                {breaches.map(breach => (
                  <div key={breach.id} className={`p-4 hover:bg-slate-50/50 ${breach.status === 'active' ? 'bg-rose-50/30' : ''}`}>
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <SeverityBadge severity={breach.severity} />
                          <span className={`text-[9px] font-medium px-1.5 py-0.5 rounded ${
                            breach.status === 'active' ? 'bg-rose-100 text-rose-700' :
                            breach.status === 'acknowledged' ? 'bg-amber-100 text-amber-700' :
                            'bg-emerald-100 text-emerald-700'
                          }`}>
                            {breach.status}
                          </span>
                          {breach.incidentId && (
                            <span className="text-[10px] text-blue-600">{breach.incidentId}</span>
                          )}
                        </div>
                        <div className="text-sm font-medium text-slate-900">
                          {breach.metricName ? `${breach.slaName} - ${breach.metricName}` : breach.slaName}
                        </div>
                        <div className="flex items-center gap-4 mt-2 text-[10px] text-slate-500">
                          <span>Started: {new Date(breach.startTime).toLocaleString()}</span>
                          <span className="text-slate-300">|</span>
                          <span>Duration: {breach.duration}</span>
                          {breach.impactedAgents.length > 0 && (
                            <>
                              <span className="text-slate-300">|</span>
                              <span>Impacted: {breach.impactedAgents.join(', ')}</span>
                            </>
                          )}
                        </div>
                        {breach.rootCause && (
                          <div className="mt-2 text-xs text-slate-600">
                            <span className="font-medium">Root Cause:</span> {breach.rootCause}
                          </div>
                        )}
                      </div>
                      <button
                        onClick={() => setSelectedBreach(breach)}
                        className="px-3 py-1.5 text-xs font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50"
                      >
                        Details
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ═══════════════════ REPORTS TAB ═══════════════════ */}
      {activeTab === 'reports' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-slate-600">Compliance reports for auditors and stakeholders</div>
            <div className="flex items-center gap-2">
              <LiveDataBadge live={reportsLive} source={reportsSource} detail={reportsNote} />
              <button
                disabled
                title="No export route exists on the backend yet."
                className="px-3 py-2 text-xs font-medium text-slate-400 border border-slate-200 rounded-lg cursor-not-allowed"
              >
                Export CSV
              </button>
              <button
                disabled
                title="No export route exists on the backend yet."
                className="px-3 py-2 text-xs font-medium text-slate-400 bg-slate-100 rounded-lg cursor-not-allowed"
              >
                Export PDF
              </button>
            </div>
          </div>

          {/* Report Cards */}
          {complianceReports.length === 0 ? (
            <EmptyPanel
              icon="document-check"
              title="No compliance report is available for this period."
              detail={reportsNote ??
                'The report is generated from evaluated SLA targets and breach records. ' +
                'Until an SLA target is defined and measured, there is nothing to report on.'}
            />
          ) : (
            <div className="grid grid-cols-2 gap-4">
              {complianceReports.map(report => (
                <div key={report.id} className={`${CARD} p-4`}>
                  <div className="flex items-start justify-between mb-3">
                    <div>
                      <div className="text-sm font-semibold text-slate-900">{report.period}</div>
                      {/* The ungraded count is stated HERE rather than left to a tooltip:
                          the figures on this card all use the graded denominator, so a
                          target that was not graded is silently absent from every number
                          above unless the caption says how many. */}
                      <div className="text-[10px] text-slate-500">
                        {report.slasTotal === 0
                          ? `No SLA was graded in this window${report.ungradedCount > 0 ? ` (${report.ungradedCount} defined but not evaluable)` : ''}`
                          : `${report.slasTotal} SLA${report.slasTotal === 1 ? '' : 's'} graded${report.ungradedCount > 0 ? ` · ${report.ungradedCount} not evaluable, excluded` : ''}`}
                      </div>
                    </div>
                    {/* null compliance stays slate. `null >= 99.5` is false but `null <= x`
                        is true in JS, so a null must never reach a threshold comparison.

                        THESE THRESHOLDS WERE 99.5 / 99.0 AND THAT IS AN AVAILABILITY SCALE
                        ON A COUNT-OF-TARGETS NUMBER. This figure is the SHARE OF GRADED SLAs
                        THAT ARE COMPLIANT, so its resolution is 1/n: with three targets the
                        only reachable values are 0, 33.3, 66.7 and 100, and every one except
                        100 fell below both boundaries. The amber band could not be entered
                        at all until twenty targets were defined, so a single breach out of
                        three and a total collapse rendered the identical red.

                        100 is the only all-clear, because anything less means a target is
                        breaching right now; >= 80 is amber. Measured live on 2026-11-24 this
                        reads 33.3% red, which is correct - two of three are in breach. */}
                    <div
                      className={`text-xl font-bold ${
                        report.overallCompliance === null ? 'text-slate-400'
                          : report.overallCompliance >= 100 ? 'text-emerald-600'
                          : report.overallCompliance >= 80 ? 'text-amber-600'
                          : 'text-rose-600'
                      }`}
                      title={
                        report.overallCompliance === null
                          ? 'No SLA was graded in this window, so there is no compliance share to report.'
                          : `Share of the ${report.slasTotal} graded SLA(s) that are compliant. With ${report.slasTotal} target(s) the finest value this can express is ${(100 / Math.max(1, report.slasTotal)).toFixed(1)} percentage points.`
                      }
                    >
                      {pct(report.overallCompliance)}
                    </div>
                  </div>
                  <div className="grid grid-cols-4 gap-2">
                    <MiniStatCard
                      label="SLAs Met"
                      value={report.slasMet ?? NOT_MEASURED}
                      variant={typeof report.slasMet === 'number' ? 'success' : 'muted'}
                      title={
                        report.slasMet === null
                          ? 'No SLA in this window was graded, so there is no met/missed split to report.'
                          : `${report.slasMet} of the ${report.slasTotal} graded SLA(s) are compliant. The denominator is graded SLAs, not targets defined, because an ungraded target is not a missed one.`
                      }
                    />
                    <MiniStatCard
                      label="SLAs Graded"
                      value={report.slasTotal}
                      variant="default"
                      title={
                        report.ungradedCount > 0
                          ? `${report.slasTotal} target(s) were graded; ${report.ungradedCount} more are defined but could not be evaluated in this window, so they are excluded from the figures here rather than counted as failures.`
                          : 'Every SLA target defined was graded in this window.'
                      }
                    />
                    <MiniStatCard
                      label="Breach Records"
                      value={report.breachCount}
                      variant={report.breachCount > 0 ? 'danger' : 'default'}
                      // LABELLED "Breaches" UNTIL 2026-11-24, WHICH MADE A TRUE PAIR OF
                      // NUMBERS READ AS A CONTRADICTION. This counts breach EVENTS written
                      // to the Operations store; the status column counts targets currently
                      // in breach. Measured against the live demo the same day: 0 records
                      // beside 2 breached targets, because nothing writes a breach record
                      // yet. Under the old label that is "Breaches 0" next to two rows
                      // marked breached, and the honest explanation was buried in a tooltip.
                      title="Breach EVENTS recorded in the Operations store for this window. This is not the number of targets currently in breach - see each SLA's status for that. The two differ when a target is breaching but no breach record has been written."
                    />
                    <MiniStatCard
                      label="Avg Resolution"
                      value={report.avgResolutionTime ?? NOT_MEASURED}
                      variant={report.avgResolutionTime ? 'info' : 'muted'}
                      title="Needs a resolved breach with both a start and an end timestamp."
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Per-SLA Breakdown */}
          <div className={`${CARD} p-4`}>
            <div className="text-sm font-semibold text-slate-900 mb-4">Compliance by SLA (Current Period)</div>
            {slas.length === 0 ? (
              // Same two causes as the dashboard's empty state, same rule: do not claim nothing
              // is defined when the definition count says otherwise.
              <div className="text-xs text-slate-500">
                {targets.count !== null && targets.count > 0
                  ? `${targets.count} SLA ${targets.count === 1 ? 'target is' : 'targets are'} defined, but none has a measured compliance value, so there is no breakdown to draw. A bar at 0% would be a score nobody computed.`
                  : targets.count === 0
                    ? 'No SLA target is defined. Create one to start measuring.'
                    : 'No SLA had a measured compliance value in this period, and how many targets are defined could not be read.'}
              </div>
            ) : (
              <div className="space-y-3">
                {slas.map(sla => {
                  // THE BAR WAS DRAWN FROM THE RAW MEASUREMENT AND PAINTED BREACHES GREEN.
                  // Width was `Math.min(value, 100)%` and colour `value >= 99.5 ? emerald`,
                  // with `value` being whatever unit the metric used -- so every latency
                  // target in milliseconds was >= 99.5 and >= 100, and a 201,826.9ms p99
                  // against a 60,000ms ceiling rendered as a FULL-WIDTH EMERALD bar beside
                  // a "Breached" badge. Measured on the deployed demo 2026-11-24.
                  //
                  // Width is now USAGE AGAINST THE TARGET, which is comparable across
                  // metric types, and colour comes from the status the evaluator assigned
                  // rather than from a threshold re-derived here. Two sources of truth for
                  // one verdict is what let the bar disagree with the badge next to it.
                  const usage = sla.ratioToTargetPct;
                  const barColour =
                    sla.status === 'breached' ? 'bg-rose-500'
                      : sla.status === 'at-risk' ? 'bg-amber-500'
                      : sla.status === 'meeting' ? 'bg-emerald-500'
                      : 'bg-slate-300';
                  return (
                    <div key={sla.id} className="flex items-center gap-4">
                      <div className="w-48 text-xs text-slate-700 truncate" title={sla.name}>{sla.name}</div>
                      <div className="flex-1">
                        <div
                          className="h-3 rounded-full bg-slate-100 overflow-hidden"
                          title={
                            usage === null
                              ? 'Not measured, so there is no bar to draw. A bar at 0% would be a score nobody computed.'
                              : `${usage.toFixed(0)}% of target consumed${usage > 100 ? ' (over target, clamped to full width)' : ''}. Colour is the evaluator's verdict, not a threshold re-derived here.`
                          }
                        >
                          {usage !== null && (
                            <div
                              className={`h-full rounded-full ${barColour}`}
                              style={{ width: `${Math.max(2, Math.min(usage, 100))}%` }}
                            />
                          )}
                        </div>
                      </div>
                      {/* The number beside the bar is the MEASUREMENT with its unit, not a
                          percentage. Availability is the one type where those coincide. */}
                      <div className={`w-24 text-right text-xs font-medium tabular-nums ${sla.measuredValue === null ? 'text-slate-400' : 'text-slate-700'}`}>
                        {sla.measuredValue === null
                          ? NOT_MEASURED
                          : sla.metricType === 'availability'
                            ? pct(sla.measuredValue)
                            : `${sla.measuredValue.toLocaleString(undefined, { maximumFractionDigits: 1 })}${sla.measuredUnit ? ` ${sla.measuredUnit}` : ''}`}
                      </div>
                      <StatusBadge status={sla.status} />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ═══════════════════ ERROR BUDGET TAB ═══════════════════ */}
      {activeTab === 'error-budget' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-slate-600">Error budget consumption per SLA</div>
            <LiveDataBadge live={budgetsLive} source={budgetsSource} detail={budgetsNote} />
          </div>
          {budgetsNote && (
            <div className="text-[10px] text-slate-500 flex items-start gap-1">
              <Icon name="information-circle" className="w-3 h-3 mt-0.5 shrink-0" />
              <span>{budgetsNote}</span>
            </div>
          )}

          {errorBudgets.length === 0 ? (
            <EmptyPanel
              icon="chart-bar"
              title="No error budget is tracked."
              detail={
                'A budget row exists only for an SLA whose window has a measured value - the ' +
                'backend omits the rest rather than deriving budget minutes from a number ' +
                'nobody measured. Define an SLA target and wire its metric to CloudWatch to ' +
                'populate this tab.'
              }
            />
          ) : (
            <>
              {/* Budget Overview Cards */}
              <div className="grid grid-cols-2 gap-4">
                {errorBudgets.map(budget => {
                  const isExhausted = budget.remainingPercent <= 0;
                  const isCritical = budget.remainingPercent > 0 && budget.remainingPercent <= 20;
                  const borderColor = isExhausted ? 'border-rose-300' : isCritical ? 'border-amber-300' : 'border-slate-200/60';
                  const bgColor = isExhausted ? 'bg-rose-50/80' : isCritical ? 'bg-amber-50/80' : 'bg-white/80';

                  return (
                    <div key={budget.slaId} className={`${bgColor} backdrop-blur-sm rounded-xl border ${borderColor} shadow-sm p-4`}>
                      <div className="flex items-start justify-between mb-3">
                        <div>
                          <div className="text-sm font-semibold text-slate-900">{budget.slaName}</div>
                          <div className="flex items-center gap-2 mt-1">
                            <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${
                              isExhausted ? 'bg-rose-100 text-rose-700' :
                              isCritical ? 'bg-amber-100 text-amber-700' :
                              'bg-emerald-100 text-emerald-700'
                            }`}>
                              {isExhausted ? 'EXHAUSTED' : isCritical ? 'CRITICAL' : 'HEALTHY'}
                            </span>
                            {budget.burnRateTrend && (
                              <span className={`text-[10px] px-1.5 py-0.5 rounded ${
                                budget.burnRateTrend === 'increasing' ? 'bg-rose-50 text-rose-600' :
                                budget.burnRateTrend === 'decreasing' ? 'bg-emerald-50 text-emerald-600' :
                                'bg-slate-50 text-slate-600'
                              }`}>
                                Burn rate: {budget.burnRateTrend}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className={`text-2xl font-bold ${isExhausted ? 'text-rose-600' : isCritical ? 'text-amber-600' : 'text-emerald-600'}`}>
                            {budget.remainingPercent.toFixed(1)}%
                          </div>
                          <div className="text-[10px] text-slate-500">remaining</div>
                        </div>
                      </div>

                      {/* Budget Bar */}
                      <div className="mb-3">
                        <div className="h-4 rounded-full bg-slate-200 overflow-hidden">
                          <div
                            className={`h-full rounded-full ${isExhausted ? 'bg-rose-500' : isCritical ? 'bg-amber-500' : 'bg-emerald-500'}`}
                            style={{ width: `${Math.max(0, Math.min(budget.remainingPercent, 100))}%` }}
                          />
                        </div>
                        {/* Budget minutes are only derivable for availability SLAs. */}
                        <div className="flex justify-between mt-1 text-[10px] text-slate-500">
                          <span>Used: {minutes(budget.usedBudgetMinutes)}</span>
                          <span>Total: {minutes(budget.totalBudgetMinutes)}</span>
                        </div>
                      </div>

                      {/* Burn-down Chart - needs stored history, so hidden when absent */}
                      {budget.history.length > 0 ? (
                        <div className="h-24">
                          <ResponsiveContainer width="100%" height="100%">
                            <AreaChart data={budget.history}>
                              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                              <XAxis dataKey="date" tick={{ fontSize: 9 }} />
                              <YAxis domain={[-50, 100]} tick={{ fontSize: 9 }} />
                              <Tooltip contentStyle={tooltipStyle} />
                              <Area
                                type="monotone"
                                dataKey="remaining"
                                stroke={isExhausted ? '#ef4444' : isCritical ? '#f59e0b' : '#10b981'}
                                fill={isExhausted ? '#fecaca' : isCritical ? '#fef3c7' : '#d1fae5'}
                              />
                            </AreaChart>
                          </ResponsiveContainer>
                        </div>
                      ) : (
                        <div className="h-24 flex items-center justify-center rounded-lg bg-slate-50 text-[10px] text-slate-400">
                          No burn-down history recorded
                        </div>
                      )}

                      {budget.projectedExhaustion && (
                        <div className="mt-2 text-[10px] text-rose-600 font-medium">
                          Projected exhaustion: {budget.projectedExhaustion}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Budget Alerts */}
              <div className={`${CARD} p-4`}>
                <div className="text-sm font-semibold text-slate-900 mb-3">Error Budget Alerts</div>
                {errorBudgets.filter(b => b.remainingPercent <= 30).length === 0 ? (
                  <div className="text-xs text-slate-500">
                    No SLA is below 30% of its error budget.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {errorBudgets.filter(b => b.remainingPercent <= 30).map(budget => (
                      <div key={budget.slaId} className={`p-3 rounded-lg ${budget.remainingPercent <= 0 ? 'bg-rose-50 border border-rose-200' : 'bg-amber-50 border border-amber-200'}`}>
                        <div className="flex items-center gap-2">
                          <Icon name="exclamation-triangle" className={`w-4 h-4 ${budget.remainingPercent <= 0 ? 'text-rose-600' : 'text-amber-600'}`} />
                          <span className="text-xs font-medium text-slate-900">{budget.slaName}</span>
                          <span className={`text-[10px] ml-auto ${budget.remainingPercent <= 0 ? 'text-rose-600' : 'text-amber-600'}`}>
                            {budget.remainingPercent <= 0 ? 'Budget exhausted - SLA breached' : `${budget.remainingPercent.toFixed(1)}% remaining - take action`}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ═══════════════════ CREATE SLA MODAL ═══════════════════ */}
      {showCreateSla && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={closeCreate}>
          <div className="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4 max-h-[85vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="p-6 border-b border-slate-200">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-semibold text-slate-900">Create SLA</h3>
                <button onClick={closeCreate} className="text-slate-400 hover:text-slate-600 text-xl" aria-label="Close">&times;</button>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                Persisted by POST /operations/sla. Requires the ADMIN role.
              </p>
            </div>
            <div className="p-6 space-y-4">
              <div>
                <label htmlFor={slaTemplateId} className="text-xs font-medium text-slate-700 block mb-2">Template</label>
                <select
                  id={slaTemplateId}
                  value={selectedTemplate || ''}
                  onChange={e => {
                    const id = e.target.value || null;
                    const tpl = id ? SLA_TEMPLATES.find(t => t.id === id) : null;
                    setSelectedTemplate(id);
                    // Keep the window in step with the template the user just picked, so the
                    // summary below is not describing a window the request will not carry.
                    if (tpl) setForm(f => ({ ...f, window: tpl.window }));
                  }}
                  className="w-full text-sm p-2 border border-slate-200 rounded-lg"
                >
                  <option value="">Custom (single metric)</option>
                  {SLA_TEMPLATES.map(tpl => (
                    <option key={tpl.id} value={tpl.id}>{tpl.name} (3 targets)</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor={slaNameId} className="text-xs font-medium text-slate-700 block mb-2">Name</label>
                <input
                  id={slaNameId}
                  type="text"
                  value={form.name}
                  onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                  placeholder="e.g. Claims triage agent availability"
                  className="w-full text-sm p-2 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label htmlFor={slaDescId} className="text-xs font-medium text-slate-700 block mb-2">Description</label>
                <textarea
                  id={slaDescId}
                  value={form.description}
                  onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                  placeholder="What this SLA covers and who owns it"
                  className="w-full text-sm p-3 border border-slate-200 rounded-lg resize-none"
                  rows={3}
                />
              </div>
              <div>
                <label htmlFor={slaWindowId} className="text-xs font-medium text-slate-700 block mb-2">Measurement Window</label>
                <select
                  id={slaWindowId}
                  value={form.window}
                  onChange={e => setForm(f => ({ ...f, window: e.target.value as MeasurementWindow }))}
                  className="w-full text-sm p-2 border border-slate-200 rounded-lg"
                >
                  {MEASUREMENT_WINDOW_OPTIONS.map(w => (
                    <option key={w} value={w} className="capitalize">{w}</option>
                  ))}
                </select>
              </div>

              {/* The metric is REQUIRED by the backend. Without these two fields a custom
                  SLA sent no metric at all and the create could never succeed. */}
              {selectedTemplate ? (
                <div className="bg-blue-50 rounded-lg p-3">
                  <div className="text-xs font-medium text-blue-900 mb-2">
                    Template targets (one SLA target each)
                  </div>
                  {(() => {
                    const tpl = SLA_TEMPLATES.find(t => t.id === selectedTemplate);
                    return tpl ? (
                      <div className="grid grid-cols-2 gap-2 text-[11px] text-blue-700">
                        <div>Availability: {tpl.availability}%</div>
                        <div>Latency P99: {tpl.latencyP99}ms</div>
                        <div>Error Rate: {tpl.errorRate}%</div>
                        <div>Window: {form.window}</div>
                      </div>
                    ) : null;
                  })()}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor={slaMetricId} className="text-xs font-medium text-slate-700 block mb-2">Metric</label>
                    <select
                      id={slaMetricId}
                      value={form.metric}
                      onChange={e => setForm(f => ({ ...f, metric: e.target.value as CustomMetricKey }))}
                      className="w-full text-sm p-2 border border-slate-200 rounded-lg"
                    >
                      {(Object.keys(CUSTOM_METRICS) as CustomMetricKey[]).map(key => (
                        <option key={key} value={key}>{CUSTOM_METRICS[key].label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor={slaTargetId} className="text-xs font-medium text-slate-700 block mb-2">
                      Target ({CUSTOM_METRICS[form.metric].unit || 'count'})
                    </label>
                    <input
                      id={slaTargetId}
                      type="number"
                      step="any"
                      value={form.target}
                      onChange={e => setForm(f => ({ ...f, target: e.target.value }))}
                      placeholder={CUSTOM_METRICS[form.metric].placeholder}
                      className="w-full text-sm p-2 border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>
              )}

              <div className="text-[10px] text-slate-500 flex items-start gap-1">
                <Icon name="information-circle" className="w-3 h-3 mt-0.5 shrink-0" />
                <span>
                  The target is stored immediately. Its compliance stays "Not measured" until the
                  metric behind it is wired to CloudWatch, so a new SLA never reads as already met.
                </span>
              </div>
            </div>
            <div className="p-4 border-t border-slate-200 flex justify-end gap-2">
              <button
                onClick={handleCreateSLA}
                disabled={creating}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {creating ? 'Creating…' : 'Create SLA'}
              </button>
              <button onClick={closeCreate} className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ BREACH DETAIL MODAL ═══════════════════ */}
      {selectedBreach && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setSelectedBreach(null)}>
          <div className="bg-white rounded-xl shadow-xl max-w-2xl w-full mx-4 max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="p-6 border-b border-slate-200">
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <SeverityBadge severity={selectedBreach.severity} />
                    <span className={`text-[10px] font-medium px-2 py-1 rounded ${
                      selectedBreach.status === 'active' ? 'bg-rose-100 text-rose-700' :
                      selectedBreach.status === 'acknowledged' ? 'bg-amber-100 text-amber-700' :
                      'bg-emerald-100 text-emerald-700'
                    }`}>
                      {selectedBreach.status}
                    </span>
                  </div>
                  <h3 className="text-lg font-semibold text-slate-900">{selectedBreach.slaName}</h3>
                  <div className="text-sm text-slate-600 mt-1">Metric: {selectedBreach.metricName ?? 'not recorded'}</div>
                </div>
                <button onClick={() => setSelectedBreach(null)} className="text-slate-400 hover:text-slate-600 text-xl" aria-label="Close">&times;</button>
              </div>
            </div>
            <div className="p-6 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Start Time</div>
                  <div className="text-sm text-slate-700">{new Date(selectedBreach.startTime).toLocaleString()}</div>
                </div>
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Duration</div>
                  <div className="text-sm text-slate-700">{selectedBreach.duration}</div>
                </div>
                {selectedBreach.endTime && (
                  <div>
                    <div className="text-xs font-medium text-slate-500 mb-1">End Time</div>
                    <div className="text-sm text-slate-700">{new Date(selectedBreach.endTime).toLocaleString()}</div>
                  </div>
                )}
                {selectedBreach.incidentId && (
                  <div>
                    <div className="text-xs font-medium text-slate-500 mb-1">Linked Incident</div>
                    <div className="text-sm text-blue-600 font-medium">{selectedBreach.incidentId}</div>
                  </div>
                )}
              </div>
              <div>
                <div className="text-xs font-medium text-slate-500 mb-1">Impacted Agents</div>
                <div className="flex flex-wrap gap-1">
                  {selectedBreach.impactedAgents.length === 0
                    ? <span className="text-xs text-slate-400">Not recorded</span>
                    : selectedBreach.impactedAgents.map(agent => (
                        <span key={agent} className="text-xs px-2 py-1 bg-slate-100 text-slate-600 rounded">{agent}</span>
                      ))}
                </div>
              </div>
              {selectedBreach.rootCause && (
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Root Cause</div>
                  <div className="text-sm text-slate-700 bg-slate-50 p-3 rounded-lg">{selectedBreach.rootCause}</div>
                </div>
              )}
              {selectedBreach.resolutionNotes && (
                <div>
                  <div className="text-xs font-medium text-slate-500 mb-1">Resolution Notes</div>
                  <div className="text-sm text-slate-700 bg-emerald-50 p-3 rounded-lg">{selectedBreach.resolutionNotes}</div>
                </div>
              )}
            </div>
            <div className="p-4 border-t border-slate-200 flex justify-end gap-2">
              {selectedBreach.status === 'active' && (
                <button
                  onClick={() => handleAcknowledgeBreach(selectedBreach.id)}
                  className="px-4 py-2 text-xs font-medium text-amber-700 bg-amber-100 rounded-lg hover:bg-amber-200"
                >
                  Acknowledge
                </button>
              )}
              {selectedBreach.status !== 'resolved' && (
                <button
                  onClick={() => handleResolveBreach(selectedBreach.id)}
                  className="px-4 py-2 text-xs font-medium text-white bg-emerald-600 rounded-lg hover:bg-emerald-700"
                >
                  Mark Resolved
                </button>
              )}
              <button onClick={() => setSelectedBreach(null)} className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50">
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ TOAST ═══════════════════ */}
      {toast && (
        <div className={`fixed bottom-6 right-6 max-w-md px-4 py-3 rounded-lg shadow-lg text-sm font-medium z-50 ${
          toast.type === 'success' ? 'bg-emerald-500 text-white' :
          toast.type === 'error' ? 'bg-rose-500 text-white' :
          'bg-slate-800 text-white'
        }`}>
          {toast.message}
        </div>
      )}
    </div>
  );
}
