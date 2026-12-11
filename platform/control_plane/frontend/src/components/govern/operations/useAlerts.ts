/**
 * useAlerts - Hooks for Alert Center live data from CloudWatch Alarms
 *
 * Provides three hooks:
 * - useActiveAlerts():   Fetches firing alerts from CloudWatch Alarms
 * - useSilences():       Fetches stored alert silences from the operations table
 * - useAlertMutations(): Provides acknowledge / silence writes (rule writes have no route)
 *
 * When AWS is connected, alerts map from CloudWatch Alarms:
 * - Alarm state (ALARM, OK, INSUFFICIENT_DATA) maps to alert status
 * - Alarm configuration determines severity
 * - Real metric values show what triggered the alarm
 *
 * ## There is deliberately no useAlertRules here
 *
 * This file used to export one, and it was a `TODO` that called no API at all: it set
 * `MOCK_ALERT_RULES` (15 invented rules, complete with fire counts and runbook URLs) and
 * `live:false`, so AlertCenter's Alert Rules tab was a wholly fabricated surface. The real
 * hook is `useAlertRules` in `./useOperationsApi`, backed by
 * `GET /api/v1/govern/operations/alerts/rules`. Fourteen hook names collide across the five
 * hook files in this directory with opposite contracts, so the import specifier is what
 * decides whether a surface is honest - import the rules hook from `./useOperationsApi`,
 * and map the wire rows with `mapWireAlertRule` below.
 *
 * Falls back to mock data when AWS is not connected or APIs unavailable.
 */

import { useState, useEffect, useCallback } from 'react';
import { useAwsConnected } from '../useAwsConnected';
import {
  governOperationsApi,
  type Alert as OpsCloudWatchAlert,
  type AlertRule as ApiAlertRule,
  type AlertSilence as ApiAlertSilence,
  type AlertStoreSource,
} from '../../../api/client';
// settleRead classifies a rejected read instead of collapsing it to a boolean, which is
// what lets these hooks tell "the browser stopped waiting" apart from "the backend said it
// is not measuring". describeReadFailure also masks ARNs and account ids, so a backend
// `detail` cannot reach the DOM unmasked through an error path.
import { settleRead } from './readFailure';

// ─── Types ─────────────────────────────────────────────────────────────────────

export type AlertSeverity = 'critical' | 'high' | 'warning' | 'info';
export type AlertStatus = 'firing' | 'acknowledged' | 'silenced' | 'resolved';
export type RuleStatus = 'enabled' | 'disabled';
export type MetricType = 'latency' | 'error_rate' | 'invocations' | 'cost' | 'token_usage' | 'queue_depth';
export type Operator = '>' | '>=' | '<' | '<=' | '==' | '!=';

export interface ActiveAlert {
  id: string;
  ruleId: string;
  ruleName: string;
  agentId: string;
  agentName: string;
  severity: AlertSeverity;
  message: string;
  /**
   * When the alarm last transitioned, from CloudWatch `StateUpdatedTimestamp`.
   *
   * `undefined` means AWS reported no transition time for this alarm. It is NOT "now" and
   * it is NOT "recently": an alarm of unknown age must render as unknown. This used to be
   * a required string defaulted to `new Date().toISOString()`.
   */
  firedAt?: string;
  status: AlertStatus;
  acknowledgedBy?: string;
  acknowledgedAt?: string;
  // value/threshold are not exposed by the CloudWatch alarm summary, so they are
  // optional and rendered as "-" when a live alarm provides no numeric detail.
  value?: number;
  threshold?: number;
  metric: MetricType;
  // CloudWatch-specific fields when live
  alarmArn?: string;
  stateReason?: string;
  metricNamespace?: string;
}

/**
 * An alert rule as AVA actually stores it.
 *
 * A 1:1 restatement of the backend `AlertRule` (models/govern_operations.py) and nothing
 * more. It used to carry `channels`, `escalationPolicy`, `fireCount`, `lastFired`,
 * `runbookUrl`, `createdBy`, `alarmArn` and `statistic` - none of which exist on the wire.
 * They came entirely from MOCK_ALERT_RULES, and they are DROPPED rather than defaulted,
 * because a defaulted `fireCount: 0` under a Live badge asserts that a rule has never
 * fired when the truth is that nothing ever evaluated it.
 *
 * `metric` / `operator` / `durationMinutes` are gone for the same reason in reverse: the
 * wire names an arbitrary CloudWatch namespace + metric, and folding that into the six-value
 * `MetricType` invented a category. The raw namespace, metric name and dimensions are kept
 * verbatim instead.
 *
 * What a row here is and is not: a stored description of a threshold. Recording one does
 * NOT call cloudwatch:PutMetricAlarm, so it arms no alarm and pages nobody.
 */
export interface AlertRule {
  id: string;
  name: string;
  description: string;
  /** CloudWatch namespace the threshold is written against, verbatim. */
  metricNamespace: string;
  /** CloudWatch metric name, verbatim. */
  metricName: string;
  /** Metric dimensions, verbatim. Empty means the rule names no dimension. */
  dimensions: Record<string, string>;
  threshold: number;
  /** Raw CloudWatch ComparisonOperator, e.g. `GreaterThanThreshold`. */
  comparison: string;
  periodSeconds: number;
  evaluationPeriods: number;
  severity: AlertSeverity;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * A stored alert silence.
 *
 * This used to carry a `matchers: { agent?, rule?, severity? }` object, which had no
 * counterpart on the backend - a silence is matched by ONE thing, a glob against the
 * CloudWatch alarm name. The matcher object could only ever have been decoration, so it is
 * replaced by the field the backend actually stores and applies.
 */
export interface Silence {
  id: string;
  reason: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  /** Glob matched against alarm names, e.g. `ava-prod-*` or a single alarm name. */
  alarmNamePattern: string;
  status: 'active' | 'expired';
}

// ─── Mock Data ─────────────────────────────────────────────────────────────────

// MOCK_ALERT_RULES lived here: 15 invented alert rules with fire counts, runbook URLs,
// escalation policies and channel lists, served by a useAlertRules hook that never called
// the API. The rules tab now reads the real store through useAlertRules in
// ./useOperationsApi, so there is nothing left to fall back to - and nothing should be
// added back. An empty rule store is the honest first-run state and the Alert Rules tab
// says so in words.

// ─── No mock alert or silence data lives here (removed 2026-10-26) ────────────
//
// Two fabricated constants stood here and were served by useActiveAlerts and useSilences
// on BOTH a non-live payload and a transport error:
//
//   MOCK_ACTIVE_ALERTS - invented firing alarms, including a 'critical' "Error rate at
//     7.2% (threshold: 5%) for 8 minutes" against an agent ("Trading Assistant",
//     agent-trading) that does not exist in this estate.
//   MOCK_SILENCES - invented suppressions attributed to a named individual, and the
//     source of a FABRICATED activeCount that a surface could render as
//     "2 silences in force" having measured nothing.
//
// Both are gone, and neither may be reintroduced. The reasoning, in short: the rule that
// a fall-through must not land on a reassuring verdict applies symmetrically, and an
// invented SEV-critical is an ALARMING verdict reached with no evidence. A Demo badge over
// the top does not fix it - it labels the provenance while leaving the content false, and
// on the Alert Center the content is the whole point of the page. The hooks now hold the
// list EMPTY and report WHY via `AlertsAbsence`, which keeps a read failure
// distinguishable from a measured zero.
//
// MOCK_ALERT_RULES was removed earlier for the same reason; see the note above where it
// used to live.

/**
 * Map a live CloudWatch alarm (backend `Alert`) to the AlertCenter `ActiveAlert`
 * shape. The alarm summary exposes real name/state/severity/reason but not the
 * numeric value/threshold or an agent id, so those are left undefined and shown
 * as "-" in the UI rather than fabricated.
 */
function mapCloudWatchAlert(a: OpsCloudWatchAlert): ActiveAlert {
  // Shared with the rule mapper (see mapWireSeverity) so an alarm and the rule that
  // describes it cannot be painted different colours for the same wire severity.
  const severity = mapWireSeverity(a.severity);
  const status: AlertStatus =
    a.silenced_until ? 'silenced'
    : a.acknowledged ? 'acknowledged'
    : a.state === 'ok' ? 'resolved'
    : 'firing';
  return {
    // The alarm name. `Alert.id` used to be the full alarm ARN, which leaked the account
    // id; it is now the name, and the name is also what the acknowledge endpoint expects.
    id: a.id,
    ruleId: a.alarm_name,
    ruleName: a.alarm_name,
    agentId: '',
    agentName: a.alarm_name,
    severity,
    message: a.state_reason || a.alarm_name,
    /* D11. Was `: new Date().toISOString()` — an alarm whose state_updated AWS did not
       report was stamped with NOW, so it rendered "0m ago" and read as having just fired.
       That is the worst possible default for an age field: it makes an alarm of unknown
       vintage look like the freshest thing on the page. `firedAt` is now optional and
       `undefined` means the alarm carries no transition time, which every renderer below
       treats as unknown rather than as recent. */
    firedAt: a.state_updated ? asUtcIso(a.state_updated) : undefined,
    status,
    acknowledgedBy: a.acknowledged_by ?? undefined,
    acknowledgedAt: a.acknowledged_at ? asUtcIso(a.acknowledged_at) : undefined,
    metric: mapMetricType(a.metric_namespace, a.metric_name),
    alarmArn: a.alarm_arn ?? undefined,
    stateReason: a.state_reason,
    metricNamespace: a.metric_namespace,
  };
}

// ─── useActiveAlerts Hook ──────────────────────────────────────────────────────

export interface UseActiveAlertsResult {
  alerts: ActiveAlert[];
  loading: boolean;
  error: string | null;
  live: boolean;
  source: string;
  /**
   * WHY the list is empty, when it is empty — and `null` when it is not empty or when a
   * live read genuinely returned zero alarms.
   *
   * This is the field that makes the three states distinguishable. `alerts: []` alone is
   * ambiguous between "CloudWatch was read and nothing is firing" (good news, measured)
   * and "we never found out" (not news at all), and the renderer cannot tell them apart
   * from the array. A measured-zero keeps `absence: null` so it still reads as the
   * reassuring fact it legitimately is.
   */
  absence: AlertsAbsence | null;
  refresh: () => void;
}

/**
 * Why no alert rows are being shown.
 *
 * `not-live` and `read-failed` are deliberately separate. A non-live answered response
 * means the backend replied and told us it is not measuring CloudWatch on this account; a
 * read failure means we do not know anything, possibly including whether alarms are
 * firing right now. Collapsing them was the old behaviour and it pointed an operator at
 * the wrong team.
 */
export interface AlertsAbsence {
  reason: 'not-live' | 'read-failed';
  /** One sentence, safe to render, already masked. Never a raw transport exception. */
  message: string;
  /** Masked original, for a tooltip. Null for `not-live`, which has no exception. */
  detail: string | null;
}

/**
 * Hook to fetch active/firing alerts.
 *
 * Three states, never two. When AWS is connected this renders mapped CloudWatch alarms in
 * ALARM state; a live-but-empty response is a MEASURED ZERO and renders as the good news
 * it is. Otherwise the list stays EMPTY and `absence` says why.
 *
 * WHAT WAS REMOVED, AND WHY IT MUST NOT COME BACK
 * ----------------------------------------------
 * This hook used to substitute `MOCK_ACTIVE_ALERTS` — invented rows about a "Trading
 * Assistant" agent with "Error rate at 7.2% (threshold: 5%) for 8 minutes" — on BOTH a
 * non-live payload and a transport error. Two things were wrong with it, and the badge
 * was not a defence against either:
 *
 *  1. It fabricated ALARMING content. The doctrine that a fall-through may not land on a
 *     reassuring verdict cuts equally the other way: a fabricated critical alert about an
 *     agent that does not exist in this estate is a false finding. On the Alert Center,
 *     whose entire purpose is live CloudWatch alarms, the failure mode of a backend
 *     hiccup was a screen full of invented SEV-criticals.
 *  2. It made a read failure indistinguishable from a measured state. Both arms set the
 *     same rows, so "the backend did not answer" and "AWS is not connected here" looked
 *     identical, and neither looked like an absence of data at all.
 *
 * `MockDataBadge` is reserved for a surface with genuinely zero measured sources. It is
 * not a licence to invent the rows underneath it.
 */
export function useActiveAlerts(pollIntervalMs = 30_000): UseActiveAlertsResult {
  const { awsConnected, loading: awsLoading } = useAwsConnected();
  const [alerts, setAlerts] = useState<ActiveAlert[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [absence, setAbsence] = useState<AlertsAbsence | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    if (awsLoading) return;

    let cancelled = false;
    const fetchAlerts = async () => {
      if (refreshKey === 0) setLoading(true);

      // settleRead rather than try/catch so the failure arrives CLASSIFIED (client
      // timeout vs network vs 403 vs 5xx) and already masked. A bare catch collapses all
      // of those into one string, which is how the old code ended up with a single
      // fall-through for four different causes.
      const settled = await settleRead(
        governOperationsApi.activeAlerts(),
        'The active CloudWatch alarms read',
      );
      if (cancelled) return;

      if (!settled.ok) {
        // Read failed: we do not know whether anything is firing. EMPTY plus a stated
        // reason - never invented rows, and never a bare empty list that would read as
        // "nothing is wrong".
        setAlerts([]);
        setLive(false);
        setError(settled.failure.message);
        setAbsence({
          reason: 'read-failed',
          message: settled.failure.message,
          detail: settled.failure.detail,
        });
        setLoading(false);
        return;
      }

      const response = settled.payload;
      if (response.live) {
        // Genuinely live. An empty-but-live set is a MEASURED ZERO: CloudWatch was read
        // and nothing is in ALARM. absence stays null so it renders as that good news
        // rather than as a gap.
        setAlerts(response.alerts.map(mapCloudWatchAlert));
        setLive(true);
        setError(null);
        setAbsence(null);
      } else {
        // The backend answered and said it is not measuring alarms here. That is a fact
        // about configuration, not about the fleet, and it is NOT the same as the read
        // failing. Empty, with the backend's own note when it sent one.
        setAlerts([]);
        setLive(false);
        setError(null);
        setAbsence({
          reason: 'not-live',
          message:
            response.note ??
            'The backend reported that CloudWatch alarms are not being read on this ' +
              'account, so no alert could be measured. This is a configuration state, ' +
              'not a statement that nothing is firing.',
          detail: null,
        });
      }
      setLoading(false);
    };

    fetchAlerts();
    const intervalId = setInterval(fetchAlerts, pollIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [awsLoading, awsConnected, refreshKey, pollIntervalMs]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  const pending = loading || awsLoading;

  return {
    alerts,
    loading: pending,
    error,
    live,
    /**
     * Three arms, not two.
     *
     * This was `live ? 'CloudWatch Alarms' : 'Mock data'`. `live` initialises to `false`
     * and only becomes true once the response lands, so every consumer rendered
     * "Mock data" for the whole in-flight window — on the Alert Center, whose entire
     * purpose is live CloudWatch alarms. The read had not failed and nothing had fallen
     * back to the mock set; the request simply had not returned.
     *
     * The pending arm names the store being read without grading it, which is the same
     * contract as PendingDataBadge's `api=`.
     *
     * CORRECTED 2026-10-26. The non-live arm used to say "Mock data", and the comment
     * here defended that as "now a true statement: the hook really does seed
     * MOCK_ACTIVE_ALERTS". Both the string and the defence are gone, because the hook no
     * longer seeds anything. Saying "Mock data" over an EMPTY list would be a new
     * falsehood in the opposite direction - it would claim fabricated rows are present
     * when none are, and it would badge a read FAILURE as a demo. The two non-live arms
     * now name what actually happened; `absence.reason` is the machine-readable half.
     */
    source: pending
      ? 'reading CloudWatch Alarms…'
      : live
        ? 'CloudWatch Alarms'
        : absence?.reason === 'read-failed'
          ? 'CloudWatch Alarms - read failed'
          : 'CloudWatch Alarms - not measured here',
    absence,
    refresh,
  };
}

// ─── Alert rules: mapping only, no hook ────────────────────────────────────────
//
// A useAlertRules hook stood here. Its body was a TODO: it set MOCK_ALERT_RULES and
// live:false and never issued a request, so every number on the Alert Rules tab - fire
// counts, last-fired times, notification channels - was invented. The real hook is
// useAlertRules in ./useOperationsApi (the useApiHook factory over
// GET /api/v1/govern/operations/alerts/rules, whose `live` is the payload's own flag).
// What stays here is the wire -> UI mapping, because that is where the honesty work is:
// five wire fields have no UI counterpart and, more importantly, five UI fields had no
// wire counterpart and are now dropped instead of defaulted.

/**
 * Collapse the backend's five-value AlarmSeverity onto the four the UI paints.
 *
 * `medium` and `low` both land on `warning`: the UI has four severity colours, and
 * demoting `low` to `info` would understate a rule someone deliberately marked low rather
 * than informational. Shared by the alarm and the rule mapper so the two surfaces cannot
 * disagree about what `medium` looks like.
 */
function mapWireSeverity(severity: string): AlertSeverity {
  return severity === 'critical' ? 'critical'
    : severity === 'high' ? 'high'
    : severity === 'info' ? 'info'
    : 'warning';
}

/**
 * Map a stored backend alert rule into the shape the UI renders.
 *
 * Every field here exists on the wire. Nothing is defaulted into existence: the fields the
 * old mock carried and the wire does not (fireCount, lastFired, channels, escalationPolicy,
 * runbookUrl, createdBy) are absent from the UI type, so a call site cannot render them at
 * all - which is the point. A `fireCount: 0` next to a Live badge would have claimed a
 * measurement that was never taken.
 */
export function mapWireAlertRule(rule: ApiAlertRule): AlertRule {
  return {
    id: rule.id,
    name: rule.name,
    description: rule.description ?? '',
    metricNamespace: rule.metric_namespace,
    metricName: rule.metric_name,
    dimensions: rule.dimensions ?? {},
    threshold: rule.threshold,
    comparison: rule.comparison,
    periodSeconds: rule.period_seconds,
    evaluationPeriods: rule.evaluation_periods,
    severity: mapWireSeverity(rule.severity),
    enabled: rule.enabled,
    createdAt: asUtcIso(rule.created_at),
    updatedAt: asUtcIso(rule.updated_at),
  };
}

/** The four CloudWatch comparison operators that have an unambiguous symbol. */
const COMPARISON_SYMBOLS: Record<string, string> = {
  GreaterThanThreshold: '>',
  GreaterThanOrEqualToThreshold: '>=',
  LessThanThreshold: '<',
  LessThanOrEqualToThreshold: '<=',
};

/**
 * Render a CloudWatch ComparisonOperator for display.
 *
 * Replaces `mapComparisonOperator`, which mapped those same four and then returned `>` for
 * everything else. That default INVERTED the band operators
 * (LessThanLowerOrGreaterThanUpperThreshold, LessThanLowerThreshold,
 * GreaterThanUpperThreshold), printing `metric > 5` for a rule that fires below 5. An
 * unrecognised operator is now shown verbatim: an unfamiliar word is legible, a wrong
 * symbol is not.
 */
export function comparisonSymbol(comparison: string): string {
  return COMPARISON_SYMBOLS[comparison] ?? comparison;
}

/**
 * The rule's evaluation window, stated literally from the two fields that define it.
 *
 * Not a derived "durationMinutes": `evaluation_periods` x `period_seconds` is how long the
 * condition must hold, and showing both factors keeps a 3 x 60s rule distinguishable from a
 * 1 x 180s one, which behave differently on missing data.
 */
export function evaluationWindow(rule: AlertRule): string {
  const period = rule.periodSeconds % 60 === 0
    ? `${rule.periodSeconds / 60}m`
    : `${rule.periodSeconds}s`;
  return rule.evaluationPeriods === 1 ? period : `${rule.evaluationPeriods} x ${period}`;
}

// ─── useSilences Hook ──────────────────────────────────────────────────────────

export interface UseSilencesResult {
  silences: Silence[];
  /**
   * Count of silences still in force, as reported by the backend — or `null` when it was
   * NOT measured.
   *
   * Nullable on purpose, and it is the more important half of this fix. The old type was
   * a plain `number`, and on both the non-live and the error arm it was assigned
   * `MOCK_SILENCES.filter(s => s.status === 'active').length` — a fabricated integer
   * computed from invented rows. A renderer cannot tell a defaulted 0 (or a fabricated 2)
   * from a measured one, so an unmeasured count must be excluded rather than filled.
   * Consumers must branch with `=== null`, never `|| 0` or `?? 0`: both would resurrect
   * exactly the ambiguity this type removes, and `activeCount || 'none'` would also hide
   * a genuinely measured zero.
   */
  activeCount: number | null;
  loading: boolean;
  error: string | null;
  live: boolean;
  source: string;
  note: string | null;
  /** Why the list is empty, when it is. Null on a live read, including a measured zero. */
  absence: AlertsAbsence | null;
  refresh: () => void;
}

/**
 * Hook to fetch stored alert silences.
 *
 * Silences live in the operations DynamoDB table, so a live-but-empty response is a
 * MEASURED ZERO and renders as an honest empty state.
 *
 * It no longer falls back to `MOCK_SILENCES`. That fallback invented silence rows
 * attributed to a named individual ("mike.torres@bank.com") and, worse, derived
 * `activeCount` from them — so a surface could render "2 silences in force" having
 * measured nothing. Same reasoning as useActiveAlerts above, plus one specific to this
 * payload: a silence suppresses alerting, so a fabricated active silence tells an
 * operator that alarms are being withheld when they are not.
 */
export function useSilences(includeExpired = true): UseSilencesResult {
  const [silences, setSilences] = useState<Silence[]>([]);
  // Starts null, not 0. Until a read answers, the number of silences in force is unknown,
  // and 0 is a claim that none are - which is the reassuring direction.
  const [activeCount, setActiveCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [absence, setAbsence] = useState<AlertsAbsence | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;

    const fetchSilences = async () => {
      const settled = await settleRead(
        governOperationsApi.silences(includeExpired),
        'The alert silences read',
      );
      if (cancelled) return;

      if (!settled.ok) {
        setSilences([]);
        // null, NOT 0: a failed read measured nothing, and "0 silences in force" would
        // tell an operator that no alarms are being suppressed - a reassuring claim made
        // on no evidence.
        setActiveCount(null);
        setLive(false);
        setNote(null);
        setError(settled.failure.message);
        setAbsence({
          reason: 'read-failed',
          message: settled.failure.message,
          detail: settled.failure.detail,
        });
        setLoading(false);
        return;
      }

      const response = settled.payload;
      if (response.live) {
        // Measured, including a measured zero: active_count is forwarded as-is so a real
        // 0 survives and renders as "none in force".
        setSilences(response.silences.map(mapApiSilence));
        setActiveCount(response.active_count);
        setLive(true);
        setNote(response.note ?? null);
        setError(null);
        setAbsence(null);
      } else {
        setSilences([]);
        setActiveCount(null);
        setLive(false);
        setNote(response.note ?? null);
        setError(null);
        setAbsence({
          reason: 'not-live',
          message:
            response.note ??
            'The operations table reported that stored alert silences could not be read, ' +
              'so the number in force is unknown. This is not a statement that none are ' +
              'in force.',
          detail: null,
        });
      }
      setLoading(false);
    };

    fetchSilences();
    return () => {
      cancelled = true;
    };
  }, [includeExpired, refreshKey]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    silences,
    activeCount,
    loading,
    error,
    live,
    // Was `live ? '...' : 'Mock data'`. Nothing is mocked here any more, so naming the
    // non-live arm "Mock data" would assert the presence of fabricated rows that are gone.
    source: loading
      ? 'reading the operations table…'
      : live
        ? 'Operations table (DynamoDB)'
        : absence?.reason === 'read-failed'
          ? 'Operations table - read failed'
          : 'Operations table - not measured',
    note,
    absence,
    refresh,
  };
}

// ─── useAlertMutations Hook ────────────────────────────────────────────────────

/**
 * The shape the (disabled) Create Rule wizard collects.
 *
 * Deliberately NOT the same shape as `AlertRule`: it is what the demo form asks for, and it
 * does not translate to the backend's `AlertRuleCreate`
 * (metric_namespace / metric_name / comparison / period_seconds / evaluation_periods).
 * `channels` and `runbookUrl` have no destination at all. That mismatch is why `createRule`
 * below returns null instead of posting, and why the wizard's submit button is disabled.
 */
export interface CreateRuleInput {
  name: string;
  description: string;
  metric: MetricType;
  operator: Operator;
  threshold: number;
  durationMinutes: number;
  severity: AlertSeverity;
  channels: string[];
  runbookUrl?: string;
}

/**
 * Payload for creating a silence. Mirrors the backend AlertSilenceCreate.
 *
 * There is deliberately no `createdBy`. The backend attributes the silence to the
 * `x-user-email` header the API client already attaches to every request - the same header
 * the RBAC layer reads to decide the role - and that header outranks any body field. This
 * hook used to send `created_by` sourced from `/users/me`, which is how that endpoint's
 * fabricated fallback address ended up written into silence records.
 *
 * A silence suppresses paging, so an unattributable one is still worse than none: callers
 * with no known signed-in user should withhold the action, not send it anonymously.
 */
export interface CreateSilenceInput {
  alarmNamePattern: string;
  reason: string;
  /** 1..10080 (7 days), matching the backend's own bounds. */
  durationMinutes: number;
}

/** The backend's cap on silence duration, in minutes (7 days). */
export const MAX_SILENCE_MINUTES = 10_080;

/**
 * The outcome of an alert write, carrying where the write actually landed.
 *
 * Modelled as a union so a caller cannot render success without having handled the case
 * where the record was not persisted. A resolved promise is NOT success here:
 *
 * - `persisted`   - durably written to the operations DynamoDB table.
 * - `unpersisted` - the write FAILED; the record is in memory and dies on restart.
 * - `unconfirmed` - the response carried no live/source, so provenance is unknown. Never
 *                   claim durability from this.
 * - `not-found`   - 404: nothing matched the id.
 * - `failed`      - the request did not complete (permissions, transport, server fault).
 */
export type AlertWriteResult<T> =
  | { kind: 'persisted'; value: T; source: 'dynamodb'; note: string | null }
  | { kind: 'unpersisted'; value: T; source: 'memory' | 'not-configured'; note: string | null }
  | { kind: 'unconfirmed'; value: T; note: string | null }
  | { kind: 'not-found'; message: string }
  | { kind: 'failed'; message: string };

export interface UseAlertMutationsResult {
  /** `alertId` is the alarm NAME (Alert.id), never an ARN. */
  acknowledgeAlert: (alertId: string) => Promise<AlertWriteResult<ActiveAlert>>;
  createSilence: (input: CreateSilenceInput) => Promise<AlertWriteResult<Silence>>;
  /** Ends a silence. The record survives with `ends_at` moved to now. */
  expireSilence: (silenceId: string) => Promise<AlertWriteResult<Silence>>;
  createRule: (input: CreateRuleInput) => Promise<AlertRule | null>;
  updateRule: (ruleId: string, updates: Partial<AlertRule>) => Promise<AlertRule | null>;
  deleteRule: (ruleId: string) => Promise<boolean>;
  toggleRule: (ruleId: string) => Promise<AlertRule | null>;
  mutating: boolean;
  error: string | null;
}

/**
 * Hook providing mutation functions for alert operations.
 *
 * acknowledgeAlert / createSilence / expireSilence hit the real, persisting endpoints and
 * return an AlertWriteResult describing where the record landed.
 *
 * What acknowledging and silencing do NOT do: they do not change the CloudWatch alarm.
 * The backend deliberately avoids SetAlarmState (which falsifies alarm history) and
 * DisableAlarmActions (untimed, and silently disarms production paging). Both are AVA-side
 * records - an acknowledgement is scoped to the alarm's current firing and clears if the
 * alarm changes state again; a silence is a stored, expiring name pattern applied when the
 * alert list is built. UI copy must not imply AWS was mutated.
 *
 * The rule mutations below remain unimplemented - see the note at their definitions.
 */
export function useAlertMutations(): UseAlertMutationsResult {
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const acknowledgeAlert = useCallback(
    async (alertId: string): Promise<AlertWriteResult<ActiveAlert>> => {
      setMutating(true);
      setError(null);
      try {
        const result = await governOperationsApi.acknowledgeAlert(alertId);
        return classifyWrite(mapCloudWatchAlert(result), result);
      } catch (e) {
        const { status, detail } = httpErrorInfo(e);
        if (status === 404) {
          const message =
            'That alarm is no longer firing, so there is nothing to acknowledge.';
          setError(message);
          return { kind: 'not-found', message };
        }
        setError(detail);
        return { kind: 'failed', message: detail };
      } finally {
        setMutating(false);
      }
    },
    []
  );

  const createSilence = useCallback(
    async (input: CreateSilenceInput): Promise<AlertWriteResult<Silence>> => {
      setMutating(true);
      setError(null);
      try {
        // No created_by: the x-user-email header carries the identity and the backend
        // prefers it over any body field, so sending one could only ever disagree with it.
        const result = await governOperationsApi.createSilence({
          alarm_name_pattern: input.alarmNamePattern,
          reason: input.reason,
          duration_minutes: input.durationMinutes,
        });
        return classifyWrite(mapApiSilence(result), result);
      } catch (e) {
        const { detail } = httpErrorInfo(e);
        setError(detail);
        return { kind: 'failed', message: detail };
      } finally {
        setMutating(false);
      }
    },
    []
  );

  const expireSilence = useCallback(
    async (silenceId: string): Promise<AlertWriteResult<Silence>> => {
      setMutating(true);
      setError(null);
      try {
        const result = await governOperationsApi.expireSilence(silenceId);
        return classifyWrite(mapApiSilence(result), result);
      } catch (e) {
        const { status, detail } = httpErrorInfo(e);
        if (status === 404) {
          // Distinct from an already-ended silence: ending one twice succeeds and
          // returns the record, so a 404 means this id was never stored.
          const message = 'That silence no longer exists in the operations table.';
          setError(message);
          return { kind: 'not-found', message };
        }
        setError(detail);
        return { kind: 'failed', message: detail };
      } finally {
        setMutating(false);
      }
    },
    []
  );

  // Rule mutations have no endpoint to call, so they report failure rather than faking
  // success. This is narrower than it looks and was verified against the route table:
  // GET and POST /operations/alerts/rules exist, but there is no PATCH, DELETE or
  // enable/disable route for a rule, so update/delete/toggle have nowhere to go. Create is
  // reachable, but the client's createAlertRule payload still does not match the backend
  // AlertRuleCreate contract (metric_namespace / metric_name / comparison / period_seconds),
  // so calling it would 422. The AlertCenter rule controls stay disabled and labeled to
  // match. Do not implement these with a timer and a fabricated return.
  const createRule = useCallback(async (_input: CreateRuleInput): Promise<AlertRule | null> => null, []);
  const updateRule = useCallback(
    async (_ruleId: string, _updates: Partial<AlertRule>): Promise<AlertRule | null> => null,
    []
  );
  const deleteRule = useCallback(async (_ruleId: string): Promise<boolean> => false, []);
  const toggleRule = useCallback(async (_ruleId: string): Promise<AlertRule | null> => null, []);

  return {
    acknowledgeAlert,
    createSilence,
    expireSilence,
    createRule,
    updateRule,
    deleteRule,
    toggleRule,
    mutating,
    error,
  };
}

// ─── Write-provenance helpers ──────────────────────────────────────────────────

function isAlertStoreSource(value: unknown): value is AlertStoreSource {
  return value === 'dynamodb' || value === 'memory' || value === 'not-configured';
}

/**
 * Turn a response's live/source/note triple into an AlertWriteResult.
 *
 * The triple is validated at runtime, not merely trusted from the type: a route whose
 * `response_model` is the parent class serializes the triple away, so `live` can genuinely
 * arrive undefined. Anything short of an explicit live+dynamodb is reported as
 * not-durable, which is the safe direction to be wrong in.
 */
function classifyWrite<T>(
  value: T,
  triple: { live?: boolean; source?: string; note?: string | null }
): AlertWriteResult<T> {
  const note = triple.note ?? null;
  if (typeof triple.live !== 'boolean' || !isAlertStoreSource(triple.source)) {
    return { kind: 'unconfirmed', value, note };
  }
  if (triple.source === 'dynamodb') {
    // live:false alongside source:'dynamodb' is self-contradictory. Report it as unknown
    // rather than inventing a durability claim in either direction.
    return triple.live
      ? { kind: 'persisted', value, source: 'dynamodb', note }
      : { kind: 'unconfirmed', value, note };
  }
  return { kind: 'unpersisted', value, source: triple.source, note };
}

/** Axios-shaped error, narrowed without `any`. */
function httpErrorInfo(e: unknown): { status: number | null; detail: string } {
  const err = e as { response?: { status?: number; data?: unknown }; message?: string };
  const status = err?.response?.status ?? null;
  const data = err?.response?.data;
  const detailField =
    typeof data === 'object' && data !== null
      ? (data as { detail?: unknown }).detail
      : undefined;
  const detail =
    typeof detailField === 'string'
      ? detailField
      : err?.message ?? 'Request failed';
  return { status, detail };
}

/**
 * Normalise a backend timestamp to an unambiguous UTC instant.
 *
 * The backend serialises `datetime.utcnow()`, which yields an ISO string with no timezone
 * designator. `new Date()` reads that as LOCAL time, shifting every value by the viewer's
 * UTC offset - enough to show a live silence as already expired, or an alarm as having
 * fired hours in the future.
 */
function asUtcIso(value: string): string {
  return /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`;
}

/** Map a stored backend silence into the shape the UI renders. */
function mapApiSilence(s: ApiAlertSilence): Silence {
  const endsAt = asUtcIso(s.ends_at);
  return {
    id: s.id,
    reason: s.reason,
    createdBy: s.created_by,
    createdAt: asUtcIso(s.created_at),
    expiresAt: endsAt,
    alarmNamePattern: s.alarm_name_pattern,
    status: new Date(endsAt).getTime() > Date.now() ? 'active' : 'expired',
  };
}

// ─── Utility: Map CloudWatch alarm state to severity ───────────────────────────

/**
 * Maps CloudWatch alarm configuration to our severity levels.
 * In a real implementation, this would examine:
 * - Alarm name patterns (e.g., "Critical-" prefix)
 * - Alarm description tags
 * - Associated SNS actions (PagerDuty = critical/high)
 * - TreatMissingData setting
 */
export function mapAlarmToSeverity(alarmName: string, alarmActions: string[]): AlertSeverity {
  const name = alarmName.toLowerCase();

  // Check name patterns
  if (name.includes('critical') || name.includes('heartbeat') || name.includes('fraud')) {
    return 'critical';
  }
  if (name.includes('high') || name.includes('queue') || name.includes('drop')) {
    return 'high';
  }
  if (name.includes('warning') || name.includes('cost') || name.includes('latency')) {
    return 'warning';
  }

  // Check if PagerDuty is in actions (indicates higher severity)
  if (alarmActions.some(a => a.includes('pagerduty'))) {
    return 'high';
  }

  return 'info';
}

// `mapComparisonOperator` was here. It mapped the four simple CloudWatch operators and
// then returned '>' for anything it did not recognise, which silently inverted every band
// operator. It had no call sites; `comparisonSymbol` above is its honest replacement and
// shows an unrecognised operator verbatim instead of guessing a direction.

/**
 * Maps CloudWatch metric namespace/name to our MetricType.
 */
export function mapMetricType(namespace: string, metricName: string): MetricType {
  const mn = metricName.toLowerCase();
  const ns = namespace.toLowerCase();

  if (mn.includes('latency') || mn.includes('duration')) return 'latency';
  if (mn.includes('error') || mn.includes('fault')) return 'error_rate';
  if (mn.includes('invocation') || mn.includes('count')) return 'invocations';
  if (ns.includes('cost') || mn.includes('cost') || mn.includes('spend')) return 'cost';
  if (mn.includes('token')) return 'token_usage';
  if (mn.includes('queue') || mn.includes('depth') || mn.includes('backlog')) return 'queue_depth';

  return 'invocations'; // default
}
