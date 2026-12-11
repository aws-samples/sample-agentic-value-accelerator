/**
 * AlertCenter - Alerting surface for the agentic AI platform
 *
 * Tabs:
 * - Active Alerts  LIVE  - CloudWatch alarms in ALARM state, plus AVA-side ack/silence
 * - Alert Rules    LIVE  - rows recorded in the operations DynamoDB table
 * - Routing        MIXED - the PagerDuty connector state is read live; the Slack/email
 *                          channels and all routing rules are seeded
 * - History        DEMO  - resolved-alert history is seeded
 * - Silences       LIVE  - stored silences from the operations table
 *
 * ## The PagerDuty channel used to be fabricated
 *
 * `MOCK_CHANNELS` carried `{ id: 'pagerduty', name: 'PagerDuty - Platform', config: {
 * service: 'platform' } }`, so the Routing tab presented a configured paging integration
 * that does not exist. Of everything on that tab, PagerDuty is the ONE channel whose state
 * is observable: `GET /govern/pagerduty/status` answers for it. That row is now read from
 * that endpoint and the invented one is gone.
 *
 * The seeded Slack and email channels, the routing rules and the resolved history have no
 * backend at all and stay seeded and Mock-badged. The live PagerDuty row is rendered in its
 * own card, deliberately apart from the seeded channel table, so it cannot lend them
 * provenance by sitting next to them.
 *
 * ## The one thing to understand about a "rule" here
 *
 * A rule recorded in AVA describes a threshold. It does NOT arm a CloudWatch alarm:
 * `cloudwatch:PutMetricAlarm` exists only inside a write policy that is off by default, so a
 * saved rule is a recorded intent and nothing evaluates it. Every piece of copy on the rules
 * tab has to keep saying that, because a table of rules looks exactly like a table of alarms.
 *
 * ## Which hook file each hook comes from, and why it matters
 *
 * Fourteen hook names collide across the five hook files in this directory with opposite
 * contracts. `useAlertRules` exists in BOTH ./useAlerts (a TODO that set 15 mock rules and
 * never called the API) and ./useOperationsApi (the real useApiHook factory). This file
 * imports the real one explicitly and says so at the import site.
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import { Icon, type IconName } from '../icons';
import StatCard from '../StatCard';
import { MockDataBadge, LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import { useUser } from '../../../contexts/UserContext';
import {
  governPagerDutyApi,
  type MultiCloudConnectorStatus,
  type MultiCloudAuthState,
} from '../../../api/client';
// THE REAL alert-rules hook: the useApiHook factory over
// GET /api/v1/govern/operations/alerts/rules, whose `live` is the response payload's own
// flag. The same-named hook in './useAlerts' was a TODO that set MOCK_ALERT_RULES and
// live:false without ever issuing a request, so this import specifier is the difference
// between a live rules tab and a fabricated one. Do not "simplify" it into the block below.
import { useAlertRules } from './useOperationsApi';
import { describeReadFailure, type ReadFailureKind } from './readFailure';
// From './useAlerts', deliberately, NOT './useOperationsApi' — which also exports a
// `useActiveAlerts`. The one here maps the wire alarm onto ActiveAlert (severity collapse,
// silenced/acknowledged status, UTC normalisation) and its mutations return the
// AlertWriteResult union that the notices below are built from; the factory version returns
// the raw payload with no write provenance. `useSilences` and `useAlertMutations` exist only
// here. `mapWireAlertRule` is the wire→UI mapping for the rules hook imported above.
import {
  useActiveAlerts,
  useAlertMutations,
  useSilences,
  MAX_SILENCE_MINUTES,
  comparisonSymbol,
  evaluationWindow,
  mapWireAlertRule,
  type ActiveAlert,
  type AlertRule,
  type AlertsAbsence,
  type AlertSeverity,
  type AlertStatus,
  type AlertWriteResult,
  type RuleStatus,
  type MetricType,
  type Operator,
  type Silence,
} from './useAlerts';
import { alertRuleProvenance } from './alertRuleProvenance';

// Types are now imported from useAlerts.ts

// Silence type is now imported from useAlerts.ts

interface NotificationChannel {
  id: string;
  name: string;
  type: 'slack' | 'pagerduty' | 'email' | 'sns' | 'webhook';
  config: Record<string, string>;
  severities: AlertSeverity[];
  businessHoursOnly: boolean;
}

interface RoutingRule {
  id: string;
  name: string;
  conditions: {
    severity?: AlertSeverity[];
    agents?: string[];
    rules?: string[];
  };
  channels: string[];
  businessHoursStart?: string;
  businessHoursEnd?: string;
}

interface AlertHistoryEntry {
  id: string;
  ruleId: string;
  ruleName: string;
  agentName: string;
  severity: AlertSeverity;
  firedAt: string;
  resolvedAt: string;
  durationMinutes: number;
  resolution: 'auto_resolved' | 'manual' | 'silenced';
}

// ─── Mock Data for static items (channels, routing, history) ───────────────────
// Alert rules and active alerts now come from useAlerts hooks

/**
 * Seeded notification channels. Nothing in this platform configures, stores or delivers to
 * any of them — there is no channel endpoint — so every row here is illustrative.
 *
 * The PagerDuty row that used to sit in the middle of this list is GONE. It read
 * `{ id: 'pagerduty', name: 'PagerDuty - Platform', config: { service: 'platform' } }`,
 * which presented a configured paging integration against a backend that reports PagerDuty
 * as not configured at all. PagerDuty is the one channel with an observable state, so it is
 * read from `GET /govern/pagerduty/status` and rendered in its own card instead. Do not
 * re-add it here: a seeded row cannot carry a connector's real state, and a Mock badge over
 * the table would then be covering a claim the backend contradicts.
 */
const MOCK_CHANNELS: NotificationChannel[] = [
  { id: 'slack-ops', name: 'Slack - #ops-alerts', type: 'slack', config: { channel: '#ops-alerts' }, severities: ['critical', 'high', 'warning', 'info'], businessHoursOnly: false },
  { id: 'slack-security', name: 'Slack - #security-alerts', type: 'slack', config: { channel: '#security-alerts' }, severities: ['critical', 'high'], businessHoursOnly: false },
  { id: 'slack-finops', name: 'Slack - #finops-alerts', type: 'slack', config: { channel: '#finops-alerts' }, severities: ['warning', 'info'], businessHoursOnly: true },
  { id: 'slack-compliance', name: 'Slack - #compliance', type: 'slack', config: { channel: '#compliance' }, severities: ['high', 'warning'], businessHoursOnly: false },
  { id: 'email-oncall', name: 'Email - On-Call Team', type: 'email', config: { to: 'oncall@bank.com' }, severities: ['critical'], businessHoursOnly: false },
  { id: 'email-finance', name: 'Email - Finance Ops', type: 'email', config: { to: 'finance.ops@bank.com' }, severities: ['warning'], businessHoursOnly: true },
  { id: 'email-compliance', name: 'Email - Compliance', type: 'email', config: { to: 'compliance@bank.com' }, severities: ['high', 'warning'], businessHoursOnly: false },
];

/**
 * Seeded routing rules. There is NO routing endpoint — nothing stores these, nothing
 * evaluates them, and no alert has ever been routed by one. They stay here, and stay
 * Mock-badged, because the intended routing model is still worth showing.
 *
 * Note the `channels` arrays still name `'pagerduty'`, which is no longer a row in
 * `MOCK_CHANNELS`. That is deliberate and harmless: `channels` is never resolved against a
 * channel object anywhere in this file, so nothing renders from it. Resolving it would be
 * the wrong fix — it would make a seeded rule appear to route to the real, unconfigured
 * PagerDuty connector, which is exactly the borrowed provenance this tab had before.
 */
const MOCK_ROUTING_RULES: RoutingRule[] = [
  { id: 'route-1', name: 'Critical to All', conditions: { severity: ['critical'] }, channels: ['slack-ops', 'pagerduty', 'email-oncall'] },
  { id: 'route-2', name: 'Security Alerts', conditions: { rules: ['rule-8'] }, channels: ['slack-security', 'pagerduty'] },
  { id: 'route-3', name: 'Cost Alerts', conditions: { rules: ['rule-4', 'rule-14'] }, channels: ['slack-finops', 'email-finance'], businessHoursStart: '09:00', businessHoursEnd: '17:00' },
  { id: 'route-4', name: 'Compliance Agents', conditions: { agents: ['agent-kyc'] }, channels: ['slack-compliance', 'email-compliance'] },
];

// Demo silences moved to useAlerts.ts, next to the useSilences hook that serves them as a
// fallback when the silence store is unreachable.

const MOCK_ALERT_HISTORY: AlertHistoryEntry[] = [
  { id: 'hist-1', ruleId: 'rule-1', ruleName: 'High Latency', agentName: 'Trading Assistant', severity: 'warning', firedAt: '2026-08-10T14:20:00Z', resolvedAt: '2026-08-10T14:45:00Z', durationMinutes: 25, resolution: 'auto_resolved' },
  { id: 'hist-2', ruleId: 'rule-2', ruleName: 'Critical Error Rate', agentName: 'KYC Verification', severity: 'critical', firedAt: '2026-08-10T09:15:00Z', resolvedAt: '2026-08-10T09:35:00Z', durationMinutes: 20, resolution: 'manual' },
  { id: 'hist-3', ruleId: 'rule-6', ruleName: 'Queue Backup', agentName: 'Document Processor', severity: 'high', firedAt: '2026-08-09T16:30:00Z', resolvedAt: '2026-08-09T17:00:00Z', durationMinutes: 30, resolution: 'auto_resolved' },
  { id: 'hist-4', ruleId: 'rule-4', ruleName: 'Cost Overrun', agentName: 'Customer Support', severity: 'warning', firedAt: '2026-08-09T15:00:00Z', resolvedAt: '2026-08-09T15:30:00Z', durationMinutes: 30, resolution: 'silenced' },
  { id: 'hist-5', ruleId: 'rule-8', ruleName: 'Guardrail Breach', agentName: 'Trading Assistant', severity: 'critical', firedAt: '2026-08-08T14:20:00Z', resolvedAt: '2026-08-08T14:35:00Z', durationMinutes: 15, resolution: 'manual' },
  { id: 'hist-6', ruleId: 'rule-3', ruleName: 'Invocation Drop', agentName: 'Fraud Detection', severity: 'high', firedAt: '2026-08-08T08:30:00Z', resolvedAt: '2026-08-08T09:00:00Z', durationMinutes: 30, resolution: 'auto_resolved' },
  { id: 'hist-7', ruleId: 'rule-1', ruleName: 'High Latency', agentName: 'KYC Verification', severity: 'warning', firedAt: '2026-08-07T11:45:00Z', resolvedAt: '2026-08-07T12:10:00Z', durationMinutes: 25, resolution: 'manual' },
  { id: 'hist-8', ruleId: 'rule-10', ruleName: 'Cold Start Spike', agentName: 'Customer Support', severity: 'info', firedAt: '2026-08-07T08:00:00Z', resolvedAt: '2026-08-07T08:15:00Z', durationMinutes: 15, resolution: 'auto_resolved' },
];

// ─── Constants ─────────────────────────────────────────────────────────────────

const SEVERITY_CONFIG: Record<AlertSeverity, { color: string; bg: string; border: string; icon: IconName }> = {
  critical: { color: 'text-rose-700', bg: 'bg-rose-50', border: 'border-rose-200', icon: 'exclamation-circle' },
  high: { color: 'text-orange-700', bg: 'bg-orange-50', border: 'border-orange-200', icon: 'exclamation-triangle' },
  warning: { color: 'text-amber-700', bg: 'bg-amber-50', border: 'border-amber-200', icon: 'bell-alert' },
  info: { color: 'text-blue-700', bg: 'bg-blue-50', border: 'border-blue-200', icon: 'information-circle' },
};

const STATUS_CONFIG: Record<AlertStatus, { color: string; bg: string; label: string }> = {
  firing: { color: 'text-rose-700', bg: 'bg-rose-100', label: 'FIRING' },
  acknowledged: { color: 'text-amber-700', bg: 'bg-amber-100', label: 'ACK' },
  silenced: { color: 'text-slate-600', bg: 'bg-slate-100', label: 'SILENCED' },
  resolved: { color: 'text-emerald-700', bg: 'bg-emerald-100', label: 'RESOLVED' },
};

const CHANNEL_ICONS: Record<NotificationChannel['type'], IconName> = {
  slack: 'chat-bubble',
  pagerduty: 'bell-alert',
  email: 'envelope',
  sns: 'megaphone',
  webhook: 'plug',
};

const METRIC_LABELS: Record<MetricType, string> = {
  latency: 'Latency (ms)',
  error_rate: 'Error Rate (%)',
  invocations: 'Invocations',
  cost: 'Cost ($)',
  token_usage: 'Token Usage (%)',
  queue_depth: 'Queue Depth',
};

const RULE_TEMPLATES = [
  { name: 'High Latency', metric: 'latency' as MetricType, operator: '>' as Operator, threshold: 2000, duration: 5, severity: 'warning' as AlertSeverity },
  { name: 'Error Spike', metric: 'error_rate' as MetricType, operator: '>' as Operator, threshold: 5, duration: 3, severity: 'critical' as AlertSeverity },
  { name: 'Cost Overrun', metric: 'cost' as MetricType, operator: '>' as Operator, threshold: 500, duration: 15, severity: 'warning' as AlertSeverity },
  { name: 'Traffic Drop', metric: 'invocations' as MetricType, operator: '<' as Operator, threshold: 50, duration: 10, severity: 'high' as AlertSeverity },
  { name: 'Queue Backup', metric: 'queue_depth' as MetricType, operator: '>' as Operator, threshold: 100, duration: 5, severity: 'high' as AlertSeverity },
  { name: 'Token Exhaustion', metric: 'token_usage' as MetricType, operator: '>' as Operator, threshold: 80, duration: 0, severity: 'warning' as AlertSeverity },
];

type Tab = 'active' | 'rules' | 'routing' | 'history' | 'silences';

// ─── Utility Functions ─────────────────────────────────────────────────────────

/**
 * How long ago, or that we do not know.
 *
 * `undefined` in means `UNKNOWN_AGE` out. The old signature took a required string and the
 * mapper fed it `new Date().toISOString()` whenever CloudWatch reported no transition time,
 * so an alarm of unknown vintage printed "0m ago".
 */
function timeSince(iso: string | undefined): string {
  if (!iso) return UNKNOWN_AGE;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return UNKNOWN_AGE;
  const mins = Math.floor((Date.now() - ms) / 60000);
  // A negative age means the timestamp is in the future - a clock skew, not a measurement.
  if (mins < 0) return UNKNOWN_AGE;
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
  const days = Math.floor(mins / 1440);
  // Day-granular past ~2 months reads as noise ("270d ago" is hard to size at a glance),
  // so months are spelled out and the day count is kept alongside rather than replaced.
  if (days < 60) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago (${days}d)`;
}

/** What an alarm with no reported transition time renders as. Never "0m ago". */
const UNKNOWN_AGE = 'age unknown';

/**
 * D11 - HOW OLD IS "OPEN"?
 *
 * Measured 2026-10-24: the four firing alarms on this account (`Amazon Q-Availability-Alert`
 * and siblings) crossed their thresholds on 26/01/26 - 270 days ago - and the UI presented
 * `OPEN ALERTS 4` as a current operational state. The age WAS on the row ("Fired: 270d
 * ago") but nothing graded it, so four nine-month-old alarms were visually identical to
 * four that fired this morning.
 *
 * 7 days is the threshold: an alarm that has been in ALARM for a week is not an incident
 * anyone is working, it is a monitor nobody has tuned, and those are different problems.
 * Deliberately NOT a severity: a stale alarm is not more or less urgent, it is less
 * trustworthy, so it reads slate-and-amber rather than rose.
 */
const STALE_ALERT_DAYS = 7;

/**
 * Is this alarm stale? `null` when its age is unknown.
 *
 * Tri-state on purpose. `false` would be a claim that the alarm is recent, which is exactly
 * the claim the old `new Date()` default made without evidence. Note `mins < 0` and a
 * non-finite parse both land on `null`, never on `false`.
 */
function alertIsStale(iso: string | undefined): boolean | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  const days = (Date.now() - ms) / 86_400_000;
  if (days < 0) return null;
  return days >= STALE_ALERT_DAYS;
}

function timeUntil(iso: string): string {
  const mins = Math.floor((new Date(iso).getTime() - Date.now()) / 60000);
  if (mins < 0) return 'expired';
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Human label for the rule store's raw `source` string.
 *
 * The backend splits a store read into four outcomes and names them in `source`
 * (`dynamodb` / `not-configured` / `memory`). Printing those verbatim in the header strip
 * makes "memory" look like a deliberate choice rather than a failed DynamoDB call, so each
 * one is spelled out. `live` is read first because it is the only flag that says whether a
 * count of zero was measured.
 */
function ruleStoreLabel(live: boolean, source: string | null, failureKind: ReadFailureKind | null): string {
  if (live) return 'Operations table (DynamoDB)';
  if (source === 'not-configured') return 'Operations table not configured';
  if (source === 'memory') return 'Operations table unreachable';
  /* The arm that used to be a bare "Unavailable".
   *
   * Measured: this header rendered `Rules: Unavailable timeout of 60000ms exceeded` —
   * "Unavailable" from here, immediately followed by axios's raw exception from the error
   * span to its right. "Unavailable" is also simply wrong for the timeout case: the store
   * was not unavailable, AVA stopped waiting for it. Naming the cause here means the
   * header is a complete statement on its own and the raw transport string has nowhere
   * left to leak into. */
  if (failureKind === 'client-timeout') return 'Read exceeded AVA’s request limit — not measured';
  if (failureKind === 'forbidden' || failureKind === 'unauthorized') return 'Read not permitted for this session';
  if (failureKind === 'network') return 'AVA backend unreachable';
  if (failureKind !== null) return 'Read did not complete';
  return 'Unavailable';
}

// ─── PagerDuty connector state ─────────────────────────────────────────────────

/**
 * Outcome of the PagerDuty connector status read.
 *
 * `failed` is a separate arm from any answer the backend gives, and that separation is the
 * point: "PagerDuty is not configured" is a MEASURED fact the backend asserted, while "the
 * status read did not complete" is an absence of information. Collapsing them would let a
 * dead backend render as a clean "not configured", which is the same class of defect as
 * rendering a failed read as a measured zero.
 */
type PagerDutyRead =
  | { kind: 'loading' }
  | { kind: 'read'; status: MultiCloudConnectorStatus }
  | { kind: 'failed'; error: string };

/**
 * `auth_state` spelled out. Mirrors `_SecretsBackedConnector.auth_state()` on the backend.
 *
 * Rendered ALWAYS, not only on failure, and never folded into `connected`: a connector can
 * be configured with credentials PagerDuty has already rejected, and `rejected` versus
 * `unavailable` versus `incomplete` are three different things to go and fix.
 */
const AUTH_STATE_COPY: Record<MultiCloudAuthState, { label: string; detail: string; tone: 'good' | 'bad' | 'neutral' }> = {
  ok: {
    label: 'auth ok',
    detail: 'PagerDuty issued a token for the stored credentials.',
    tone: 'good',
  },
  rejected: {
    label: 'auth rejected',
    detail: 'PagerDuty refused the stored credentials with a non-retryable status. The token needs replacing.',
    tone: 'bad',
  },
  unavailable: {
    label: 'auth unavailable',
    detail: 'PagerDuty could not be reached, or answered 429/5xx. Nothing is known about whether the credentials are valid.',
    tone: 'bad',
  },
  incomplete: {
    label: 'auth incomplete',
    detail: 'Required credential fields are absent, so no exchange was attempted.',
    tone: 'bad',
  },
  unknown: {
    label: 'auth not attempted',
    detail: 'No token exchange has been attempted with the credentials in hand, so nothing is known either way.',
    tone: 'neutral',
  },
};

/**
 * The connector's headline state, derived from `connected` and `configured` TOGETHER.
 *
 * Three outcomes, not two. `configured && !connected` is a real and distinct state — a
 * stored token PagerDuty will not accept — and it must not read as either "connected" or
 * "not set up".
 */
function pagerDutyHeadline(s: MultiCloudConnectorStatus): {
  headline: string;
  tone: 'connected' | 'broken' | 'absent';
} {
  if (s.connected) return { headline: 'Connected', tone: 'connected' };
  if (s.configured) return { headline: 'Configured, but not connected', tone: 'broken' };
  return { headline: 'Not configured', tone: 'absent' };
}

/** A rule is a recorded threshold, not an armed alarm. Said wherever rules are shown. */
const RULE_SCOPE_CAVEAT =
  'Rules recorded here describe a threshold; they do not arm a CloudWatch alarm. Nothing ' +
  'evaluates a recorded rule and nothing pages from it — cloudwatch:PutMetricAlarm sits ' +
  'inside a write policy that is off by default. The Active Alerts tab reads real ' +
  'CloudWatch alarms, which are a separate population.';

// ─── Action feedback ───────────────────────────────────────────────────────────

type NoticeTone = 'success' | 'caution' | 'error' | 'info';

interface ActionNotice {
  tone: NoticeTone;
  title: string;
  detail?: string | null;
}

const NOTICE_TONES: Record<
  NoticeTone,
  { bg: string; border: string; text: string; icon: IconName; iconColor: string }
> = {
  success: { bg: 'bg-emerald-50', border: 'border-emerald-200', text: 'text-emerald-800', icon: 'check-circle', iconColor: 'text-emerald-500' },
  caution: { bg: 'bg-amber-50', border: 'border-amber-200', text: 'text-amber-800', icon: 'exclamation-triangle', iconColor: 'text-amber-500' },
  error: { bg: 'bg-rose-50', border: 'border-rose-200', text: 'text-rose-800', icon: 'x-circle', iconColor: 'text-rose-500' },
  info: { bg: 'bg-slate-50', border: 'border-slate-200', text: 'text-slate-700', icon: 'information-circle', iconColor: 'text-slate-400' },
};

function ActionNoticeStrip({ notice, onDismiss }: { notice: ActionNotice; onDismiss?: () => void }) {
  const tone = NOTICE_TONES[notice.tone];
  return (
    <div className={`flex items-start gap-2 px-3 py-2 rounded-lg border ${tone.bg} ${tone.border}`}>
      <Icon name={tone.icon} className={`w-4 h-4 flex-shrink-0 mt-0.5 ${tone.iconColor}`} />
      <div className="flex-1 min-w-0">
        <div className={`text-xs font-medium ${tone.text}`}>{notice.title}</div>
        {notice.detail && <p className="text-[11px] text-slate-600 mt-0.5">{notice.detail}</p>}
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="flex-shrink-0 text-slate-400 hover:text-slate-600"
        >
          <Icon name="x-mark" className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

/**
 * What a silence does and does not do.
 *
 * A silence is applied by AVA when it builds the alert list. The backend deliberately does
 * NOT call DisableAlarmActions, because that is untimed and would silently disarm
 * production paging, so every notification action on the alarm stays armed. Saying this
 * plainly is the difference between a useful control and a dangerous one.
 */
const SILENCE_SCOPE_CAVEAT =
  'Suppression applies to this dashboard only. The CloudWatch alarms keep evaluating and their notification actions stay armed, so anything wired to SNS or a pager still fires.';

/** The acknowledgement is an AVA record; CloudWatch has no acknowledgement API. */
const ACK_SCOPE_CAVEAT =
  "Recorded in AVA against this alarm's current firing. The CloudWatch alarm is unchanged, and the acknowledgement clears if the alarm changes state again.";

function notSavedTitle(source: 'memory' | 'not-configured', subject: string): string {
  return source === 'not-configured'
    ? `${subject} was not saved — no operations table is configured.`
    : `${subject} was not saved — it will be lost on restart.`;
}

function noticeForAck(result: AlertWriteResult<ActiveAlert>): ActionNotice {
  switch (result.kind) {
    case 'persisted':
      return { tone: 'success', title: 'Acknowledged, and saved durably.', detail: result.note ?? ACK_SCOPE_CAVEAT };
    case 'unpersisted':
      return {
        tone: 'caution',
        title: notSavedTitle(result.source, 'The acknowledgement'),
        detail: result.note ?? `The acknowledgement is held in memory only. ${ACK_SCOPE_CAVEAT}`,
      };
    case 'unconfirmed':
      return {
        tone: 'caution',
        title: 'Acknowledged, but AVA could not confirm it was saved.',
        detail:
          result.note ??
          'The server did not report where the acknowledgement was stored, so it may not survive a restart. Refresh to check whether it held.',
      };
    case 'not-found':
      return { tone: 'info', title: 'Nothing to acknowledge.', detail: result.message };
    case 'failed':
      return { tone: 'error', title: 'Could not acknowledge — nothing was recorded.', detail: result.message };
  }
}

function noticeForSilenceCreate(
  result: AlertWriteResult<Silence>,
  durationMinutes: number
): ActionNotice {
  switch (result.kind) {
    case 'persisted':
      return {
        tone: 'success',
        title: `Silence created for ${formatDuration(durationMinutes)}, and saved durably.`,
        detail: [result.note, SILENCE_SCOPE_CAVEAT].filter(Boolean).join(' '),
      };
    case 'unpersisted':
      return {
        tone: 'caution',
        title: notSavedTitle(result.source, 'The silence'),
        detail: [result.note ?? 'The silence is held in memory only.', SILENCE_SCOPE_CAVEAT].join(' '),
      };
    case 'unconfirmed':
      return {
        tone: 'caution',
        title: 'Silence created, but AVA could not confirm it was saved.',
        detail: [
          result.note ??
            'The server did not report where the silence was stored, so it may not survive a restart.',
          SILENCE_SCOPE_CAVEAT,
        ].join(' '),
      };
    case 'not-found':
    case 'failed':
      return { tone: 'error', title: 'Could not create the silence — nothing was stored.', detail: result.message };
  }
}

function noticeForSilenceExpire(result: AlertWriteResult<Silence>): ActionNotice {
  switch (result.kind) {
    case 'persisted':
      return {
        tone: 'success',
        title: 'Silence ended, and saved durably.',
        detail:
          result.note ??
          'The record is kept with its end time set to now, so it stays visible under expired silences.',
      };
    case 'unpersisted':
      return {
        tone: 'caution',
        title: notSavedTitle(result.source, 'The change'),
        detail:
          result.note ??
          'The expiry was applied in memory only, so the silence returns on restart if its stored row is still in force.',
      };
    case 'unconfirmed':
      return {
        tone: 'caution',
        title: 'Silence ended, but AVA could not confirm the change was saved.',
        detail:
          result.note ??
          'The server did not report where the change was stored, so the silence may return on restart.',
      };
    case 'not-found':
      // Distinct from ending an already-ended silence, which succeeds and returns the row.
      return { tone: 'info', title: 'That silence is no longer stored.', detail: result.message };
    case 'failed':
      return { tone: 'error', title: 'Could not end the silence — nothing changed.', detail: result.message };
  }
}

// ─── Component ─────────────────────────────────────────────────────────────────

export default function AlertCenter() {
  const [activeTab, setActiveTab] = useState<Tab>('active');
  const [severityFilter, setSeverityFilter] = useState<AlertSeverity | 'all'>('all');
  const [showCreateRule, setShowCreateRule] = useState(false);
  const [showCreateSilence, setShowCreateSilence] = useState(false);
  const [selectedRule, setSelectedRule] = useState<AlertRule | null>(null);

  // ─── Live Data Hooks ───────────────────────────────────────────────────────────

  const {
    alerts: liveAlerts,
    loading: alertsLoading,
    error: alertsError,
    live: alertsLive,
    source: alertsSource,
    absence: alertsAbsence,
    refresh: refreshAlerts,
  } = useActiveAlerts(30_000); // Poll every 30 seconds

  // Alert rules from the operations DynamoDB table. `live` is the payload's own flag, so a
  // reachable-but-empty store is a measured zero and stays badged Live at zero; an
  // unreachable or unconfigured store is live:false and says which.
  const {
    data: rulesPayload,
    loading: rulesLoading,
    error: rulesError,
    live: rulesLive,
    refetch: refreshRules,
  } = useAlertRules();

  // Silences come from the operations DynamoDB table. Expired ones are included so the
  // "Recently Expired" panel has something real to show.
  const {
    silences,
    activeCount: liveActiveSilenceCount,
    live: silencesLive,
    source: silencesSource,
    note: silencesNote,
    error: silencesError,
    refresh: refreshSilences,
  } = useSilences(true);

  const { acknowledgeAlert, createSilence, expireSilence, mutating } = useAlertMutations();

  // PagerDuty connector state. Read once: this is configuration, not telemetry, so there is
  // nothing to poll. A rejection is kept as its own state rather than coerced into a
  // "not configured" answer the backend never gave.
  const [pagerDuty, setPagerDuty] = useState<PagerDutyRead>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    governPagerDutyApi
      .status()
      .then(status => { if (!cancelled) setPagerDuty({ kind: 'read', status }); })
      .catch((e: unknown) => {
        if (!cancelled) {
          setPagerDuty({
            kind: 'failed',
            error: e instanceof Error ? e.message : 'The PagerDuty status read did not complete.',
          });
        }
      });
    return () => { cancelled = true; };
  }, []);

  // Acknowledgements and silences are attributed to the signed-in user. With no known
  // identity we withhold the controls rather than attributing a paging-suppression action
  // to a placeholder actor.
  //
  // `actor` is used ONLY to decide whether the controls are offered and to show whose name
  // will be on the record - it is never sent. The backend attributes every write from the
  // `x-user-email` header that the API client already attaches. "unknown" is what
  // /users/me returns when it could not establish an identity at all (it used to return a
  // plausible-looking address instead), and it is treated here as no actor, which is what
  // the withholding copy below already promises.
  const { user } = useUser();
  const actor = user?.email && user.email !== 'unknown' ? user.email : null;

  // Live alerts render as-is. There is deliberately no optimistic overlay: a write is
  // reflected only by refetching, so what is on screen is what the backend reports.
  const alerts = liveAlerts;

  // Wire → UI. Mapped here rather than inside the hook because the hook is the shared
  // generic factory used by every operations surface. mapWireAlertRule drops the five
  // fields the old mock carried and the wire does not (fireCount, lastFired, channels,
  // escalationPolicy, runbookUrl) instead of defaulting them, so no column below can
  // assert a number nothing measured.
  const rules = useMemo(
    () => (rulesPayload?.rules ?? []).map(mapWireAlertRule),
    [rulesPayload]
  );
  // Classify the two reads' failures ONCE, here, so no renderer below reaches a raw
  // transport string. `describeReadFailure` also masks any ARN or account id a backend
  // `detail` carried: the backend masks every response, and that protection ended the
  // moment this component printed `{alertsError || rulesError}` verbatim.
  const alertsFailure = useMemo(
    () => (alertsError === null ? null : describeReadFailure(alertsError, 'The CloudWatch alarm read')),
    [alertsError]
  );
  const rulesFailure = useMemo(
    () => (rulesError === null ? null : describeReadFailure(rulesError, 'The alert rules read')),
    [rulesError]
  );

  const rulesSource = ruleStoreLabel(rulesLive, rulesPayload?.source ?? null, rulesFailure?.kind ?? null);
  const rulesNote = rulesPayload?.note ?? null;

  /* THE 84-SECOND SPINNER.
   *
   * This was `const loading = alertsLoading || rulesLoading` and it gated the ENTIRE page
   * body — every KPI tile and every tab panel. Measured as an isolated cold navigation:
   * the shell painted at 4.7s, then `Loading alert data...` held the viewport through
   * 77.8s and the tab finally painted at 83.8s. `alerts/active` answers in ~27.5s cold;
   * the rules read is what took the rest, and an OR over two independent reads always
   * waits for the slower one. For 56 seconds there was measured CloudWatch alarm data in
   * memory and a spinner on screen.
   *
   * Two changes. The spinner now requires that NEITHER read has settled (`&&`, not `||`),
   * which is the `loading && !data` gate applied across two sources: as soon as one
   * answers there is something true to show. And each surface below gates on ITS OWN
   * read, so a slow rules table cannot blank the alarm tiles.
   *
   * `rulesSettled` is deliberately not `!rulesLoading`: a read that failed has also
   * settled, and its tile must say so rather than spin forever. */
  const alertsSettled = !alertsLoading;
  const rulesSettled = !rulesLoading;
  const nothingSettled = !alertsSettled && !rulesSettled;

  /* Row-level provenance for the rule store, so a rules badge can stop borrowing the
     payload's transport flag. See alertRuleProvenance.ts for the defect this closes. */
  const ruleProvenance = useMemo(
    () => alertRuleProvenance(rules, rulesLive, rulesSource),
    [rules, rulesLive, rulesSource]
  );

  // ─── Computed Stats ────────────────────────────────────────────────────────────

  const stats = useMemo(() => {
    const activeAlerts = alerts.filter(a => a.status === 'firing' || a.status === 'acknowledged');
    const bySeverity = {
      critical: activeAlerts.filter(a => a.severity === 'critical').length,
      high: activeAlerts.filter(a => a.severity === 'high').length,
      warning: activeAlerts.filter(a => a.severity === 'warning').length,
      info: activeAlerts.filter(a => a.severity === 'info').length,
    };

    // Distinct CloudWatch ALARMS currently firing. This used to be called "firing rules"
    // and shown as "n of m enabled", comparing it against the AVA rule count - two
    // unrelated populations. An alert's `ruleId` is the CloudWatch alarm name, never an AVA
    // rule id, so on this account the tile read "3 of 0 enabled". The two counts now sit in
    // separate tiles and neither is a denominator for the other.
    const firingAlarms = new Set(alerts.filter(a => a.status === 'firing').map(a => a.ruleId)).size;
    const enabledRules = rules.filter(r => r.enabled).length;

    // MTTR: mean fire→resolve time over the SEEDED resolved history, which is the only
    // source of resolution durations on this tab - the active alarm feed carries no
    // resolved timestamp and cloudwatch:DescribeAlarmHistory is not read anywhere.
    // Silenced entries are excluded because silencing is not a resolution.
    //
    // null, never 0, when there is nothing to average: a 0 here renders "0m" and reads as
    // "we resolve every alert instantly", the exact opposite of "we have never resolved
    // one". It is also why the tile below cannot use a threshold comparison — `null > 30`
    // is false in JS, so the old `mttr > 30 ? 'warning' : 'success'` painted an unmeasured
    // value success green.
    const resolvedHistory = MOCK_ALERT_HISTORY.filter(h => h.resolution === 'auto_resolved' || h.resolution === 'manual');
    const mttrMinutes: number | null = resolvedHistory.length > 0
      ? Math.round(resolvedHistory.reduce((sum, h) => sum + h.durationMinutes, 0) / resolvedHistory.length)
      : null;

    /* D11. Three buckets over the active set: stale + recent + unknown-age === total.
     * Counted here rather than in the renderer so the tile and the rows cannot disagree
     * about what "stale" means. `unknownAge` is its own bucket and is NOT folded into
     * `recent`: an alarm CloudWatch gave no transition time for has not been shown to be
     * recent, and putting it in the reassuring bucket is the defect being fixed. */
    let staleAlerts = 0;
    let unknownAgeAlerts = 0;
    for (const a of activeAlerts) {
      const stale = alertIsStale(a.firedAt);
      if (stale === true) staleAlerts += 1;
      else if (stale === null) unknownAgeAlerts += 1;
    }

    return {
      total: activeAlerts.length,
      staleAlerts,
      unknownAgeAlerts,
      bySeverity,
      firingAlarms,
      totalRules: rules.length,
      enabledRules,
      mttrMinutes,
      channels: MOCK_CHANNELS.length,
      // The backend reports active_count over the whole store, which is authoritative even
      // when the list is filtered.
      //
      // CHANGED 2026-10-26: the non-live arm used to count the rows in `silences`, which
      // were the fabricated MOCK_SILENCES - so an unreachable store produced a confident
      // "2 silences active". Those rows are gone and `useSilences` now reports
      // `activeCount: null` when it measured nothing, so this forwards the null rather
      // than substituting a count. `null` must stay null all the way to the renderer:
      // `?? 0` here would re-create the original defect in one character.
      activeSilences: silencesLive ? liveActiveSilenceCount : null,
    };
  }, [alerts, rules, silences, silencesLive, liveActiveSilenceCount]);

  /**
   * Severity breakdown for the Active Alerts sub-line, listing only non-empty buckets.
   *
   * The old sub-line was a fixed `${critical} critical, ${high} high`, which on this account
   * printed "0 critical, 0 high" directly under the number 3 - a tile that contradicted
   * itself. Naming the buckets that actually hold something is both shorter and true.
   */
  const severityBreakdown = useMemo(() => {
    const parts = (['critical', 'high', 'warning', 'info'] as const)
      .filter(sev => stats.bySeverity[sev] > 0)
      .map(sev => `${stats.bySeverity[sev]} ${sev}`);
    return parts.length > 0 ? parts.join(', ') : 'none firing or acknowledged';
  }, [stats.bySeverity]);

  // ─── Filtered Alerts ───────────────────────────────────────────────────────────

  const filteredAlerts = useMemo(() => {
    let filtered = alerts;
    if (severityFilter !== 'all') {
      filtered = filtered.filter(a => a.severity === severityFilter);
    }
    // Sort by severity: critical > high > warning > info
    const severityOrder: Record<AlertSeverity, number> = { critical: 0, high: 1, warning: 2, info: 3 };
    return [...filtered].sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  }, [alerts, severityFilter]);

  // ─── Noisy Rules Detection ─────────────────────────────────────────────────────
  //
  // Removed. It ranked rules by `fireCount > 10`, a field that exists on no backend model -
  // it came entirely from MOCK_ALERT_RULES. AVA's rule store holds a rule's threshold
  // definition and nothing about how often it fired, and cloudwatch:DescribeAlarmHistory is
  // not read anywhere in the service, so there is no fire count to rank by. The History tab
  // now says that in words instead of ranking invented counts.

  // ─── Handlers ──────────────────────────────────────────────────────────────────

  // ─── Action feedback ───────────────────────────────────────────────────────────
  //
  // Every write reports what actually happened, keyed so the notice renders next to the
  // control that caused it. Nothing here fabricates success: the notice is derived from the
  // AlertWriteResult, and the affected list is refetched rather than patched locally.
  const [notices, setNotices] = useState<Record<string, ActionNotice>>({});

  const putNotice = useCallback((key: string, notice: ActionNotice | null) => {
    setNotices(prev => {
      const next = { ...prev };
      if (notice) next[key] = notice;
      else delete next[key];
      return next;
    });
  }, []);

  const handleAcknowledge = useCallback(
    async (alert: ActiveAlert) => {
      const key = `alert:${alert.id}`;
      putNotice(key, null);
      // alert.id is the alarm NAME — the endpoint keys on the name, not an ARN.
      const result = await acknowledgeAlert(alert.id);
      putNotice(key, noticeForAck(result));
      // Refetch either way: on success to pick up the stored acknowledgement, on 404
      // because the alarm's state has moved on and the list is stale.
      if (result.kind !== 'failed') refreshAlerts();
    },
    [acknowledgeAlert, putNotice, refreshAlerts]
  );

  // Silencing needs a reason and a duration, both audit-relevant, so the alert-row action
  // opens the silence form pre-filled with the alarm name instead of inventing them.
  const [silencePrefill, setSilencePrefill] = useState('');

  const handleSilenceFromAlert = useCallback((alert: ActiveAlert) => {
    setSilencePrefill(alert.ruleName);
    setShowCreateSilence(true);
    setActiveTab('silences');
  }, []);

  const handleCreateSilence = useCallback(
    async (input: { alarmNamePattern: string; reason: string; durationMinutes: number }) => {
      // Withhold rather than create an unattributable silence. The actor itself is not
      // sent - the backend reads it from the x-user-email header on this same request.
      if (!actor) return;
      putNotice('silence:new', null);
      const result = await createSilence(input);
      putNotice('silence:new', noticeForSilenceCreate(result, input.durationMinutes));
      if (result.kind !== 'failed') {
        setShowCreateSilence(false);
        setSilencePrefill('');
        refreshSilences();
        // A new silence suppresses matching alarms in the alert list, so that list changes.
        refreshAlerts();
      }
    },
    [actor, createSilence, putNotice, refreshSilences, refreshAlerts]
  );

  const handleExpireSilence = useCallback(
    async (silenceId: string) => {
      const key = `silence:${silenceId}`;
      putNotice(key, null);
      const result = await expireSilence(silenceId);
      putNotice(key, noticeForSilenceExpire(result));
      if (result.kind !== 'failed') {
        refreshSilences();
        refreshAlerts();
      }
    },
    [expireSilence, putNotice, refreshSilences, refreshAlerts]
  );

  /**
   * The silence count as a phrase, with the unmeasured case spelled out.
   *
   * Exists because `activeSilences` is nullable and the three call sites below put it
   * inside a template literal, where a null does not vanish - it stringifies to the word
   * "null". Computed once here so the three sites cannot drift, and so the unmeasured
   * wording is a stated branch rather than an accident of interpolation.
   *
   * A measured zero deliberately reads as "no silences active", which is a finding. Only a
   * genuinely unmeasured count says so.
   */
  const silencePhrase =
    stats.activeSilences === null
      ? 'silences not measured'
      : stats.activeSilences === 0
        ? 'no silences active'
        : `${stats.activeSilences} silences active`;

  // ─── Render ────────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-6">
      {/* Data Source Indicator.
       *
       * Both dots were a two-way `live ? emerald : amber`. Because `live` is false until
       * the response lands, the first paint of the Alert Center showed an AMBER dot
       * reading "Alerts: Mock data" — a warning colour and a seeded-data claim over a
       * CloudWatch read that had not come back yet. The reading arm is a slate pulse: no
       * colour that grades anything, because nothing has been graded. */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <div className={`w-2 h-2 rounded-full ${alertsLoading ? 'bg-slate-400 animate-pulse' : alertsLive ? 'bg-emerald-500' : 'bg-amber-500'}`} />
            <span className="text-xs text-slate-500">
              Alerts: {alertsSource}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <div className={`w-2 h-2 rounded-full ${rulesLoading ? 'bg-slate-400 animate-pulse' : rulesLive ? 'bg-emerald-500' : 'bg-amber-500'}`} />
            <span className="text-xs text-slate-500">
              Rules: {rulesLoading ? 'reading operations table…' : rulesSource}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {/* Was `{alertsError || rulesError}` — the raw axios `Error.message`, which is how
              `timeout of 60000ms exceeded` reached the DOM. Now the classified sentence,
              with the masked original available on hover for whoever is actually debugging. */}
          {(alertsFailure ?? rulesFailure) && (
            <span
              className="text-xs text-rose-600 max-w-xl"
              title={(alertsFailure ?? rulesFailure)?.detail ?? undefined}
            >
              {(alertsFailure ?? rulesFailure)?.message}
            </span>
          )}
          <button
            onClick={() => { refreshAlerts(); refreshRules(); }}
            disabled={nothingSettled}
            className="flex items-center gap-1 px-2 py-1 text-xs text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded transition-colors disabled:opacity-50"
          >
            <Icon name="arrow-path" className={`w-3.5 h-3.5 ${alertsLoading || rulesLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Loading State — only while NEITHER read has settled. See `nothingSettled`. */}
      {nothingSettled && (
        <div className="flex items-center justify-center py-8">
          <Icon name="arrow-path" className="w-6 h-6 text-indigo-500 animate-spin" />
          <span className="ml-2 text-sm text-slate-600">Reading CloudWatch alarms and the alert rules table…</span>
        </div>
      )}

      {/* KPI Row */}
      {!nothingSettled && (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
          <StatCard
            label="Active Alerts"
            value={alertsSettled ? stats.total.toString() : NOT_MEASURED}
            /* D11. The severity breakdown alone said nothing about vintage, and on this
               account all four active alarms crossed their thresholds 270 days ago. An
               operator reading "4" needs to know whether that is four things happening or
               four things that have been true since January. */
            sub={
              <span className="flex flex-col gap-0.5">
                <span>{severityBreakdown}</span>
                {alertsSettled && stats.total > 0 && (stats.staleAlerts > 0 || stats.unknownAgeAlerts > 0) && (
                  <span className="text-amber-700">
                    {stats.staleAlerts > 0 && `${stats.staleAlerts} firing ${STALE_ALERT_DAYS}d+`}
                    {stats.staleAlerts > 0 && stats.unknownAgeAlerts > 0 && ' · '}
                    {stats.unknownAgeAlerts > 0 && `${stats.unknownAgeAlerts} age unknown`}
                  </span>
                )}
              </span>
            }
            /* Success green needs BOTH a zero and a live read. The old ternary fell through
               to 'success' whenever critical and high were both 0, so this account — 3 active
               alerts, 0 critical, 0 high — showed a green "all clear" tile while alarms were
               firing. Any non-zero total is at least amber, and a zero that came from the
               mock fallback is muted rather than green, because nothing measured it. */
            variant={
              stats.bySeverity.critical > 0
                ? 'danger'
                : stats.total > 0
                  ? 'warning'
                  : alertsLive
                    ? 'success'
                    : 'muted'
            }
            icon={
              <LiveDataBadge
                live={alertsLive}
                source="CloudWatch Alarms"
                detail="Alarms in ALARM state from cloudwatch:DescribeAlarms"
              />
            }
          />
          <StatCard
            label="Firing Alarms"
            /* Was "Firing Rules … of N enabled", which divided CloudWatch alarm names by
               the AVA rule count — two unrelated populations, reading "3 of 0 enabled". */
            value={alertsSettled ? stats.firingAlarms.toString() : NOT_MEASURED}
            sub="distinct CloudWatch alarms"
            /* Same gate as above: a zero is only good news if a live read produced it. */
            variant={stats.firingAlarms > 0 ? 'warning' : alertsLive ? 'success' : 'muted'}
            icon={
              <LiveDataBadge
                live={alertsLive}
                source="CloudWatch Alarms"
                detail="Distinct alarm names in ALARM state"
              />
            }
          />
          {/* Now that the KPI row paints as soon as EITHER read settles, this tile can be
              on screen while the rules read is still in flight — and `rules` is `[]` until
              it lands, so it would have rendered a confident "0" for an unmeasured count.
              An unmeasured input is excluded, never zeroed: em dash plus a Pending badge
              until the store answers. A measured zero still renders "0" (the test is
              `rulesSettled`, not `totalRules > 0`), which is the other half of the rule. */}
          <StatCard
            label="Alert Rules"
            value={rulesSettled ? stats.totalRules.toString() : NOT_MEASURED}
            sub={
              rulesSettled
                ? `${stats.enabledRules} enabled, recorded in AVA`
                : 'reading the operations table'
            }
            /* A count of recorded rules judges nothing, and zero recorded rules is neither
               good nor bad — it is the expected first-run state, so it stays muted rather
               than borrowing a colour. */
            variant={rulesSettled && stats.totalRules > 0 ? 'info' : 'muted'}
            icon={
              rulesSettled ? (
                /* Bound to `badgeLive`, NOT `rulesLive`. `rulesLive` is the payload's own
                   flag and answers "was the table reachable", which is not the question a
                   Live badge appears to answer. Two seeded demo rules in this partition
                   were rendering a green Live badge over a store containing nothing else.
                   `alertRuleProvenance` keeps the measured-zero behaviour this tile
                   already documents: an empty live read is still Live. */
                <LiveDataBadge
                  live={ruleProvenance.badgeLive}
                  source={rulesSource}
                  detail={ruleProvenance.detail}
                />
              ) : (
                <PendingDataBadge api="GET /govern/operations/alerts/rules" />
              )
            }
          />
          <StatCard
            label="MTTR"
            value={typeof stats.mttrMinutes === 'number' ? `${stats.mttrMinutes}m` : NOT_MEASURED}
            sub={
              typeof stats.mttrMinutes === 'number'
                ? 'mean fire-to-resolve, seeded history'
                : 'no resolved alert on record'
            }
            /* Never a threshold colour. When the mean exists it is computed over seeded
               history, so green would be judging demo data; when it does not exist there is
               nothing to judge at all. Measured-ness is `typeof === 'number'`, not
               truthiness — a genuine mean of 0 minutes would be falsy. */
            variant="muted"
            icon={
              typeof stats.mttrMinutes === 'number' ? (
                <MockDataBadge integration="Resolved alert history (DescribeAlarmHistory / PagerDuty)" />
              ) : (
                <NotMeasuredChip title="No alert has been recorded as resolved, so there is no fire-to-resolve duration to average. Needs cloudwatch:DescribeAlarmHistory or a PagerDuty incident feed." />
              )
            }
          />
          {/* Was "Channels: 8" over a MockDataBadge, counting the invented PagerDuty row
              among them. The count is now explicitly of SEEDED channels — none of which is
              configured anywhere — and the one channel with a measured state is named
              beside it rather than being silently added to the total. A connector that is
              not configured must not increment a channel count. */}
          <StatCard
            label="Seeded Channels"
            value={stats.channels.toString()}
            sub={
              /* `silencePhrase` rather than interpolating the number directly: with
                 activeSilences now nullable, `${stats.activeSilences} silences active`
                 renders the literal string "null silences active" when the store was not
                 read. Template interpolation is the one place a null does NOT stay
                 visibly absent - it stringifies - so the branch has to happen before the
                 template, not inside it. */
              pagerDuty.kind === 'read'
                ? `PagerDuty: ${pagerDutyHeadline(pagerDuty.status).headline.toLowerCase()} · ${silencePhrase}`
                : pagerDuty.kind === 'failed'
                  ? `PagerDuty: state unread · ${silencePhrase}`
                  : silencePhrase
            }
            variant="muted"
            icon={<MockDataBadge integration="Notification channels — none is configured; PagerDuty's real state is on the Routing tab" />}
          />
        </div>
      )}

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b border-slate-200">
        {([
          { id: 'active', label: 'Active Alerts', icon: 'bell-alert' },
          { id: 'rules', label: 'Alert Rules', icon: 'cog' },
          { id: 'routing', label: 'Routing', icon: 'arrows-right-left' },
          { id: 'history', label: 'History', icon: 'clock' },
          { id: 'silences', label: 'Silences', icon: 'pause-circle' },
        ] as { id: Tab; label: string; icon: IconName }[]).map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-2 px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              activeTab === tab.id
                ? 'border-indigo-600 text-indigo-600'
                : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
            }`}
          >
            <Icon name={tab.icon} className="w-4 h-4" />
            {tab.label}
            {tab.id === 'active' && stats.total > 0 && (
              <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                stats.bySeverity.critical > 0 ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-700'
              }`}>
                {stats.total}
              </span>
            )}
            {/* `!== null && > 0`, not `> 0`. `null > 0` is false in JS so the bare
                comparison happened to hide the badge, but it hid it for the WRONG reason
                and the next edit to this line would not know that: `null <= 2` and
                `null < 1` are both TRUE, so any threshold written the other way round
                would silently treat "not measured" as a small measured number. The
                explicit null test makes the unmeasured case a stated branch. A measured 0
                also renders nothing here, which is correct - the badge is a count, and
                "no silences in force" needs no pill. */}
            {tab.id === 'silences' && stats.activeSilences !== null && stats.activeSilences > 0 && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 font-medium">
                {stats.activeSilences}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Tab Content.
       *
       * Each panel is gated on ITS OWN read, not on the OR of both. The Routing, History
       * and Silences tabs are gated on nothing at all now: Routing renders seeded channels
       * plus the PagerDuty connector read (its own state machine), History renders the
       * seeded history, and Silences has its own `useSilences` hook. None of the three
       * reads CloudWatch alarms or the rules table, so none of them had any business being
       * blanked for 84 seconds while those two were in flight. */}
      {activeTab === 'active' && (
        <ActiveAlertsTab
          alerts={filteredAlerts}
          severityFilter={severityFilter}
          onSeverityFilterChange={setSeverityFilter}
          loading={alertsLoading}
          live={alertsLive}
          absence={alertsAbsence}
          notices={notices}
          onDismissNotice={key => putNotice(key, null)}
          onAcknowledge={handleAcknowledge}
          onSilence={handleSilenceFromAlert}
          mutating={mutating}
          actor={actor}
        />
      )}

      {!rulesSettled && activeTab === 'rules' && (
        <div className="flex items-center justify-center py-8 gap-2">
          <Icon name="arrow-path" className="w-5 h-5 text-indigo-500 animate-spin" />
          <span className="text-sm text-slate-600">Reading the alert rules table…</span>
          <PendingDataBadge api="GET /govern/operations/alerts/rules" />
        </div>
      )}

      {rulesSettled && activeTab === 'rules' && (
        <AlertRulesTab
          rules={rules}
          showCreate={showCreateRule}
          onShowCreate={setShowCreateRule}
          selectedRule={selectedRule}
          onSelectRule={setSelectedRule}
          live={rulesLive}
          source={rulesSource}
          note={rulesNote}
          error={rulesFailure?.message ?? null}
        />
      )}

      {activeTab === 'routing' && (
        <RoutingTab
          channels={MOCK_CHANNELS}
          routingRules={MOCK_ROUTING_RULES}
          pagerDuty={pagerDuty}
        />
      )}

      {activeTab === 'history' && (
        <HistoryTab history={MOCK_ALERT_HISTORY} />
      )}

      {activeTab === 'silences' && (
        <SilencesTab
          silences={silences}
          showCreate={showCreateSilence}
          onShowCreate={setShowCreateSilence}
          onExpire={handleExpireSilence}
          onCreate={handleCreateSilence}
          prefillPattern={silencePrefill}
          notices={notices}
          onDismissNotice={key => putNotice(key, null)}
          mutating={mutating}
          actor={actor}
          live={silencesLive}
          source={silencesSource}
          note={silencesNote}
          error={silencesError}
        />
      )}
    </div>
  );
}

// ─── Active Alerts Tab ─────────────────────────────────────────────────────────

interface ActiveAlertsTabProps {
  alerts: ActiveAlert[];
  severityFilter: AlertSeverity | 'all';
  onSeverityFilterChange: (filter: AlertSeverity | 'all') => void;
  loading?: boolean;
  live?: boolean;
  /**
   * Why there are no alerts, when the reason is not "none are firing".
   *
   * Carried as a prop rather than re-derived from `live` because `live === false` has two
   * causes that need different words: the backend answered and said it is not reading
   * CloudWatch here, or the read did not complete. The empty state used to say "could not
   * be read" for both, which is a claim about the backend that the non-live case has no
   * evidence for.
   */
  absence?: AlertsAbsence | null;
  notices: Record<string, ActionNotice>;
  onDismissNotice: (key: string) => void;
  onAcknowledge: (alert: ActiveAlert) => void;
  onSilence: (alert: ActiveAlert) => void;
  mutating: boolean;
  /** Signed-in user, or null when unknown. Actions are withheld while null. */
  actor: string | null;
}

function ActiveAlertsTab({
  alerts,
  severityFilter,
  onSeverityFilterChange,
  live,
  absence,
  notices,
  onDismissNotice,
  onAcknowledge,
  onSilence,
  mutating,
  actor,
}: ActiveAlertsTabProps) {
  const [expandedAlert, setExpandedAlert] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Severity:</span>
          <div className="flex gap-1">
            {(['all', 'critical', 'high', 'warning', 'info'] as const).map(sev => (
              <button
                key={sev}
                onClick={() => onSeverityFilterChange(sev)}
                className={`px-2.5 py-1 text-xs font-medium rounded-lg transition-colors capitalize ${
                  severityFilter === sev
                    ? sev === 'all' ? 'bg-slate-900 text-white' : `${SEVERITY_CONFIG[sev as AlertSeverity].bg} ${SEVERITY_CONFIG[sev as AlertSeverity].color}`
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {sev}
              </button>
            ))}
          </div>
        </div>
        <span className="text-xs text-slate-500">{alerts.length} alerts</span>
      </div>

      {/* What acknowledging and silencing actually change. Both are AVA-side records: the
          backend does not call SetAlarmState (which would falsify alarm history) or
          DisableAlarmActions (untimed, and it silently disarms paging). */}
      <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
        <p className="text-[11px] text-slate-500">
          Acknowledge and Silence are recorded in AVA; each action reports whether it was saved
          durably or only held in memory. Neither changes the CloudWatch alarm: it keeps evaluating
          and its notification actions stay armed, so anything wired to SNS or a pager still fires.
          An acknowledgement applies to the alarm&apos;s current firing and clears if the alarm
          changes state again.
        </p>
      </div>

      {!actor && (
        <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
          <p className="text-[11px] text-amber-800">
            Acknowledge and Silence are unavailable because AVA cannot identify you. Both are
            attributed to a named user in the audit record, so they are withheld rather than
            recorded against a placeholder.
          </p>
        </div>
      )}

      {/* Alert List */}
      <div className="space-y-3">
        {alerts.length === 0 ? (
          /* Was a large emerald check over "All systems operating normally". Zero alarms in
             ALARM state means no alarm fired; it does not mean nothing is wrong. An unhealthy
             metric with no alarm configured against it produces no alert on this tab, so the
             old copy turned an absence of coverage into a clean bill of health. */
          <div className="text-center py-12 bg-white/80 rounded-xl border border-slate-200/60">
            <Icon name="bell-alert" className="w-12 h-12 mx-auto mb-3 text-slate-300" />
            {/* The HEADLINE must not assert an absence of alarms unless one was measured.
                "No CloudWatch alarm is in ALARM state" is a finding; printing it when the
                read failed states the reassuring half of the very thing we did not
                establish. So the unmeasured case changes the headline too, not just the
                caption underneath it. */}
            <div className="text-sm font-medium text-slate-600">
              {!live
                ? 'Firing alarms could not be determined.'
                : severityFilter === 'all'
                  ? 'No CloudWatch alarm is in ALARM state.'
                  : `No ${severityFilter} alert is firing.`}
            </div>
            <p className="text-xs text-slate-400 mt-2 max-w-md mx-auto">
              {live
                ? 'A measured zero from cloudwatch:DescribeAlarms. It says no alarm fired, not that nothing is wrong — a failing metric with no alarm configured against it raises nothing here.'
                : /* The hook's own sentence, which distinguishes a read failure from a
                     backend that reported it is not measuring alarms. Falls back only if
                     `absence` was not supplied, and the fallback claims nothing about
                     which of the two happened. */
                  (absence?.message ??
                    'This is not a measured zero: no CloudWatch alarm read completed, so whether any alarm is firing is unknown.')}
            </p>
            {absence?.reason === 'read-failed' && (
              /* Amber, not rose. A failed read is not itself an incident, and colouring it
                 like one competes with the real alarms this tab exists to show. */
              <p className="text-[11px] text-amber-700 mt-2 max-w-md mx-auto">
                This is a read failure in AVA, not a finding about the fleet. Retry before
                drawing any conclusion from this tab.
              </p>
            )}
          </div>
        ) : (
          alerts.map(alert => {
            const sevConfig = SEVERITY_CONFIG[alert.severity];
            const statusConfig = STATUS_CONFIG[alert.status];
            const isExpanded = expandedAlert === alert.id;

            return (
              <div
                key={alert.id}
                className={`bg-white/80 backdrop-blur-sm rounded-xl border ${sevConfig.border} shadow-sm overflow-hidden`}
              >
                <div
                  className={`p-4 cursor-pointer hover:bg-slate-50/50 transition-colors ${sevConfig.bg}`}
                  onClick={() => setExpandedAlert(isExpanded ? null : alert.id)}
                >
                  <div className="flex items-start gap-4">
                    {/* Severity Icon */}
                    <div className={`p-2 rounded-lg bg-white/60 ${sevConfig.color}`}>
                      <Icon name={sevConfig.icon} className="w-5 h-5" />
                    </div>

                    {/* Alert Info */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-sm font-semibold text-slate-900">{alert.agentName}</span>
                        <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded uppercase ${sevConfig.bg} ${sevConfig.color}`}>
                          {alert.severity}
                        </span>
                        <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${statusConfig.bg} ${statusConfig.color}`}>
                          {statusConfig.label}
                        </span>
                      </div>
                      <p className="text-sm text-slate-700">{alert.message}</p>
                      <div className="flex items-center gap-4 mt-2 text-[11px] text-slate-500">
                        <span>Rule: {alert.ruleName}</span>
                        <span>Fired: {timeSince(alert.firedAt)}</span>
                        {/* D11. The age was already printed; what was missing was any
                            statement about whether that age means the row is actionable. */}
                        {alertIsStale(alert.firedAt) === true && (
                          <span
                            className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200"
                            title={`This alarm has been in ALARM for at least ${STALE_ALERT_DAYS} days. It is a standing condition, not a new event - and quite possibly a monitor that needs tuning rather than an incident to work.`}
                          >
                            <Icon name="clock" className="w-3 h-3" />
                            Stale
                          </span>
                        )}
                        {alertIsStale(alert.firedAt) === null && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200"
                            title="CloudWatch reported no state-transition time for this alarm, so its age is unknown. It is not therefore recent."
                          >
                            Age unknown
                          </span>
                        )}
                        {alert.acknowledgedBy && (
                          <span>Ack by: {alert.acknowledgedBy.split('@')[0]}</span>
                        )}
                      </div>
                    </div>

                    {/* Actions. Both write to the operations table; neither touches AWS. */}
                    <div className="flex items-center gap-2">
                      {alert.status === 'firing' && (
                        <>
                          <button
                            type="button"
                            disabled={mutating || !actor}
                            title={
                              !actor
                                ? 'Unavailable: AVA cannot identify you, and an acknowledgement is attributed to a named user'
                                : 'Record an acknowledgement in AVA. The CloudWatch alarm is not changed.'
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              onAcknowledge(alert);
                            }}
                            className="px-3 py-1.5 text-xs font-medium bg-white text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Acknowledge
                          </button>
                          <button
                            type="button"
                            disabled={mutating || !actor}
                            title={
                              !actor
                                ? 'Unavailable: AVA cannot identify you, and a silence is attributed to a named user'
                                : 'Open the silence form pre-filled with this alarm name'
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              onSilence(alert);
                            }}
                            className="px-3 py-1.5 text-xs font-medium bg-white text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Silence
                          </button>
                        </>
                      )}
                      <Icon
                        name={isExpanded ? 'chevron-up' : 'chevron-down'}
                        className="w-4 h-4 text-slate-400"
                      />
                    </div>
                  </div>
                </div>

                {/* Outcome of the last write against this alert. Derived from the
                    response, never assumed from the click. */}
                {notices[`alert:${alert.id}`] && (
                  <div className="px-4 pb-3">
                    <ActionNoticeStrip
                      notice={notices[`alert:${alert.id}`]}
                      onDismiss={() => onDismissNotice(`alert:${alert.id}`)}
                    />
                  </div>
                )}

                {/* Expanded Details */}
                {isExpanded && (
                  <div className="px-4 py-3 border-t border-slate-200/60 bg-white">
                    <div className="grid grid-cols-4 gap-4 text-xs">
                      <div>
                        <div className="text-slate-400 mb-1">Metric</div>
                        <div className="font-medium text-slate-700">{METRIC_LABELS[alert.metric]}</div>
                      </div>
                      <div>
                        <div className="text-slate-400 mb-1">Current Value</div>
                        <div className="font-medium text-slate-700">{alert.value ?? '-'}</div>
                      </div>
                      <div>
                        <div className="text-slate-400 mb-1">Threshold</div>
                        <div className="font-medium text-slate-700">{alert.threshold ?? '-'}</div>
                      </div>
                      <div>
                        <div className="text-slate-400 mb-1">Duration</div>
                        <div className="font-medium text-slate-700">{timeSince(alert.firedAt)}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 mt-3 pt-3 border-t border-slate-100">
                      <button
                        disabled
                        title="Demo — not wired"
                        className="text-xs text-slate-400 font-medium cursor-not-allowed"
                      >
                        View Rule
                      </button>
                      <span className="text-slate-300">|</span>
                      <button
                        disabled
                        title="Demo — not wired"
                        className="text-xs text-slate-400 font-medium cursor-not-allowed"
                      >
                        Create Incident
                      </button>
                      <span className="text-slate-300">|</span>
                      <button
                        disabled
                        title="Demo — not wired"
                        className="text-xs text-slate-400 font-medium cursor-not-allowed"
                      >
                        View Agent Metrics
                      </button>
                      {/* Scoped to the three cross-links above, which have no destination
                          yet. The alarm data itself is badged separately. */}
                      <MockDataBadge integration="Alert cross-links (rule, incident, agent metrics)" />
                      <LiveDataBadge live={live} source="CloudWatch Alarms" detail="Alarm name, state and reason from cloudwatch:DescribeAlarms" />
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

// ─── Alert Rules Tab ───────────────────────────────────────────────────────────

interface AlertRulesTabProps {
  rules: AlertRule[];
  showCreate: boolean;
  onShowCreate: (show: boolean) => void;
  selectedRule: AlertRule | null;
  onSelectRule: (rule: AlertRule | null) => void;
  /** The rules payload's OWN live flag, never request success. */
  live: boolean;
  /** Human label for where the rows came from. */
  source: string;
  /** Backend degradation note, e.g. why a zero is or is not measured. */
  note: string | null;
  error: string | null;
}

function AlertRulesTab({
  rules,
  showCreate,
  onShowCreate,
  selectedRule,
  onSelectRule,
  live,
  source,
  note,
  error,
}: AlertRulesTabProps) {
  const [statusFilter, setStatusFilter] = useState<RuleStatus | 'all'>('all');

  /* Computed over ALL `rules`, deliberately not `filteredRules`: the badge sits above the
     tab and vouches for the store, so narrowing it to the current filter would let
     "enabled only" hide every seeded row and flip the badge back to Live. */
  const provenance = useMemo(
    () => alertRuleProvenance(rules, live, source),
    [rules, live, source]
  );

  const filteredRules = useMemo(() => {
    if (statusFilter === 'all') return rules;
    // The wire field is a boolean `enabled`; "enabled"/"disabled" is only the filter label.
    return rules.filter(r => r.enabled === (statusFilter === 'enabled'));
  }, [rules, statusFilter]);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Status:</span>
          <div className="flex gap-1">
            {(['all', 'enabled', 'disabled'] as const).map(status => (
              <button
                key={status}
                onClick={() => setStatusFilter(status)}
                className={`px-2.5 py-1 text-xs font-medium rounded-lg transition-colors capitalize ${
                  statusFilter === status
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {status}
              </button>
            ))}
          </div>
          {/* A reachable-but-empty rule store is a measured zero, so this stays Live at zero
              - `alertRuleProvenance` preserves that, because seeded is 0 on an empty list.
              When the read did not happen, `live={false}` renders as a Demo badge instead.
              Bound to `badgeLive` rather than the raw `live` prop: `live` says the table
              answered, which is not the same claim as "these rules describe this estate". */}
          <LiveDataBadge
            live={provenance.badgeLive}
            source={source}
            detail={provenance.detail}
          />
        </div>
        <button
          onClick={() => onShowCreate(true)}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors"
        >
          <Icon name="plus" className="w-3.5 h-3.5" />
          Create Rule
        </button>
      </div>

      {/* The distinction that governs this whole tab. Stated before the table, because a
          table of rules is visually indistinguishable from a table of armed alarms. */}
      <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
        <p className="text-[11px] text-slate-500">{RULE_SCOPE_CAVEAT}</p>
      </div>

      {(error || note) && (
        <ActionNoticeStrip
          notice={{
            tone: error ? 'error' : live ? 'info' : 'caution',
            title: error
              ? 'Could not read the alert rule store.'
              : live
                ? 'About this rule list.'
                : 'Rule list is degraded.',
            detail: error ?? note,
          }}
        />
      )}

      {/* Create Rule Wizard */}
      {showCreate && (
        <CreateRuleWizard
          onClose={() => onShowCreate(false)}
        />
      )}

      {/* Rule Templates */}
      {!showCreate && !selectedRule && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="flex items-center gap-2 mb-3">
            <div className="text-sm font-semibold text-slate-900">Quick Templates</div>
            <MockDataBadge />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2">
            {RULE_TEMPLATES.map(template => (
              <button
                key={template.name}
                disabled
                title="Demo — template quick-fill not wired"
                className="p-3 rounded-lg border border-slate-200 text-left opacity-60 cursor-not-allowed"
              >
                <div className="text-xs font-medium text-slate-700">{template.name}</div>
                <div className="text-[10px] text-slate-500 mt-1">
                  {template.metric} {template.operator} {template.threshold}
                </div>
                <span className={`text-[9px] px-1.5 py-0.5 rounded mt-1 inline-block ${SEVERITY_CONFIG[template.severity].bg} ${SEVERITY_CONFIG[template.severity].color}`}>
                  {template.severity}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Rules Table.
          The Last Fired and Fire Count columns are gone. Neither field exists on the backend
          AlertRule — both came from MOCK_ALERT_RULES — and a defaulted "0 fires / -" under a
          Live badge asserts a rule has never fired when nothing ever evaluated it. So do the
          Channels and Runbook columns that were in the detail panel. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        {rules.length === 0 ? (
          <div className="px-6 py-10 text-center">
            <Icon name="bell-alert" className="w-10 h-10 mx-auto mb-3 text-slate-300" />
            <div className="text-sm font-medium text-slate-600 max-w-xl mx-auto">
              No alert rule is recorded in AVA. Rules recorded here describe a threshold; they
              do not arm a CloudWatch alarm.
            </div>
            <p className="text-xs text-slate-400 mt-3 max-w-xl mx-auto">
              {live
                ? 'The operations table answered and holds no rules — a measured zero, not a failed lookup. A rule appears here once one is written to it.'
                : 'The operations table did not answer, so this is not a measured zero: there may be rules AVA cannot currently read. See the note above.'}
            </p>
          </div>
        ) : filteredRules.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-slate-400">
            No recorded rule is {statusFilter}. {rules.length} rule{rules.length === 1 ? '' : 's'} recorded in total.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th className="text-left py-2.5 px-4 font-medium">Rule Name</th>
                <th className="text-left py-2.5 px-4 font-medium">Metric</th>
                <th className="text-left py-2.5 px-4 font-medium">Condition</th>
                <th className="text-center py-2.5 px-4 font-medium">Window</th>
                <th className="text-center py-2.5 px-4 font-medium">Severity</th>
                <th className="text-center py-2.5 px-4 font-medium">Status</th>
                <th className="text-right py-2.5 px-4 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredRules.map(rule => {
                const sevConfig = SEVERITY_CONFIG[rule.severity];
                return (
                  <tr
                    key={rule.id}
                    className="border-t border-slate-100 hover:bg-slate-50/50 cursor-pointer"
                    onClick={() => onSelectRule(rule)}
                  >
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-900">{rule.name}</div>
                      {rule.description && (
                        <div className="text-[10px] text-slate-400 truncate max-w-[200px]">{rule.description}</div>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600">
                      <div className="text-xs font-medium text-slate-700">{rule.metricName}</div>
                      <div className="text-[10px] text-slate-400 truncate max-w-[180px]">{rule.metricNamespace}</div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-600">
                      <code className="text-[11px] bg-slate-100 px-1.5 py-0.5 rounded">
                        {comparisonSymbol(rule.comparison)} {rule.threshold}
                      </code>
                    </td>
                    <td className="py-2.5 px-4 text-center text-xs text-slate-500">
                      {evaluationWindow(rule)}
                    </td>
                    <td className="py-2.5 px-4 text-center">
                      <span className={`text-[10px] font-medium px-2 py-0.5 rounded uppercase ${sevConfig.bg} ${sevConfig.color}`}>
                        {rule.severity}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-center">
                      {/* Slate for enabled, not emerald: "enabled" on a recorded rule means
                          the row is marked active, not that an alarm is armed and watching. */}
                      <span className={`text-[10px] font-medium px-2 py-0.5 rounded ${
                        rule.enabled ? 'bg-slate-200 text-slate-700' : 'bg-slate-100 text-slate-500'
                      }`}>
                        {rule.enabled ? 'enabled' : 'disabled'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <button
                        disabled
                        title="No endpoint: the operations API has no PATCH route for a rule"
                        onClick={(e) => e.stopPropagation()}
                        className="text-xs text-slate-400 font-medium mr-2 cursor-not-allowed"
                      >
                        Edit
                      </button>
                      <button
                        disabled
                        title="No endpoint: the operations API has no enable/disable route for a rule"
                        onClick={(e) => e.stopPropagation()}
                        className="text-xs text-slate-400 font-medium cursor-not-allowed"
                      >
                        {rule.enabled ? 'Disable' : 'Enable'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Rule Detail Panel */}
      {selectedRule && (
        <RuleDetailPanel rule={selectedRule} onClose={() => onSelectRule(null)} />
      )}
    </div>
  );
}

// ─── Create Rule Wizard ────────────────────────────────────────────────────────

interface CreateRuleWizardProps {
  onClose: () => void;
}

// Read-only preview: the final "Create Rule" action is disabled because alert-rule
// creation is not wired to AWS in this build (the client createAlertRule payload
// does not match the backend AlertRuleCreate contract, so no CloudWatch alarm is
// created). The form is kept visible so the intended workflow is still legible.
function CreateRuleWizard({ onClose }: CreateRuleWizardProps) {
  const [step, setStep] = useState(1);
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    metric: 'latency' as MetricType,
    operator: '>' as Operator,
    threshold: 2000,
    durationMinutes: 5,
    severity: 'warning' as AlertSeverity,
    channels: [] as string[],
    runbookUrl: '',
  });

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-indigo-200 shadow-sm p-6">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Create Alert Rule</h3>
          <p className="text-xs text-slate-500 mt-0.5">Step {step} of 3</p>
        </div>
        <button onClick={onClose} className="p-1 hover:bg-slate-100 rounded">
          <Icon name="x-mark" className="w-4 h-4 text-slate-400" />
        </button>
      </div>

      {/* Progress */}
      <div className="flex items-center gap-2 mb-6">
        {[1, 2, 3].map(s => (
          <div key={s} className={`flex-1 h-1 rounded-full ${s <= step ? 'bg-indigo-500' : 'bg-slate-200'}`} />
        ))}
      </div>

      {/* Step 1: Condition */}
      {step === 1 && (
        <div className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Rule Name</label>
            <input
              type="text"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
              placeholder="e.g., High Latency Alert"
            />
          </div>
          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Metric</label>
              <select
                value={formData.metric}
                onChange={(e) => setFormData({ ...formData, metric: e.target.value as MetricType })}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                {Object.entries(METRIC_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Operator</label>
              <select
                value={formData.operator}
                onChange={(e) => setFormData({ ...formData, operator: e.target.value as Operator })}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value=">">Greater than</option>
                <option value=">=">Greater or equal</option>
                <option value="<">Less than</option>
                <option value="<=">Less or equal</option>
                <option value="==">Equal to</option>
                <option value="!=">Not equal to</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Threshold</label>
              <input
                type="number"
                value={formData.threshold}
                onChange={(e) => setFormData({ ...formData, threshold: parseInt(e.target.value) })}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Duration (minutes)</label>
            <input
              type="number"
              value={formData.durationMinutes}
              onChange={(e) => setFormData({ ...formData, durationMinutes: parseInt(e.target.value) })}
              className="w-48 px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
              placeholder="0 = instant"
            />
            <p className="text-[10px] text-slate-400 mt-1">Condition must be true for this duration before firing</p>
          </div>
        </div>
      )}

      {/* Step 2: Severity & Channels */}
      {step === 2 && (
        <div className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-2">Severity</label>
            <div className="flex gap-2">
              {(['critical', 'high', 'warning', 'info'] as AlertSeverity[]).map(sev => {
                const config = SEVERITY_CONFIG[sev];
                return (
                  <button
                    key={sev}
                    onClick={() => setFormData({ ...formData, severity: sev })}
                    className={`px-4 py-2 text-xs font-medium rounded-lg border-2 transition-colors capitalize ${
                      formData.severity === sev
                        ? `${config.bg} ${config.color} ${config.border}`
                        : 'border-slate-200 text-slate-600 hover:border-slate-300'
                    }`}
                  >
                    {sev}
                  </button>
                );
              })}
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-2">Notification Channels</label>
            {/* Seeded list. PagerDuty is absent on purpose: the backend reports its
                connector state, and offering an unconfigured connector as a selectable
                destination would promise delivery nothing can make. */}
            <p className="text-[10px] text-slate-400 mb-2">
              Seeded channels. PagerDuty is not offered here — its connector state is read live on the Routing
              tab, and a destination that is not configured cannot be selected.
            </p>
            <div className="space-y-2">
              {MOCK_CHANNELS.map(channel => (
                <label key={channel.id} className="flex items-center gap-3 p-2 rounded-lg hover:bg-slate-50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formData.channels.includes(channel.id)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setFormData({ ...formData, channels: [...formData.channels, channel.id] });
                      } else {
                        setFormData({ ...formData, channels: formData.channels.filter(c => c !== channel.id) });
                      }
                    }}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <Icon name={CHANNEL_ICONS[channel.type]} className="w-4 h-4 text-slate-400" />
                  <span className="text-sm text-slate-700">{channel.name}</span>
                  {channel.businessHoursOnly && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">Business hours only</span>
                  )}
                </label>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Step 3: Review */}
      {step === 3 && (
        <div className="space-y-4">
          <div className="text-xs font-medium text-slate-700 mb-2">Review Configuration</div>
          <div className="bg-slate-50 rounded-lg p-4 space-y-3">
            <div className="flex justify-between text-sm">
              <span className="text-slate-500">Rule Name</span>
              <span className="font-medium text-slate-900">{formData.name || 'Untitled'}</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-slate-500">Condition</span>
              <code className="text-xs bg-white px-2 py-1 rounded border border-slate-200">
                {formData.metric} {formData.operator} {formData.threshold}
              </code>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-slate-500">Duration</span>
              <span className="font-medium text-slate-900">{formData.durationMinutes > 0 ? `${formData.durationMinutes} minutes` : 'Instant'}</span>
            </div>
            <div className="flex justify-between text-sm items-center">
              <span className="text-slate-500">Severity</span>
              <span className={`text-[10px] font-medium px-2 py-0.5 rounded uppercase ${SEVERITY_CONFIG[formData.severity].bg} ${SEVERITY_CONFIG[formData.severity].color}`}>
                {formData.severity}
              </span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-slate-500">Channels</span>
              <span className="font-medium text-slate-900">{formData.channels.length} selected</span>
            </div>
          </div>
        </div>
      )}

      {/* Honest disclosure on the final step */}
      {step === 3 && (
        <div className="mt-6 flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
          <p className="text-[11px] text-slate-500">
            Demo — alert-rule creation is not wired to AWS in this build. Submitting is disabled;
            no CloudWatch alarm is created.
          </p>
        </div>
      )}

      {/* Navigation */}
      <div className="flex items-center justify-between mt-6 pt-4 border-t border-slate-200">
        <button
          onClick={() => step === 1 ? onClose() : setStep(step - 1)}
          className="px-4 py-2 text-xs font-medium text-slate-600 hover:text-slate-800"
        >
          {step === 1 ? 'Cancel' : 'Back'}
        </button>
        {step === 3 ? (
          <button
            type="button"
            disabled
            title="Demo — alert-rule creation is not wired to AWS in this build"
            className="px-4 py-2 text-xs font-medium bg-slate-100 text-slate-400 rounded-lg cursor-not-allowed"
          >
            Create Rule
          </button>
        ) : (
          <button
            onClick={() => setStep(step + 1)}
            className="px-4 py-2 text-xs font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors"
          >
            Next
          </button>
        )}
      </div>
    </div>
  );
}

// ─── Rule Detail Panel ─────────────────────────────────────────────────────────

function RuleDetailPanel({ rule, onClose }: { rule: AlertRule; onClose: () => void }) {
  const sevConfig = SEVERITY_CONFIG[rule.severity];

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex items-start justify-between mb-4">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-900">{rule.name}</h3>
            <span className={`text-[10px] font-medium px-2 py-0.5 rounded uppercase ${sevConfig.bg} ${sevConfig.color}`}>
              {rule.severity}
            </span>
            <span className={`text-[10px] font-medium px-2 py-0.5 rounded ${
              rule.enabled ? 'bg-slate-200 text-slate-700' : 'bg-slate-100 text-slate-500'
            }`}>
              {rule.enabled ? 'enabled' : 'disabled'}
            </span>
          </div>
          {rule.description && <p className="text-xs text-slate-500 mt-1">{rule.description}</p>}
        </div>
        <button onClick={onClose} className="p-1 hover:bg-slate-100 rounded">
          <Icon name="x-mark" className="w-4 h-4 text-slate-400" />
        </button>
      </div>

      {/* Everything below is a field the backend actually stores. The panel used to also show
          a Statistics block ("Fired N times", last-fired), a Channels list resolved against
          MOCK_CHANNELS, a Runbook link and a "created by" attribution. None of those exist on
          the backend AlertRule — they were mock fields — so they are gone rather than
          defaulted to 0 / empty, which would have read as measurements. */}
      <div className="grid grid-cols-2 gap-4 mb-4">
        <div>
          <div className="text-[10px] text-slate-400 uppercase mb-1">Condition</div>
          <code className="text-sm bg-slate-100 px-2 py-1 rounded">
            {rule.metricName} {comparisonSymbol(rule.comparison)} {rule.threshold}
          </code>
          <div className="text-[10px] text-slate-400 mt-1">
            Namespace <code className="bg-slate-100 px-1 rounded">{rule.metricNamespace}</code>
          </div>
        </div>
        <div>
          <div className="text-[10px] text-slate-400 uppercase mb-1">Evaluation window</div>
          <div className="text-sm text-slate-700">{evaluationWindow(rule)}</div>
          <div className="text-[10px] text-slate-400 mt-1">
            {rule.evaluationPeriods} period{rule.evaluationPeriods === 1 ? '' : 's'} of {rule.periodSeconds}s
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 mb-4">
        <div>
          <div className="text-[10px] text-slate-400 uppercase mb-1">Dimensions</div>
          {Object.keys(rule.dimensions).length === 0 ? (
            <div className="text-xs text-slate-400">
              None — the threshold is written against the metric with no dimension filter.
            </div>
          ) : (
            <div className="flex flex-wrap gap-1">
              {Object.entries(rule.dimensions).map(([key, value]) => (
                <span key={key} className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600 font-mono">
                  {key}={value}
                </span>
              ))}
            </div>
          )}
        </div>
        <div>
          <div className="text-[10px] text-slate-400 uppercase mb-1">Recorded</div>
          <div className="text-xs text-slate-700">{new Date(rule.createdAt).toLocaleString()}</div>
          {rule.updatedAt !== rule.createdAt && (
            <div className="text-[10px] text-slate-400 mt-1">
              Updated {timeSince(rule.updatedAt)}
            </div>
          )}
        </div>
      </div>

      {/* Repeated here, not only in the tab header: the detail panel is the view that most
          looks like an alarm configuration screen. */}
      <div className="flex items-start gap-2 px-3 py-2 mb-4 rounded-lg bg-slate-50 border border-slate-200">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
        <p className="text-[11px] text-slate-500">{RULE_SCOPE_CAVEAT}</p>
      </div>

      <div className="flex items-center gap-2 pt-3 border-t border-slate-200">
        <button
          disabled
          title="No endpoint: the operations API has no PATCH route for a rule"
          className="px-3 py-1.5 text-xs font-medium bg-slate-100 text-slate-400 rounded-lg cursor-not-allowed"
        >
          Edit Rule
        </button>
        <button
          disabled
          title="No endpoint: the operations API has no enable/disable route for a rule"
          className="px-3 py-1.5 text-xs font-medium bg-slate-100 text-slate-400 rounded-lg cursor-not-allowed"
        >
          {rule.enabled ? 'Disable' : 'Enable'}
        </button>
        <button
          disabled
          title="No endpoint: the operations API has no DELETE route for a rule"
          className="px-3 py-1.5 text-xs font-medium text-slate-400 cursor-not-allowed"
        >
          Delete
        </button>
        {/* The row itself is live; only these three write actions have nowhere to go. */}
        <PendingDataBadge api="PATCH / DELETE / enable-disable on /operations/alerts/rules/{id}" />
      </div>
    </div>
  );
}

// ─── PagerDuty connector card ──────────────────────────────────────────────────

/**
 * The one channel on this tab whose state is measured.
 *
 * Rendered in its own card, ABOVE and visually separate from the seeded channel table, so
 * a real connector row never sits inside a seeded list where a reader could take the two
 * for one population. It renders `configured`, `connected` and `auth_state` as three
 * separate labelled facts, and quotes the backend's own `detail` rather than paraphrasing
 * it — the backend is the thing that knows which token is missing.
 */
function PagerDutyChannelCard({ read }: { read: PagerDutyRead }) {
  if (read.kind === 'loading') {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center gap-2">
          <Icon name="arrow-path" className="w-4 h-4 text-slate-400 animate-spin" />
          <span className="text-sm text-slate-500">Reading the PagerDuty connector state…</span>
        </div>
      </div>
    );
  }

  // A failed read is NOT "not configured". The backend never answered, so nothing about
  // PagerDuty was measured and the card says exactly that.
  if (read.kind === 'failed') {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-rose-200 shadow-sm p-4">
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-lg bg-rose-50 text-rose-600">
            <Icon name="x-circle" className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-semibold text-slate-900">PagerDuty</h3>
              <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">
                STATE UNREAD
              </span>
              <PendingDataBadge api="GET /api/v1/govern/pagerduty/status" />
            </div>
            <p className="text-[11px] text-slate-600 mt-1">
              The connector status read did not complete, so AVA cannot say whether PagerDuty is configured.
              This is an absence of information, not a measurement — PagerDuty may be configured and working.
            </p>
            <p className="text-[11px] text-rose-700 mt-1 font-mono break-all">{read.error}</p>
          </div>
        </div>
      </div>
    );
  }

  const s = read.status;
  const { headline, tone } = pagerDutyHeadline(s);
  // Optional on the wire because older backend builds omit it; a missing value is 'unknown'.
  const auth = AUTH_STATE_COPY[s.auth_state ?? 'unknown'];

  const toneClasses = {
    connected: { border: 'border-emerald-200', chipBg: 'bg-emerald-100', chipText: 'text-emerald-700', iconBg: 'bg-emerald-50', iconText: 'text-emerald-600' },
    broken: { border: 'border-rose-200', chipBg: 'bg-rose-100', chipText: 'text-rose-700', iconBg: 'bg-rose-50', iconText: 'text-rose-600' },
    absent: { border: 'border-slate-200/60', chipBg: 'bg-slate-100', chipText: 'text-slate-600', iconBg: 'bg-slate-100', iconText: 'text-slate-400' },
  }[tone];

  const authChipClasses = {
    good: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    bad: 'bg-rose-50 text-rose-700 border-rose-200',
    neutral: 'bg-slate-50 text-slate-600 border-slate-200',
  }[auth.tone];

  return (
    <div className={`bg-white/80 backdrop-blur-sm rounded-xl border ${toneClasses.border} shadow-sm p-4`}>
      <div className="flex items-start gap-3">
        <div className={`p-2 rounded-lg ${toneClasses.iconBg} ${toneClasses.iconText}`}>
          <Icon name={CHANNEL_ICONS.pagerduty} className="w-5 h-5" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            {/* The backend's own label, not a name invented here. */}
            <h3 className="text-sm font-semibold text-slate-900">{s.label}</h3>
            <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded uppercase ${toneClasses.chipBg} ${toneClasses.chipText}`}>
              {headline}
            </span>
            {/* Live only when PagerDuty actually issued a token. Otherwise the connector has
                nothing live to show, and PendingDataBadge is the house pattern for a named
                integration that is not answering (see OnCallCenter). */}
            {s.connected
              ? <LiveDataBadge live={s.connected} source={s.source} detail="PagerDuty accepted the stored credentials and issued a token." />
              : <PendingDataBadge api="PagerDuty REST API (GET /api/v1/govern/pagerduty/status)" />}
          </div>

          {/* The backend's own sentence. It names the fix; a substitute written here could
              only go stale against it. */}
          <p className="text-[11px] text-slate-600 mt-1.5">{s.detail}</p>
          {s.auth_detail && (
            <p className="text-[11px] text-rose-700 mt-1">{s.auth_detail}</p>
          )}

          {/* configured / connected / auth_state as THREE separate facts. Deliberately not
              collapsed into one boolean: a stored token PagerDuty has already rejected is
              configured and not connected at once, and that is the state worth seeing. */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-3">
            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
              <div className="text-[10px] text-slate-400 uppercase tracking-wide">Credentials stored</div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <Icon
                  name={s.configured ? 'check-circle' : 'x-circle'}
                  className={`w-3.5 h-3.5 ${s.configured ? 'text-emerald-500' : 'text-slate-400'}`}
                />
                <span className="text-xs font-medium text-slate-700">{s.configured ? 'Yes' : 'No'}</span>
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                Presence of a token, measurable without calling PagerDuty.
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
              <div className="text-[10px] text-slate-400 uppercase tracking-wide">PagerDuty accepted them</div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <Icon
                  name={s.connected ? 'check-circle' : 'x-circle'}
                  className={`w-3.5 h-3.5 ${s.connected ? 'text-emerald-500' : 'text-slate-400'}`}
                />
                <span className="text-xs font-medium text-slate-700">{s.connected ? 'Yes' : 'No'}</span>
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                A separate question from the one on the left, and never inferred from it.
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
              <div className="text-[10px] text-slate-400 uppercase tracking-wide">Last token exchange</div>
              <div className="mt-0.5">
                <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${authChipClasses}`}>
                  {auth.label}
                </span>
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">{auth.detail}</div>
            </div>
          </div>

          <div className="flex items-center gap-4 mt-3 text-[10px] text-slate-400 flex-wrap">
            <span>
              Last sync:{' '}
              {s.last_sync
                ? <span className="text-slate-600">{new Date(s.last_sync).toLocaleString()}</span>
                : <span title="No successful sync has been recorded. Not the same as a sync that returned nothing.">never</span>}
            </span>
            <span>Reported by <code className="bg-slate-50 px-1 rounded">{s.source}</code></span>
          </div>

          {/* What a connected PagerDuty would and would not change here. Without it, a
              reader could take "connected" to mean AVA pages someone. */}
          <div className="flex items-start gap-2 mt-3 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
            <p className="text-[11px] text-slate-500">
              This card reports the connector&apos;s state only. Nothing in AVA pages anyone through PagerDuty:
              the alert rules on the Rules tab do not arm CloudWatch alarms, and no code path here creates a
              PagerDuty incident. A connected token would let AVA READ the on-call rotation and the incident
              feed, which is what the On-Call and Incident surfaces need.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Routing Tab ───────────────────────────────────────────────────────────────

interface RoutingTabProps {
  channels: NotificationChannel[];
  routingRules: RoutingRule[];
  pagerDuty: PagerDutyRead;
}

function RoutingTab({ channels, routingRules, pagerDuty }: RoutingTabProps) {
  return (
    <div className="space-y-6">
      {/* The one measured thing on this tab, kept apart from everything seeded below it. */}
      <PagerDutyChannelCard read={pagerDuty} />

      {/* Routing Diagram.
          Badged Mock, which it never was. The whole diagram — severities fanning into
          routing rules into channels — is seeded: no routing rule is stored anywhere and no
          channel is configured, so nothing in it describes a delivery path that exists. An
          unbadged flow diagram directly under a live connector card is exactly the
          borrowed-provenance read this tab has to avoid. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center gap-2 mb-4">
          <div className="text-sm font-semibold text-slate-900">Alert Routing Flow</div>
          <MockDataBadge integration="Alert routing (no routing or channel endpoint exists)" />
        </div>
        <p className="text-[11px] text-slate-500 mb-4">
          Illustrative. No routing rule below is stored or evaluated, and none of the channels is configured, so
          no alert has ever been delivered along any of these paths. PagerDuty&apos;s measured state is in the
          card above and is not represented here.
        </p>
        <div className="flex items-start gap-8">
          {/* Source: Alerts */}
          <div className="flex-shrink-0">
            <div className="text-[10px] text-slate-400 uppercase mb-2">Alerts</div>
            <div className="space-y-2">
              {(['critical', 'high', 'warning', 'info'] as AlertSeverity[]).map(sev => {
                const config = SEVERITY_CONFIG[sev];
                return (
                  <div key={sev} className={`flex items-center gap-2 px-3 py-2 rounded-lg ${config.bg} ${config.border} border`}>
                    <Icon name={config.icon} className={`w-4 h-4 ${config.color}`} />
                    <span className={`text-xs font-medium capitalize ${config.color}`}>{sev}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Arrows */}
          <div className="flex-shrink-0 pt-16">
            <Icon name="arrow-right" className="w-8 h-8 text-slate-300" />
          </div>

          {/* Routing Rules */}
          <div className="flex-1">
            <div className="text-[10px] text-slate-400 uppercase mb-2">Routing Rules</div>
            <div className="space-y-2">
              {routingRules.map(rule => (
                <div key={rule.id} className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-xs font-medium text-slate-700 mb-1">{rule.name}</div>
                  <div className="text-[10px] text-slate-500">
                    {rule.conditions.severity && `Severity: ${rule.conditions.severity.join(', ')}`}
                    {rule.conditions.rules && `Rules: ${rule.conditions.rules.length} specific`}
                    {rule.conditions.agents && `Agents: ${rule.conditions.agents.length} specific`}
                  </div>
                  {rule.businessHoursStart && (
                    <div className="text-[10px] text-amber-600 mt-1">
                      Business hours: {rule.businessHoursStart} - {rule.businessHoursEnd}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Arrows */}
          <div className="flex-shrink-0 pt-16">
            <Icon name="arrow-right" className="w-8 h-8 text-slate-300" />
          </div>

          {/* Channels */}
          <div className="flex-shrink-0">
            <div className="text-[10px] text-slate-400 uppercase mb-2">Channels</div>
            <div className="space-y-2">
              {channels.map(channel => (
                <div key={channel.id} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
                  <Icon name={CHANNEL_ICONS[channel.type]} className="w-4 h-4 text-slate-500" />
                  <span className="text-xs text-slate-700">{channel.name.split(' - ')[1] || channel.name}</span>
                  {channel.businessHoursOnly && (
                    <Icon name="clock" className="w-3 h-3 text-amber-500" />
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Channels Configuration.
          Every row here is seeded, and the badge says which integration would have to exist
          for any of it to be real. The PagerDuty row that used to be in this table is gone
          and is now the live card at the top of this tab; nothing in this table carries its
          provenance. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-slate-900">Seeded Notification Channels</h3>
            <MockDataBadge integration="Slack / SES / SNS channel configuration (no channel endpoint exists)" />
          </div>
          <button
            disabled
            title="No endpoint: the operations API has no channel route"
            className="text-xs font-medium text-slate-400 cursor-not-allowed"
          >
            + Add Channel
          </button>
        </div>
        <p className="px-4 pt-3 text-[11px] text-slate-500">
          None of these channels is stored or configured anywhere, and nothing delivers to them. PagerDuty is
          deliberately absent from this table: it is the only channel with a measured state, shown in the card
          above.
        </p>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th className="text-left py-2.5 px-4 font-medium">Channel</th>
              <th className="text-left py-2.5 px-4 font-medium">Type</th>
              <th className="text-left py-2.5 px-4 font-medium">Severities</th>
              <th className="text-center py-2.5 px-4 font-medium">Hours</th>
              <th className="text-right py-2.5 px-4 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {channels.map(channel => (
              <tr key={channel.id} className="border-t border-slate-100 hover:bg-slate-50/50">
                <td className="py-2.5 px-4">
                  <div className="flex items-center gap-2">
                    <Icon name={CHANNEL_ICONS[channel.type]} className="w-4 h-4 text-slate-400" />
                    <span className="font-medium text-slate-900">{channel.name}</span>
                  </div>
                </td>
                <td className="py-2.5 px-4 text-slate-600 capitalize">{channel.type}</td>
                <td className="py-2.5 px-4">
                  <div className="flex gap-1">
                    {channel.severities.map(sev => (
                      <span key={sev} className={`text-[9px] px-1.5 py-0.5 rounded uppercase ${SEVERITY_CONFIG[sev].bg} ${SEVERITY_CONFIG[sev].color}`}>
                        {sev}
                      </span>
                    ))}
                  </div>
                </td>
                <td className="py-2.5 px-4 text-center">
                  {channel.businessHoursOnly ? (
                    <span className="text-[10px] px-2 py-0.5 rounded bg-amber-100 text-amber-700">Business</span>
                  ) : (
                    <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-100 text-emerald-700">24/7</span>
                  )}
                </td>
                <td className="py-2.5 px-4 text-right">
                  <button disabled title="Demo — not wired" className="text-xs text-slate-400 font-medium mr-2 cursor-not-allowed">Edit</button>
                  <button disabled title="Demo — not wired" className="text-xs text-slate-400 font-medium cursor-not-allowed">Test</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── History Tab ───────────────────────────────────────────────────────────────

interface HistoryTabProps {
  history: AlertHistoryEntry[];
}

function HistoryTab({ history }: HistoryTabProps) {
  // Period filter is display-only in demo mode (filtering not wired), so the
  // setter is intentionally omitted — the buttons are disabled below.
  const [dateFilter] = useState<'7d' | '30d' | '90d'>('7d');

  const resolutionColors = {
    auto_resolved: { bg: 'bg-emerald-100', color: 'text-emerald-700', label: 'Auto' },
    manual: { bg: 'bg-blue-100', color: 'text-blue-700', label: 'Manual' },
    silenced: { bg: 'bg-slate-100', color: 'text-slate-600', label: 'Silenced' },
  };

  return (
    <div className="space-y-6">
      {/* Filters */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Period:</span>
          <div className="flex gap-1">
            {(['7d', '30d', '90d'] as const).map(period => (
              <button
                key={period}
                disabled
                title="Demo — period filtering not wired"
                className={`px-2.5 py-1 text-xs font-medium rounded-lg cursor-not-allowed ${
                  dateFilter === period
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-400'
                }`}
              >
                {period}
              </button>
            ))}
          </div>
          <MockDataBadge />
        </div>
        <span className="text-xs text-slate-500">{history.length} alerts in period</span>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* History Table */}
        <div className="lg:col-span-2 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-900">Alert History</h3>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th className="text-left py-2.5 px-4 font-medium">Rule</th>
                <th className="text-left py-2.5 px-4 font-medium">Agent</th>
                <th className="text-center py-2.5 px-4 font-medium">Severity</th>
                <th className="text-center py-2.5 px-4 font-medium">Duration</th>
                <th className="text-center py-2.5 px-4 font-medium">Resolution</th>
                <th className="text-right py-2.5 px-4 font-medium">Fired</th>
              </tr>
            </thead>
            <tbody>
              {history.map(entry => {
                const sevConfig = SEVERITY_CONFIG[entry.severity];
                const resConfig = resolutionColors[entry.resolution];
                return (
                  <tr key={entry.id} className="border-t border-slate-100 hover:bg-slate-50/50">
                    <td className="py-2.5 px-4 font-medium text-slate-900">{entry.ruleName}</td>
                    <td className="py-2.5 px-4 text-slate-600">{entry.agentName}</td>
                    <td className="py-2.5 px-4 text-center">
                      <span className={`text-[10px] font-medium px-2 py-0.5 rounded uppercase ${sevConfig.bg} ${sevConfig.color}`}>
                        {entry.severity}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-center text-slate-600">{formatDuration(entry.durationMinutes)}</td>
                    <td className="py-2.5 px-4 text-center">
                      <span className={`text-[10px] font-medium px-2 py-0.5 rounded ${resConfig.bg} ${resConfig.color}`}>
                        {resConfig.label}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-500 text-xs">{timeSince(entry.firedAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Noisy Rules Analysis.
            This panel used to rank rules by `fireCount > 10` and offer a "Review and tune"
            action. `fireCount` exists on no backend model — it came from MOCK_ALERT_RULES —
            so the ranking, and the amber urgency around it, were entirely invented. Saying
            what is missing is more useful than an empty list captioned "no noisy rules
            detected", which reads as a clean bill of health. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="flex items-center gap-2 mb-3">
            <Icon name="chart-bar" className="w-4 h-4 text-slate-400" />
            <h3 className="text-sm font-semibold text-slate-900">Noisy Rules</h3>
            <NotMeasuredChip title="No fire count is recorded for any rule, so rules cannot be ranked by how often they fired." />
          </div>
          <p className="text-xs text-slate-500">
            AVA records how a rule is defined, not how often it fired. Ranking rules by noise
            needs alarm state-transition history, which comes from
            {' '}<code className="text-[10px] bg-slate-100 px-1 rounded">cloudwatch:DescribeAlarmHistory</code>{' '}
            or a pager incident feed — neither is read today, so there is no fire count to
            rank by and none is shown.
          </p>
        </div>
      </div>
    </div>
  );
}

// ─── Silences Tab ──────────────────────────────────────────────────────────────

interface SilencesTabProps {
  silences: Silence[];
  showCreate: boolean;
  onShowCreate: (show: boolean) => void;
  onExpire: (silenceId: string) => void;
  onCreate: (input: { alarmNamePattern: string; reason: string; durationMinutes: number }) => void;
  /** Alarm name carried over from the Silence action on an alert row. */
  prefillPattern: string;
  notices: Record<string, ActionNotice>;
  onDismissNotice: (key: string) => void;
  mutating: boolean;
  actor: string | null;
  live: boolean;
  source: string;
  note: string | null;
  error: string | null;
}

/** Duration choices, in minutes. Capped at the backend's own 7-day maximum. */
const SILENCE_DURATIONS: { minutes: number; label: string }[] = [
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 480, label: '8 hours' },
  { minutes: 1440, label: '24 hours' },
  { minutes: 2880, label: '2 days' },
  { minutes: MAX_SILENCE_MINUTES, label: '7 days (maximum)' },
];

interface CreateSilenceFormProps {
  initialPattern: string;
  onCancel: () => void;
  onSubmit: (input: { alarmNamePattern: string; reason: string; durationMinutes: number }) => void;
  mutating: boolean;
  actor: string | null;
  notice?: ActionNotice;
  onDismissNotice: () => void;
}

function CreateSilenceForm({
  initialPattern,
  onCancel,
  onSubmit,
  mutating,
  actor,
  notice,
  onDismissNotice,
}: CreateSilenceFormProps) {
  const [pattern, setPattern] = useState(initialPattern);
  const [reason, setReason] = useState('');
  const [durationMinutes, setDurationMinutes] = useState(60);

  const canSubmit = pattern.trim().length > 0 && reason.trim().length > 0 && !!actor && !mutating;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-indigo-200 shadow-sm p-4">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-semibold text-slate-900">Create Silence</h3>
        <button onClick={onCancel} className="p-1 hover:bg-slate-100 rounded">
          <Icon name="x-mark" className="w-4 h-4 text-slate-400" />
        </button>
      </div>
      <div className="space-y-4">
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Alarm name pattern</label>
          <input
            type="text"
            value={pattern}
            onChange={e => setPattern(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono"
            placeholder="e.g., ava-prod-* or a single alarm name"
          />
          <p className="text-[10px] text-slate-400 mt-1">
            A glob matched against CloudWatch alarm names. <code>*</code> matches any run of
            characters, so <code>ava-prod-*</code> covers every alarm with that prefix.
          </p>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Reason</label>
          <input
            type="text"
            value={reason}
            onChange={e => setReason(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
            placeholder="e.g., Scheduled maintenance window"
          />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Duration</label>
            <select
              value={durationMinutes}
              onChange={e => setDurationMinutes(Number(e.target.value))}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
            >
              {SILENCE_DURATIONS.map(d => (
                <option key={d.minutes} value={d.minutes}>{d.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Created by</label>
            <div className="px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 text-slate-600 truncate">
              {actor ?? 'Unknown — cannot create a silence'}
            </div>
          </div>
        </div>

        {/* The single most important thing to say about a silence. */}
        <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
          <p className="text-[11px] text-amber-800">{SILENCE_SCOPE_CAVEAT}</p>
        </div>

        {notice && <ActionNoticeStrip notice={notice} onDismiss={onDismissNotice} />}

        <div className="flex items-center justify-end gap-2 pt-2">
          {!canSubmit && !mutating && (
            <span className="text-[10px] text-slate-400 mr-auto">
              {!actor
                ? 'AVA cannot identify you, so a silence cannot be attributed.'
                : 'An alarm name pattern and a reason are both required.'}
            </span>
          )}
          <button
            onClick={onCancel}
            className="px-4 py-2 text-xs font-medium text-slate-600 hover:text-slate-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() =>
              onSubmit({
                alarmNamePattern: pattern.trim(),
                reason: reason.trim(),
                durationMinutes,
              })
            }
            className="px-4 py-2 text-xs font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors disabled:bg-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed"
          >
            {mutating ? 'Creating…' : 'Create Silence'}
          </button>
        </div>
      </div>
    </div>
  );
}

function SilencesTab({
  silences,
  showCreate,
  onShowCreate,
  onExpire,
  onCreate,
  prefillPattern,
  notices,
  onDismissNotice,
  mutating,
  actor,
  live,
  source,
  note,
  error,
}: SilencesTabProps) {
  const activeSilences = silences.filter(s => s.status === 'active');
  const expiredSilences = silences.filter(s => s.status === 'expired');

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="text-sm text-slate-500">
            {activeSilences.length} active silence{activeSilences.length !== 1 ? 's' : ''}
          </div>
          {/* A live-but-empty store is a measured zero, so this stays Live at zero. */}
          <LiveDataBadge live={live} source={source} detail={`Silences read from ${source}`} />
        </div>
        <button
          onClick={() => onShowCreate(true)}
          disabled={!actor}
          title={actor ? undefined : 'Unavailable: a silence is attributed to a named user'}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors disabled:bg-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed"
        >
          <Icon name="plus" className="w-3.5 h-3.5" />
          Create Silence
        </button>
      </div>

      {(note || error) && (
        <ActionNoticeStrip
          notice={{
            tone: error ? 'error' : 'caution',
            title: error ? 'Could not read the silence store.' : 'Silence list is degraded.',
            detail: error ?? note,
          }}
        />
      )}

      {!live && !error && (
        <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
          <p className="text-[11px] text-amber-800">
            Showing demo silences: the operations table is unreachable or not configured, so the
            silences below are illustrative and are not what the backend is applying.
          </p>
        </div>
      )}

      {/* Create Silence Form. Keyed on the prefill so arriving from an alert row's Silence
          action re-seeds the alarm name rather than leaving a stale one. */}
      {showCreate && (
        <CreateSilenceForm
          key={prefillPattern}
          initialPattern={prefillPattern}
          onCancel={() => onShowCreate(false)}
          onSubmit={onCreate}
          mutating={mutating}
          actor={actor}
          notice={notices['silence:new']}
          onDismissNotice={() => onDismissNotice('silence:new')}
        />
      )}

      {/* Active Silences */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm">
        <div className="px-4 py-3 border-b border-slate-100">
          <h3 className="text-sm font-semibold text-slate-900">Active Silences</h3>
        </div>
        {activeSilences.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            No active silences
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {activeSilences.map(silence => (
              <div key={silence.id} className="p-4 hover:bg-slate-50/50">
                <div className="flex items-start justify-between">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900">{silence.reason}</div>
                    <div className="text-xs text-slate-500 mt-1">
                      Created by {silence.createdBy.split('@')[0]} - {timeSince(silence.createdAt)}
                    </div>
                    <div className="flex items-center gap-4 mt-2">
                      {/* The one thing a silence actually matches on. */}
                      <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">
                        Alarms: {silence.alarmNamePattern}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 flex-shrink-0">
                    <div className="text-right">
                      <div className="text-xs text-slate-500">Expires in</div>
                      <div className="text-sm font-medium text-slate-700">{timeUntil(silence.expiresAt)}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onExpire(silence.id)}
                      disabled={mutating || !actor}
                      title={
                        !actor
                          ? 'Unavailable: AVA cannot identify you'
                          : 'End this silence now. The record is kept with its end time set to now.'
                      }
                      className="px-3 py-1.5 text-xs font-medium text-rose-600 hover:text-rose-800 border border-rose-200 rounded-lg hover:bg-rose-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      End Now
                    </button>
                  </div>
                </div>
                {notices[`silence:${silence.id}`] && (
                  <div className="mt-3">
                    <ActionNoticeStrip
                      notice={notices[`silence:${silence.id}`]}
                      onDismiss={() => onDismissNotice(`silence:${silence.id}`)}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recently Expired */}
      {expiredSilences.length > 0 && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm">
          <div className="px-4 py-3 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-900">Recently Expired</h3>
          </div>
          <div className="divide-y divide-slate-100">
            {expiredSilences.slice(0, 5).map(silence => (
              <div key={silence.id} className="p-4">
                <div className="flex items-center justify-between opacity-60">
                  <div>
                    <div className="text-sm text-slate-700">{silence.reason}</div>
                    <div className="text-xs text-slate-400 mt-1">
                      Ended {timeSince(silence.expiresAt)} - alarms: {silence.alarmNamePattern}
                    </div>
                  </div>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-500">Ended</span>
                </div>
                {/* Ending a silence moves its row here, so the confirmation has to follow it. */}
                {notices[`silence:${silence.id}`] && (
                  <div className="mt-3">
                    <ActionNoticeStrip
                      notice={notices[`silence:${silence.id}`]}
                      onDismiss={() => onDismissNotice(`silence:${silence.id}`)}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
