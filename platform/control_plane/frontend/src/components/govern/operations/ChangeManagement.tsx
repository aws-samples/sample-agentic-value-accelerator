/**
 * ChangeManagement - the live change log for the agentic platform.
 *
 * WHAT CHANGED AND WHY IT LOOKS EMPTIER THAN IT DID
 * -------------------------------------------------
 * This tab used to render eight hand-written change records (CHG-2026-0847 "Deploy Claims
 * Agent v2.4.1" and friends), five fabricated change policies, three invented freeze periods
 * and a hardcoded 2.3-day lead time, with date stamps re-anchored to "today" so they looked
 * freshly measured. None of it came from the platform.
 *
 * Rows reach `fsi-control-plane-govern-operations` ONLY from `POST /operations/changes`. No
 * pipeline writes to it, the deployments table is empty and the approval-requests table is
 * unconfigured, so there is no substitute feed. `GET /operations/changes` answering `live:
 * true` with an empty list is a MEASURED ZERO, not a broken read, and when it is NOT empty
 * the rows describe what somebody recorded by hand - not what the platform deployed. Either
 * way the panels below say which, and nothing here is invented to fill a gap.
 *
 * WIRE SHAPE, NOT DISPLAY SHAPE
 * -----------------------------
 * The store sends `OpsChangeRecord` (`change_type`, `requested_at`, `rollback_at`, `notes`).
 * It has no `outcome`, `complianceImpact`, `approvalChain`, `executionLog`, `configDiff`,
 * `relatedIncidents`, `rollbackAvailable`, `testingRequired` or `testingCompleted`, and its
 * enums (`change_type: deployment|config|infrastructure|policy`,
 * `status: pending|approved|rejected|deployed|rolled_back`) do not match the old display
 * unions. Rather than map a lossy projection onto the rich display type, this component
 * renders `records` verbatim and states plainly which fields the change log does not capture.
 * That is why `useChanges().changes` is deliberately `[]` and `records` is the real payload.
 *
 * TWO WRITES
 * ----------
 * `POST /operations/changes` (OPERATOR, 201) is how a row appears here at all, which is why
 * "Record a change" is on screen. The form sends exactly what
 * `governOperationsApi.createChange` sends - title, description, `change_type`, `risk_level`
 * and a one-element `affected_agents` - and names what it does not send, because the client
 * forwards no `scheduled_at`, `notes`, `deployment_id` or `affected_services`. A change
 * created here consequently never appears on the Calendar tab, which needs a future
 * `scheduled_at` that this form has no way to set.
 *
 * The 201 body is a bare `ChangeRecord` with no live/source/note triple, and the service
 * falls back to an in-process list when the DynamoDB put fails
 * (`govern_operations_service.py:2547`), so a successful create is NOT a durability claim.
 * The confirmation says that in words, and the refreshed log's own badge is the only thing
 * that states where the row came from.
 *
 * A STATUS TRANSITION IS NOT AN APPROVAL WORKFLOW
 * -----------------------------------------------
 * The second write is `PATCH /operations/changes/{id}` (OPERATOR), and it moves the status
 * column through a fixed table, nothing more:
 *
 *     pending  -> approved | rejected
 *     approved -> deployed | rejected
 *     deployed -> rolled_back          (rejected and rolled_back are terminal)
 *
 * Each row renders ONLY the transitions legal from its own current status, so the 409 the
 * backend answers for an illegal move is a stale-page guard rather than a control that was
 * offered and then refused. `rejected` and `rolled_back` require a non-empty reason, because
 * an unexplained rejection is an audit row nobody can read six months later.
 *
 * What this is NOT, and what the copy on screen has to keep saying: there is still no approval
 * store (`APPROVAL_REQUESTS_TABLE_NAME` is empty), no approver assignment, no multi-step
 * chain, no notification and no deployment trigger. Pressing "Approve" records that somebody
 * with the OPERATOR role typed the word approve, and appends an audit line to the record's
 * notes naming actor, old status, new status and reason. Nothing is routed to anyone, and
 * "Mark deployed" does not deploy anything - it records that a deployment happened elsewhere.
 * This tab is a log with an editable status column, and it must not read as a work queue.
 *
 * `useChangeMutations` (both copies) is still not used here: this file calls
 * `governOperationsApi.updateChangeStatus` directly, for the same reason it calls
 * `createChange` directly - the hook in useOpsLiveData.ts hardcodes failure, and the one in
 * useOperationsApi.ts wraps only two of the four transitions.
 *
 * PANELS WITH NO BACKING STORE
 * ----------------------------
 * Freeze periods and change policies have no endpoint anywhere in the platform. They render as
 * explicit not-integrated panels with a PendingDataBadge, not as seeded rows.
 *
 * HONESTY RULES APPLIED HERE
 * --------------------------
 * - `live` means MEASURED. The page badge COUNTS its sources; it never ORs them.
 * - An unmeasured value is an em dash in a muted colour. Never 0, never green.
 * - A measured 0 is muted too: a 0% rollback rate over zero changes is the most flattering
 *   possible reading of "we track nothing", so no count gets a success variant.
 * - A failed read is rendered as unknown, never as "none".
 * - The store's own `note` is rendered verbatim, not paraphrased.
 */

import { useMemo, useState, type FormEvent } from 'react';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import StatCard, { type StatCardVariant } from '../StatCard';
import Drawer from '../Drawer';
import { Icon, type IconName } from '../icons';
import { rowButtonProps } from '../a11y';
import { useUser } from '../../../contexts/UserContext';
// `createChange` and `updateChangeStatus` are called directly rather than through a hook:
// useOpsLiveData's `useChangeMutations` hardcodes failure and has no create, and
// useOperationsApi's covers approve/reject only. The client methods are also where the
// `type` -> `change_type` / `agent_id` -> `affected_agents` translation and the REQUIRED
// `requested_by` live, so re-deriving a payload here would only reintroduce the 422.
import {
  governOperationsApi,
  type ChangeCreateRequest,
  type ChangeType,
  type OpsChangeStatus,
} from '../../../api/client';
// IMPORT SPECIFIER MATTERS HERE. Fourteen hook names collide across five files in this
// directory with opposite contracts; `useChanges`/`usePendingApprovals` are only honest in
// useOpsLiveData.ts, which reads each payload's OWN `live` flag and exposes the four-outcome
// `OpsReadProvenance`. (Its 13 OTHER hooks are sleep-400ms stubs; these two are not.)
import {
  useChanges,
  usePendingApprovals,
  type OpsChangeRecord,
  type OpsReadProvenance,
} from './useOpsLiveData';

// =============================================================================
// Time
// =============================================================================

/**
 * Parse a backend timestamp as UTC.
 *
 * The operations models serialise `datetime.utcnow()` with no offset, and `Date.parse` reads
 * an offset-less timestamp as LOCAL time, which shifts every value by the viewer's UTC offset.
 * `useOpsLiveData` carries the same helper (`opsUtcMs`) and client.ts a third (`opsUtcIso`);
 * both are module-private there, so this is a deliberate local copy rather than a second
 * convention.
 */
function utcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const hasZone = /(?:Z|z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

const NOT_RECORDED = '—'; // em dash - "the store does not carry this", never zero

function fmtDateTime(value: string | null | undefined): string {
  const ms = utcMs(value);
  if (ms === null) return NOT_RECORDED;
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// =============================================================================
// Wire value -> display, with an honest fallback for values the store may add
// =============================================================================

// `change_type` and `risk_level` are free-form strings on the backend model (only `status` is
// a real enum), so every lookup falls back to rendering the raw value in a neutral colour
// instead of crashing or silently mislabelling it.

// `deployment` is the value the backend model documents
// (`ChangeRecord.change_type: "deployment | config | infrastructure | policy"`), and `model`
// is a value the CREATE path can actually produce - client.ts types the create payload's
// `type` as `model | config | policy | infrastructure`. Both are listed so a row of either
// kind renders with a label instead of falling through to its raw string; the create form
// offers only the four the client's union permits.
const TYPE_CONFIG: Record<string, { label: string; icon: IconName; color: string }> = {
  deployment: { label: 'Deployment', icon: 'rocket-launch', color: 'text-blue-600 bg-blue-50 border-blue-200' },
  model: { label: 'Model', icon: 'cpu-chip', color: 'text-sky-600 bg-sky-50 border-sky-200' },
  config: { label: 'Config', icon: 'cog', color: 'text-slate-600 bg-slate-50 border-slate-200' },
  infrastructure: { label: 'Infrastructure', icon: 'server-stack', color: 'text-violet-600 bg-violet-50 border-violet-200' },
  policy: { label: 'Policy', icon: 'shield-check', color: 'text-indigo-600 bg-indigo-50 border-indigo-200' },
};

function typeConfig(raw: string) {
  return (
    TYPE_CONFIG[raw] ?? {
      label: raw || 'unspecified',
      icon: 'tag' as IconName,
      color: 'text-slate-500 bg-slate-50 border-slate-200',
    }
  );
}

const STATUS_CONFIG: Record<string, { label: string; color: string }> = {
  pending: { label: 'Pending', color: 'bg-amber-100 text-amber-700 border-amber-200' },
  approved: { label: 'Approved', color: 'bg-blue-100 text-blue-700 border-blue-200' },
  // A rejection is a recorded decision, not an outage. Slate, not rose: an alarm colour here
  // would read as "something broke" on a change that was correctly declined.
  rejected: { label: 'Rejected', color: 'bg-slate-100 text-slate-600 border-slate-200' },
  deployed: { label: 'Deployed', color: 'bg-emerald-100 text-emerald-700 border-emerald-200' },
  rolled_back: { label: 'Rolled Back', color: 'bg-orange-100 text-orange-700 border-orange-200' },
};

function statusConfig(raw: string) {
  return (
    STATUS_CONFIG[raw] ?? {
      label: raw || 'unspecified',
      color: 'bg-slate-100 text-slate-600 border-slate-200',
    }
  );
}

// =============================================================================
// The status transition table - the SAME one the backend enforces
// =============================================================================

/**
 * Which statuses a record may legally move to, keyed by its CURRENT status.
 *
 * This mirrors the table in `PATCH /operations/changes/{id}`, and the mirroring is the point:
 * the backend answers 409 for anything else, so a button that is offered and then refused is
 * a UI bug, not a validation. `rejected` and `rolled_back` are absent as keys because they are
 * terminal - there is no un-reject.
 *
 * An unrecognised status (the store types `status` as a free-form string) falls through to no
 * transitions at all. Offering a guess on a value this file does not know is how a 409 gets
 * shipped.
 */
const LEGAL_TRANSITIONS: Record<string, OpsChangeStatus[]> = {
  pending: ['approved', 'rejected'],
  approved: ['deployed', 'rejected'],
  deployed: ['rolled_back'],
};

function legalTransitions(status: string): OpsChangeStatus[] {
  return LEGAL_TRANSITIONS[status] ?? [];
}

/**
 * The two transitions the backend REQUIRES a non-empty reason for.
 *
 * Kept as a list rather than inlined twice so the dialog's "required" marker and its submit
 * guard cannot disagree with each other - and so this file's notion of required matches the
 * backend's 422 rather than approximating it.
 */
const REASON_REQUIRED: OpsChangeStatus[] = ['rejected', 'rolled_back'];

function reasonRequired(status: OpsChangeStatus): boolean {
  return REASON_REQUIRED.includes(status);
}

/**
 * Button copy per target status.
 *
 * `deployed` is "Mark deployed", not "Deploy", and `rolled_back` is "Record rollback", not
 * "Roll back": this route writes a status column and an audit line. It does not deploy and it
 * cannot undo a deployment, and a verb that implies otherwise is the exact promise this
 * platform cannot keep.
 */
const TRANSITION_ACTIONS: Record<OpsChangeStatus, { label: string; icon: IconName; tone: string }> = {
  approved: {
    label: 'Approve',
    icon: 'check-circle',
    tone: 'text-blue-700 bg-blue-50 border-blue-200 hover:bg-blue-100',
  },
  rejected: {
    // Slate, matching the Rejected badge: declining a change is a recorded decision, not an
    // outage, and a rose button here reads as a destructive action.
    label: 'Reject',
    icon: 'x-mark',
    tone: 'text-slate-700 bg-slate-100 border-slate-200 hover:bg-slate-200',
  },
  deployed: {
    label: 'Mark deployed',
    icon: 'rocket-launch',
    tone: 'text-emerald-700 bg-emerald-50 border-emerald-200 hover:bg-emerald-100',
  },
  rolled_back: {
    label: 'Record rollback',
    icon: 'arrow-uturn-left',
    tone: 'text-orange-700 bg-orange-50 border-orange-200 hover:bg-orange-100',
  },
  // Never rendered - nothing transitions INTO pending - but the record type demands a member,
  // and a lookup miss would be worse than a label that cannot be reached.
  pending: {
    label: 'Return to pending',
    icon: 'clock',
    tone: 'text-amber-700 bg-amber-50 border-amber-200 hover:bg-amber-100',
  },
};

const RISK_CONFIG: Record<string, { label: string; color: string }> = {
  critical: { label: 'Critical', color: 'bg-rose-100 text-rose-700 border-rose-200' },
  high: { label: 'High', color: 'bg-orange-100 text-orange-700 border-orange-200' },
  medium: { label: 'Medium', color: 'bg-amber-100 text-amber-700 border-amber-200' },
  low: { label: 'Low', color: 'bg-emerald-100 text-emerald-700 border-emerald-200' },
};

function riskConfig(raw: string) {
  return (
    RISK_CONFIG[raw] ?? {
      label: raw || 'unspecified',
      color: 'bg-slate-100 text-slate-600 border-slate-200',
    }
  );
}

function ChangeTypeBadge({ type }: { type: string }) {
  const config = typeConfig(type);
  return (
    <span className={`inline-flex items-center gap-1 text-[9px] font-semibold px-2 py-0.5 rounded border ${config.color}`}>
      <Icon name={config.icon} className="w-3 h-3" />
      {config.label}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const config = statusConfig(status);
  return <span className={`text-[9px] font-semibold px-2 py-0.5 rounded border ${config.color}`}>{config.label}</span>;
}

function RiskBadge({ risk }: { risk: string }) {
  const config = riskConfig(risk);
  return <span className={`text-[9px] font-semibold px-2 py-0.5 rounded border ${config.color}`}>{config.label}</span>;
}

// =============================================================================
// Provenance rendering - one read, four outcomes
// =============================================================================

/**
 * The badge for one data source.
 *
 * The shared convention has three badges (live / demo / pending) but a read has four
 * outcomes. A failed read is not "Demo" - nothing illustrative is on screen - and it is not
 * "Pending" either, because the integration exists and answered badly. It gets a muted slate
 * chip: deliberately neither the success colour nor the alarm colour, and deliberately not a
 * hand-rolled green "Live" pill.
 */
function SourceBadge({
  prov,
  loading,
  source,
  api,
}: {
  prov: OpsReadProvenance;
  loading: boolean;
  source: string;
  api: string;
}) {
  if (loading) {
    return (
      <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-500 border border-slate-200">
        <Icon name="spinner" className="w-2.5 h-2.5 animate-spin" />
        Reading
      </span>
    );
  }
  if (prov.measured) {
    return <LiveDataBadge source={source} detail={prov.note ?? `Live data from ${source}`} live={prov.measured} />;
  }
  if (prov.state === 'not-configured') {
    return <PendingDataBadge api={api} />;
  }
  return (
    <span
      className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-300 cursor-help"
      title={prov.note ?? 'This read did not complete. Treat the panel as unknown, not as zero.'}
    >
      <Icon name="signal" className="w-2.5 h-2.5" />
      Unreadable
    </span>
  );
}

/**
 * The body of a panel that has no rows, told truthfully.
 *
 * Gate every use on `!loading` - `PENDING_READ` reports state 'failed' before the first read
 * completes, and rendering that would accuse a healthy backend of an error.
 */
function ProvenanceEmptyState({
  prov,
  icon,
  subject,
  windowPhrase,
  populatedBy,
}: {
  prov: OpsReadProvenance;
  icon: IconName;
  /** Lower-case noun phrase, e.g. "change has been recorded". */
  subject: string;
  /** Lower-case window phrase, e.g. "the last 30 days". Omit for windowless reads. */
  windowPhrase?: string;
  /** What would actually put rows here. */
  populatedBy: string;
}) {
  if (prov.measured) {
    // measured-empty: the store answered and held nothing.
    return (
      <div className="flex flex-col items-center px-6 py-10 text-center">
        <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mb-3">
          <Icon name={icon} className="w-6 h-6 text-slate-400" />
        </div>
        <div className="text-sm font-medium text-slate-700">
          No {subject}
          {windowPhrase ? ` in ${windowPhrase}` : ''}
        </div>
        <p className="text-xs text-slate-500 max-w-md mt-1.5">
          The operations store answered and held nothing. This is a measured zero, not a failed
          lookup and not a missing integration.
        </p>
        {prov.note && (
          <p className="text-[11px] text-slate-400 max-w-md mt-2 italic">{prov.note}</p>
        )}
        <p className="text-[11px] text-slate-500 max-w-md mt-3">
          <span className="font-medium text-slate-600">What would populate it:</span> {populatedBy}
        </p>
        <div className="text-[10px] text-slate-400 mt-2 font-mono">source: {prov.source}</div>
      </div>
    );
  }

  if (prov.state === 'not-configured') {
    return (
      <div className="flex flex-col items-center px-6 py-10 text-center">
        <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mb-3">
          <Icon name="plug" className="w-6 h-6 text-slate-400" />
        </div>
        <div className="text-sm font-medium text-slate-700">No store is configured for {subject}</div>
        <p className="text-xs text-slate-500 max-w-md mt-1.5">
          Nothing was read, so this panel is unknown rather than zero.
        </p>
        {prov.note && <p className="text-[11px] text-slate-400 max-w-md mt-2 italic">{prov.note}</p>}
        <p className="text-[11px] text-slate-500 max-w-md mt-3">
          <span className="font-medium text-slate-600">Once connected:</span> {populatedBy}
        </p>
      </div>
    );
  }

  // failed - amber, because it is a real problem to fix; not rose, because nothing is on fire.
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <div className="w-12 h-12 rounded-full bg-amber-50 border border-amber-200 flex items-center justify-center mb-3">
        <Icon name="exclamation-triangle" className="w-6 h-6 text-amber-500" />
      </div>
      <div className="text-sm font-medium text-slate-700">Could not read {subject}</div>
      <p className="text-xs text-slate-500 max-w-md mt-1.5">
        This is unknown, not zero. Do not read the empty panel below as "none".
      </p>
      {prov.note && <p className="text-[11px] text-amber-700 max-w-md mt-2 italic">{prov.note}</p>}
      <div className="text-[10px] text-slate-400 mt-2 font-mono">source: {prov.source}</div>
    </div>
  );
}

/** Panel for a capability with no endpoint anywhere in the platform. */
function NotIntegratedPanel({
  icon,
  title,
  missing,
  populatedBy,
  api,
}: {
  icon: IconName;
  title: string;
  /** What does not exist, stated plainly. */
  missing: string;
  populatedBy: string;
  api: string;
}) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100">
        <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
          <Icon name={icon} className="w-4 h-4 text-slate-400" />
          {title}
        </h3>
        <PendingDataBadge api={api} />
      </div>
      <div className="flex flex-col items-center px-6 py-10 text-center">
        <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mb-3">
          <Icon name="plug" className="w-6 h-6 text-slate-400" />
        </div>
        <div className="text-sm font-medium text-slate-700">Not integrated</div>
        <p className="text-xs text-slate-500 max-w-md mt-1.5">{missing}</p>
        <p className="text-[11px] text-slate-500 max-w-md mt-3">
          <span className="font-medium text-slate-600">What would populate it:</span> {populatedBy}
        </p>
      </div>
    </div>
  );
}

/**
 * Stated on every surface that could otherwise read as an approval workflow.
 *
 * The lineage of this notice is the point. It was `ReadOnlyNotice` until the create form
 * landed, then `NoApprovalNotice` while there was no way to decide a change at all. Now a
 * status transition DOES exist, and the temptation is to delete the notice and let the
 * Approve button speak for itself - which would hand a reader an approval workflow that does
 * not exist. So it narrows again: it names the one thing the route does and the five things
 * people will assume it does.
 */
function StatusTransitionNotice() {
  return (
    <div className="flex items-start gap-2 p-3 rounded-lg border border-slate-200 bg-slate-50">
      <Icon name="information-circle" className="w-4 h-4 text-slate-400 mt-0.5 flex-shrink-0" />
      <div className="text-xs text-slate-600 space-y-1.5">
        <p>
          <span className="font-medium text-slate-700">
            This is a status column on an append-only log, not an approval workflow.
          </span>{' '}
          <span className="font-mono text-[11px]">PATCH /operations/changes/{'{id}'}</span> moves
          one record between{' '}
          <span className="font-mono text-[11px]">pending → approved | rejected</span>,{' '}
          <span className="font-mono text-[11px]">approved → deployed | rejected</span> and{' '}
          <span className="font-mono text-[11px]">deployed → rolled_back</span>, and appends an
          audit line naming who moved it, from what, to what, and why.
        </p>
        <p>
          What it does <span className="font-medium text-slate-700">not</span> do: there is no
          approval store (the approval-requests table name is empty), so nothing is routed to an
          approver, nobody is notified, no approval chain is recorded beyond the single actor,
          "Mark deployed" does not deploy anything and "Record rollback" does not undo anything.
          Both of the last two record that something happened elsewhere. Anyone with the
          OPERATOR role can make any legal transition on any record, including their own.
        </p>
      </div>
    </div>
  );
}

// =============================================================================
// The first write: POST /operations/changes
// =============================================================================

/** Axios-shaped error, narrowed without `any`.
 *
 * useAlerts.ts carries an identical helper for the alert writes; it is module-private there,
 * so this is a deliberate local copy rather than a second convention - the same call this
 * file already makes for `utcMs`. */
function httpErrorInfo(e: unknown): { status: number | null; detail: string } {
  const err = e as { response?: { status?: number; data?: unknown }; message?: string };
  const status = err?.response?.status ?? null;
  const data = err?.response?.data;
  const detailField =
    typeof data === 'object' && data !== null ? (data as { detail?: unknown }).detail : undefined;
  const detail =
    typeof detailField === 'string' ? detailField : err?.message ?? 'Request failed';
  return { status, detail };
}

/**
 * The actor a write will actually be attributed to, or null when it will carry nothing real.
 *
 * `POST /operations/changes` REQUIRES `requested_by` and does not read the `x-user-email`
 * header, so client.ts fills it from `opsActor()` - `localStorage.dev_user_email`, falling
 * back to the literal string 'unknown'. That helper is module-private there, so this reads the
 * same key instead of showing `useUser().email`: /users/me answers with a dev DEFAULT address
 * when no identity header was sent, so the session email and the string that lands in
 * `requested_by` can disagree. Displaying the session email would promise an attribution the
 * record does not carry.
 *
 * It predicts the transition actor too. `PATCH /operations/changes/{id}` DOES read
 * `x-user-email`, and the request interceptor fills that header from the same
 * `dev_user_email` key - so one helper answers for both writes, and both fall back to the
 * literal 'unknown' rather than to a plausible name.
 */
function plannedRequestedBy(): string | null {
  try {
    const stored = localStorage.getItem('dev_user_email');
    return stored && stored !== 'unknown' ? stored : null;
  } catch {
    // localStorage can throw in a hardened/embedded context - the same guard client.ts uses.
    return null;
  }
}

/**
 * What actually happened to a write - a create OR a status transition. Never "success" on an
 * unconfirmed write.
 *
 *   'recorded' - the store answered 2xx. NOT a durability claim; see the banner's comment.
 *   'refused'  - the RBAC guard said no (403). Nothing was written and nothing is broken.
 *   'conflict' - the transition was illegal from the row's current status (409), i.e. this page
 *                was stale. Nothing was written; re-reading fixes it.
 *   'failed'   - the request did not land. Treat the log as unchanged.
 */
type WriteNotice = {
  kind: 'recorded' | 'refused' | 'conflict' | 'failed';
  headline: string;
  detail: string;
};

/**
 * The outcome banner for a write.
 *
 * A recorded write is NEUTRAL slate, not emerald, for the same reason no tile on this tab
 * reaches a success colour: the response body is a bare `ChangeRecord` with no
 * live/source/note triple, and the service writes to an in-process list when the DynamoDB put
 * fails, so "recorded" is not "durably stored". A refusal is slate too - a 403 is the RBAC
 * layer working, not a fault - and so is a conflict, which is the backend protecting the
 * transition table. Only a failed request is amber, matching the failed-read empty state.
 */
function WriteNoticeBanner({ notice, onDismiss }: { notice: WriteNotice; onDismiss: () => void }) {
  const failed = notice.kind === 'failed';
  const icon: IconName =
    notice.kind === 'recorded'
      ? 'check-circle'
      : notice.kind === 'refused'
        ? 'lock-closed'
        : notice.kind === 'conflict'
          ? 'arrow-path'
          : 'exclamation-triangle';
  return (
    <div
      className={`flex items-start gap-2 p-3 rounded-lg border ${
        failed ? 'border-amber-200 bg-amber-50' : 'border-slate-200 bg-slate-50'
      }`}
    >
      <Icon
        name={icon}
        className={`w-4 h-4 mt-0.5 flex-shrink-0 ${failed ? 'text-amber-500' : 'text-slate-400'}`}
      />
      <div className="text-xs text-slate-600 flex-1">
        <span className="font-medium text-slate-700">{notice.headline}</span> {notice.detail}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss this message"
        className="flex-shrink-0 p-0.5 rounded text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
      >
        <Icon name="x-mark" className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

/**
 * The create types this form may offer.
 *
 * Exactly the members of client.ts's `ChangeType` union, which is what `createChange` sends as
 * `change_type`. `deployment` is deliberately absent: the union has no member for it, so this
 * form cannot produce one without editing the client. The log still renders `deployment` rows
 * written by other producers.
 */
const CREATE_TYPES: ChangeType[] = ['model', 'config', 'policy', 'infrastructure'];

const CREATE_RISKS: ChangeCreateRequest['risk_level'][] = ['low', 'medium', 'high', 'critical'];

/** Fields the backend model accepts that `createChange` does not send, named rather than faked. */
const UNSENT_CREATE_FIELDS = [
  'scheduled_at - so a change created here never lands on the Calendar tab, which lists records with a future schedule',
  'notes',
  'deployment_id',
  'affected_services - always sent empty; only a single affected agent can be recorded',
];

/**
 * The write that creates a record. (The other one, the status transition, only ever moves a
 * record that already exists.)
 *
 * Every field on screen maps to one the client actually sends. Nothing is collected that would
 * be silently dropped, and the fields the client omits are listed rather than offered as
 * inputs that do nothing.
 */
function ChangeCreateForm({
  busy,
  canWrite,
  roleLabel,
  onSubmit,
  onCancel,
}: {
  busy: boolean;
  /** `/users/me`'s own `can_deploy` (role >= OPERATOR). `null` when the role could not be read. */
  canWrite: boolean | null;
  /** The role string /users/me reported, for copy. Null when unread. */
  roleLabel: string | null;
  onSubmit: (payload: ChangeCreateRequest) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<ChangeType>('config');
  const [riskLevel, setRiskLevel] = useState<ChangeCreateRequest['risk_level']>('low');
  const [agentId, setAgentId] = useState('');

  const actor = plannedRequestedBy();
  const titleOk = title.trim().length > 0;
  const blocked = canWrite === false;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!titleOk || busy || blocked) return;
    onSubmit({
      title: title.trim(),
      description: description.trim(),
      type,
      risk_level: riskLevel,
      agent_id: agentId.trim() || undefined,
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden"
    >
      <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100">
        <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
          <Icon name="pencil-square" className="w-4 h-4 text-slate-400" />
          Record a change
        </h3>
        <span className="text-[10px] font-mono text-slate-400">POST /operations/changes</span>
      </div>

      <div className="px-5 py-4 space-y-4">
        <div>
          <label htmlFor="chg-title" className="block text-[10px] font-semibold text-slate-500 uppercase mb-1">
            Title <span className="text-slate-400 normal-case font-normal">(required)</span>
          </label>
          <input
            id="chg-title"
            type="text"
            value={title}
            onChange={e => setTitle(e.target.value)}
            placeholder="What is changing"
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        <div>
          <label htmlFor="chg-description" className="block text-[10px] font-semibold text-slate-500 uppercase mb-1">
            Description
          </label>
          <textarea
            id="chg-description"
            value={description}
            onChange={e => setDescription(e.target.value)}
            rows={3}
            placeholder="Why it is changing, and what it touches"
            className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label htmlFor="chg-type" className="block text-[10px] font-semibold text-slate-500 uppercase mb-1">
              Type
            </label>
            <select
              id="chg-type"
              value={type}
              onChange={e => setType(e.target.value as ChangeType)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {CREATE_TYPES.map(t => (
                <option key={t} value={t}>
                  {typeConfig(t).label}
                </option>
              ))}
            </select>
            <p className="text-[10px] text-slate-400 mt-1">
              No Deployment option: the client's create payload does not carry that value.
            </p>
          </div>

          <div>
            <label htmlFor="chg-risk" className="block text-[10px] font-semibold text-slate-500 uppercase mb-1">
              Risk level
            </label>
            <select
              id="chg-risk"
              value={riskLevel}
              onChange={e => setRiskLevel(e.target.value as ChangeCreateRequest['risk_level'])}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {CREATE_RISKS.map(r => (
                <option key={r} value={r}>
                  {riskConfig(r).label}
                </option>
              ))}
            </select>
            <p className="text-[10px] text-slate-400 mt-1">
              Your own classification. Nothing measures it.
            </p>
          </div>

          <div>
            <label htmlFor="chg-agent" className="block text-[10px] font-semibold text-slate-500 uppercase mb-1">
              Affected agent
            </label>
            <input
              id="chg-agent"
              type="text"
              value={agentId}
              onChange={e => setAgentId(e.target.value)}
              placeholder="agent or runtime id"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
            />
            <p className="text-[10px] text-slate-400 mt-1">
              Free text: no agent registry is configured, so there is no list to pick from. Stored
              verbatim as the one entry in <span className="font-mono">affected_agents</span>.
            </p>
          </div>
        </div>

        {/* Attribution, stated before the write rather than discovered in the table afterwards. */}
        <div className="flex items-start gap-2 p-3 rounded-lg border border-slate-200 bg-slate-50">
          <Icon name="user" className="w-4 h-4 text-slate-400 mt-0.5 flex-shrink-0" />
          <div className="text-xs text-slate-600">
            {actor ? (
              <>
                <span className="font-medium text-slate-700">Requested by</span>{' '}
                <span className="font-mono text-[11px]">{actor}</span>. This route does not read
                the identity header, so the requester is sent in the body and is what the audit
                row will carry.
              </>
            ) : (
              <>
                <span className="font-medium text-slate-700">
                  This record will be attributed to{' '}
                  <span className="font-mono text-[11px]">unknown</span>.
                </span>{' '}
                No identity is set in this browser, and the route requires a requester, so the
                client sends the literal string <span className="font-mono text-[11px]">unknown</span>{' '}
                rather than a plausible-looking name. The audit row will say so.
              </>
            )}
          </div>
        </div>

        {/* What is NOT sent. Listing it is cheaper than a reviewer discovering it. */}
        <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
          <div className="flex items-center gap-2 mb-1.5">
            <Icon name="information-circle" className="w-4 h-4 text-slate-400" />
            <div className="text-[10px] font-semibold text-slate-500 uppercase">
              Not sent by this form
            </div>
          </div>
          <ul className="space-y-1">
            {UNSENT_CREATE_FIELDS.map(field => (
              <li key={field} className="flex items-start gap-1.5 text-[11px] text-slate-500">
                <Icon name="minus" className="w-3 h-3 mt-0.5 flex-shrink-0 text-slate-300" />
                <span className="font-mono text-[10px] leading-relaxed">{field}</span>
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-slate-500 mt-2">
            The record is created with status{' '}
            <span className="font-mono text-[10px]">pending</span>. An OPERATOR can then move it
            to <span className="font-mono text-[10px]">approved</span> or{' '}
            <span className="font-mono text-[10px]">rejected</span> from the log below - that
            writes a status and an audit line, and routes nothing to anybody.
          </p>
        </div>

        {blocked && (
          <div className="flex items-start gap-2 p-3 rounded-lg border border-slate-200 bg-slate-50">
            <Icon name="lock-closed" className="w-4 h-4 text-slate-400 mt-0.5 flex-shrink-0" />
            <div className="text-xs text-slate-600">
              <span className="font-medium text-slate-700">Your role cannot write here.</span> The
              route requires OPERATOR and the signed-in session reports
              {roleLabel ? (
                <>
                  {' '}
                  <span className="font-mono text-[11px]">{roleLabel}</span>
                </>
              ) : (
                ' a lower role'
              )}
              , so the request would be refused. The form is left visible so the contract is
              readable rather than hidden.
            </div>
          </div>
        )}

        {canWrite === null && (
          <div className="flex items-start gap-2 p-3 rounded-lg border border-slate-200 bg-slate-50">
            <Icon name="information-circle" className="w-4 h-4 text-slate-400 mt-0.5 flex-shrink-0" />
            <div className="text-xs text-slate-600">
              <span className="font-medium text-slate-700">Role not read.</span> The signed-in
              session could not be established, so whether this write is permitted is unknown
              rather than allowed. If the route refuses it, the reason will be shown verbatim.
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-slate-100 bg-slate-50/60">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!titleOk || busy || blocked}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {busy ? (
            <Icon name="spinner" className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Icon name="plus" className="w-3.5 h-3.5" />
          )}
          {busy ? 'Recording…' : 'Record change'}
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// The second write: PATCH /operations/changes/{id}
// =============================================================================

/**
 * The transition buttons for ONE record.
 *
 * Only the transitions legal from `record.status` are rendered. A terminal or unrecognised
 * status renders a muted sentence instead of a disabled button, because a greyed-out "Approve"
 * on a rejected change invites a reader to wonder what permission they are missing when the
 * answer is "this record is finished".
 *
 * `stopPropagation` on both the click and the keydown is load-bearing: in the change-log table
 * these sit inside a `<tr role="button">` (see `rowButtonProps`), so without it every press
 * would ALSO toggle the detail drawer behind the dialog.
 */
function TransitionButtons({
  record,
  canWrite,
  busy,
  onPick,
}: {
  record: OpsChangeRecord;
  /** `/users/me`'s own `can_deploy` (role >= OPERATOR). `null` when the role could not be read. */
  canWrite: boolean | null;
  /** A transition on THIS record is in flight. */
  busy: boolean;
  onPick: (to: OpsChangeStatus) => void;
}) {
  const legal = legalTransitions(record.status);

  if (legal.length === 0) {
    const terminal = record.status === 'rejected' || record.status === 'rolled_back';
    return (
      <span className="text-[10px] text-slate-400 whitespace-nowrap">
        {terminal
          ? `${statusConfig(record.status).label} is terminal`
          : 'no transition defined for this status'}
      </span>
    );
  }

  // `canWrite === false` disables rather than hides, for the same reason the create form stays
  // on screen when the role cannot write: a visible control with a stated requirement teaches
  // more than an absent one. `null` (identity unread) is left ENABLED - unknown is not denied,
  // and if the route refuses it the reason is shown verbatim.
  const blocked = canWrite === false;

  return (
    <span className="inline-flex items-center gap-1.5">
      {legal.map(to => {
        const action = TRANSITION_ACTIONS[to];
        return (
          <button
            key={to}
            type="button"
            disabled={blocked || busy}
            title={
              blocked
                ? 'This transition requires the OPERATOR role, which this session does not have.'
                : reasonRequired(to)
                  ? `Records ${statusConfig(record.status).label} → ${statusConfig(to).label} on this change. A reason is required.`
                  : `Records ${statusConfig(record.status).label} → ${statusConfig(to).label} on this change.`
            }
            onClick={e => {
              e.stopPropagation();
              onPick(to);
            }}
            onKeyDown={e => e.stopPropagation()}
            className={`inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium rounded border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${action.tone}`}
          >
            <Icon
              name={busy ? 'spinner' : action.icon}
              className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`}
            />
            {action.label}
          </button>
        );
      })}
    </span>
  );
}

/**
 * The confirm step for a transition.
 *
 * Every transition goes through this, not just the two that need a reason. Three reasons:
 * the write is an audit row and a one-click audit row is too easy to fire by accident; the
 * optional-reason transitions are more useful WITH a reason than without; and it is the one
 * place where the copy can state what the transition does and does not cause before it
 * happens, rather than after.
 *
 * The submit button is disabled until a required reason is non-empty, which mirrors the
 * backend's 422 instead of discovering it.
 */
function TransitionDialog({
  record,
  to,
  reason,
  onReasonChange,
  busy,
  actor,
  onConfirm,
  onCancel,
}: {
  record: OpsChangeRecord;
  to: OpsChangeStatus;
  reason: string;
  onReasonChange: (value: string) => void;
  busy: boolean;
  /** The identity the audit line will actually carry, or null when it will say 'unknown'. */
  actor: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const needsReason = reasonRequired(to);
  const reasonOk = !needsReason || reason.trim().length > 0;
  const action = TRANSITION_ACTIONS[to];

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${action.label} change ${record.id}`}
        className="bg-white rounded-xl shadow-xl max-w-lg w-full max-h-[85vh] overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-slate-100">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-slate-900">{action.label}</h3>
            <span className="text-[10px] font-mono text-slate-400">
              PATCH /operations/changes/{record.id}
            </span>
          </div>
          <div className="mt-2 flex items-center gap-2 flex-wrap">
            <span className="font-mono text-[10px] text-slate-400">{record.id}</span>
            <StatusBadge status={record.status} />
            <Icon name="arrow-right" className="w-3 h-3 text-slate-400" />
            <StatusBadge status={to} />
          </div>
          <div className="text-sm font-medium text-slate-900 mt-2">{record.title}</div>
        </div>

        <div className="px-5 py-4 space-y-4">
          <div>
            <label
              htmlFor="chg-transition-reason"
              className="block text-[10px] font-semibold text-slate-500 uppercase mb-1"
            >
              Reason{' '}
              <span className="text-slate-400 normal-case font-normal">
                {needsReason ? '(required)' : '(optional, and recorded when given)'}
              </span>
            </label>
            <textarea
              id="chg-transition-reason"
              value={reason}
              onChange={e => onReasonChange(e.target.value)}
              rows={3}
              placeholder={
                needsReason
                  ? 'Why this change is being ' +
                    (to === 'rejected' ? 'rejected' : 'rolled back')
                  : 'Anything the audit line should carry'
              }
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {needsReason && (
              <p className="text-[10px] text-slate-400 mt-1">
                The store rejects an empty reason on this transition. An unexplained{' '}
                {to === 'rejected' ? 'rejection' : 'rollback'} is an audit row nobody can read
                later.
              </p>
            )}
          </div>

          {/* Stated before the write rather than discovered in the notes afterwards. */}
          <div className="flex items-start gap-2 p-3 rounded-lg border border-slate-200 bg-slate-50">
            <Icon name="user" className="w-4 h-4 text-slate-400 mt-0.5 flex-shrink-0" />
            <div className="text-xs text-slate-600">
              {actor ? (
                <>
                  <span className="font-medium text-slate-700">Recorded as</span>{' '}
                  <span className="font-mono text-[11px]">{actor}</span>. This route reads the
                  identity header, so that is what the audit line on this record will carry.
                </>
              ) : (
                <>
                  <span className="font-medium text-slate-700">
                    This transition will be attributed to{' '}
                    <span className="font-mono text-[11px]">unknown</span>.
                  </span>{' '}
                  No identity is set in this browser, so the store records the literal string
                  rather than a plausible-looking name.
                </>
              )}
            </div>
          </div>

          <div className="p-3 rounded-lg border border-slate-200 bg-slate-50 text-[11px] text-slate-500 space-y-1">
            <p>
              <span className="font-medium text-slate-600">What this does:</span> sets{' '}
              <span className="font-mono text-[10px]">status</span> to{' '}
              <span className="font-mono text-[10px]">{to}</span> and appends an audit line to
              the record's notes naming the actor, the old and new status, and the reason.
            </p>
            <p>
              <span className="font-medium text-slate-600">What it does not do:</span>{' '}
              {to === 'deployed'
                ? 'it does not deploy anything - no pipeline is triggered, and no deployment id is attached.'
                : to === 'rolled_back'
                  ? 'it does not roll anything back - the platform has no rollback mechanism, so this records that a rollback happened elsewhere.'
                  : 'nobody is notified and nothing is routed to an approver; no approval store exists.'}
            </p>
            {/* The response is a bare record with no store triple and the service falls back to
                an in-process list when the put fails, so durability cannot be claimed here. */}
            <p>
              The response carries no store provenance, so a successful transition is not proof
              the row reached DynamoDB. The change log's own badge, on the page behind this
              dialog, is the only honest statement of where its rows came from.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-slate-100 bg-slate-50/60">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!reasonOk || busy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {busy ? (
              <Icon name="spinner" className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Icon name={action.icon} className="w-3.5 h-3.5" />
            )}
            {busy ? 'Recording…' : action.label}
          </button>
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// KPI tile
// =============================================================================

/**
 * One KPI tile.
 *
 * `value === null` or `measured === false` renders an em dash in the muted variant. A measured
 * 0 is ALSO muted: a zero count is real information but it is not an achievement, and a 0 in
 * success green over an empty store reads as "we are perfect" when it means "we track
 * nothing". `warnAbove` is the only path to a non-neutral colour and it only ever fires above
 * a threshold, so an idle value never shows an alarm.
 */
function OpsStat({
  label,
  icon,
  loading,
  measured,
  value,
  format,
  sub,
  unmeasuredSub,
  warnAbove,
}: {
  label: string;
  icon: IconName;
  loading: boolean;
  measured: boolean;
  value: number | null;
  format?: (n: number) => string;
  sub: string;
  unmeasuredSub: string;
  warnAbove?: number;
}) {
  // Collapse "still loading", "not measured" and "no denominator" into one null. They differ
  // only in the sub-caption; all three must render the em dash, never a number.
  const shown: number | null = loading || !measured ? null : value;
  const variant: StatCardVariant =
    shown === null ? 'muted' : warnAbove !== undefined && shown > warnAbove ? 'warning' : 'muted';

  return (
    <StatCard
      label={label}
      value={shown === null ? NOT_RECORDED : format ? format(shown) : String(shown)}
      variant={variant}
      sub={loading ? 'reading…' : shown === null ? unmeasuredSub : sub}
      icon={<Icon name={icon} className={`w-4 h-4 ${shown === null ? 'text-slate-300' : 'text-slate-400'}`} />}
    />
  );
}

// =============================================================================
// Main Component
// =============================================================================

type TabView = 'log' | 'calendar' | 'approvals' | 'policies';
type DateRange = 'today' | 'week' | 'month';

/**
 * The endpoint takes a trailing `days` window only (default 30, and the client maps
 * `dateRange` to 1 / 7 / 30). There is deliberately no "All Time" option: the old one sent no
 * parameter, which the backend answered with its 30-day default, so the label was a lie.
 */
const DATE_RANGES: { id: DateRange; label: string; window: string }[] = [
  { id: 'today', label: 'Last 24 hours', window: 'the last 24 hours' },
  { id: 'week', label: 'Last 7 days', window: 'the last 7 days' },
  { id: 'month', label: 'Last 30 days', window: 'the last 30 days' },
];

/** Fields the change log genuinely does not carry, named instead of invented. */
const UNRECORDED_FIELDS = [
  'Multi-step approval chain (only a single approver id is stored)',
  'Execution log',
  'Configuration diff (before / after)',
  'Related incidents',
  'Compliance-impact assessment',
  'Testing required / testing passed',
  'Whether a rollback is still available (only whether one happened)',
];

export default function ChangeManagement() {
  const [selectedChange, setSelectedChange] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabView>('log');

  // The create form: the write that is the only reason this tab ever holds a row.
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  // One notice for BOTH writes. They share a banner because a reader cares what happened to
  // the last thing they pressed, not which endpoint it was.
  const [writeNotice, setWriteNotice] = useState<WriteNotice | null>(null);

  // The pending transition, held at page level rather than per row: the same record can be on
  // screen twice (change log and Pending Changes), and two independent copies of "are you
  // sure" is two chances to fire the write twice. `transitioningId` also drives the per-row
  // spinner, so a row being written is visibly busy wherever it appears.
  const [transition, setTransition] = useState<{ record: OpsChangeRecord; to: OpsChangeStatus } | null>(null);
  const [transitionReason, setTransitionReason] = useState('');
  const [transitioningId, setTransitioningId] = useState<string | null>(null);

  // `can_deploy` is /users/me's OWN computation of `role >= OPERATOR` (users.py:83), which is
  // the gate `POST /operations/changes` is behind. Read the flag rather than comparing
  // `role_level` to a number hardcoded here, so the two cannot drift apart. `user === null`
  // means the identity read failed: unknown, NOT permitted and NOT denied.
  const { user } = useUser();
  const canWrite: boolean | null = user ? !!user.can_deploy : null;

  // Filters. Only `dateRange` reaches the wire; type, status and requester are applied in the
  // browser to the loaded page (the endpoint has no such parameters) and the table footer says
  // so, because a client-side filter does not shrink the server's window total.
  const [filterType, setFilterType] = useState<string>('all');
  const [filterStatus, setFilterStatus] = useState<string>('all');
  const [filterRequester, setFilterRequester] = useState<string>('all');
  const [filterDateRange, setFilterDateRange] = useState<DateRange>('month');

  // Memoised so the hook's effect does not see a new object identity on every render. Passing
  // the literal inline re-ran useChanges' effect every render, which called setLoading(true)
  // each pass and strobed this tab between skeleton and content roughly every 400ms with no
  // network traffic at all. The hook also depends on the primitives now, so either side alone
  // prevents the loop - this one is kept because rebuilding the object on every render is
  // wasteful anyway.
  const changeFilters = useMemo(
    () => ({
      type: filterType !== 'all' ? filterType : undefined,
      status: filterStatus !== 'all' ? filterStatus : undefined,
      dateRange: filterDateRange,
    }),
    [filterType, filterStatus, filterDateRange],
  );

  const changesRead = useChanges(changeFilters);
  const approvalsRead = usePendingApprovals();

  const records = changesRead.records;
  const pendingRecords = approvalsRead.records;
  const windowLabel = DATE_RANGES.find(r => r.id === filterDateRange)?.window ?? 'the selected window';

  /** True when the window holds more records than this page loaded, so page-scoped derivations
   *  must say they are page-scoped rather than implying they cover the window. */
  const pageScoped = changesRead.measured && changesRead.total > records.length;
  const scopeSub = pageScoped ? `on the loaded page` : `in ${windowLabel}`;

  const kpis = useMemo(() => {
    const deployed = records.filter(r => r.status === 'deployed');
    // `rollback_at` is set only when a rollback actually happened; `status: rolled_back` is the
    // terminal state. Either is evidence, so count the union rather than trusting one field.
    const rolledBack = records.filter(r => r.status === 'rolled_back' || !!r.rollback_at);
    const terminal = deployed.length + rolledBack.length;

    const leadTimes = deployed
      .map(r => {
        const from = utcMs(r.requested_at);
        const to = utcMs(r.deployed_at);
        return from !== null && to !== null && to >= from ? (to - from) / 86_400_000 : null;
      })
      .filter((v): v is number => v !== null);

    return {
      deployed: deployed.length,
      rolledBack: rolledBack.length,
      // No denominator means no rate. Never 0%.
      rollbackRate: terminal > 0 ? (rolledBack.length / terminal) * 100 : null,
      leadTimeDays:
        leadTimes.length > 0 ? leadTimes.reduce((sum, v) => sum + v, 0) / leadTimes.length : null,
      leadTimeSamples: leadTimes.length,
    };
  }, [records]);

  const filteredRecords = useMemo(
    () =>
      records.filter(r => {
        if (filterType !== 'all' && r.change_type !== filterType) return false;
        if (filterStatus !== 'all' && r.status !== filterStatus) return false;
        if (filterRequester !== 'all' && r.requested_by !== filterRequester) return false;
        return true;
      }),
    [records, filterType, filterStatus, filterRequester],
  );

  const requesters = useMemo(
    () => [...new Set(records.map(r => r.requested_by).filter(Boolean))].sort(),
    [records],
  );

  /** Forward-dated changes, derived from real `scheduled_at` values only. */
  const scheduled = useMemo(() => {
    const now = Date.now();
    return records
      .filter(r => {
        const at = utcMs(r.scheduled_at);
        return at !== null && at >= now;
      })
      .sort((a, b) => (utcMs(a.scheduled_at) ?? 0) - (utcMs(b.scheduled_at) ?? 0));
  }, [records]);

  // A record opened from the approval queue may not be on the loaded change-log page, so look
  // in both lists - and remember WHICH list answered. The drawer badge must describe that one
  // read, not OR two of them together: a list of unpersisted in-memory rows (`live: false`
  // with rows present) has to degrade to Demo even while the other read is genuinely live.
  const selectedData: OpsChangeRecord | null = useMemo(() => {
    if (!selectedChange) return null;
    return (
      records.find(r => r.id === selectedChange) ??
      pendingRecords.find(r => r.id === selectedChange) ??
      null
    );
  }, [selectedChange, records, pendingRecords]);
  const selectedIsFromLog = !!selectedChange && records.some(r => r.id === selectedChange);
  const selectedMeasured = selectedIsFromLog ? changesRead.measured : approvalsRead.measured;

  // The page badge COUNTS its sources. It must never OR them: one measured source beside one
  // failed one is not a live page.
  const measuredSources = [changesRead, approvalsRead].filter(r => !r.loading && r.measured).length;
  const totalSources = 2;

  const filtersActive = filterType !== 'all' || filterStatus !== 'all' || filterRequester !== 'all';

  const refreshAll = () => {
    changesRead.refresh();
    approvalsRead.refresh();
  };

  /**
   * Create one change record.
   *
   * Three things this deliberately does NOT do.
   *
   * It does not patch the row into `records` optimistically: what is on screen stays whatever
   * the store reports, so both reads are refetched instead. A row that does not come back is a
   * row that is not there.
   *
   * It does not claim durability. The 201 body is a bare `ChangeRecord` with no
   * live/source/note triple to classify (unlike the alert writes, which is why `classifyWrite`
   * has no equivalent here), and `create_change` inserts into an in-process list when the
   * DynamoDB put fails. So the confirmation reports an id and points at the log's own badge.
   *
   * It does not translate the payload. `governOperationsApi.createChange` owns the
   * `type` -> `change_type` / `agent_id` -> `affected_agents` mapping and the required
   * `requested_by`; duplicating that here is how the 422 came back last time.
   */
  const handleCreate = async (payload: ChangeCreateRequest) => {
    setCreating(true);
    setWriteNotice(null);
    try {
      const created = await governOperationsApi.createChange(payload);
      const filterCaveat = filtersActive
        ? ' A type, status or requester filter is active in the browser, so it may not be listed until you widen it.'
        : '';
      setWriteNotice({
        kind: 'recorded',
        headline: `Recorded ${created.id}.`,
        detail:
          'The response carries no store triple, so this is not proof the row reached DynamoDB - ' +
          'the change log badge below states where the rows it returns came from. The log and the ' +
          'approval queue have been refetched; a just-written row can take a moment to appear in a ' +
          'query, so use Refresh if it is missing.' +
          filterCaveat,
      });
      setShowCreate(false);
      refreshAll();
    } catch (e) {
      const { status, detail } = httpErrorInfo(e);
      if (status === 403) {
        setWriteNotice({
          kind: 'refused',
          headline: 'Refused: this route requires the OPERATOR role.',
          detail: `Nothing was written. The store reported: ${detail}`,
        });
      } else if (status === 422) {
        setWriteNotice({
          kind: 'failed',
          headline: 'The store rejected the payload.',
          detail: `Nothing was written, and this is a contract mismatch to fix in the API client, not bad input: ${detail}`,
        });
      } else {
        setWriteNotice({
          kind: 'failed',
          headline: 'The change was not recorded.',
          detail: `${detail} Treat the log below as unchanged, not as containing this change.`,
        });
      }
    } finally {
      setCreating(false);
    }
  };

  /** Open the confirm dialog for one transition. The reason starts empty every time - carrying
   *  the previous one over is how a rejection reason ends up attached to an approval. */
  const openTransition = (record: OpsChangeRecord, to: OpsChangeStatus) => {
    setTransitionReason('');
    setTransition({ record, to });
  };

  /**
   * Move one change to another status.
   *
   * Same three refusals as the create, plus the one this route adds: a 409 means the
   * transition was illegal from the record's CURRENT status, which on a correct UI can only
   * happen because the page is stale - somebody else moved the row since it was loaded. That
   * is reported as its own kind, with the store's detail (which names both statuses) verbatim,
   * and it triggers a refetch so the row on screen stops being wrong.
   *
   * Nothing is patched optimistically here, for the same reason the create does not: what is on
   * screen stays whatever the store reports. A transition that does not come back did not
   * happen.
   */
  const handleTransition = async () => {
    if (!transition) return;
    const { record, to } = transition;
    const reason = transitionReason.trim();
    // Mirrors the backend's 422 rather than discovering it. The dialog's submit is already
    // disabled for this case; this is the second lock, because the two must not drift.
    if (reasonRequired(to) && reason.length === 0) return;

    setTransitioningId(record.id);
    setWriteNotice(null);
    try {
      // `actor` is deliberately not sent: this route reads the `x-user-email` header the
      // request interceptor attaches, so passing one would create a second source of truth for
      // the same audit line.
      const updated = await governOperationsApi.updateChangeStatus(record.id, {
        status: to,
        reason,
      });
      setTransition(null);
      setWriteNotice({
        kind: 'recorded',
        headline: `${updated.id} is now ${statusConfig(updated.status).label.toLowerCase()}.`,
        detail:
          `Recorded ${statusConfig(record.status).label} → ${statusConfig(to).label} with an audit ` +
          'line on the record. The response carries no store triple, so this is not proof the ' +
          'row reached DynamoDB - the change log badge below states where the rows it returns ' +
          'came from. Nothing was deployed, rolled back or routed to anyone.',
      });
      refreshAll();
    } catch (e) {
      const { status, detail } = httpErrorInfo(e);
      if (status === 403) {
        setWriteNotice({
          kind: 'refused',
          headline: 'Refused: this transition requires the OPERATOR role.',
          detail: `The change is unchanged. The store reported: ${detail}`,
        });
      } else if (status === 409) {
        setWriteNotice({
          kind: 'conflict',
          headline: 'That transition is not legal from this change’s current status.',
          detail:
            `Nothing was written. The store reported: ${detail} This page was showing a status ` +
            'the record no longer has, so it has been reloaded.',
        });
        setTransition(null);
        refreshAll();
      } else if (status === 404) {
        setWriteNotice({
          kind: 'failed',
          headline: 'The store has no change with that id.',
          detail:
            `Nothing was written: ${detail} A row created while the backend was falling back to ` +
            'its in-process list does not survive a restart, which is one way a listed change ' +
            'can stop existing.',
        });
        setTransition(null);
        refreshAll();
      } else if (status === 422) {
        setWriteNotice({
          kind: 'failed',
          headline: 'The store rejected the transition payload.',
          detail: `Nothing was written, and this is a contract mismatch to fix in the API client, not bad input: ${detail}`,
        });
      } else {
        setWriteNotice({
          kind: 'failed',
          headline: 'The transition was not recorded.',
          detail: `${detail} Treat the status on screen as unchanged.`,
        });
      }
    } finally {
      setTransitioningId(null);
    }
  };

  /** Opening the form from any tab lands the operator where the result will show up. */
  const openCreate = () => {
    setActiveTab('log');
    setShowCreate(true);
  };

  const tabs: { id: TabView; label: string; icon: IconName; badge: number | null }[] = [
    {
      id: 'log',
      label: 'Change Log',
      icon: 'clipboard-list',
      badge: changesRead.measured ? changesRead.total : null,
    },
    { id: 'calendar', label: 'Calendar', icon: 'calendar', badge: null },
    {
      // "Awaiting Approval" was the old label and it promised something the platform cannot
      // do: nothing here can approve. The tab lists what `/changes/pending` returns - records
      // whose status is `pending` - so it is named for that instead.
      id: 'approvals',
      label: 'Pending Changes',
      icon: 'inbox-stack',
      badge: approvalsRead.measured ? approvalsRead.total : null,
    },
    { id: 'policies', label: 'Policies', icon: 'document-check', badge: null },
  ];

  return (
    <div className="space-y-6">
      {/* Source ledger - counted, never ORed */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-[11px] text-slate-500">
          {changesRead.loading || approvalsRead.loading
            ? 'Reading operations store…'
            : `${measuredSources} of ${totalSources} data sources measured · 2 panels have no backing store`}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-[10px] text-slate-500">
            Change log
            <SourceBadge
              prov={changesRead}
              loading={changesRead.loading}
              source="operations store"
              api="GET /operations/changes"
            />
          </span>
          <span className="inline-flex items-center gap-1.5 text-[10px] text-slate-500">
            Approval queue
            <SourceBadge
              prov={approvalsRead}
              loading={approvalsRead.loading}
              source="operations store"
              api="GET /operations/changes/pending"
            />
          </span>
          <button
            type="button"
            onClick={refreshAll}
            disabled={changesRead.loading || approvalsRead.loading}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <Icon
              name="arrow-path"
              className={`w-3.5 h-3.5 ${changesRead.loading || approvalsRead.loading ? 'animate-spin' : ''}`}
            />
            Refresh
          </button>
          {/* The create write. Offered even when the role cannot write: the form states
              the OPERATOR requirement and disables its own submit, which is more use than a
              control that is simply absent. Never disabled while the form is open - the form
              lives on the Change Log tab, so from any other tab the press has to navigate. */}
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors"
          >
            <Icon name="plus" className="w-3.5 h-3.5" />
            Record a change
          </button>
        </div>
      </div>

      {/* Write outcome, for BOTH writes. Page-level so a refusal, conflict or failure is not
          hidden by a tab switch - a transition can be started from the Pending tab and the
          drawer as well as from the log. */}
      {writeNotice && (
        <WriteNoticeBanner notice={writeNotice} onDismiss={() => setWriteNotice(null)} />
      )}

      {/* KPI Row */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <OpsStat
          label="Changes in Window"
          icon="calendar"
          loading={changesRead.loading}
          measured={changesRead.measured}
          value={changesRead.total}
          sub={`recorded in ${windowLabel}`}
          unmeasuredSub="not measured"
        />
        {/* Still not "Awaiting Approval": a pending record is not waiting on a queue anybody
            watches - it is waiting for a human to notice it and move the column by hand.
            `warnAbove={0}` is unchanged - amber above zero, and still never a success or danger
            colour. */}
        <OpsStat
          label="Pending Changes"
          icon="clock"
          loading={approvalsRead.loading}
          measured={approvalsRead.measured}
          value={approvalsRead.total}
          sub="status pending, movable by an operator"
          unmeasuredSub="not measured"
          warnAbove={0}
        />
        <OpsStat
          label="Deployed"
          icon="rocket-launch"
          loading={changesRead.loading}
          measured={changesRead.measured}
          value={kpis.deployed}
          sub={scopeSub}
          unmeasuredSub="not measured"
        />
        <OpsStat
          label="Rolled Back"
          icon="arrow-path"
          loading={changesRead.loading}
          measured={changesRead.measured}
          value={kpis.rolledBack}
          sub={scopeSub}
          unmeasuredSub="not measured"
          warnAbove={0}
        />
        <OpsStat
          label="Rollback Rate"
          icon="chart-bar"
          loading={changesRead.loading}
          measured={changesRead.measured}
          value={kpis.rollbackRate}
          format={n => `${n.toFixed(1)}%`}
          sub={`of ${kpis.deployed + kpis.rolledBack} finished change(s)`}
          unmeasuredSub="no finished change to divide by"
          warnAbove={10}
        />
        <OpsStat
          label="Lead Time"
          icon="bolt"
          loading={changesRead.loading}
          measured={changesRead.measured}
          value={kpis.leadTimeDays}
          format={n => `${n.toFixed(1)}d`}
          sub={`mean request → deploy, ${kpis.leadTimeSamples} sample(s)`}
          unmeasuredSub="no change carries both a request and a deploy time"
        />
      </div>

      {/* Tab Navigation */}
      <div className="flex items-center gap-1 border-b border-slate-200">
        {tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-2 px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              activeTab === tab.id
                ? 'border-blue-600 text-blue-600'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <Icon name={tab.icon} className="w-4 h-4" />
            {tab.label}
            {tab.badge !== null && tab.badge > 0 && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600">
                {tab.badge}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* ───────────────────────── Change Log ───────────────────────── */}
      {activeTab === 'log' && (
        <div className="space-y-4">
          {showCreate && (
            <ChangeCreateForm
              busy={creating}
              canWrite={canWrite}
              roleLabel={user?.role ?? null}
              onSubmit={handleCreate}
              onCancel={() => setShowCreate(false)}
            />
          )}

          {/* On screen wherever a transition control is, so the Move Status column below cannot
              be read as an approval queue. */}
          <StatusTransitionNotice />

          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label="Filter by type"
              value={filterType}
              onChange={e => setFilterType(e.target.value)}
              className="px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="all">All Types</option>
              {Object.entries(TYPE_CONFIG).map(([key, config]) => (
                <option key={key} value={key}>
                  {config.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by status"
              value={filterStatus}
              onChange={e => setFilterStatus(e.target.value)}
              className="px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="all">All Statuses</option>
              {Object.entries(STATUS_CONFIG).map(([key, config]) => (
                <option key={key} value={key}>
                  {config.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by requester"
              value={filterRequester}
              onChange={e => setFilterRequester(e.target.value)}
              disabled={requesters.length === 0}
              className="px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50 disabled:text-slate-400"
            >
              <option value="all">
                {requesters.length === 0 ? 'No requesters recorded' : 'All Requesters'}
              </option>
              {requesters.map(r => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by date range"
              value={filterDateRange}
              onChange={e => setFilterDateRange(e.target.value as DateRange)}
              className="px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {DATE_RANGES.map(r => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
            <span className="text-[10px] text-slate-400">
              Only the date range is sent to the store; the rest filter the loaded page.
            </span>
          </div>

          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            {changesRead.loading ? (
              <div className="divide-y divide-slate-100">
                {[0, 1, 2].map(i => (
                  <div key={i} className="flex items-center gap-4 px-4 py-4 animate-pulse">
                    <div className="h-3 w-24 rounded bg-slate-200" />
                    <div className="h-3 w-20 rounded bg-slate-200" />
                    <div className="h-3 flex-1 rounded bg-slate-100" />
                    <div className="h-3 w-16 rounded bg-slate-200" />
                  </div>
                ))}
              </div>
            ) : records.length === 0 ? (
              <ProvenanceEmptyState
                prov={changesRead}
                icon="clipboard-list"
                subject="change has been recorded"
                windowPhrase={windowLabel}
                populatedBy="a change record written to the operations store - by an operator using 'Record a change' above, which is the only writer that exists today, or by the deployment pipeline posting to /operations/changes on a release."
              />
            ) : filteredRecords.length === 0 ? (
              <div className="flex flex-col items-center px-6 py-10 text-center">
                <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mb-3">
                  <Icon name="funnel" className="w-6 h-6 text-slate-400" />
                </div>
                <div className="text-sm font-medium text-slate-700">
                  No change on this page matches the filters
                </div>
                <p className="text-xs text-slate-500 max-w-md mt-1.5">
                  {records.length} record(s) were loaded and all were filtered out in the browser.
                  Widen the type, status or requester filter.
                </p>
              </div>
            ) : (
              <>
                <table className="w-full">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200">
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">ID</th>
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Type</th>
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Title</th>
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Affected</th>
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Requested By</th>
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Status</th>
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Risk</th>
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Requested</th>
                      {/* Named for what the route does. Not "Approval" - see StatusTransitionNotice. */}
                      <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Move Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRecords.map(change => {
                      const affected = [...change.affected_services, ...change.affected_agents];
                      return (
                        <tr
                          key={change.id}
                          {...rowButtonProps(
                            () => setSelectedChange(selectedChange === change.id ? null : change.id),
                            `View change ${change.id}: ${change.title}`,
                          )}
                          className={`border-b border-slate-100 cursor-pointer transition-colors focus:outline-none focus:bg-blue-50/50 ${
                            selectedChange === change.id ? 'bg-blue-50' : 'hover:bg-slate-50'
                          }`}
                        >
                          <td className="px-4 py-3">
                            <span className="font-mono text-xs text-slate-600">{change.id}</span>
                          </td>
                          <td className="px-4 py-3">
                            <ChangeTypeBadge type={change.change_type} />
                          </td>
                          <td className="px-4 py-3">
                            <div className="text-sm font-medium text-slate-900 max-w-xs truncate">
                              {change.title}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            {affected.length === 0 ? (
                              <span className="text-xs text-slate-400">not recorded</span>
                            ) : (
                              <span className="text-xs text-slate-600 font-mono">
                                {affected.slice(0, 2).join(', ')}
                                {affected.length > 2 ? ` +${affected.length - 2}` : ''}
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-sm text-slate-600">
                            {change.requested_by || <span className="text-slate-400">not recorded</span>}
                          </td>
                          <td className="px-4 py-3">
                            <StatusBadge status={change.status} />
                          </td>
                          <td className="px-4 py-3">
                            <RiskBadge risk={change.risk_level} />
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">
                            {fmtDateTime(change.requested_at)}
                          </td>
                          <td className="px-4 py-3">
                            <TransitionButtons
                              record={change}
                              canWrite={canWrite}
                              busy={transitioningId === change.id}
                              onPick={to => openTransition(change, to)}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div className="px-4 py-2.5 border-t border-slate-100 text-[11px] text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>
                    {filteredRecords.length} shown of {records.length} loaded
                  </span>
                  <span className="text-slate-300">|</span>
                  <span>
                    {changesRead.measured
                      ? `${changesRead.total} recorded in ${windowLabel}`
                      : 'window total not measured'}
                  </span>
                  {pageScoped && (
                    <>
                      <span className="text-slate-300">|</span>
                      <span>
                        page {changesRead.page} of {changesRead.pageSize}-record pages; this view
                        requests the first page only
                      </span>
                    </>
                  )}
                  {filtersActive && (
                    <>
                      <span className="text-slate-300">|</span>
                      <span>
                        type, status and requester are applied in the browser, so they do not
                        shrink the window total
                      </span>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ───────────────────────── Calendar ───────────────────────── */}
      {activeTab === 'calendar' && (
        <div className="grid grid-cols-1 lg:grid-cols-[2fr_1fr] gap-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <Icon name="calendar" className="w-4 h-4 text-slate-400" />
                Scheduled Changes
              </h3>
              <SourceBadge
                prov={changesRead}
                loading={changesRead.loading}
                source="operations store"
                api="GET /operations/changes"
              />
            </div>
            {changesRead.loading ? (
              <div className="p-5 space-y-3">
                {[0, 1].map(i => (
                  <div key={i} className="h-16 rounded-lg bg-slate-100 animate-pulse" />
                ))}
              </div>
            ) : scheduled.length === 0 ? (
              <>
                <ProvenanceEmptyState
                  prov={changesRead}
                  icon="calendar"
                  subject="change is scheduled ahead"
                  populatedBy="a change record carrying a future scheduled_at. 'Record a change' cannot set one - the API client does not send that field - so a change created here will appear in the log and never on this calendar. Conflict detection is not shown because the store records no maintenance windows to conflict with."
                />
                {changesRead.measured && records.length > 0 && (
                  <div className="px-5 pb-5 text-[11px] text-slate-400 text-center">
                    {records.length} record(s) were loaded and none is scheduled in the future.
                  </div>
                )}
              </>
            ) : (
              <div className="p-5 space-y-3">
                <p className="text-[11px] text-slate-500">
                  Derived from change records requested within {windowLabel}. A change requested
                  before that window is not listed here even if it is scheduled ahead.
                </p>
                {scheduled.map(change => (
                  <button
                    key={change.id}
                    type="button"
                    onClick={() => setSelectedChange(change.id)}
                    className="w-full text-left p-3 rounded-lg border border-slate-200 bg-slate-50/50 hover:bg-slate-50 transition-colors"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[10px] text-slate-400">{change.id}</span>
                        <ChangeTypeBadge type={change.change_type} />
                      </div>
                      <div className="flex items-center gap-2">
                        <RiskBadge risk={change.risk_level} />
                        <StatusBadge status={change.status} />
                      </div>
                    </div>
                    <div className="text-sm font-medium text-slate-900">{change.title}</div>
                    <div className="text-xs text-slate-500 mt-1 flex items-center gap-1">
                      <Icon name="calendar" className="w-3.5 h-3.5" />
                      {fmtDateTime(change.scheduled_at)}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <NotIntegratedPanel
            icon="no-symbol"
            title="Freeze Periods"
            missing="No change-freeze calendar exists in this platform: there is no store for freeze windows and no endpoint that reads or writes them, so no blackout period can be asserted or denied."
            populatedBy="a change-freeze store, or a read-through to the change-management system of record that owns the earnings, release and holiday blackout calendars."
            api="change-freeze calendar (no endpoint)"
          />
        </div>
      )}

      {/* ───────────────────────── Awaiting Approval ───────────────────────── */}
      {activeTab === 'approvals' && (
        <div className="space-y-4">
          <StatusTransitionNotice />

          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <Icon name="inbox-stack" className="w-4 h-4 text-slate-400" />
                Changes With Status Pending
              </h3>
              <SourceBadge
                prov={approvalsRead}
                loading={approvalsRead.loading}
                source="operations store"
                api="GET /operations/changes/pending"
              />
            </div>

            {approvalsRead.loading ? (
              <div className="p-5 space-y-3">
                {[0, 1].map(i => (
                  <div key={i} className="h-20 rounded-lg bg-slate-100 animate-pulse" />
                ))}
              </div>
            ) : pendingRecords.length === 0 ? (
              // Deliberately NOT the old emerald "All changes have been reviewed" panel. Zero
              // pending over zero changes means nothing was ever submitted, not that a queue
              // was worked down, and a green tick on that is the most flattering possible
              // reading of an empty store.
              <ProvenanceEmptyState
                prov={approvalsRead}
                icon="inbox-stack"
                subject="change is waiting on a status decision"
                populatedBy="a change record created with status 'pending', which is what 'Record a change' writes. A record leaves this list when an operator moves it to approved or rejected - by hand, from here or from the change log. Nothing drains it automatically and nobody is notified that it has entries."
              />
            ) : (
              <div className="divide-y divide-slate-100">
                {pendingRecords.map(change => (
                  <div key={change.id} className="p-5">
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 mb-1 flex-wrap">
                          <span className="font-mono text-xs text-slate-400">{change.id}</span>
                          <ChangeTypeBadge type={change.change_type} />
                          <RiskBadge risk={change.risk_level} />
                          <StatusBadge status={change.status} />
                        </div>
                        <h4 className="text-base font-semibold text-slate-900">{change.title}</h4>
                        <p className="text-sm text-slate-600 mt-1">
                          {change.description || (
                            <span className="text-slate-400">No description recorded</span>
                          )}
                        </p>
                      </div>
                      <div className="flex-shrink-0 flex items-center gap-2">
                        <TransitionButtons
                          record={change}
                          canWrite={canWrite}
                          busy={transitioningId === change.id}
                          onPick={to => openTransition(change, to)}
                        />
                        <button
                          type="button"
                          onClick={() => setSelectedChange(change.id)}
                          className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                        >
                          Open record
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[10px] text-slate-400 uppercase">Requested By</div>
                        <div className="text-xs font-medium text-slate-900 mt-0.5">
                          {change.requested_by || <span className="text-slate-400">not recorded</span>}
                        </div>
                      </div>
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[10px] text-slate-400 uppercase">Requested</div>
                        <div className="text-xs font-medium text-slate-900 mt-0.5">
                          {fmtDateTime(change.requested_at)}
                        </div>
                      </div>
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[10px] text-slate-400 uppercase">Scheduled</div>
                        <div className="text-xs font-medium text-slate-900 mt-0.5">
                          {fmtDateTime(change.scheduled_at)}
                        </div>
                      </div>
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                        <div className="text-[10px] text-slate-400 uppercase">Approver</div>
                        <div className="text-xs font-medium text-slate-900 mt-0.5">
                          {change.approved_by || <span className="text-slate-400">none recorded</span>}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ───────────────────────── Policies ───────────────────────── */}
      {activeTab === 'policies' && (
        <NotIntegratedPanel
          icon="document-check"
          title="Change Policies"
          missing="No change-policy store exists in this platform. There is no endpoint that lists freeze schedules, auto-approval rules, required-approver rules or mandatory-testing rules, so none can be shown as active."
          populatedBy="a change-policy store, or a read-through to the change-management system of record. Guardrail and Cedar policies that DO exist are governed under Secure, not here."
          api="change-policy rules (no endpoint)"
        />
      )}

      {/* ───────────────────────── Detail Drawer ───────────────────────── */}
      <Drawer
        open={!!selectedData}
        onClose={() => setSelectedChange(null)}
        title={selectedData?.title || ''}
        subtitle={selectedData?.id}
        width="xl"
      >
        {selectedData && (
          <div className="space-y-6">
            <div className="flex items-center gap-2 flex-wrap">
              <ChangeTypeBadge type={selectedData.change_type} />
              <StatusBadge status={selectedData.status} />
              <RiskBadge risk={selectedData.risk_level} />
              <LiveDataBadge source="operations store" live={selectedMeasured} />
            </div>

            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase mb-2">Description</div>
              <p className="text-sm text-slate-700">
                {selectedData.description || (
                  <span className="text-slate-400">No description recorded</span>
                )}
              </p>
            </div>

            {/* People and identifiers */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-[10px] text-slate-400 uppercase">Requested By</div>
                <div className="text-sm font-medium text-slate-900">
                  {selectedData.requested_by || <span className="text-slate-400">{NOT_RECORDED}</span>}
                </div>
              </div>
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-[10px] text-slate-400 uppercase">Approved By</div>
                <div className="text-sm font-medium text-slate-900">
                  {selectedData.approved_by || <span className="text-slate-400">{NOT_RECORDED}</span>}
                </div>
              </div>
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-[10px] text-slate-400 uppercase">Deployed By</div>
                <div className="text-sm font-medium text-slate-900">
                  {selectedData.deployed_by || <span className="text-slate-400">{NOT_RECORDED}</span>}
                </div>
              </div>
              <div className="p-3 bg-slate-50 rounded-lg">
                <div className="text-[10px] text-slate-400 uppercase">Deployment ID</div>
                <div className="text-sm font-medium text-slate-900 font-mono truncate">
                  {selectedData.deployment_id || <span className="text-slate-400 font-sans">{NOT_RECORDED}</span>}
                </div>
              </div>
            </div>

            {/* Timeline - real timestamps only. An absent stage is an em dash, not a guess. */}
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase mb-2">Timeline</div>
              <div className="space-y-2">
                {(
                  [
                    { label: 'Requested', value: selectedData.requested_at, icon: 'pencil-square' as IconName },
                    { label: 'Scheduled', value: selectedData.scheduled_at, icon: 'calendar' as IconName },
                    { label: 'Deployed', value: selectedData.deployed_at, icon: 'rocket-launch' as IconName },
                    { label: 'Rolled back', value: selectedData.rollback_at, icon: 'arrow-uturn-left' as IconName },
                  ] as const
                ).map(stage => {
                  const recorded = utcMs(stage.value) !== null;
                  return (
                    <div
                      key={stage.label}
                      className={`flex items-center justify-between p-3 rounded-lg border ${
                        recorded ? 'border-slate-200 bg-white' : 'border-slate-100 bg-slate-50/60'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <Icon
                          name={stage.icon}
                          className={`w-4 h-4 ${recorded ? 'text-slate-500' : 'text-slate-300'}`}
                        />
                        <span className={`text-sm ${recorded ? 'text-slate-900' : 'text-slate-400'}`}>
                          {stage.label}
                        </span>
                      </div>
                      <span className={`text-xs ${recorded ? 'text-slate-600' : 'text-slate-400'}`}>
                        {recorded ? fmtDateTime(stage.value) : 'not recorded'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Blast radius */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <div className="text-[10px] font-semibold text-slate-500 uppercase mb-2">
                  Affected Services
                </div>
                {selectedData.affected_services.length === 0 ? (
                  <div className="text-xs text-slate-400">None recorded on this change</div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedData.affected_services.map(s => (
                      <span
                        key={s}
                        className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200"
                      >
                        {s}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <div className="text-[10px] font-semibold text-slate-500 uppercase mb-2">
                  Affected Agents
                </div>
                {selectedData.affected_agents.length === 0 ? (
                  <div className="text-xs text-slate-400">None recorded on this change</div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedData.affected_agents.map(a => (
                      <span
                        key={a}
                        className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200"
                      >
                        {a}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Notes */}
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase mb-2">Notes</div>
              {selectedData.notes ? (
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <p className="text-sm text-slate-700 whitespace-pre-wrap">{selectedData.notes}</p>
                </div>
              ) : (
                <div className="text-xs text-slate-400">No notes recorded</div>
              )}
            </div>

            {/* What this record does NOT contain. Named, not invented. */}
            <div className="p-4 rounded-lg border border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2 mb-2">
                <Icon name="information-circle" className="w-4 h-4 text-slate-400" />
                <div className="text-[10px] font-semibold text-slate-500 uppercase">
                  Not captured by the change log
                </div>
              </div>
              <p className="text-xs text-slate-600 mb-2">
                The operations change record stores the fields above and nothing else. These are
                absent from the store rather than empty on this change, so they are not rendered:
              </p>
              <ul className="space-y-1">
                {UNRECORDED_FIELDS.map(field => (
                  <li key={field} className="flex items-start gap-1.5 text-[11px] text-slate-500">
                    <Icon name="minus" className="w-3 h-3 mt-0.5 flex-shrink-0 text-slate-300" />
                    {field}
                  </li>
                ))}
              </ul>
            </div>

            {/* The transition controls, on the one surface that shows the whole record - including
                the notes the audit line is appended to. */}
            <div className="p-4 rounded-lg border border-slate-200 bg-white">
              <div className="text-[10px] font-semibold text-slate-500 uppercase mb-2">
                Move status
              </div>
              <TransitionButtons
                record={selectedData}
                canWrite={canWrite}
                busy={transitioningId === selectedData.id}
                onPick={to => openTransition(selectedData, to)}
              />
            </div>

            <StatusTransitionNotice />
          </div>
        )}
      </Drawer>

      {/* The confirm step for a transition. Rendered last so it sits above the drawer it can be
          opened from. */}
      {transition && (
        <TransitionDialog
          record={transition.record}
          to={transition.to}
          reason={transitionReason}
          onReasonChange={setTransitionReason}
          busy={transitioningId === transition.record.id}
          actor={plannedRequestedBy()}
          onConfirm={handleTransition}
          onCancel={() => setTransition(null)}
        />
      )}
    </div>
  );
}
