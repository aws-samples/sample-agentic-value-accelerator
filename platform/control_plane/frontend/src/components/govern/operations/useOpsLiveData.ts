/**
 * useOpsLiveData - live data hooks for Operations module components.
 *
 * WHAT CHANGED, AND THE CONTRACT THAT CAME OUT OF IT
 * ──────────────────────────────────────────────────
 * Thirteen hooks in this file used to be stubs: an effect that slept 300-500ms, set an empty
 * array or null with the comment "Will use mock fallback", and never called anything. They
 * are now wired to the real backends. Two more (`useCapacityQuotas`, `useCapacityAlerts`)
 * were deleted rather than wired - they had zero `.tsx` consumers, because CapacityPlanning
 * imports only TYPES from this file and calls `governCapacityApi` directly.
 *
 * The stores behind most of these endpoints are MEASURED ZEROS: the operations DynamoDB
 * table holds 2 rows total (both alert silences), so incidents, changes, SLAs and on-call
 * shifts all return `live: true`, `source: "dynamodb"`, and nothing. That is measured data,
 * not a broken read - see `_store_provenance` in
 * `backend/src/services/govern_operations_service.py:510-610`, whose four-outcome split this
 * file mirrors rather than re-deriving.
 *
 * TWO-PART RESULT SHAPE. Every wired hook returns:
 *
 *   1. Its ORIGINAL members, unchanged in name and type. The legacy collection stays at its
 *      existing sentinel (`[]` / `null`) unless the wire shape maps onto the legacy display
 *      type LOSSLESSLY, and legacy `live` keeps its original meaning: "there are live rows
 *      to render". This is deliberate and load-bearing. Every consumer does
 *      `liveRows.length > 0 ? liveRows : MOCK_ROWS` and then badges the page with
 *      `isLive ? <LiveDataBadge/> : <MockDataBadge/>`. Setting `live` from the raw response
 *      while the mock fallback is still in place would render FABRICATED rows under a Live
 *      badge - the one outcome that must never ship. So `live` flips only when the legacy
 *      array it guards actually carries live rows.
 *
 *   2. ADDITIVE fields carrying the measured truth: the raw wire records, plus the
 *      four-outcome provenance (`state` / `source` / `note` / `measuredEmpty` / `measured`).
 *      Components read these to render a real empty state and an honest badge, and at that
 *      point they drop their mock fallback and the legacy member with it.
 *
 * `state` is the whole point. `live: false` used to cover four different situations that
 * demand four different screens:
 *
 *   'rows'           - the store answered and returned rows.
 *   'measured-empty' - the store answered and is genuinely empty. NOT a failure, NOT a
 *                      reason to show mock rows, and NOT a 0 tile in success green. Needs
 *                      empty-state copy: "No incident has been recorded in this window".
 *   'not-configured' - no store/integration exists to read. Neutral; invite connection.
 *   'failed'         - the read did not complete. Say so; never render it as "none".
 *
 * `measured` means MEASURED, never "the call did not throw".
 *
 * Read-only by design. Nothing here writes.
 *
 * CORRECTED 2026-10-26. This paragraph used to say the write hooks "stay honest no-ops
 * because the backend routes and stores they would need do not exist - there is no
 * change-approval route". That was TRUE of runbook execution and FALSE of change
 * approval: PATCH /api/v1/govern/operations/changes/{change_id} exists and performs all
 * four transitions. The two no-op hooks it referred to (`useChangeMutations`,
 * `useRunbookMutations`) have been deleted - one because it was a dead duplicate of a
 * live hook, the other because its honest absence belongs on the rendered surface rather
 * than in an uncalled hook. See the notes at their former locations.
 *
 * Still genuinely absent: runbook EXECUTION (no SendCommand / StartAutomationExecution
 * route) and `useAuditPackages.generate` (no package store).
 * `useAuditPackages.exportPackage` is the one real write-ish capability, and it is an
 * explicit, caller-triggered export.
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useDataSources } from '../DataSourceContext';
import {
  governOperationsApi,
  governComplianceEvidenceApi,
  type SsmManagedInstance,
  type SsmRunbookDoc,
  type SsmCommandRecord,
  type OnCallResponse as OnCallCurrentWire,
  type OnCallScheduleResponse as OnCallScheduleWire,
  type OnCallPerson as OnCallPersonWire,
  type OnCallShift as OnCallShiftWire,
  type EscalationPolicy as EscalationPolicyWire,
  type OpsChangeRecord,
  type OperationsMetricsSummary,
  type MetricsTrend,
  type ComplianceFramework,
  type ComplianceFrameworkInfo,
  type FrameworkCoverageResponse,
  type ControlMapping,
  type ComplianceEvidenceItem,
  type EvidenceExport,
  type BulkCollectResponse,
} from '../../../api/client';

// Re-export the read-only SSM shapes so operations components can consume
// them without reaching into the API client directly.
export type { SsmManagedInstance, SsmRunbookDoc, SsmCommandRecord };

// Re-export the wire shapes the additive fields below expose, so a component can type its
// props against them without a second import path.
export type {
  OnCallCurrentWire,
  OnCallScheduleWire,
  OnCallPersonWire,
  OnCallShiftWire,
  EscalationPolicyWire,
  OpsChangeRecord,
  OperationsMetricsSummary,
  MetricsTrend,
  ComplianceFramework,
  ComplianceFrameworkInfo,
  FrameworkCoverageResponse,
  ControlMapping,
  ComplianceEvidenceItem,
  EvidenceExport,
  BulkCollectResponse,
};

// ============================================================================
// Store provenance - the four outcomes of one read
// ============================================================================

/**
 * What a completed read actually established.
 *
 * Mirrors `_store_provenance` (`govern_operations_service.py:510-610`) rather than inventing
 * a second convention. The backend comment explains why `live = len(items) > 0` was wrong:
 * it folded four states into two and named the wrong one for two of them, and the states it
 * misreported were the HEALTHY ones - zero SLA breaches and zero pending changes are the
 * desirable outcomes.
 */
export type OpsReadState = 'rows' | 'measured-empty' | 'not-configured' | 'failed';

export interface OpsReadProvenance {
  /** Which of the four outcomes this read reached. Only meaningful once `loading === false`. */
  state: OpsReadState;
  /** The store's own word for itself: 'dynamodb' | 'memory' | 'not-configured' | 'computed' | ... */
  source: string;
  /** The store's own words about the outcome. Render it verbatim; do not paraphrase. */
  note: string | null;
  /** `state === 'measured-empty'`. A reachable, genuinely empty store. */
  measuredEmpty: boolean;
  /**
   * The read WAS a measurement (`rows` or `measured-empty`). This is the flag a badge should
   * key off, and it is NOT "the request resolved" - a response whose envelope says
   * `live: false` did not measure anything.
   */
  measured: boolean;
}

/**
 * Provenance before the first read completes.
 *
 * `state` is 'failed' with `source: 'pending'` deliberately: every other value would assert
 * something about a read that has not happened, and 'failed' is the direction it is safe to
 * be wrong in. GATE EVERY EMPTY AND ERROR STATE ON `!loading` - do not render this.
 */
const PENDING_READ: OpsReadProvenance = {
  state: 'failed',
  source: 'pending',
  note: null,
  measuredEmpty: false,
  measured: false,
};

/**
 * Turn a response's live/source/note triple plus a row count into the four outcomes.
 *
 * The triple is validated at runtime rather than trusted from the type, following
 * `classifyWrite` in useAlerts.ts: a route whose `response_model` is a parent class
 * serializes the triple away, so `live` can genuinely arrive undefined, and a missing `live`
 * must never be read as live.
 */
function classifyRead(resp: unknown, rowCount: number, subject: string): OpsReadProvenance {
  const bag = resp && typeof resp === 'object' ? (resp as Record<string, unknown>) : {};
  const live = 'live' in bag ? Boolean(bag.live) : false;
  const source = typeof bag.source === 'string' && bag.source ? bag.source : 'unknown';
  const note = typeof bag.note === 'string' && bag.note ? bag.note : null;

  if (live && rowCount > 0) {
    return { state: 'rows', source, note, measuredEmpty: false, measured: true };
  }
  if (live) {
    return {
      state: 'measured-empty',
      source,
      note:
        note ??
        `No ${subject} recorded - a measured zero from a store that answered, not a failed lookup.`,
      measuredEmpty: true,
      measured: true,
    };
  }
  if (source === 'not-configured') {
    return {
      state: 'not-configured',
      source,
      note: note ?? `No store is configured for ${subject}, so nothing was read.`,
      measuredEmpty: false,
      measured: false,
    };
  }
  return {
    state: 'failed',
    source,
    note:
      note ??
      `The read for ${subject} returned no measured data and did not say why. Treat it as ` +
        'unknown, not as zero.',
    measuredEmpty: false,
    measured: false,
  };
}

/** Provenance for a read that threw. Never 'measured-empty': nothing was measured. */
function failedRead(subject: string, err: unknown): OpsReadProvenance {
  const detail = err instanceof Error ? err.message : String(err);
  return {
    state: 'failed',
    source: 'request-failed',
    note:
      `Could not read ${subject}: ${detail}. This is a failed read, not a measured zero - ` +
      'do not render it as "none".',
    measuredEmpty: false,
    measured: false,
  };
}

/**
 * Parse a backend timestamp as UTC.
 *
 * The operations models serialise `datetime.utcnow()` with no offset, and `Date.parse` reads
 * an offset-less timestamp as LOCAL time, so every shift boundary was shifted by the
 * viewer's UTC offset. client.ts carries an identical private helper (`opsUtcIso`); it is
 * module-private there, so this is a deliberate local copy rather than a second convention.
 */
function opsUtcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const hasZone = /(?:Z|z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** Display-only initials for an avatar placeholder. Derived from the name, claims nothing. */
function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0]?.toUpperCase() ?? '')
    .join('');
}

// ============================================================================
// Types
// ============================================================================

// On-Call types
export interface OnCallPerson {
  id: string;
  name: string;
  role: string;
  email: string;
  phone: string;
  slack: string;
  photoPlaceholder: string;
  team: string;
}

export interface OnCallShift {
  id: string;
  personId: string;
  type: 'primary' | 'secondary';
  startTime: Date;
  endTime: Date;
}

export interface EscalationPolicy {
  id: string;
  name: string;
  description: string;
  triggerConditions: string[];
  tiers: { tier: number; name: string; contactMethod: string; delayMinutes: number }[];
  notificationChannels: string[];
  enabled: boolean;
}

export interface OnCallData {
  team: OnCallPerson[];
  currentShift: OnCallShift[];
  weeklySchedule: OnCallShift[];
  escalationPolicies: EscalationPolicy[];
  notificationChannels: NotificationChannel[];
  history: OnCallHistoryEntry[];
}

export interface NotificationChannel {
  id: string;
  type: 'pagerduty' | 'opsgenie' | 'slack' | 'sms' | 'email';
  name: string;
  status: 'connected' | 'disconnected' | 'error';
  config: string;
  lastTest?: Date;
}

export interface OnCallHistoryEntry {
  id: string;
  personId: string;
  shiftStart: Date;
  shiftEnd: Date;
  pagesReceived: number;
  avgResponseTime: number;
  escalations: number;
  incidents: number;
}

// Change Management types
export type ChangeType = 'deployment' | 'config-change' | 'policy-update' | 'model-update' | 'rollback' | 'scale-event';
export type ChangeStatus = 'pending-approval' | 'approved' | 'in-progress' | 'completed' | 'failed' | 'rolled-back';
export type RiskLevel = 'critical' | 'high' | 'medium' | 'low';
export type Outcome = 'success' | 'partial' | 'failed' | 'pending';

/**
 * The rich change record the Change Management tab renders.
 *
 * READ THIS BEFORE TRYING TO POPULATE IT FROM THE BACKEND. This shape is not the wire shape
 * and cannot be built from it honestly - see `useChanges`. The store sends `OpsChangeRecord`
 * (snake_case, `change_type`, `rollback_at`, `notes`), which has no `outcome`,
 * `complianceImpact`, `approvalChain`, `executionLog`, `relatedIncidents`,
 * `rollbackAvailable`, `testingRequired` or `testingCompleted`, and whose enums include
 * values this union has no member for (`infrastructure`, `rejected`). Live rows are exposed
 * as `OpsChangeRecord` on the additive `records` field instead.
 */
export interface Change {
  id: string;
  type: 'deployment' | 'config-change' | 'policy-update' | 'model-update' | 'rollback' | 'scale-event';
  title: string;
  description: string;
  agentOrResource: string;
  requester: string;
  approver: string | null;
  status: 'pending-approval' | 'approved' | 'in-progress' | 'completed' | 'failed' | 'rolled-back';
  scheduledTime: string;
  completedTime: string | null;
  outcome: 'success' | 'partial' | 'failed' | 'pending';
  riskLevel: 'critical' | 'high' | 'medium' | 'low';
  complianceImpact: string;
  approvalChain: { role: string; approver: string; status: string; timestamp: string | null; comment?: string }[];
  executionLog: { timestamp: string; action: string; status: string; detail?: string }[];
  relatedIncidents: { id: string; title: string; severity: string }[];
  rollbackAvailable: boolean;
  testingRequired: boolean;
  testingCompleted: boolean;
}

export interface ChangeFilters {
  type?: string;
  status?: string;
  requester?: string;
  dateRange?: string;
}

// Capacity types
//
// The two capacity HOOKS that used to live in this file are gone - they were stubs with zero
// `.tsx` consumers, because CapacityPlanning.tsx imports only the two types below and calls
// `governCapacityApi` directly. That tab is already live. These types stay because
// CapacityPlanning still imports them.
export interface QuotaMetric {
  id: string;
  service: string;
  name: string;
  /**
   * Current usage, or `null` when AWS published no usage measurement for this quota.
   *
   * Nullable because the backend stopped sending 0 as a stand-in for "unknown": in
   * us-east-1, 88 of 92 monitored quotas have no usage figure that can be compared to
   * their limit, and a 0 there rendered as a quota with full headroom. Every arithmetic
   * path must null-check — `Math.round(null / limit * 100)` is 0, not NaN, so the
   * coercion is silent and lands on the reassuring side.
   */
  current: number | null;
  limit: number;
  /**
   * The SERVER's usage percentage, when the row came from one.
   *
   * Three states, and they are three different facts:
   *   - a number — assessed, use it;
   *   - `null`   — the server established the usage cannot be compared to the limit
   *                (wrong statistic/period for a rate quota, no measurement, or a limit
   *                of 0). Honour it; do NOT recompute from `current / limit`.
   *   - `undefined` — the row carries no server verdict (the seeded demo rows), so
   *                deriving from `current / limit` is correct.
   *
   * It exists because `current / limit` is not always a utilisation and the component
   * cannot tell: comparability depends on the metric statistic and the quota's period,
   * neither of which reaches the client. Read `effectiveUsagePercent` in
   * `capacityUsageDerive.ts` for the measurement that proved this necessary.
   */
  usagePct?: number | null;
  unit: string;
  /**
   * Why `current` is null / why no percentage is shown, straight from the backend's
   * `not_assessed_reason`. Present only on quotas mapped from a live Service Quotas read.
   */
  notAssessedReason?: string | null;
  /** The CloudWatch window `current` covers, in seconds. See ServiceQuota.usage. */
  usageWindowSeconds?: number | null;
  trend: number[];
  /**
   * Percent growth per week. `null` when no growth history is available, which is the case
   * for every quota mapped from live AWS Service Quotas - that API returns a current value
   * and a limit, not a usage series. It used to be hardcoded to 0, which rendered as a
   * measured "+0%/wk" and, worse, made every runway calculation unbounded (see
   * daysUntilHit in CapacityPlanning.tsx) so the "Projected Runway" KPI fell through to a
   * literal 90 days for every live account.
   */
  growthRate: number | null;
  adjustable: boolean;
  /**
   * The AWS Service Quotas identifiers, present only on quotas mapped from a live
   * Service Quotas response.
   *
   * `id` is a display key built as `${service_code}-${quota_code}` and must NOT be split
   * back apart to recover these - quota codes themselves contain hyphens (`L-1234ABCD`), so
   * there is no safe split point. A quota-increase request needs both codes exactly as AWS
   * gave them, so they are carried explicitly. Seeded quotas have neither, which is what
   * makes them non-submittable.
   */
  serviceCode?: string;
  quotaCode?: string;
}

export interface CapacityAlert {
  id: string;
  type: 'threshold' | 'projected' | 'anomaly';
  service: string;
  quota: string;
  message: string;
  severity: 'info' | 'warning' | 'critical';
  triggeredAt: string;
  acknowledged: boolean;
}

// Runbook types
export interface RunbookStep {
  id: string;
  name: string;
  type: 'check' | 'action' | 'decision' | 'notify' | 'wait' | 'escalate';
  description: string;
  command?: string;
  expectedOutcome: string;
  rollback?: string;
  timeout?: number;
  retries?: number;
  approvalRequired?: boolean;
  nextOnSuccess?: string;
  nextOnFailure?: string;
}

export interface Runbook {
  id: string;
  name: string;
  description: string;
  category: 'incident-response' | 'scaling' | 'recovery' | 'maintenance' | 'diagnostics' | 'security';
  steps: RunbookStep[];
  lastRun?: string;
  successRate: number;
  totalRuns: number;
  avgDuration: number;
  autoTriggerRules?: string[];
  variables?: { name: string; description: string; default?: string }[];
  createdBy: string;
  createdDate: string;
  updatedDate: string;
}

export interface RunbookExecution {
  id: string;
  runbookId: string;
  runbookName: string;
  trigger: 'manual' | 'auto' | 'incident';
  status: 'pending' | 'running' | 'completed' | 'failed' | 'aborted' | 'waiting-approval';
  duration: number;
  executor: string;
  startTime: string;
  endTime?: string;
  currentStep?: number;
  totalSteps: number;
  logs: { timestamp: string; step: string; message: string; level: 'info' | 'warn' | 'error' | 'success' }[];
  linkedIncident?: string;
}

// Compliance Mapping types
export type ViolationType = 'change-no-approval' | 'sla-breach' | 'runbook-skip' | 'escalation-bypass' | 'evidence-gap';
export type RemediationStatus = 'open' | 'in-progress' | 'resolved' | 'accepted-risk';
export type AuditPrepStatus = 'not-started' | 'in-progress' | 'ready' | 'overdue';

export interface FrameworkOpsImpact {
  id: string;
  name: string;
  shortName: string;
  opsRelatedControls: number;
  compliant: number;
  atRisk: number;
  nonCompliant: number;
  lastAssessed: string;
  criticalControls: string[];
}

export interface IncidentComplianceImpact {
  id: string;
  incidentId: string;
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  occurredAt: string;
  frameworksAffected: { framework: string; controls: string[] }[];
  complianceImpactSeverity: 'critical' | 'high' | 'medium' | 'low';
  remediationStatus: RemediationStatus;
  evidenceGenerated: string[];
  rootCauseDocumented: boolean;
}

export interface PolicyViolation {
  id: string;
  type: ViolationType;
  description: string;
  timestamp: string;
  owner: string;
  agentOrSystem: string;
  remediationStatus: RemediationStatus;
  frameworksImpacted: string[];
  daysOpen: number;
}

export interface ChangeComplianceRecord {
  id: string;
  changeId: string;
  title: string;
  requestedBy: string;
  reviewRequired: boolean;
  preDeploymentCheck: 'pass' | 'fail' | 'waived' | 'pending';
  postDeploymentVerification: 'pass' | 'fail' | 'pending' | 'not-required';
  exceptionGranted: boolean;
  exceptionReason?: string;
  approvedBy?: string;
  timestamp: string;
  frameworksRelevant: string[];
}

export interface UpcomingAudit {
  id: string;
  name: string;
  framework: string;
  scheduledDate: string;
  daysUntil: number;
  prepStatus: AuditPrepStatus;
  requiredEvidence: { item: string; status: 'ready' | 'in-progress' | 'missing' }[];
  owner: string;
  scope: string[];
}

// Audit Evidence types
export interface EvidenceItem {
  id: string;
  type: string;
  category: 'incident' | 'change' | 'access' | 'availability' | 'capacity' | 'oncall';
  description: string;
  source: string;
  sourceSystem: string;
  timestamp: string;
  framework: string[];
  controlId: string;
  status: 'collected' | 'pending' | 'missing' | 'expired' | 'attested';
  autoCollected: boolean;
  attachments: string[];
  relatedItems: string[];
  attestation?: {
    status: 'pending' | 'approved' | 'rejected' | 'delegated';
    attestedBy?: string;
    attestedAt?: string;
    delegatedTo?: string;
    comments?: string;
  };
}

export interface EvidenceGap {
  framework: string;
  controlId: string;
  controlName: string;
  requiredEvidence: string;
  status: 'collected' | 'partial' | 'missing';
  priority: 'critical' | 'high' | 'medium' | 'low';
  remediation: string;
}

export interface AuditPackage {
  id: string;
  name: string;
  framework: string;
  description: string;
  itemCount: number;
  lastGenerated: string;
  generatedBy: string;
  exportFormats: string[];
  status: 'ready' | 'generating' | 'incomplete';
}

// DORA Metrics types
export interface DORAMetric {
  name: string;
  shortName: string;
  current: number;
  target: number;
  unit: string;
  trend: number;
  status: 'excellent' | 'good' | 'warning' | 'critical';
  sparkline: number[];
}

export interface OpsMetricsTrend {
  week: string;
  incidents: number;
  mttr: number;
  repeatRate: number;
  availability?: number;
  changes?: number;
  alertNoise?: number;
}

// ============================================================================
// On-Call Hooks
// ============================================================================

export interface UseOnCallResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /**
   * Built from the live shift store, and `null` while that store holds no shift.
   *
   * It stays null on a measured zero on purpose: OnCallCenter reads
   * `liveOnCallData?.team ?? MOCK_TEAM`, so an object full of empty arrays would render an
   * empty roster while the page still showed a Mock badge. Null keeps the existing fallback
   * correct until the component renders `state`/`shiftsDefined` instead.
   *
   * `notificationChannels` and `history` are always `[]` even when shifts exist: nothing in
   * the platform measures channel connectivity or past shift load, and a fabricated
   * "connected" channel is a claim about paging that nobody verified.
   */
  data: OnCallData | null;
  /** "There are live shifts to render", not "the store answered". Use `measured` for badges. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  /** `/operations/oncall/current` verbatim. */
  current: OnCallCurrentWire | null;
  /** `/operations/oncall/schedule?weeks=1` verbatim. */
  schedule: OnCallScheduleWire | null;
  /**
   * Shifts in the store at all, regardless of whether one covers now. THE field that gets
   * the empty state right, because `primary == null` covers two opposite situations:
   *
   *   0     -> no rotation was ever configured. Neutral "connect a rotation" copy. NOT an
   *            incident, NOT an alarm colour.
   *   > 0   -> rotations exist and none covers this hour. A REAL coverage gap; alarm is right.
   *   null  -> the source cannot report a count. Unknown, so neutral. Never 0.
   */
  shiftsDefined: number | null;
}

export function useOnCall(): UseOnCallResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState<OnCallCurrentWire | null>(null);
  const [schedule, setSchedule] = useState<OnCallScheduleWire | null>(null);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);
  const { updateSource } = useDataSources();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchOnCall = async () => {
      // allSettled, not all: a failed current-shift read must not discard a schedule that
      // did answer, and vice versa. Each half reports its own outcome.
      const [currentRes, scheduleRes] = await Promise.allSettled([
        governOperationsApi.onCall(),
        governOperationsApi.onCallSchedule(1),
      ]);
      if (cancelled) return;

      const currentValue = currentRes.status === 'fulfilled' ? currentRes.value : null;
      const scheduleValue = scheduleRes.status === 'fulfilled' ? scheduleRes.value : null;
      setCurrent(currentValue);
      setSchedule(scheduleValue);

      let provenance: OpsReadProvenance;
      if (!scheduleValue) {
        provenance = failedRead(
          'the on-call schedule',
          scheduleRes.status === 'rejected' ? scheduleRes.reason : 'unknown',
        );
      } else {
        provenance = classifyRead(
          scheduleValue,
          (scheduleValue.shifts ?? []).length,
          'on-call shifts',
        );
        if (!currentValue) {
          const detail =
            currentRes.status === 'rejected'
              ? currentRes.reason instanceof Error
                ? currentRes.reason.message
                : String(currentRes.reason)
              : 'unknown';
          provenance = {
            ...provenance,
            note: [
              provenance.note,
              `The current-shift read failed (${detail}), so who is on call RIGHT NOW is ` +
                'unknown - the schedule below is still measured.',
            ]
              .filter(Boolean)
              .join(' '),
          };
        }
      }
      setProv(provenance);
      setError(provenance.state === 'failed' ? provenance.note : null);

      updateSource('ops-oncall', {
        name: 'On-Call Rotation',
        provider: 'internal',
        status: provenance.measured ? 'live' : provenance.state === 'not-configured' ? 'demo' : 'error',
        error: provenance.measured ? undefined : provenance.note ?? undefined,
        lastFetch: Date.now(),
      });
      setLoading(false);
    };

    void fetchOnCall();
    return () => {
      cancelled = true;
    };
  }, [refreshKey, updateSource]);

  const data = useMemo<OnCallData | null>(() => {
    const shifts = (schedule?.shifts ?? [])
      .map(toLocalShift)
      .filter((s): s is OnCallShift => s !== null);

    const people = new Map<string, OnCallPerson>();
    for (const wire of schedule?.shifts ?? []) people.set(wire.person.id, toLocalPerson(wire.person));
    if (current?.primary) people.set(current.primary.id, toLocalPerson(current.primary));
    if (current?.secondary) people.set(current.secondary.id, toLocalPerson(current.secondary));

    if (people.size === 0 && shifts.length === 0) return null;

    const now = Date.now();
    return {
      team: [...people.values()],
      currentShift: shifts.filter(s => s.startTime.getTime() <= now && s.endTime.getTime() >= now),
      weeklySchedule: shifts,
      // Escalation policies come from their own endpoint via useEscalationPolicies; this
      // field is not a second, quieter copy of them.
      escalationPolicies: [],
      // Measured zeros, permanently: nothing reads channel state or shift history.
      notificationChannels: [],
      history: [],
    };
  }, [current, schedule]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    data,
    // `data` is non-null only when the store returned a person or a shift, so this is
    // exactly "there are live rows to render" - never "the store answered".
    live: data !== null,
    refresh,
    current,
    schedule,
    shiftsDefined: current?.shifts_defined ?? null,
    ...prov,
  };
}

/** Map a wire person onto the roster shape the tab renders. */
function toLocalPerson(p: OnCallPersonWire): OnCallPerson {
  return {
    id: p.id,
    name: p.name,
    role: p.role,
    email: p.email,
    phone: p.phone ?? '',
    // Empty, not invented: the rotation store carries no Slack handle and no team
    // attribute. A placeholder here would read as a contact route that works.
    slack: '',
    team: '',
    photoPlaceholder: initialsOf(p.name),
  };
}

/**
 * Map a wire shift onto the local shift shape, or null when its boundaries cannot be parsed.
 *
 * `type` comes from `person.escalation_level` (1 = primary), which is the only thing on the
 * wire that distinguishes the two - shifts themselves are not labelled.
 */
function toLocalShift(s: OnCallShiftWire): OnCallShift | null {
  const start = opsUtcMs(s.start_time);
  const end = opsUtcMs(s.end_time);
  if (start === null || end === null) return null;
  return {
    id: s.id,
    personId: s.person.id,
    type: s.person.escalation_level <= 1 ? 'primary' : 'secondary',
    startTime: new Date(start),
    endTime: new Date(end),
  };
}

export interface UseEscalationPoliciesResult extends OpsReadProvenance {
  loading: boolean;
  /**
   * Always `[]`. The wire policy carries `levels: Record<string, unknown>[]` - a free-form
   * dict list with no declared schema (`models/govern_operations.py:593`), so the `tiers`
   * this display type requires (tier / name / contactMethod / delayMinutes) cannot be read
   * from it without guessing key names, and `triggerConditions` has no wire counterpart at
   * all. Render `records` and read the levels explicitly.
   */
  policies: EscalationPolicy[];
  /** Always false while `policies` is empty - see the note on `policies`. */
  live: boolean;
  createPolicy: (policy: Partial<EscalationPolicy>) => Promise<void>;
  updatePolicy: (id: string, updates: Partial<EscalationPolicy>) => Promise<void>;
  testPolicy: (id: string) => Promise<void>;

  // ── additive ──
  /** `/operations/oncall/policies` rows, verbatim. */
  records: EscalationPolicyWire[];
  /** The server's count. Do not recompute it from a filtered list. */
  total: number;
  refresh: () => void;
}

export function useEscalationPolicies(): UseEscalationPoliciesResult {
  const [loading, setLoading] = useState(true);
  const [records, setRecords] = useState<EscalationPolicyWire[]>([]);
  const [total, setTotal] = useState(0);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchPolicies = async () => {
      try {
        const resp = await governOperationsApi.escalationPolicies();
        if (cancelled) return;
        const rows = resp.policies ?? [];
        setRecords(rows);
        setTotal(resp.total ?? rows.length);
        setProv(classifyRead(resp, rows.length, 'escalation policies'));
      } catch (err) {
        if (cancelled) return;
        setRecords([]);
        setTotal(0);
        setProv(failedRead('escalation policies', err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchPolicies();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  // No backend route creates, updates or tests an escalation policy - `/oncall/policies` is
  // read-only. These stay no-ops rather than resolving as if something happened; a caller
  // must not render a policy as saved or a test page as sent.
  const createPolicy = useCallback(async (_policy: Partial<EscalationPolicy>) => {
    /* not implemented - no POST /operations/oncall/policies route exists */
  }, []);
  const updatePolicy = useCallback(async (_id: string, _updates: Partial<EscalationPolicy>) => {
    /* not implemented - no PATCH /operations/oncall/policies/{id} route exists */
  }, []);
  const testPolicy = useCallback(async (_id: string) => {
    /* not implemented - nothing in the platform can send a test page */
  }, []);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    policies: [],
    live: false,
    createPolicy,
    updatePolicy,
    testPolicy,
    records,
    total,
    refresh,
    ...prov,
  };
}

// ============================================================================
// Change Management Hooks
// ============================================================================

export interface UseChangesResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /**
   * Always `[]`. The `Change` display type cannot be built from `OpsChangeRecord` without
   * fabricating: the wire has no `outcome`, `complianceImpact`, `approvalChain`,
   * `executionLog`, `relatedIncidents`, `rollbackAvailable`, `testingRequired` or
   * `testingCompleted`, and two of its enum values (`change_type: 'infrastructure'`,
   * `status: 'rejected'`) have no member in the display unions. Render `records`.
   */
  changes: Change[];
  /** Always false while `changes` is empty - see the note on `changes`. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  /** `/operations/changes` rows exactly as the store sends them. Empty today: 0 rows. */
  records: OpsChangeRecord[];
  /** Server-side total for the WHOLE window, which a client-side filter does not shrink. */
  total: number;
  page: number;
  pageSize: number;
}

/**
 * Live change log.
 *
 * `filters.type`, `filters.status` and `filters.requester` are NOT sent: the endpoint has no
 * such parameters (they were silently discarded by FastAPI before), and applying them here
 * would leave `total` describing a different set than `records`. Filter in the component and
 * label the count accordingly. `filters.dateRange` ('today' | 'week' | 'month') is the one
 * filter the backend honours, as a trailing window.
 *
 * The changes table is a MEASURED ZERO - 0 rows, live:true - and there is no substitute feed:
 * deployments is empty too and the approval-requests table is unconfigured. So an empty
 * result here is the truth about this account, and the tab needs empty-state copy, not a
 * fallback.
 */
export function useChanges(filters?: ChangeFilters): UseChangesResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [records, setRecords] = useState<OpsChangeRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(0);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);
  const { updateSource } = useDataSources();

  const dateRange = filters?.dateRange;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchChanges = async () => {
      try {
        const days = dateRange === 'today' ? 1 : dateRange === 'week' ? 7 : dateRange === 'month' ? 30 : null;
        const resp = await governOperationsApi.changes(
          days === null
            ? undefined
            : { dateFrom: new Date(Date.now() - days * 86_400_000).toISOString() },
        );
        if (cancelled) return;
        const rows = resp.changes ?? [];
        setRecords(rows);
        setTotal(resp.total ?? rows.length);
        setPage(resp.page ?? 1);
        setPageSize(resp.page_size ?? rows.length);
        const provenance = classifyRead(resp, rows.length, 'changes');
        setProv(provenance);
        updateSource('ops-changes', {
          name: 'Change Log',
          provider: 'internal',
          status: provenance.measured ? 'live' : provenance.state === 'not-configured' ? 'demo' : 'error',
          error: provenance.measured ? undefined : provenance.note ?? undefined,
          lastFetch: Date.now(),
        });
      } catch (err) {
        if (cancelled) return;
        const provenance = failedRead('the change log', err);
        setRecords([]);
        setTotal(0);
        setProv(provenance);
        setError(provenance.note);
        updateSource('ops-changes', {
          name: 'Change Log',
          provider: 'internal',
          status: 'error',
          error: provenance.note ?? undefined,
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchChanges();
    return () => {
      cancelled = true;
    };
    // Depend on the filter PRIMITIVE, not the `filters` object.
    //
    // ChangeManagement builds a fresh object literal for this argument on every render, so
    // `filters` had a new identity every time. With the object in this array the effect
    // re-ran on every render, each pass called setLoading(true), that re-rendered, and the
    // cycle never terminated - an infinite effect loop that made the tab strobe between
    // skeleton and content. It produced ZERO network requests, which is why it looked like a
    // data problem and was not one. It would now produce one request per render instead, so
    // keeping this list primitive matters more than it did, not less.
    //
    // `updateSource` is safe to depend on: DataSourceContext wraps it in useCallback with an
    // empty dep array, so its identity is stable for the app's lifetime.
  }, [refreshKey, dateRange, updateSource]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    changes: [],
    live: false,
    refresh,
    records,
    total,
    page,
    pageSize,
    ...prov,
  };
}

export interface UsePendingApprovalsResult extends OpsReadProvenance {
  loading: boolean;
  /** Always `[]` - see the note on `UseChangesResult.changes`. Render `records`. */
  pendingApprovals: Change[];
  /** Always false while `pendingApprovals` is empty. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  /**
   * `/operations/changes/pending` rows (body key `changes`, not `approvals`).
   *
   * A pending change here is NOT an actionable approval: there is no approve/reject route
   * and no approval store (`APPROVAL_REQUESTS_TABLE_NAME` is empty), so the change log is
   * append-only today. Do not build an Approve button on this list.
   */
  records: OpsChangeRecord[];
  total: number;
}

export function usePendingApprovals(): UsePendingApprovalsResult {
  const [loading, setLoading] = useState(true);
  const [records, setRecords] = useState<OpsChangeRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchPending = async () => {
      try {
        const resp = await governOperationsApi.pendingApprovals();
        if (cancelled) return;
        const rows = resp.changes ?? [];
        setRecords(rows);
        setTotal(resp.total ?? rows.length);
        setProv(classifyRead(resp, rows.length, 'changes awaiting approval'));
      } catch (err) {
        if (cancelled) return;
        setRecords([]);
        setTotal(0);
        setProv(failedRead('changes awaiting approval', err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchPending();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return { loading, pendingApprovals: [], live: false, refresh, records, total, ...prov };
}

// ─── useChangeMutations was DELETED here (2026-10-26) ────────────────────────
//
// It was a dead duplicate whose comment asserted a falsehood, which is the worse half.
// The comment said: "now confirmed unimplementable from the frontend: there is no
// POST /operations/changes/{id}/approve or /reject route, no rollback route ...
// governOperationsApi's approveChange/rejectChange reject locally saying exactly that."
//
// Every clause of that was false by 2026-10-26:
//   * PATCH /api/v1/govern/operations/changes/{change_id} exists
//     (backend/src/api/routes/govern_operations.py:713) and implements exactly these
//     transitions: pending -> approved|rejected, approved -> deployed|rejected,
//     deployed -> rolled_back.
//   * api/client.ts no longer rejects locally; approveChange/rejectChange are live shims
//     over patchChangeStatus, and the client comment there says so explicitly.
//
// It also had ZERO importers: the barrel (./index.ts) exports `useChangeMutations` from
// ./useOperationsApi - the LIVE one - and ChangeManagement.tsx bypasses both hooks and
// calls governOperationsApi.updateChangeStatus directly, because it needs all four
// transitions plus create. So nothing regressed by removing this, and leaving it would
// have kept a hook that hardcoded `false` for an operation the backend performs, next to
// a comment telling the next author not to bother trying.
//
// If a hook is wanted here again, wire it to patchChangeStatus - do not reinstate a stub.

// ============================================================================
// Runbook Hooks
// ============================================================================

/**
 * SSM Fleet Manager (read-only) hooks.
 *
 * `useRunbooks`, `useManagedInstances`, and `useCommandHistory` surface the
 * real Systems Manager document catalog, managed-instance fleet, and Run
 * Command history from the backend. They are read-only: no hook here issues
 * SendCommand / StartAutomationExecution or any other mutation, because no such backend
 * route exists. Execution is stated as unavailable on the RunbookCenter surface itself;
 * the no-op `useRunbookMutations` that used to carry that claim here was deleted on
 * 2026-10-26 (an uncalled hook cannot inform a user).
 */

/**
 * The two truncation fields `SsmRunbooksResponse` now publishes, read through a local
 * widening instead of from the `api/client.ts` response type.
 *
 * The canonical declaration belongs on `SsmRunbooksResponse` in `api/client.ts`; that file
 * is edited by several surfaces at once, so it is handed over separately. Until it lands,
 * this shape makes the fields READABLE without asserting they exist. Both are optional on
 * purpose and must stay optional: this frontend ships independently of the backend
 * container and can be the newer of the two, so `undefined` means "that backend does not
 * report this" and has to degrade to the note-parsing fallback — never to an assumption
 * that the count is complete.
 */
type SsmRunbooksTruncationFields = { truncated?: boolean; scanned?: number };

export interface UseRunbooksResult {
  loading: boolean;
  /** SSM Command/Automation documents (read-only catalog). */
  runbooks: SsmRunbookDoc[];
  total: number;
  commandCount: number;
  automationCount: number;
  /**
   * The backend's OWN truncation flag, or `undefined` when it does not publish one.
   *
   * Three states, not two. `true` = every count here is a floor. `false` = the walk was
   * complete and the counts are exact. `undefined` = unknown, because this backend predates
   * the field — the consumer must fall back to parsing `note`, which is what
   * `catalogueTruncation` in RemediationPlaybooks.tsx is retained for.
   */
  truncated?: boolean;
  /** Documents the backend's walk actually read. `undefined` alongside `truncated`. */
  scanned?: number;
  live: boolean;
  source: string;
  note?: string | null;
  refresh: () => void;
}

export function useRunbooks(): UseRunbooksResult {
  const [loading, setLoading] = useState(true);
  const [runbooks, setRunbooks] = useState<SsmRunbookDoc[]>([]);
  const [total, setTotal] = useState(0);
  const [commandCount, setCommandCount] = useState(0);
  const [automationCount, setAutomationCount] = useState(0);
  const [truncated, setTruncated] = useState<boolean | undefined>(undefined);
  const [scanned, setScanned] = useState<number | undefined>(undefined);
  const [live, setLive] = useState(false);
  const [source, setSource] = useState('ssm');
  const [note, setNote] = useState<string | null | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);
  const { updateSource } = useDataSources();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchRunbooks = async () => {
      try {
        const resp = await governOperationsApi.ssmRunbooks();
        if (cancelled) return;
        setRunbooks(resp.runbooks || []);
        setTotal(resp.total || 0);
        setCommandCount(resp.command_count || 0);
        setAutomationCount(resp.automation_count || 0);
        // Type-tested, not coerced. `?? undefined` on an unknown field would turn a
        // backend that omits `truncated` into `undefined` correctly, but a backend that
        // sends a non-boolean into a truthy value — so the type is checked and anything
        // else becomes `undefined` (unknown), which is the honest degrade.
        const bounds = resp as typeof resp & SsmRunbooksTruncationFields;
        setTruncated(typeof bounds.truncated === 'boolean' ? bounds.truncated : undefined);
        setScanned(typeof bounds.scanned === 'number' ? bounds.scanned : undefined);
        setLive(!!resp.live);
        setSource(resp.source || 'ssm');
        setNote(resp.note ?? null);
        updateSource('aws-ssm', {
          name: 'Systems Manager',
          provider: 'aws',
          status: resp.live ? 'live' : 'error',
          error: resp.live ? undefined : (resp.note || 'SSM document catalog unavailable'),
        });
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setRunbooks([]);
          // Nothing was read, so nothing is known about bounds. NOT `false` — that would
          // claim a complete walk of a request that never completed.
          setTruncated(undefined);
          setScanned(undefined);
          setLive(false);
          setSource('ssm-unavailable');
          setNote('SSM document catalog unavailable');
          updateSource('aws-ssm', {
            name: 'Systems Manager',
            provider: 'aws',
            status: 'error',
            error: 'API unavailable',
          });
          setLoading(false);
        }
      }
    };

    fetchRunbooks();
    return () => { cancelled = true; };
  }, [refreshKey, updateSource]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return { loading, runbooks, total, commandCount, automationCount, truncated, scanned, live, source, note, refresh };
}

export interface UseManagedInstancesResult {
  loading: boolean;
  instances: SsmManagedInstance[];
  total: number;
  onlineCount: number;
  live: boolean;
  source: string;
  note?: string | null;
  refresh: () => void;
}

export function useManagedInstances(): UseManagedInstancesResult {
  const [loading, setLoading] = useState(true);
  const [instances, setInstances] = useState<SsmManagedInstance[]>([]);
  const [total, setTotal] = useState(0);
  const [onlineCount, setOnlineCount] = useState(0);
  const [live, setLive] = useState(false);
  const [source, setSource] = useState('ssm');
  const [note, setNote] = useState<string | null | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);
  const { updateSource } = useDataSources();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchInstances = async () => {
      try {
        const resp = await governOperationsApi.ssmManagedInstances();
        if (cancelled) return;
        setInstances(resp.instances || []);
        setTotal(resp.total || 0);
        setOnlineCount(resp.online_count || 0);
        setLive(!!resp.live);
        setSource(resp.source || 'ssm');
        setNote(resp.note ?? null);
        updateSource('aws-ssm', {
          name: 'Systems Manager',
          provider: 'aws',
          status: resp.live ? 'live' : 'error',
          error: resp.live ? undefined : (resp.note || 'SSM managed instances unavailable'),
        });
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setInstances([]);
          setLive(false);
          setSource('ssm-unavailable');
          setNote('SSM managed instances unavailable');
          updateSource('aws-ssm', {
            name: 'Systems Manager',
            provider: 'aws',
            status: 'error',
            error: 'API unavailable',
          });
          setLoading(false);
        }
      }
    };

    fetchInstances();
    return () => { cancelled = true; };
  }, [refreshKey, updateSource]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return { loading, instances, total, onlineCount, live, source, note, refresh };
}

export interface UseCommandHistoryResult {
  loading: boolean;
  commands: SsmCommandRecord[];
  total: number;
  live: boolean;
  source: string;
  note?: string | null;
  refresh: () => void;
}

export function useCommandHistory(days = 7): UseCommandHistoryResult {
  const [loading, setLoading] = useState(true);
  const [commands, setCommands] = useState<SsmCommandRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [live, setLive] = useState(false);
  const [source, setSource] = useState('ssm');
  const [note, setNote] = useState<string | null | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);
  const { updateSource } = useDataSources();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchCommands = async () => {
      try {
        const resp = await governOperationsApi.ssmCommandHistory(days);
        if (cancelled) return;
        setCommands(resp.commands || []);
        setTotal(resp.total || 0);
        setLive(!!resp.live);
        setSource(resp.source || 'ssm');
        setNote(resp.note ?? null);
        updateSource('aws-ssm', {
          name: 'Systems Manager',
          provider: 'aws',
          status: resp.live ? 'live' : 'error',
          error: resp.live ? undefined : (resp.note || 'SSM command history unavailable'),
        });
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setCommands([]);
          setLive(false);
          setSource('ssm-unavailable');
          setNote('SSM command history unavailable');
          updateSource('aws-ssm', {
            name: 'Systems Manager',
            provider: 'aws',
            status: 'error',
            error: 'API unavailable',
          });
          setLoading(false);
        }
      }
    };

    fetchCommands();
    return () => { cancelled = true; };
  }, [refreshKey, updateSource, days]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return { loading, commands, total, live, source, note, refresh };
}

export interface UseRunbookExecutionsResult extends OpsReadProvenance {
  loading: boolean;
  /**
   * Always `[]`. An SSM command is not a `RunbookExecution`: ListCommands carries no
   * `trigger`, no `executor`, no step count and no step logs, so four of this type's members
   * would have to be invented (and `trigger: 'manual'` would assert a human started a
   * command that may have been started by Maintenance Windows or EventBridge). Render
   * `commands`.
   */
  executions: RunbookExecution[];
  /** Always false while `executions` is empty. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  /** Run Command history, filtered to `runbookId` when one is given. */
  commands: SsmCommandRecord[];
  /** The server's total for the whole window, which the `runbookId` filter does not shrink. */
  totalUnfiltered: number;
}

/**
 * Run Command executions for the Runbooks tab, from `/operations/ssm/command-history`.
 *
 * Composed on top of `useCommandHistory` rather than repeating its fetch logic, so there is
 * one code path and one provenance reading for this endpoint. `runbookId` is matched against
 * `document_name` client-side - the endpoint has no document filter.
 *
 * An empty list is the normal, correct state for an account that has never run a Run Command
 * document. It is not a failure and not a reason to show example executions.
 */
export function useRunbookExecutions(runbookId?: string, days = 7): UseRunbookExecutionsResult {
  const history = useCommandHistory(days);

  const commands = useMemo(
    () => (runbookId ? history.commands.filter(c => c.document_name === runbookId) : history.commands),
    [history.commands, runbookId],
  );

  const prov = useMemo(
    () =>
      classifyRead(
        { live: history.live, source: history.source, note: history.note ?? null },
        commands.length,
        runbookId ? `Run Command executions of ${runbookId}` : 'Run Command executions',
      ),
    [history.live, history.source, history.note, commands.length, runbookId],
  );

  return {
    loading: history.loading,
    executions: [],
    live: false,
    refresh: history.refresh,
    commands,
    totalUnfiltered: history.total,
    ...prov,
  };
}

// ─── useRunbookMutations was DELETED here (2026-10-26) ───────────────────────
//
// Unlike useChangeMutations above, this stub's rationale was TRUE and is retained as the
// finding it is: runbook EXECUTION has no backend route. Verified 2026-10-26 - the only
// SSM routes are reads (`GET /ssm/managed-instances`, `/ssm/runbooks`,
// `/ssm/command-history`), and `send_command` / `start_automation_execution` appear
// nowhere in backend/src except a comment stating they are deliberately unused. AVA reads
// the runbook CATALOG; it does not run runbooks.
//
// Removed anyway because it had zero importers and a hook that always returns
// null/false is not a safeguard, it is unreachable code - the safeguard that matters is
// that RunbookCenter renders the absence to the USER, which is where this belongs and
// where it now lives. A stub in a hook file protects nobody who is not calling it.
//
// Do not re-add an executing stub to make a button render enabled.

// ============================================================================
// Compliance Mapping Hooks
// ============================================================================

/**
 * The compliance-evidence endpoints carry NO live/source/note envelope, so provenance for
 * them is assembled here from what they DO expose, and `source` names what actually backs
 * the number instead of a store:
 *
 *   'ava-control-state' - framework coverage, derived from real AVA control state.
 *   'compliance-evidence' - control mappings and collected evidence items.
 *
 * Honesty for evidence lives one level down, per item in `ComplianceEvidenceItem.provenance`
 * ('measured' vs 'illustrative') and per control in `evidence_status`. 11 of the 12 backend
 * collectors return hardcoded literals, so 'illustrative' is the common case and an
 * illustrative item is NOT evidence an auditor can rely on. That is why `measured` below
 * counts measured items rather than reporting that the request succeeded.
 */
const COVERAGE_SOURCE = 'ava-control-state';
const EVIDENCE_SOURCE = 'compliance-evidence';

/** Framework used when a caller does not name one. SOC 2 is the one with real AVA mappings. */
const DEFAULT_FRAMEWORK: ComplianceFramework = 'soc2';

export interface ComplianceMappingData {
  frameworkImpacts: FrameworkOpsImpact[];
  incidentImpacts: IncidentComplianceImpact[];
  policyViolations: PolicyViolation[];
  changeCompliance: ChangeComplianceRecord[];
  evidence: EvidenceItem[];
  kpis: {
    complianceScore: number;
    complianceScoreTrend: number;
    policyViolationsFromOps: number;
    incidentsWithComplianceImpact: number;
    auditFindingsOpen: number;
    changeCompliancePct: number;
    evidenceGaps: number;
  };
  audits: UpcomingAudit[];
}

export interface UseComplianceMappingResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /**
   * Always `null`. `ComplianceMappingData` is a dashboard shape, not a wire shape, and four
   * of its seven KPIs have no measurable source: `complianceScoreTrend` needs coverage
   * history nobody stores, `policyViolationsFromOps` and `auditFindingsOpen` have no store
   * at all, and `changeCompliancePct` has no denominator (0 changes). Its
   * `incidentImpacts` / `policyViolations` / `changeCompliance` / `audits` collections have
   * no backing store either. Render `coverage` (server-side percentages over real
   * denominators) and `frameworks` instead.
   */
  mapping: ComplianceMappingData | null;
  /** Always false while `mapping` is null. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  /** Supported frameworks with their control counts. */
  frameworks: ComplianceFrameworkInfo[];
  /**
   * Per-framework coverage, derived from ACTUAL AVA control state. `coverage_percentage` is
   * a server-side number over a real denominator (`total_controls`) - show it as sent, never
   * recompute it from a filtered list. `gap_controls` (no AVA control mapped at all) and
   * `pending_controls` (mapped but unevidenced) are different conversations with an auditor.
   */
  coverage: FrameworkCoverageResponse[];
  /**
   * Whether ANY measured evidence has been collected in this backend process.
   *
   * READ THIS BEFORE RENDERING `coverage_percentage`, because coverage is
   * COLLECTION-DEPENDENT and the evidence store is in-memory. Measured on this account:
   * SOC 2 reports `covered_controls: 0, coverage_percentage: 0.0` on a cold backend and
   * `1 / 7, 14.3%` once evidence has been collected for its controls - the same account, the
   * same controls, a different number, because a control counts as covered only when a
   * MEASURED evidence item exists for it and only one of the twelve collectors measures
   * anything (the kill-switch reader, `core/harness_killswitch.py`).
   *
   * So `false` means "0% is a cold-start floor, not a compliance posture". Say that, or offer
   * `collectEvidence`; do not paint 0% as a measured finding. `last_updated: null` on every
   * coverage row is the signal this flag reads.
   */
  evidenceCollected: boolean;
  /**
   * Collect evidence for every control in one framework, then re-read coverage.
   *
   * OPERATOR-only and slow by design. This is the honest way to turn a cold-start 0% into a
   * real number. `BulkCollectResponse.controls_processed` counts attempts that did not raise
   * - NOT controls now evidenced - so the coverage re-read this triggers, not that number, is
   * the answer. Never call it on mount; it is a user action.
   */
  collectEvidence: (framework: ComplianceFramework) => Promise<BulkCollectResponse>;
}

/**
 * Framework coverage for the Ops Compliance tab.
 *
 * One call to list frameworks, then one coverage call per framework in parallel. A framework
 * whose coverage call fails is omitted and named in `note` rather than counted as 0% - a
 * failed read is not a compliance finding.
 */
export function useComplianceMapping(): UseComplianceMappingResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [frameworks, setFrameworks] = useState<ComplianceFrameworkInfo[]>([]);
  const [coverage, setCoverage] = useState<FrameworkCoverageResponse[]>([]);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchMapping = async () => {
      try {
        const list = await governComplianceEvidenceApi.listFrameworks();
        if (cancelled) return;
        const infos = list.frameworks ?? [];
        setFrameworks(infos);

        if (infos.length === 0) {
          setCoverage([]);
          setProv({
            state: 'measured-empty',
            source: COVERAGE_SOURCE,
            note: 'The compliance-evidence service reports no frameworks, so there is nothing to cover.',
            measuredEmpty: true,
            measured: true,
          });
          return;
        }

        const results = await Promise.allSettled(
          infos.map(info => governComplianceEvidenceApi.getCoverage(info.id)),
        );
        if (cancelled) return;

        const rows: FrameworkCoverageResponse[] = [];
        const failures: string[] = [];
        results.forEach((res, i) => {
          if (res.status === 'fulfilled') rows.push(res.value);
          else failures.push(infos[i].id);
        });
        setCoverage(rows);

        const caveat =
          failures.length > 0
            ? `Coverage could not be read for ${failures.join(', ')}; those frameworks are ` +
              'omitted rather than reported as 0%.'
            : null;

        if (rows.length === 0) {
          const note = ['No framework coverage could be read.', caveat].filter(Boolean).join(' ');
          setProv({
            state: 'failed',
            source: COVERAGE_SOURCE,
            note,
            measuredEmpty: false,
            measured: false,
          });
          setError(note);
          return;
        }

        // No row carrying a `last_updated` means no measured evidence has been collected in
        // this backend process yet, so every percentage below is a cold-start floor rather
        // than a posture. Verified on this account: SOC 2 reads 0.0% cold and 14.3% after a
        // collection sweep.
        const collected = rows.some(r => !!r.last_updated);
        setProv({
          state: 'rows',
          source: COVERAGE_SOURCE,
          note: [
            'Coverage is derived from actual AVA control state, not from a compliance store. ' +
              'These endpoints carry no live/source/note envelope: per-item provenance is on ' +
              "each evidence item ('measured' vs 'illustrative').",
            collected
              ? null
              : 'No measured evidence has been collected in this backend process, so every ' +
                'coverage percentage here is a cold-start floor - a control counts as covered ' +
                'only once a MEASURED evidence item exists for it. Do not present these as a ' +
                'compliance posture; collect first.',
            caveat,
          ]
            .filter(Boolean)
            .join(' '),
          measuredEmpty: false,
          measured: true,
        });
      } catch (err) {
        if (cancelled) return;
        const provenance = failedRead('compliance framework coverage', err);
        setFrameworks([]);
        setCoverage([]);
        setProv(provenance);
        setError(provenance.note);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchMapping();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  const collectEvidence = useCallback(async (framework: ComplianceFramework) => {
    const result = await governComplianceEvidenceApi.collectAll(framework);
    // Re-read coverage: `controls_processed` counts attempts that did not raise, so it is not
    // a statement about what is now evidenced. The re-read is.
    setRefreshKey(k => k + 1);
    return result;
  }, []);

  return {
    loading,
    error,
    mapping: null,
    live: false,
    refresh,
    frameworks,
    coverage,
    evidenceCollected: coverage.some(r => !!r.last_updated),
    collectEvidence,
    ...prov,
  };
}

// ============================================================================
// Audit Evidence Hooks
// ============================================================================

export interface UseAuditEvidenceResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /**
   * Always `[]`. `EvidenceItem` demands a `category`
   * ('incident'|'change'|'access'|'availability'|'capacity'|'oncall'), an `autoCollected`
   * flag, `attachments` and `relatedItems` - none of which exist on
   * `ComplianceEvidenceItem`. Mapping into it would also flatten the
   * 'measured' vs 'illustrative' distinction into a single `status: 'collected'`, which is
   * exactly the claim an auditor relies on. Render `items` and read `provenance` per item.
   */
  evidence: EvidenceItem[];
  /** Always false while `evidence` is empty. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  framework: ComplianceFramework;
  /** Framework control -> AVA control mappings, and the evidence each control requires. */
  mappings: ControlMapping[];
  /** Every evidence item returned, illustrative ones included. Read `provenance` before use. */
  items: ComplianceEvidenceItem[];
  /** Items actually read from their named source. This is the only auditable count. */
  measuredItems: ComplianceEvidenceItem[];
  /** Items that are worked examples, not readings. Never present these as collected. */
  illustrativeCount: number;
  /** Controls whose evidence was read. A floor when `maxControls` capped the sweep. */
  controlsRead: number;
}

/**
 * Real compliance evidence for one framework.
 *
 * `category` is accepted for call-site compatibility and NOT sent: the endpoint has no such
 * parameter and the wire items carry no category to filter on either.
 *
 * Each control's evidence is a separate GET, and the backend COLLECTS on first read, so the
 * sweep is capped at `maxControls` controls to bound both the request burst and the collector
 * work. When the cap bites, `note` says the counts are a floor rather than a total.
 *
 * `state` here is about MEASURED evidence, not about the request:
 *   'rows'           - at least one item came back with provenance 'measured'.
 *   'measured-empty' - the endpoints answered and not one item was measured. Items may still
 *                      exist; they are illustrative, and `note` says how many.
 *   'failed'         - the mapping read did not complete.
 */
export function useAuditEvidence(
  _category?: string,
  framework: ComplianceFramework = DEFAULT_FRAMEWORK,
  maxControls = 10,
): UseAuditEvidenceResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mappings, setMappings] = useState<ControlMapping[]>([]);
  const [items, setItems] = useState<ComplianceEvidenceItem[]>([]);
  const [controlsRead, setControlsRead] = useState(0);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchEvidence = async () => {
      try {
        const mapped = await governComplianceEvidenceApi.getControlMappings(framework);
        if (cancelled) return;
        const rows = mapped.mappings ?? [];
        setMappings(rows);

        const swept = rows.slice(0, Math.max(0, maxControls));
        const capped = rows.length > swept.length;
        const results = await Promise.allSettled(
          swept.map(m => governComplianceEvidenceApi.getEvidence(framework, m.control_id)),
        );
        if (cancelled) return;

        const collected: ComplianceEvidenceItem[] = [];
        const failures: string[] = [];
        results.forEach((res, i) => {
          if (res.status === 'fulfilled') collected.push(...(res.value.evidence_items ?? []));
          else failures.push(swept[i].control_id);
        });
        setItems(collected);
        setControlsRead(swept.length - failures.length);

        const measuredCount = collected.filter(it => it.provenance === 'measured').length;
        const illustrative = collected.length - measuredCount;
        const caveats = [
          capped
            ? `Swept the first ${swept.length} of ${rows.length} controls, so these counts ` +
              'are a floor rather than a total.'
            : null,
          failures.length > 0
            ? `Evidence could not be read for ${failures.join(', ')}; those controls are ` +
              'unknown, not empty.'
            : null,
        ].filter(Boolean);

        if (measuredCount > 0) {
          setProv({
            state: 'rows',
            source: EVIDENCE_SOURCE,
            note: [
              `${measuredCount} measured evidence item(s); ${illustrative} illustrative ` +
                '(worked examples, not readings - do not present them as collected).',
              ...caveats,
            ].join(' '),
            measuredEmpty: false,
            measured: true,
          });
        } else {
          setProv({
            state: 'measured-empty',
            source: EVIDENCE_SOURCE,
            note: [
              collected.length === 0
                ? 'No evidence item was returned for this framework - a measured zero from ' +
                  'endpoints that answered.'
                : `${collected.length} evidence item(s) returned and NONE is measured - all ` +
                  'are illustrative worked examples, which is not evidence an auditor can rely on.',
              ...caveats,
            ].join(' '),
            measuredEmpty: true,
            measured: true,
          });
        }
      } catch (err) {
        if (cancelled) return;
        const provenance = failedRead(`compliance evidence for ${framework}`, err);
        setMappings([]);
        setItems([]);
        setControlsRead(0);
        setProv(provenance);
        setError(provenance.note);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchEvidence();
    return () => {
      cancelled = true;
    };
    // `category` is intentionally absent: it is not sent, so it cannot change the result.
  }, [refreshKey, framework, maxControls]);

  // Tested for 'measured' rather than against 'illustrative' on purpose. The TS type makes
  // `provenance` optional, so an item that arrives without it must NOT be counted as
  // measured - which is the same direction the backend's own default takes
  // (`provenance` defaults to "illustrative" so a collector has to opt in to the claim).
  const measuredItems = useMemo(() => items.filter(it => it.provenance === 'measured'), [items]);
  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    evidence: [],
    live: false,
    refresh,
    framework,
    mappings,
    items,
    measuredItems,
    illustrativeCount: items.length - measuredItems.length,
    controlsRead,
    ...prov,
  };
}

export interface UseEvidenceGapsResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /** Always `[]` - the gap rows are on `gapControls`, which the consumer does not read yet. */
  gaps: EvidenceGap[];
  /** Always false while `gaps` is empty. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  framework: ComplianceFramework;
  /**
   * Framework requirements with NO AVA control mapped at all. Derived from the control
   * mappings, so every row is measured - no evidence read is needed to establish that
   * nothing is mapped.
   *
   * A SUPERSET of the server's `gap_controls` in one edge case, and the difference is real:
   * the server counts a control as a gap only when it is unmapped AND has no evidence in the
   * store (`govern_compliance_evidence_service.py:478-482`), so an unmapped control that
   * somehow carries evidence is `pending` there and unmapped here. On a backend where no
   * evidence has been collected yet the two agree exactly; when they do not, `note` prints
   * both numbers.
   */
  gapControls: EvidenceGap[];
  /** Server-side coverage counts for the same framework. */
  coverage: FrameworkCoverageResponse | null;
  /**
   * Controls that ARE mapped but carry no evidence. Read from the coverage endpoint, because
   * establishing it per control would need an evidence sweep. `null` when coverage could not
   * be read - never 0.
   */
  pendingControls: number | null;
}

/**
 * Evidence gaps for one framework.
 *
 * Two reads: coverage (server-side counts over a real denominator) and the control mappings
 * (which say, per requirement, whether any AVA control is mapped to it). The gap list is the
 * unmapped set; `pendingControls` - mapped but unevidenced - comes from the server's count
 * rather than being inferred.
 *
 * If the derived gap count and the server's `gap_controls` disagree, `note` says both
 * numbers rather than silently preferring one.
 */
export function useEvidenceGaps(framework: ComplianceFramework = DEFAULT_FRAMEWORK): UseEvidenceGapsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [gapControls, setGapControls] = useState<EvidenceGap[]>([]);
  const [coverage, setCoverage] = useState<FrameworkCoverageResponse | null>(null);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchGaps = async () => {
      const [coverageRes, mappingsRes] = await Promise.allSettled([
        governComplianceEvidenceApi.getCoverage(framework),
        governComplianceEvidenceApi.getControlMappings(framework),
      ]);
      if (cancelled) return;

      const coverageValue = coverageRes.status === 'fulfilled' ? coverageRes.value : null;
      setCoverage(coverageValue);

      if (mappingsRes.status === 'rejected') {
        const provenance = failedRead(`control mappings for ${framework}`, mappingsRes.reason);
        setGapControls([]);
        setProv(provenance);
        setError(provenance.note);
        setLoading(false);
        return;
      }

      const rows = mappingsRes.value.mappings ?? [];
      const unmapped: EvidenceGap[] = rows
        .filter(m => (m.ava_controls ?? []).length === 0)
        .map(m => ({
          framework,
          controlId: m.control_id,
          controlName: m.control_name,
          requiredEvidence: (m.evidence_types ?? []).join(', '),
          status: 'missing' as const,
          priority: m.priority,
          // The mapping's own note, or nothing. Remediation copy is the component's to write;
          // inventing it here would put words in the platform's mouth.
          remediation: m.notes ?? '',
        }));
      setGapControls(unmapped);

      const disagreement =
        coverageValue && coverageValue.gap_controls !== unmapped.length
          ? `The server reports ${coverageValue.gap_controls} gap control(s) and the mappings ` +
            `show ${unmapped.length} with no AVA control; both numbers are shown rather than ` +
            'one being preferred.'
          : null;
      const coverageCaveat = coverageValue
        ? null
        : 'Coverage counts could not be read, so "mapped but unevidenced" is unknown, not 0.';

      if (unmapped.length > 0) {
        setProv({
          state: 'rows',
          source: COVERAGE_SOURCE,
          note: [disagreement, coverageCaveat].filter(Boolean).join(' ') || null,
          measuredEmpty: false,
          measured: true,
        });
      } else {
        setProv({
          state: 'measured-empty',
          source: COVERAGE_SOURCE,
          note: [
            `Every ${framework} requirement has at least one AVA control mapped to it - a ` +
              'measured zero. Mapped is not evidenced: see `pendingControls`.',
            disagreement,
            coverageCaveat,
          ]
            .filter(Boolean)
            .join(' '),
          measuredEmpty: true,
          measured: true,
        });
      }
      setLoading(false);
    };

    void fetchGaps();
    return () => {
      cancelled = true;
    };
  }, [refreshKey, framework]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    gaps: [],
    live: false,
    refresh,
    framework,
    gapControls,
    coverage,
    pendingControls: coverage ? coverage.pending_controls : null,
    ...prov,
  };
}

export interface UseAuditPackagesResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /**
   * Always `[]`, and `state` is 'not-configured' rather than 'measured-empty': there is no
   * package registry to be empty. The compliance-evidence service has no list-packages
   * endpoint - `GET .../frameworks/{framework}/export` GENERATES an auditor-ready package on
   * demand. So "0 packages" is not a measurement of anything; it is the absence of a store.
   */
  packages: AuditPackage[];
  /** Always false. */
  live: boolean;
  /** Unimplemented: there is no stored package to (re)generate by id. */
  generate: (packageId: string) => Promise<void>;

  // ── additive ──
  /** Frameworks a package CAN be exported for, with their control counts. */
  frameworks: ComplianceFrameworkInfo[];
  /**
   * Generate an auditor-ready export for one framework, right now.
   *
   * This is the real capability behind the Packages view. It is OPERATOR-only and slow by
   * design - it collects evidence for every control first - so it must be explicitly
   * triggered, never called on mount. The returned report's `coverage_percentage` and per
   * control `evidence_status` are the honest content; an 'illustrative' status is not
   * collected evidence.
   */
  exportPackage: (framework: ComplianceFramework, format?: 'json' | 'csv') => Promise<EvidenceExport>;
  refresh: () => void;
}

export function useAuditPackages(): UseAuditPackagesResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [frameworks, setFrameworks] = useState<ComplianceFrameworkInfo[]>([]);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchFrameworks = async () => {
      try {
        const list = await governComplianceEvidenceApi.listFrameworks();
        if (cancelled) return;
        setFrameworks(list.frameworks ?? []);
        setProv({
          state: 'not-configured',
          source: 'not-configured',
          note:
            'No evidence-package store exists: packages are not listed, they are exported on ' +
            `demand per framework (${(list.frameworks ?? []).length} available). "0 packages" ` +
            'is the absence of a registry, not a measured zero.',
          measuredEmpty: false,
          measured: false,
        });
      } catch (err) {
        if (cancelled) return;
        const provenance = failedRead('the compliance framework list', err);
        setFrameworks([]);
        setProv(provenance);
        setError(provenance.note);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchFrameworks();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  // No-op, not a simulated delay: there is no stored package keyed by id, so nothing can be
  // regenerated. Callers must use `exportPackage(framework)` instead.
  const generate = useCallback(async (_packageId: string) => {
    /* not implemented - no package registry exists; use exportPackage(framework) */
  }, []);

  const exportPackage = useCallback(
    (framework: ComplianceFramework, format: 'json' | 'csv' = 'json') =>
      governComplianceEvidenceApi.exportEvidence(framework, format),
    [],
  );

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    packages: [],
    live: false,
    generate,
    frameworks,
    exportPackage,
    refresh,
    ...prov,
  };
}

// ============================================================================
// Ops Metrics Hooks
// ============================================================================

export interface UseOpsMetricsResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /**
   * Always `[]`. A `DORAMetric` needs a `target` nobody configures, a `status` band nobody
   * defines, a `trend` that needs a prior period and a `sparkline` that needs history - and
   * five of the summary's KPIs are nullable and null today. Render `summary` and respect
   * every null in it.
   */
  doraMetrics: DORAMetric[];
  /** Always false while `doraMetrics` is empty. */
  live: boolean;
  refresh: () => void;

  // ── additive ──
  /**
   * `/operations/metrics/summary` verbatim. LIVE, `source: "computed"`.
   *
   * `mttr_minutes`, `mttd_minutes`, `cfr_pct`, `fleet_health_pct` and `sla_compliance_pct`
   * are all null right now and each has a specific flattering zero to avoid: 0m MTTR reads
   * as instant resolution, 0% CFR as a perfect change record, 0% availability as a total
   * outage. Render em dash / "not measured", never 0, never a success colour. The three
   * counts are real counts, and a true 0 there is still not success green.
   */
  summary: OperationsMetricsSummary | null;
}

export function useOpsMetrics(): UseOpsMetricsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<OperationsMetricsSummary | null>(null);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);
  const { updateSource } = useDataSources();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchMetrics = async () => {
      try {
        const resp = await governOperationsApi.opsMetrics();
        if (cancelled) return;
        setSummary(resp.summary ?? null);
        const provenance = classifyRead(resp, resp.summary ? 1 : 0, 'operations metrics');
        setProv(provenance);
        // 'computed', not CloudWatch. The stub used to register an 'aws-cloudwatch' source in
        // a catch it could never reach; this endpoint aggregates the operations store and
        // agent discovery, and naming CloudWatch here would misattribute the number.
        updateSource('ops-metrics', {
          name: 'Operations Metrics',
          provider: 'internal',
          status: provenance.measured ? 'live' : 'error',
          error: provenance.measured ? undefined : provenance.note ?? undefined,
          lastFetch: Date.now(),
        });
      } catch (err) {
        if (cancelled) return;
        const provenance = failedRead('operations metrics', err);
        setSummary(null);
        setProv(provenance);
        setError(provenance.note);
        updateSource('ops-metrics', {
          name: 'Operations Metrics',
          provider: 'internal',
          status: 'error',
          error: provenance.note ?? undefined,
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchMetrics();
    return () => {
      cancelled = true;
    };
  }, [refreshKey, updateSource]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return { loading, error, doraMetrics: [], live: false, refresh, summary, ...prov };
}

export interface UseOpsTrendsResult extends OpsReadProvenance {
  loading: boolean;
  error: string | null;
  /**
   * Always `[]`. `OpsMetricsTrend` is a weekly pivot with `incidents`, `mttr` and
   * `repeatRate` per row; the endpoint returns independent metric series, and nothing
   * measures a repeat rate at all, so pivoting would invent a column.
   */
  trends: OpsMetricsTrend[];
  /** Always false while `trends` is empty. */
  live: boolean;

  // ── additive ──
  /** One entry per metric, each with its own unit and points. `[]` means no metric had a
   *  datapoint in the window - measured, not broken. */
  series: MetricsTrend[];
  periodStart: string | null;
  periodEnd: string | null;
  refresh: () => void;
}

export function useOpsTrends(period: '7d' | '30d' | '90d' | '1y' = '30d'): UseOpsTrendsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [series, setSeries] = useState<MetricsTrend[]>([]);
  const [periodStart, setPeriodStart] = useState<string | null>(null);
  const [periodEnd, setPeriodEnd] = useState<string | null>(null);
  const [prov, setProv] = useState<OpsReadProvenance>(PENDING_READ);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchTrends = async () => {
      try {
        // The backend clamps `days` to 7..90, so there is no 1-year window to ask for. '1y'
        // is requested as 90d and the note says so rather than labelling 90 days as a year.
        const requested: '7d' | '30d' | '90d' = period === '1y' ? '90d' : period;
        const resp = await governOperationsApi.opsTrends(requested);
        if (cancelled) return;
        const rows = resp.trends ?? [];
        setSeries(rows);
        setPeriodStart(resp.period_start ?? null);
        setPeriodEnd(resp.period_end ?? null);
        const provenance = classifyRead(resp, rows.length, 'metric trends');
        setProv(
          period === '1y'
            ? {
                ...provenance,
                note: [
                  provenance.note,
                  'Requested as 90 days: the trends endpoint clamps its window to 7..90 days, ' +
                    'so a 1-year range is not available.',
                ]
                  .filter(Boolean)
                  .join(' '),
              }
            : provenance,
        );
      } catch (err) {
        if (cancelled) return;
        const provenance = failedRead('metric trends', err);
        setSeries([]);
        setProv(provenance);
        setError(provenance.note);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchTrends();
    return () => {
      cancelled = true;
    };
  }, [refreshKey, period]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return { loading, error, trends: [], live: false, series, periodStart, periodEnd, refresh, ...prov };
}

export default {
  useOnCall,
  useEscalationPolicies,
  useChanges,
  usePendingApprovals,
  useRunbooks,
  useManagedInstances,
  useCommandHistory,
  useRunbookExecutions,
  useComplianceMapping,
  useAuditEvidence,
  useEvidenceGaps,
  useAuditPackages,
  useOpsMetrics,
  useOpsTrends,
};
