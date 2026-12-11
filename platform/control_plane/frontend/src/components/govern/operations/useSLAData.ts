/**
 * useSLAData - Hooks for SLA management backed by the operations API.
 *
 * Provides:
 *   - useSLAs() - SLA list + error budgets + create
 *   - useSLABreaches() - Breach management with acknowledge/resolve actions
 *   - useSLACompliance(period) - Compliance report for a given period
 *
 * Backend routes (all under /api/v1/govern/operations):
 *   GET   /sla                                 SLA list with compliance status
 *   GET   /sla/{id}                            One SLA definition (+ store provenance)
 *   GET   /sla/breaches?days=N                 Breach records
 *   GET   /sla/compliance?days=N               Compliance report for the window
 *   GET   /sla/error-budgets                   Error-budget position per SLA
 *   POST  /sla                                 Create an SLA target
 *   PATCH /sla/breaches/{id}/acknowledge       Acknowledge a breach
 *   PATCH /sla/breaches/{id}/resolve           Resolve a breach
 *
 * ## WHAT WAS DELETED HERE, AND WHY
 *
 * This module used to ship four seeded constants - MOCK_SLAS (8 SLAs, the first claiming
 * 99.97% availability on a "Trading Platform Core"), MOCK_BREACHES (5 breaches, one
 * ACTIVE, linked to invented incident ids INC-2832..INC-2847), MOCK_ERROR_BUDGETS (4
 * budgets, one overspent at -26.4%) and MOCK_COMPLIANCE_REPORTS (99.12%, "6 of 8 SLAs
 * met") - as the initial state of every hook AND as the fallback on every non-live or
 * failed response.
 *
 * On this account that was not a fallback, it was the only thing on screen:
 *   - `/sla` answers live:true with ZERO targets, so the old `live && slas.length > 0`
 *     gate failed on the *length* clause and 8 fabricated SLAs rendered under a live
 *     page, driving "SLAs Meeting: 5" in emerald and "SLAs Breached: 1" in rose.
 *   - A fabricated ALARM is the worse half of that. "1 breached" sent an operator
 *     hunting a breach that cannot exist on an account with no SLA target defined.
 *
 * Initial state is now empty everywhere and there is no fallback: when a response is not
 * live, the list is cleared and `isLive`/`source`/`note` say so. An empty live response is
 * an honest empty state and the UI writes real copy for it.
 *
 * ## PROVENANCE, AND WHY A CREATED SLA IS NOT IN THE LIST
 *
 * `GET /sla` emits only SLAs whose compliance was EVALUATED.
 *
 * CORRECTED 2026-10-26: this used to say `_compute_sla_compliance` "returns None for every
 * SLA and every metric type today". That is now FALSE and was load-bearing - it is the
 * claim `mapSLAs` cited to justify discarding `current_value`, which threw away real
 * CloudWatch measurements. UPDATED 2026-11-23: ALL FOUR metric types are evaluated for
 * real - `latency` (p99 from AWS/Bedrock-AgentCore), `error_rate`
 * ((UserErrors + SystemErrors) / Invocations at Sum), `throughput` (Invocations at Sum
 * over the declared denominator) and `availability`
 * ((Invocations - SystemErrors) / Invocations at Sum, server-side failures only). The
 * "only `availability` has no evaluator" clause that stood here is gone.
 *
 * (It did once return three literals - 99.95 availability, 150ms latency, 0.1% error rate
 * - and derive a green verdict from them. Those are gone; the current numbers are
 * measured.)
 *
 * What has NOT changed is the emptiness of the response for the SEEDED targets, but the
 * reason recorded here was wrong about both halves. This said "measured 2026-10-26, only
 * `ava_strands_eval` and one gateway tool have a Latency series in the namespace at all".
 * Re-measured 2026-11-23: the namespace carries **45 Latency series across 11 AgentCore
 * runtimes**, so series are not scarce. And "None of the soc* runtimes the seeded targets
 * name publishes any series" was true for a cause nobody had checked - those five are
 * CLASSIC BEDROCK AGENTS, which AWS dimensions only by Operation and Operation+ModelId
 * with no agent identifier, so they can never publish a per-agent series; they have also
 * since been deleted. Re-derive a figure like this rather than quoting it. So:
 *   - 0 targets defined  -> live:true,  slas:[]  ("nothing to comply with" is measured)
 *   - targets defined    -> live:false, slas:[]  (nothing was evaluated, so the response
 *                                                 is not a measurement)
 * A target you just created therefore CANNOT come back from `/sla`, and neither can it
 * come back from `/sla/error-budgets`, which drops unmeasured SLAs for the same reason.
 * `createSLA` consequently keeps the API's own echo of what it persisted in
 * `createdTargets` and merges it into `slas` with `origin: 'created'`, so a successful
 * write is visible instead of looking like a no-op. Those rows carry status 'unknown' and
 * a null `current` on every metric: they are real definitions, not measurements.
 *
 * Measured values (`current`, `overallCompliance`, and anything derived from them) are
 * `null` throughout rather than a number nobody measured.
 */
import { useState, useEffect, useMemo, useCallback } from 'react';
import { useDataSources } from '../DataSourceContext';
import { usePollingKey } from '../usePollingKey';
// Deliberately the shared axios client, NOT window.fetch. Seven raw fetches used to live
// in this file, and the four OPERATOR/ADMIN writes among them (create SLA, acknowledge
// breach, resolve breach) carried no headers at all: they will 401 the moment auth is
// enforced, and the backend attributes an acknowledgement from `x-user-email`, so the
// acknowledging user was unattributable. The request interceptor in api/client.ts attaches
// both Authorization and x-user-email to every call.
import {
  governOperationsApi,
  type SLAListResponse as WireSLAListResponse,
  type SLABreach as WireSLABreach,
  type SLABreachResponse as WireSLABreachesResponse,
  type SLAErrorBudget as WireSLAErrorBudget,
  type SLAComplianceResponse as WireSLAComplianceReport,
  type SLATarget as WireSLATarget,
  type SLATargetCreate,
} from '../../../api/client';

// ═══════════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * 'unknown' covers SLAs that exist but have not been measured yet (e.g. one that
 * was just created), so the UI never has to guess "meeting".
 */
export type SLAStatus = 'meeting' | 'at-risk' | 'breached' | 'unknown';
export type MeasurementWindow = 'hourly' | 'daily' | 'weekly' | 'monthly';
export type BreachSeverity = 'critical' | 'high' | 'medium' | 'low';
export type BreachStatus = 'active' | 'resolved' | 'acknowledged';

export interface SLAMetric {
  name: string;
  target: number;
  /**
   * The measured value, or `null` when nothing measured it. Was a required `number`,
   * which only worked because the only rows that had metrics were the seeded ones. A
   * created target's metric is a target with no measurement, and `current: target` (what
   * the deleted demo path did) declares every new SLA exactly on target by construction.
   */
  current: number | null;
  unit: string;
  /** Burn/trend series. Empty until a historical store exists. */
  trend: number[];
  /**
   * Whether a lower value is better for this metric (e.g. latency, error rate).
   * When omitted, callers fall back to a unit/name heuristic. Set explicitly on
   * API-sourced rows from `metric_type` so "Met/Miss" never has to guess for
   * rate-style metrics whose target is >= 1 (e.g. Error Rate 5.0%).
   */
  lowerIsBetter?: boolean;
}

export interface SLADefinition {
  id: string;
  name: string;
  description: string;
  status: SLAStatus;
  /**
   * Overall compliance %. `null` when no measured value is available.
   *
   * CORRECTED 2026-10-26: the claim that this is "every SLA today, because the backend
   * compliance calculation returns None for all of them" is false - all four metric types
   * are evaluated against CloudWatch (availability since 2026-11-23; this read "three of
   * the four" until then). A row that reaches the UI from
   * `GET /sla` carries a genuine measurement, because unevaluated targets are OMITTED from
   * that response rather than sent with a null. Null here therefore means the value did
   * not arrive, not that the backend cannot measure.
   *
   * NARROWED 2026-11-24 TO AVAILABILITY ONLY. It previously carried the row's measured
   * value whatever its unit, and every consumer rendered it with a `%` suffix -- so a
   * latency p99 in milliseconds was published as a compliance percentage. Null now for
   * latency, throughput and error_rate; use `measuredValue` + `measuredUnit` to show those.
   */
  overallCompliance: number | null;
  /** The target's metric_type, normalised. Empty string when the row did not carry one. */
  metricType: string;
  /**
   * The measurement in the target's OWN declared unit, for any metric type. This is the
   * number to render; `overallCompliance` is only for the availability case where that
   * number happens to be a percentage.
   */
  measuredValue: number | null;
  /** Unit of `measuredValue`, read from the response - never inferred from metricType. */
  measuredUnit: string;
  /**
   * `measuredValue / target * 100`, the one figure that is comparable across metric types,
   * for drawing a bar. `null` when either side is missing or the target is 0.
   *
   * ITS MEANING DEPENDS ON THE METRIC'S DIRECTION AND THAT IS DELIBERATE. For a ceiling
   * (latency, error_rate) a fuller bar is worse and >100 means breached; for a floor
   * (availability, throughput) a fuller bar is better and 100 means the target is met. The
   * bar therefore shows POSITION RELATIVE TO TARGET in both cases, and the verdict is
   * carried by the colour, which comes from `status` - the evaluator's answer - rather than
   * from a threshold re-derived at the render site. Deriving it twice is exactly what let a
   * full-width green bar sit beside a "Breached" badge.
   */
  ratioToTargetPct: number | null;
  /**
   * How many invocations `overallCompliance` was computed over, and whether the target is
   * finer than that sample can express.
   *
   * A RATIO IS ONLY AS FINE AS ITS DENOMINATOR, and a true number can still read far
   * stronger than its sample supports. Measured on the reference fleet 2026-11-23: four
   * live runtimes gave 100% availability over 38 invocations, where one failure is 2.63
   * points - so a 99.9% floor (0.1 points allowed) could only ever read 100% or 97.37%,
   * and its error budget is all-or-nothing rather than something to burn down.
   *
   * `sampleSize` is null for latency and throughput, which are not ratios over an
   * invocation count - not 0, which would claim an empty sample.
   *
   * `precisionNote` is non-null ONLY when the target is tighter than the sample can
   * express. Render the caveat on its presence; do not derive it from sampleSize, or every
   * row gets a warning and readers learn to skip it.
   */
  sampleSize: number | null;
  finestResolvablePct: number | null;
  precisionNote: string | null;
  agents: string[];
  metrics: SLAMetric[];
  /** `null` when the definition metadata that carries it was not returned. */
  measurementWindow: MeasurementWindow | null;
  /** Not modelled by the backend SLA target; `null` for API-sourced SLAs. */
  breachThreshold: number | null;
  notificationChannels: string[];
  template?: string;
  createdDate: string;
  lastUpdated: string;
  /** `null` when the measurement window is unknown, so there is no window to count down. */
  windowRemaining: string | null;
  /**
   * Where this row came from.
   *   'compliance-list' - returned by GET /sla, so its compliance WAS evaluated.
   *   'created'         - this session POSTed it and the API echoed it back. A real,
   *                       persisted definition that GET /sla omits because nothing
   *                       measures it (see the module docstring).
   */
  origin: 'compliance-list' | 'created';
}

export interface Breach {
  id: string;
  slaId: string;
  slaName: string;
  /** Optional: no backend writer populates the breached metric name yet. */
  metricName?: string;
  /** Optional: no backend writer populates severity yet. */
  severity?: BreachSeverity;
  startTime: string;
  endTime?: string;
  duration: string;
  status: BreachStatus;
  rootCause?: string;
  incidentId?: string;
  resolutionNotes?: string;
  impactedAgents: string[];
}

export interface ErrorBudget {
  slaId: string;
  slaName: string;
  /** Only derivable for availability SLAs; undefined otherwise. */
  totalBudgetMinutes?: number;
  usedBudgetMinutes?: number;
  remainingPercent: number;
  /** Burn rate/trend/history need a historical store that does not exist yet. */
  burnRate?: number;
  burnRateTrend?: 'increasing' | 'stable' | 'decreasing';
  projectedExhaustion?: string;
  history: { date: string; remaining: number }[];
}

export interface ComplianceReport {
  id: string;
  period: string;
  /** `null` when compliance is not measured (see SLADefinition.overallCompliance). */
  overallCompliance: number | null;
  /** `null` when no SLA in the window was graded, so there is no met/missed split to show. */
  slasMet: number | null;
  /**
   * SLAs the evaluator GRADED, which is the denominator `slasMet` and `overallCompliance`
   * share. Deliberately not the number of targets defined: an ungraded target is not a
   * missed one, and counting it in this total would publish a measurement gap as a failure.
   */
  slasTotal: number;
  /** Targets that exist but were not graded in this window. Shown so the gap is visible. */
  ungradedCount: number;
  /**
   * Recorded breach EVENTS in the store -- not the number of targets currently in breach.
   * The two legitimately differ (the demo store measured 0 events beside 2 breached
   * targets on 2026-11-24, because nothing writes a breach record yet), so the label at
   * the render site has to say which one it is or the pair reads as a contradiction.
   */
  breachCount: number;
  /** `null` when no resolved breach carries both timestamps. */
  avgResolutionTime: string | null;
}

export interface SLACreateRequest {
  name: string;
  description: string;
  templateId?: string;
  measurementWindow: MeasurementWindow;
  agents: string[];
  /** At least one. A backend SLA target holds exactly one metric. */
  metrics: { name: string; target: number; unit: string; lowerIsBetter?: boolean }[];
  notificationChannels: string[];
}

/**
 * Whether a create actually landed somewhere durable.
 *
 * `POST /sla` answers 201 either way: `GovernOperationsService.create_sla` falls back to
 * `self._mem_slas.append(sla)` when the DynamoDB put fails, so a 201 alone cannot tell a
 * persisted target from one that dies with the process. The read-back through
 * `GET /sla/{id}` reports the store it came from, and that is the only signal that can.
 */
export type CreateDurability = 'durable' | 'not-durable' | 'unverified';

export interface SLACreateOutcome {
  created: SLADefinition[];
  durability: CreateDurability;
  /** dynamodb | memory | not-configured, or the read-back failure when unverified. */
  storeSource: string;
  note?: string;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Mappers (wire -> UI shapes)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Initial value for every `source` string in this file.
 *
 * These used to initialise to `'unavailable'`, which is an assertion — it says the API
 * was tried and could not be reached. Before the first request returns, nothing has been
 * tried, and the SLA Center rendered that assertion verbatim in its header caption
 * ("GET /operations/sla · unavailable") while the request was still queued. `'unavailable'`
 * remains correct where it is assigned from a rejection handler; only the pre-request
 * default changes. Pair it with the hook's `loading` flag at the display site.
 */
const SOURCE_NOT_YET_READ = 'not yet read';

const SLA_STATUS_MAP: Record<string, SLAStatus> = {
  compliant: 'meeting',
  at_risk: 'at-risk',
  breached: 'breached',
};

const MEASUREMENT_WINDOWS: MeasurementWindow[] = ['hourly', 'daily', 'weekly', 'monthly'];
const BREACH_SEVERITIES: BreachSeverity[] = ['critical', 'high', 'medium', 'low'];
const BURN_TRENDS: NonNullable<ErrorBudget['burnRateTrend']>[] = ['increasing', 'stable', 'decreasing'];

/** Display names for the four backend metric_type values. */
const METRIC_TYPE_LABELS: Record<string, string> = {
  availability: 'Availability',
  latency: 'Latency P99',
  error_rate: 'Error Rate',
  throughput: 'Throughput',
};

/** Units as the backend stores them (percent | ms | count) rendered for display. */
const TARGET_UNIT_LABELS: Record<string, string> = {
  percent: '%',
  ms: 'ms',
  count: '',
};

/** Lower is better for latency and error rate; higher is better for the other two. */
const METRIC_TYPE_LOWER_IS_BETTER: Record<string, boolean> = {
  availability: false,
  latency: true,
  error_rate: true,
  throughput: false,
};

function asMeasurementWindow(value: string | undefined | null): MeasurementWindow | null {
  return MEASUREMENT_WINDOWS.find(w => w === value) ?? null;
}

/** End of the measurement window that began at `start`. */
function windowEnd(window: MeasurementWindow, start: Date): Date {
  const end = new Date(start);
  if (window === 'hourly') end.setUTCHours(end.getUTCHours() + 1);
  else if (window === 'daily') end.setUTCDate(end.getUTCDate() + 1);
  else if (window === 'weekly') end.setUTCDate(end.getUTCDate() + 7);
  else end.setUTCMonth(end.getUTCMonth() + 1);
  return end;
}

function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'window closed';
  const hours = ms / 3_600_000;
  return hours < 48 ? `${Math.round(hours)} hours` : `${Math.round(hours / 24)} days`;
}

function formatDuration(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h === 0 ? `${m}m` : `${h}h ${m}m`;
}

function isoDate(value: string): string {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? '' : new Date(parsed).toISOString().slice(0, 10);
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

/**
 * Map the API SLA list into the shape this UI renders.
 *
 * The error-budget response carries the per-SLA definition metadata (metric type and
 * measurement window) that the compliance list omits, so the two are joined on sla_id.
 * When the budget row is absent the window is `null` rather than defaulting to 'monthly':
 * printing "Window: monthly" for a weekly SLA is a small fabrication of exactly the kind
 * this file exists to stop, and a null renders as an em dash.
 *
 * MEASURED VALUES ARE NOW SURFACED (fixed 2026-10-26).
 *
 * This function used to pin `overallCompliance: null` and `metrics: []` for EVERY row,
 * with the comment "measured values are deliberately dropped". That was correct when
 * written - `_compute_sla_compliance` returned None for every metric type, so there was
 * nothing to surface and `current_value` could only have been a placeholder.
 *
 * It is no longer correct. All four metric types are now evaluated against CloudWatch for
 * real (`latency` at p99, `error_rate` from (UserErrors + SystemErrors) / Invocations at
 * Sum, `throughput` from Invocations at Sum, and `availability` from
 * (Invocations - SystemErrors) / Invocations at Sum), and - this is the part that made the
 * bug invisible - `GET /sla` only RETURNS rows it
 * managed to evaluate. So every row reaching this function carries a genuine measurement,
 * and dropping it meant a real CloudWatch number arrived in the browser and was thrown
 * away, after which SLACenter rendered "This SLA's metric definition is not in the
 * compliance response".
 *
 * `current_value` is typed as a required `number` on the wire precisely because an
 * unevaluated SLA is omitted rather than sent with a null. It is still read defensively
 * below: a `number` that is actually absent at runtime must become `null`, not 0, because
 * 0 is a legitimate measured value for both error_rate and throughput.
 */
function mapSLAs(list: WireSLAListResponse, budgets: WireSLAErrorBudget[]): SLADefinition[] {
  const budgetById = new Map(budgets.map(b => [b.sla_id, b]));

  return list.slas.map(c => {
    const budget = budgetById.get(c.sla_id);
    const window = asMeasurementWindow(budget?.measurement_window);
    const start = new Date(c.measurement_start);
    const remaining = window && !Number.isNaN(start.getTime())
      ? formatRemaining(windowEnd(window, start).getTime() - Date.parse(c.measurement_end))
      : null;

    // `typeof === 'number'` and Number.isFinite, NOT `?? null` and NOT truthiness.
    // `current_value ?? null` would pass a NaN straight through, and `c.current_value ||
    // null` would convert a measured 0 into "not measured" - and 0 is a real, good
    // error_rate and a real, bad throughput. This is the exact `or 0` trap in both
    // directions, so the test is on the type and the finiteness, nothing else.
    const measured =
      typeof c.current_value === 'number' && Number.isFinite(c.current_value)
        ? c.current_value
        : null;
    const target =
      typeof c.target_value === 'number' && Number.isFinite(c.target_value)
        ? c.target_value
        : null;

    return {
      id: c.sla_id,
      name: c.sla_name,
      description: '',
      status: SLA_STATUS_MAP[c.status] ?? 'unknown',
      metricType: (c.metric_type || '').trim().toLowerCase(),
      // The measurement, in whatever unit the target declared. Every consumer that wants
      // to SHOW the number uses this with `measuredUnit`; nothing may read it as a percent.
      measuredValue: measured,
      measuredUnit: TARGET_UNIT_LABELS[c.target_unit] ?? c.target_unit ?? '',
      // ONLY A PERCENTAGE WHEN THE METRIC ACTUALLY IS ONE.
      //
      // This read `overallCompliance: measured` with a comment saying "the row's measured
      // value IS its compliance figure for the single metric the target declares". That is
      // true for availability and false for the other three: a latency measurement is
      // milliseconds, a throughput measurement is a rate. Every downstream consumer
      // formatted this field with a % suffix, so on the deployed demo on 2026-11-24 a
      // 201,826.9ms p99 rendered as "201826.90%", the header averaged three millisecond
      // values into "Overall Compliance 98147.13%" under a LIVE badge, and the compliance
      // bar - whose width is `Math.min(value, 100)%` and whose colour is `>= 99.5 ?
      // emerald` - painted every breached latency target a full-width GREEN bar.
      //
      // A fabricated statistic under a Live badge is the one thing this module forbids, and
      // it got here by naming a field after the only metric type it was correct for.
      // `error_rate` is deliberately NOT included: it is a percentage, but it is a
      // percentage of FAILURE, so showing it where a reader expects compliance inverts the
      // direction. Those rows render the measured value with its unit like the rest.
      overallCompliance:
        (c.metric_type || '').trim().toLowerCase() === 'availability' ? measured : null,
      // Guarded on BOTH sides and on a zero target: `measured / 0` is Infinity, which would
      // style a bar with `width: Infinity%` and print "Infinity% of target consumed".
      ratioToTargetPct:
        measured !== null && target !== null && target !== 0
          ? (measured / target) * 100
          : null,
      // Read with the same type-and-finiteness test as the value above, for the same
      // reason: `?? null` would pass a NaN through. A 0 sample_size is coerced to null
      // because a ratio over zero invocations is not published at all (the backend
      // reports it unevaluated), so a 0 arriving here would be a contradiction rather
      // than a measurement.
      sampleSize:
        typeof c.sample_size === 'number' && Number.isFinite(c.sample_size) && c.sample_size > 0
          ? c.sample_size
          : null,
      finestResolvablePct:
        typeof c.finest_resolvable_pct === 'number' && Number.isFinite(c.finest_resolvable_pct)
          ? c.finest_resolvable_pct
          : null,
      // Empty string is coerced to null so a blank caveat cannot render as a present one.
      precisionNote: c.precision_note ? c.precision_note : null,
      // WAS HARDCODED `[]`, WHICH MADE EVERY ROW RENDER "No agent assigned" WHILE EVERY ROW
      // NAMED AGENTS. The card had no field to read because SLACompliance did not publish
      // one; it does since 2026-11-24, so this is forwarded rather than asserted empty.
      agents: Array.isArray(c.agents) ? c.agents : [],
      // One metric row, because an SLATarget declares exactly one metric_type. `target`
      // being null would make the row meaningless, so in that case emit none rather than
      // a row whose target is invented.
      metrics:
        target === null
          ? []
          : [
              {
                name: c.sla_name,
                target,
                current: measured,
                // THE BACKEND FIX LANDED, so this is no longer blank. It read `unit: ''`
                // with a long comment correctly refusing to GUESS the unit from
                // metric_type: labelling a latency value 'ms' when the target was declared
                // in 's' is a 1000x misstatement applied to the number a breach decision is
                // read from. That refusal was right; the remedy it named - carry
                // `target_unit` on SLACompliance - is done as of 2026-11-24, so the unit is
                // now READ rather than inferred.
                unit: TARGET_UNIT_LABELS[c.target_unit] ?? c.target_unit ?? '',
                // Empty: nothing stores a historical series for an SLA, so there is no
                // trend to draw. An invented series here would be a fabricated history.
                trend: [],
                // Set from the budget's metric_type when available so "Met/Miss" does not
                // have to guess for a rate-style metric whose target is >= 1. Left
                // undefined otherwise, which is the documented "fall back to the
                // heuristic" signal rather than a wrong explicit value.
                lowerIsBetter: budget?.metric_type
                  ? budget.metric_type === 'latency' || budget.metric_type === 'error_rate'
                  : undefined,
              },
            ],
      measurementWindow: window,
      breachThreshold: null,
      notificationChannels: [],
      createdDate: '',
      lastUpdated: '',
      windowRemaining: remaining,
      origin: 'compliance-list' as const,
    };
  });
}

/**
 * Map a created SLA target into the list shape.
 *
 * Status is 'unknown' and the single metric's `current` is null - nothing has measured it.
 * The metric row is built from the target the API echoed back, so the definitions table
 * can show WHAT was committed (metric, target, unit) rather than just a name.
 */
function mapCreatedSLA(target: WireSLATarget): SLADefinition {
  const unit = TARGET_UNIT_LABELS[target.target_unit] ?? target.target_unit ?? '';
  return {
    id: target.id,
    name: target.name,
    description: target.description,
    status: 'unknown',
    overallCompliance: null,
    metricType: (target.metric_type || '').trim().toLowerCase(),
    // Null, not 0: a just-created target has not been measured, and 0 would be a real
    // (good) error_rate and a real (bad) throughput. The unit IS known here, because this
    // path maps the target the API echoed back.
    measuredValue: null,
    measuredUnit: unit,
    // Nothing measured, so there is no ratio. Not 0, which would draw an empty bar as if a
    // score of zero had been computed.
    ratioToTargetPct: null,
    // Nothing was measured on this path, so there is no sample to describe. Null rather
    // than 0 for the same reason as in mapSLAs: a 0 would assert an empty measurement
    // where there was no measurement at all.
    sampleSize: null,
    finestResolvablePct: null,
    precisionNote: null,
    agents: target.agents ?? [],
    metrics: [
      {
        name: METRIC_TYPE_LABELS[target.metric_type] ?? target.metric_type,
        target: target.target_value,
        current: null,
        unit,
        trend: [],
        lowerIsBetter: METRIC_TYPE_LOWER_IS_BETTER[target.metric_type],
      },
    ],
    measurementWindow: asMeasurementWindow(target.measurement_window),
    breachThreshold: null,
    notificationChannels: [],
    createdDate: isoDate(target.created_at),
    lastUpdated: isoDate(target.updated_at),
    windowRemaining: null,
    origin: 'created' as const,
  };
}

function mapBreach(b: WireSLABreach): Breach {
  const startMs = Date.parse(b.breach_start);
  const endMs = b.breach_end ? Date.parse(b.breach_end) : Date.now();
  // A breach is resolved once it has an end time; otherwise acknowledged or active.
  const status: BreachStatus = b.breach_end ? 'resolved' : b.acknowledged ? 'acknowledged' : 'active';

  return {
    id: b.id,
    slaId: b.sla_id,
    slaName: b.sla_name,
    metricName: b.metric_name ?? undefined,
    severity: BREACH_SEVERITIES.find(s => s === b.severity),
    startTime: b.breach_start,
    endTime: b.breach_end ?? undefined,
    duration: formatDuration(endMs - startMs),
    status,
    rootCause: b.root_cause ?? undefined,
    resolutionNotes: b.remediation ?? undefined,
    // The backend breach record has no per-agent impact list.
    impactedAgents: [],
  };
}

function mapErrorBudget(b: WireSLAErrorBudget): ErrorBudget {
  return {
    slaId: b.sla_id,
    slaName: b.sla_name,
    totalBudgetMinutes: b.total_budget_minutes ?? undefined,
    usedBudgetMinutes: b.used_budget_minutes ?? undefined,
    remainingPercent: b.remaining_pct,
    burnRate: b.burn_rate ?? undefined,
    burnRateTrend: BURN_TRENDS.find(t => t === b.burn_rate_trend),
    projectedExhaustion: b.projected_exhaustion ? isoDate(b.projected_exhaustion) : undefined,
    // `history` is Record<string, unknown>[] on the wire (the backend has no historical
    // store, so it is always empty today). Only well-formed points survive.
    history: (b.history ?? [])
      .map(h => ({ date: h.date, remaining: h.remaining }))
      .filter((h): h is { date: string; remaining: number } =>
        typeof h.date === 'string' && typeof h.remaining === 'number'),
  };
}

/**
 * The API returns one report for the requested window, not a list of periods.
 *
 * COMPLIANCE AND THE MET/MISSED SPLIT WERE HARDCODED TO `null` AND THE PAYLOAD CARRIED
 * BOTH. This read `overallCompliance: null, slasMet: null` under a docblock saying they
 * "derive from measurements that do not exist" -- true when it was written, and false
 * since the evaluator started grading. Measured against the live demo store on 2026-11-24:
 * the response carried `overall_compliance_pct: 33.3` with three graded SLAs (one
 * compliant at 40,166ms against a 45,000ms ceiling, two breached), and the card rendered
 * "not measured" for both while the real numbers sat in the same object.
 *
 * This is the honesty rule running in the OTHER direction, which is why it survived every
 * sweep: the usual defect is a fabricated number under a Live badge, so the gates look for
 * invention. Discarding a measured number is the same lie about provenance -- it tells the
 * operator nothing is known when something is -- but no gate was watching for it, and
 * `null` is the shape a careful author reaches for.
 *
 * THE DENOMINATOR IS THE EVALUATED SLAs, NOT ALL OF THEM, and it has to be: an SLA whose
 * `current_value` is null was not graded, so counting it as "not met" would report a
 * measurement failure as a missed target. `overall_compliance_pct` already uses that
 * denominator server-side ("share of EVALUATED SLAs that are compliant"), so deriving
 * `slasMet` over any other population would contradict the percentage beside it.
 */
function mapComplianceReport(report: WireSLAComplianceReport): ComplianceReport[] {
  const start = isoDate(report.report_period_start);
  const end = isoDate(report.report_period_end);
  // A graded SLA is one the evaluator returned a value for. `status` alone is not enough:
  // it carries a default, so an unevaluated target can arrive with a status string and no
  // measurement behind it.
  const graded = report.slas.filter(s => s.current_value !== null && s.current_value !== undefined);
  return [
    {
      id: `rpt-${start || 'current'}`,
      period: start && end ? `${start} to ${end}` : 'Current period',
      // Forwarded, never recomputed. The backend owns this definition, and a second
      // client-side derivation would drift from the percentage it is shown next to.
      overallCompliance: report.overall_compliance_pct ?? null,
      // null, not 0, when nothing was graded -- "0 of 0 met" reads as total failure.
      slasMet: graded.length === 0 ? null : graded.filter(s => s.status === 'compliant').length,
      slasTotal: graded.length,
      ungradedCount: report.slas.length - graded.length,
      breachCount: report.total_breaches,
      avgResolutionTime: null,
    },
  ];
}

/**
 * Infer the backend metric_type / target_unit pair from a UI metric row.
 *
 * THE FALL-THROUGH IS THE DANGEROUS PART, and it changed on 2026-10-26.
 *
 * This used to `return 'availability'` for any name it could not match, and at the time
 * `availability` was the one metric type the backend could not evaluate - so an
 * unrecognised metric name was silently routed to the only type guaranteed never to be
 * measured. A user creating "Queue depth target" got a permanently dark SLA and no
 * indication why.
 *
 * ALL FOUR TYPES ARE EVALUATED NOW (availability since 2026-11-23), so that particular
 * consequence is gone - but the fall-through must still return null, and for a reason that
 * never depended on availability being broken: "Queue depth" is not an availability
 * target, and silently relabelling it as one measures the wrong thing rather than nothing.
 * A confidently wrong number is worse than a refusal.
 *
 * `metric_type` is also an unvalidated `str` on `SLATargetCreate`, so the backend accepts
 * whatever is sent and the target is then unevaluatable forever. That means a wrong guess
 * here is not corrected anywhere downstream.
 *
 * So the fall-through now returns null and the caller must refuse to build the payload.
 * Returning null is the honest answer to "which of the four is this?" when the answer is
 * "none of them" - better a rejected create than a target that exists and can never
 * report.
 */
function inferMetricType(metric: { name: string; unit: string }): string | null {
  const name = metric.name.toLowerCase();
  if (/availability|uptime/.test(name)) return 'availability';
  if (/error/.test(name)) return 'error_rate';
  if (/throughput|req/.test(name)) return 'throughput';
  if (/latency|response|time|duration/.test(name) || metric.unit === 'ms' || metric.unit === 's') return 'latency';
  return null;
}

/**
 * Map a UI unit onto the backend's target_unit vocabulary, or null when it maps onto
 * nothing the evaluators accept.
 *
 * `'count'` was the old fall-through and it is a trap: it appears in neither
 * `_SLA_THROUGHPUT_SECONDS_PER_UNIT` nor `_SLA_ERROR_RATE_UNITS`, so a throughput or
 * error-rate target created with it is structurally unevaluatable - the evaluator names
 * the unit as unrecognised and returns None. Same failure mode as the metric_type default
 * above: a target that looks created and can never produce a number.
 *
 * Throughput needs a RATE denominator (per second / per minute), which a bare 'count' does
 * not name, so there is nothing honest to substitute. Null, and let the caller refuse.
 */
function inferTargetUnit(unit: string, metricType: string): string | null {
  // THE METRIC TYPE IS REQUIRED, and omitting it caused two defects that both reached the
  // stored target. The same unit string means different things per type, so a unit-only
  // mapping cannot be right:
  //
  // 1. `'s'` COLLAPSED TO `'ms'` -- a 1000x MISSTATEMENT. A latency target authored as
  //    "2 s" was stored as `target_unit: 'ms'` with the value unchanged, i.e. 2 ms. The
  //    breach threshold a reader acts on was off by three orders of magnitude in the
  //    direction that makes a healthy agent look broken. The backend has ALWAYS accepted
  //    's' and converts it itself (_SLA_LATENCY_UNITS_PER_MS maps s -> 0.001), so the
  //    collapse discarded information the evaluator wanted.
  //
  // 2. THROUGHPUT WAS UNCREATABLE. Its unit is a time DENOMINATOR (per_second ... per_day)
  //    and nothing here mapped to one, so inferTargetUnit returned null, the caller
  //    refused to build the payload, and no throughput target could be created through
  //    this UI at all. The old `req/s` offered by the metric list mapped to null too.
  const u = unit.trim().toLowerCase();
  switch (metricType) {
    case 'latency':
      // Passed through rather than normalised: the evaluator converts, and converting
      // here would reintroduce the 1000x bug the moment a new unit is added.
      if (['ms', 'millisecond', 'milliseconds'].includes(u)) return 'ms';
      if (['s', 'sec', 'secs', 'second', 'seconds'].includes(u)) return 's';
      return null;
    case 'error_rate':
    case 'availability':
      // Percent-only, and the backend is strict for a reason: 99.9 and 0.999 express the
      // same floor and differ by 100x in the direction that turns a breach into a pass.
      if (['%', 'pct', 'percent', 'percentage'].includes(u)) return 'percent';
      return null;
    case 'throughput': {
      // A rate needs a denominator. A bare count is not a rate, which is why 'count' was
      // removed as a fall-through, and `req/s` is accepted as the UI's spelling of rps.
      const denom: Record<string, string> = {
        's': 'per_second', 'sec': 'per_second', 'rps': 'per_second',
        'req/s': 'per_second', 'per_second': 'per_second', '/s': 'per_second',
        'min': 'per_minute', 'rpm': 'per_minute', 'per_minute': 'per_minute', '/min': 'per_minute',
        'h': 'per_hour', 'hr': 'per_hour', 'hour': 'per_hour', 'rph': 'per_hour',
        'per_hour': 'per_hour', '/h': 'per_hour',
        'd': 'per_day', 'day': 'per_day', 'per_day': 'per_day', '/d': 'per_day',
      };
      return denom[u] ?? null;
    }
    default:
      return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Writes
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Create SLA targets. A backend SLA target holds a single metric, so a request carrying
 * several metrics (e.g. from a template) creates one target per metric, suffixed with the
 * metric name so the definitions stay distinguishable.
 *
 * Nothing here is caught. The previous version wrapped the whole thing in the caller and
 * fabricated a local `demoSla` on ANY failure - a 403 from the ADMIN guard, a 422, a dead
 * backend - then returned it as if it had been created, and the caller toasted "SLA
 * created successfully". Rejecting is the only honest outcome.
 */
async function createSLATargets(request: SLACreateRequest): Promise<SLADefinition[]> {
  if (request.metrics.length === 0) {
    throw new Error('SLA create requires at least one metric target');
  }

  const multi = request.metrics.length > 1;
  const created: SLADefinition[] = [];

  for (const metric of request.metrics) {
    // REFUSE rather than guess. Both inferences return null when the metric name or unit
    // maps onto nothing the backend's evaluators accept, and the backend will NOT catch
    // it: `metric_type` and `target_unit` are unvalidated strings on SLATargetCreate, so a
    // bad pair is accepted with a 201 and produces a target that can never be evaluated.
    // A target that exists and is permanently dark is worse than a rejected create,
    // because it occupies the SLA tab looking configured. The message names the four
    // types so the user can rename the metric rather than guess back.
    const metricType = inferMetricType(metric);
    if (metricType === null) {
      throw new Error(
        `Cannot create an SLA for metric "${metric.name}": its name does not identify one ` +
          `of the four metric types this system can evaluate (latency, error_rate, ` +
          `throughput, availability). Rename the metric to include one of those words. ` +
          `Creating it anyway would store a target that can never report a value.`,
      );
    }
    const targetUnit = inferTargetUnit(metric.unit, metricType);
    if (targetUnit === null) {
      throw new Error(
        `Cannot create an SLA for metric "${metric.name}": the unit "${metric.unit}" is ` +
          `not one the evaluators accept for a ${metricType} target. Use ms or s for ` +
          `latency, % for error_rate or availability, and a time denominator ` +
          `(per_second / per_minute / per_hour / per_day) for throughput. A bare count is ` +
          `not a rate, so a throughput target declared that way is unevaluatable.`,
      );
    }
    // ── THE availability BLOCK THAT USED TO BE HERE IS GONE (2026-11-23) ──
    //
    // This threw for every availability target: "this system has no evaluator for the
    // availability metric type. It would forward fleet health, which is currently
    // unmeasured". That was true when it was written and is now false - the backend
    // evaluates availability as (Invocations - SystemErrors) / Invocations over the
    // target's own window - so the block had become a CLIENT-SIDE REFUSAL OF A WORKING
    // FEATURE, rejecting the request before it was ever sent.
    //
    // Worth keeping as a comment rather than a silent deletion: the guard was correct
    // when added, which is exactly why nobody would think to revisit it. A client that
    // duplicates a backend limitation has to be unwound when the backend changes, and
    // nothing links the two.
    //
    // Nothing is substituted. The backend refuses what it cannot evaluate - an unparseable
    // unit, or a target naming a classic Bedrock Agent - and those refusals surface as the
    // 422 this function already lets through, with the specific cause attached. Duplicating
    // that judgement here is what produced this bug.
    const payload: SLATargetCreate = {
      name: multi ? `${request.name} (${metric.name})` : request.name,
      description: request.description,
      metric_type: metricType,
      target_value: metric.target,
      target_unit: targetUnit,
      measurement_window: request.measurementWindow,
      services: [],
      agents: request.agents,
    };
    created.push(mapCreatedSLA(await governOperationsApi.createSla(payload)));
  }

  return created;
}

/**
 * Read one created target back to find out whether the write is durable.
 *
 * All targets from one create land in the same DynamoDB partition, so reading the first
 * one back answers for all of them.
 */
async function verifyDurability(slaId: string): Promise<{ durability: CreateDurability; storeSource: string; note?: string }> {
  try {
    const detail = await governOperationsApi.slaDetail(slaId);
    return {
      durability: detail.source === 'dynamodb' ? 'durable' : 'not-durable',
      storeSource: detail.source,
      note: detail.note ?? undefined,
    };
  } catch (err) {
    // The create itself returned 201, so do not claim it failed - say the durability could
    // not be confirmed and name why.
    return {
      durability: 'unverified',
      storeSource: 'read-back failed',
      note: errorMessage(err, 'Could not read the created SLA target back.'),
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Hooks
// ═══════════════════════════════════════════════════════════════════════════════

export interface UseSLAsResult {
  /** API-measured rows plus anything created this session (see module docstring). */
  slas: SLADefinition[];
  /** Just the rows GET /sla returned, i.e. the ones whose compliance was evaluated. */
  measuredSlas: SLADefinition[];
  /** Targets POSTed this session that GET /sla does not return. */
  createdSlas: SLADefinition[];
  errorBudgets: ErrorBudget[];
  loading: boolean;
  error: string | null;
  isLive: boolean;
  source: string;
  /** The SLA list's own `note` - the backend explains there which SLAs it omitted and why. */
  note?: string;
  /** Provenance of the error-budget list, which degrades independently of the SLA list. */
  budgetsLive: boolean;
  budgetsSource: string;
  budgetsNote?: string;
  refresh: () => void;
  createSLA: (request: SLACreateRequest) => Promise<SLACreateOutcome>;
}

/**
 * Hook for fetching the SLA list plus error-budget positions.
 *
 * Gating: each list follows its OWN payload's `live` flag, never request success and never
 * an OR across the two. The SLA list's gate used to also require `slas.length > 0`, which
 * is what made a live-but-empty response render 8 seeded SLAs; zero SLA targets is a
 * measured fact about a reachable store, not a reason to invent rows.
 */
export function useSLAs(pollIntervalMs = 60_000): UseSLAsResult {
  const [measuredSlas, setMeasuredSlas] = useState<SLADefinition[]>([]);
  // Survives polling on purpose: GET /sla will never return these (see module docstring),
  // so clearing them on the next poll would make a successful create look like a no-op.
  const [createdSlas, setCreatedSlas] = useState<SLADefinition[]>([]);
  const [errorBudgets, setErrorBudgets] = useState<ErrorBudget[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [source, setSource] = useState(SOURCE_NOT_YET_READ);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [budgetsLive, setBudgetsLive] = useState(false);
  const [budgetsSource, setBudgetsSource] = useState(SOURCE_NOT_YET_READ);
  const [budgetsNote, setBudgetsNote] = useState<string | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);

  const { updateSource } = useDataSources();
  const pollingKey = usePollingKey(pollIntervalMs);

  useEffect(() => {
    let cancelled = false;

    const fetchData = async () => {
      // Don't show loading spinner on subsequent polls
      if (refreshKey === 0) setLoading(true);

      try {
        const [slaResponse, budgetResponse] = await Promise.allSettled([
          governOperationsApi.slas(),
          governOperationsApi.slaErrorBudgets(),
        ]);

        if (cancelled) return;

        const budgets = budgetResponse.status === 'fulfilled' ? budgetResponse.value : null;

        // Error budgets: honour the payload's own flag. A live-but-empty budget response
        // used to be replaced by MOCK_ERROR_BUDGETS, including one overspent at -26.4%
        // that the Error Budget tab then charted and alarmed on.
        if (budgets && budgets.live) {
          setErrorBudgets(budgets.budgets.map(mapErrorBudget));
          setBudgetsLive(true);
          setBudgetsSource(budgets.source);
          setBudgetsNote(budgets.note ?? undefined);
        } else {
          setErrorBudgets([]);
          setBudgetsLive(false);
          setBudgetsSource(budgets?.source ?? 'unavailable');
          setBudgetsNote(
            budgets?.note ??
            (budgetResponse.status === 'rejected'
              ? errorMessage(budgetResponse.reason, 'Failed to fetch error budgets')
              : undefined),
          );
        }

        // SLA list: the budget response is joined in for the per-SLA measurement window,
        // but it is NOT a precondition - a missing budget row leaves that window null
        // rather than suppressing an SLA the list did return.
        const slaList = slaResponse.status === 'fulfilled' ? slaResponse.value : null;
        if (slaList && slaList.live) {
          setMeasuredSlas(mapSLAs(slaList, budgets?.budgets ?? []));
          setIsLive(true);
          setSource(slaList.source);
          setNote(slaList.note ?? undefined);
        } else {
          setMeasuredSlas([]);
          setIsLive(false);
          setSource(slaList?.source ?? 'unavailable');
          setNote(
            slaList?.note ??
            (slaResponse.status === 'rejected'
              ? errorMessage(slaResponse.reason, 'Failed to fetch SLAs')
              : undefined),
          );
        }

        updateSource('aws-cloudwatch', {
          status: slaList?.live ? 'live' : 'demo',
          lastFetch: Date.now(),
        });

        setError(
          slaResponse.status === 'rejected'
            ? errorMessage(slaResponse.reason, 'Failed to fetch SLAs')
            : budgetResponse.status === 'rejected'
              ? errorMessage(budgetResponse.reason, 'Failed to fetch error budgets')
              : null,
        );
      } catch (err) {
        if (!cancelled) setError(errorMessage(err, 'Failed to fetch SLAs'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchData();
    return () => { cancelled = true; };
  }, [refreshKey, pollingKey, updateSource]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  /**
   * Create one or more SLA targets, then read one back to see whether the write is
   * durable. Rejects on failure - there is no local-fabrication path any more.
   */
  const handleCreateSLA = useCallback(async (request: SLACreateRequest): Promise<SLACreateOutcome> => {
    const created = await createSLATargets(request);
    setCreatedSlas(prev => [...prev, ...created]);
    const verified = await verifyDurability(created[0].id);
    return { created, ...verified };
  }, []);

  // A created target merged in twice would double-count every tile, so a row the list
  // later returns wins over the session copy.
  const slas = useMemo(() => {
    const measuredIds = new Set(measuredSlas.map(s => s.id));
    return [...measuredSlas, ...createdSlas.filter(c => !measuredIds.has(c.id))];
  }, [measuredSlas, createdSlas]);

  return {
    slas,
    measuredSlas,
    createdSlas,
    errorBudgets,
    loading,
    error,
    isLive,
    source,
    note,
    budgetsLive,
    budgetsSource,
    budgetsNote,
    refresh,
    createSLA: handleCreateSLA,
  };
}

export interface UseSLABreachesResult {
  breaches: Breach[];
  activeCount: number;
  acknowledgedCount: number;
  resolvedCount: number;
  loading: boolean;
  error: string | null;
  isLive: boolean;
  source: string;
  note?: string;
  refresh: () => void;
  acknowledge: (breachId: string) => Promise<void>;
  resolve: (breachId: string, notes: string) => Promise<void>;
}

/**
 * Hook for managing SLA breaches with acknowledge/resolve actions.
 */
export function useSLABreaches(pollIntervalMs = 30_000): UseSLABreachesResult {
  const [breaches, setBreaches] = useState<Breach[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [source, setSource] = useState(SOURCE_NOT_YET_READ);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);

  const pollingKey = usePollingKey(pollIntervalMs);

  useEffect(() => {
    let cancelled = false;

    const fetchData = async () => {
      if (refreshKey === 0) setLoading(true);

      try {
        const response: WireSLABreachesResponse = await governOperationsApi.slaBreaches();
        if (cancelled) return;
        // Breach records are real DynamoDB rows; render them when the API says live.
        // NOT `&& response.breaches.length > 0`: a live response with zero breaches is the
        // best possible news, and requiring a non-empty list replaced it with five
        // fabricated breaches (INC-2847/INC-2846) while flipping the badge to demo. An
        // empty live result is an honest empty state.
        if (response.live) {
          setBreaches(response.breaches.map(mapBreach));
          setIsLive(true);
          setSource(response.source);
          setNote(response.note ?? undefined);
        } else {
          setBreaches([]);
          setIsLive(false);
          setSource(response.source);
          setNote(response.note ?? undefined);
        }
        setError(null);
      } catch (err) {
        if (!cancelled) {
          setError(errorMessage(err, 'Failed to fetch breaches'));
          setBreaches([]);
          setIsLive(false);
          setSource('unavailable');
          setNote(undefined);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchData();
    return () => { cancelled = true; };
  }, [refreshKey, pollingKey]);

  const counts = useMemo(() => ({
    activeCount: breaches.filter(b => b.status === 'active').length,
    acknowledgedCount: breaches.filter(b => b.status === 'acknowledged').length,
    resolvedCount: breaches.filter(b => b.status === 'resolved').length,
  }), [breaches]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  // Both writes below used to catch the failure and mutate local state anyway ("Demo mode:
  // update locally"), so a 403 from the OPERATOR guard moved the row to "acknowledged" on
  // screen and swallowed the rejection the caller was waiting on - the caller's own
  // "Failed to acknowledge" branch was therefore unreachable. Let it throw.
  const acknowledge = useCallback(async (breachId: string) => {
    const updated = mapBreach(await governOperationsApi.acknowledgeSlaBreach(breachId));
    setBreaches(prev => prev.map(b => b.id === breachId ? updated : b));
  }, []);

  const resolve = useCallback(async (breachId: string, notes: string) => {
    const updated = mapBreach(await governOperationsApi.resolveSlaBreach(breachId, notes));
    setBreaches(prev => prev.map(b => b.id === breachId ? updated : b));
  }, []);

  return {
    breaches,
    ...counts,
    loading,
    error,
    isLive,
    source,
    note,
    refresh,
    acknowledge,
    resolve,
  };
}

export interface UseSLAComplianceResult {
  reports: ComplianceReport[];
  loading: boolean;
  error: string | null;
  isLive: boolean;
  source: string;
  note?: string;
  refresh: () => void;
}

/** Named reporting periods mapped to the window the API accepts. */
const PERIOD_DAYS: Record<string, '7d' | '30d' | '90d'> = {
  current: '30d',
  '7d': '7d',
  '30d': '30d',
  '90d': '90d',
  quarter: '90d',
};

/**
 * Hook for fetching the SLA compliance report for a given period.
 *
 * Gate is the payload's own `live` (the backend ANDs the SLA list and the breach store to
 * produce it). The old gate also required `response.slas.length > 0`, which on this
 * account can never be true - the compliance list omits every unmeasurable SLA - so this
 * hook fell through to MOCK_COMPLIANCE_REPORTS 100% of the time and reported "99.12%
 * overall, 6 of 8 SLAs met" for an account with no SLA target at all.
 */
export function useSLACompliance(period = 'current'): UseSLAComplianceResult {
  const [reports, setReports] = useState<ComplianceReport[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [source, setSource] = useState(SOURCE_NOT_YET_READ);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;

    const fetchData = async () => {
      setLoading(true);

      try {
        const response = await governOperationsApi.slaCompliance(PERIOD_DAYS[period] ?? '30d');
        if (cancelled) return;
        if (response.live) {
          setReports(mapComplianceReport(response));
          setIsLive(true);
          setSource(response.source);
          setNote(response.note ?? undefined);
        } else {
          setReports([]);
          setIsLive(false);
          setSource(response.source);
          setNote(response.note ?? undefined);
        }
        setError(null);
      } catch (err) {
        if (!cancelled) {
          setError(errorMessage(err, 'Failed to fetch compliance reports'));
          setReports([]);
          setIsLive(false);
          setSource('unavailable');
          setNote(undefined);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchData();
    return () => { cancelled = true; };
  }, [period, refreshKey]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return { reports, loading, error, isLive, source, note, refresh };
}
