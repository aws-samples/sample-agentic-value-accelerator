/**
 * OnCallCenter - who is on call, the rotation behind it, and how a page would reach them.
 *
 * WHAT THIS TAB USED TO RENDER
 * ----------------------------
 * Six fabricated datasets: a named six-person roster with mobile numbers and Slack handles, a
 * generated seven-day rotation, four escalation policies with trigger conditions, six
 * notification channels every one of which was badged "Connected" with a masked integration
 * key, and a week of shift history that a Statistics tab reduced to an average response time
 * in success green. None of it was read from anywhere. The live account has ZERO shifts, ZERO
 * escalation policies and no paging integration configured, so every number here was invented
 * and the emerald "PagerDuty - Connected" dot was a claim about the reader's own paging setup
 * that nothing had checked.
 *
 * WHAT IT RENDERS NOW
 * -------------------
 * `useOnCall()`, `useEscalationPolicies()` and the two PagerDuty connector reads
 * (`governPagerDutyApi.status()` and `.schedules()`), and nothing else. No mock fallback, no
 * derived figure, no seeded row. Where the platform measures nothing, the tab says so in
 * muted slate; where a store answered with zero, it says that too - as a measured zero, not
 * as a failure.
 *
 * THE DISTINCTION THIS TAB EXISTS TO GET RIGHT
 * --------------------------------------------
 * `primary == null` covers two opposite situations and the old tab painted both as an
 * incident. `shifts_defined` (`CurrentOnCallResponse`, models/govern_operations.py:620)
 * separates them:
 *
 *   shifts_defined === 0    No rotation was EVER configured. Neutral slate, "connect a
 *                           rotation" copy. Nothing is scheduled, so nothing is uncovered:
 *                           this is NOT a paging incident and must never render red.
 *   shifts_defined  >  0    Rotations exist and none covers this hour. A REAL coverage gap.
 *                           Rose is correct - somebody meant to be on call and nobody is.
 *   shifts_defined === null The source cannot report a count (the PagerDuty path answers for
 *                           the current shift only), or the current-shift read failed.
 *                           Unknown, so an em-dash in muted slate. Never 0, never a colour.
 *
 * PAGERDUTY: READ, NOT INFERRED
 * -----------------------------
 * The Paging Channels tab used to decide PagerDuty's state from the ROTATION payload -
 * `current.source === 'pagerduty'` meant "answered", anything else meant "not the source of
 * this answer". That is an inference off another endpoint's provenance string, and it cannot
 * tell "no token is stored" from "a token IS stored and PagerDuty has refused it", which is
 * the state an operator most needs to see. It also cannot report a rotation count at all.
 *
 * It now reads the connector directly: `GET /govern/pagerduty/status` for `configured`,
 * `connected` and `auth_state` (five values, never collapsed), and
 * `GET /govern/pagerduty/schedules` for the rotation count - which is the read that answers
 * what `CurrentOnCallResponse.shifts_defined` deliberately cannot when the source is
 * PagerDuty, because /oncalls answers for the current shift only and returns null rather
 * than a 0 that would assert "no rotation exists". The backend's `detail`, `auth_detail` and
 * `note` sentences are quoted verbatim: they name the fix.
 *
 * The rotation read's own caveats are still rendered verbatim and separately.
 * `_fetch_current_oncall` (govern_operations_service.py) emits one of two when the answer is
 * not PagerDuty's: "Configure PAGERDUTY_API_KEY for live PagerDuty integration" when no key
 * is set, or "PagerDuty is configured but did not answer" when the call failed. Note that
 * `PAGERDUTY_API_KEY` and the `/govern/pagerduty/*` Secrets Manager credential are two
 * DIFFERENT connectors - so a count from one is never substituted for an unknown in the
 * other, and both are labelled with the source that answered.
 *
 * WHAT IS GONE BECAUSE NOTHING MEASURES IT
 * ----------------------------------------
 * Shift history and every response-time statistic derived from it: nothing in the platform
 * records a page, a response, or a completed shift, and `useOnCall().data.history` is a
 * permanent `[]` for that reason. The History tab now renders em-dashes and names what would
 * have to exist to fill them. OpsGenie / Slack / SMS / email paging state is unmeasured for
 * the same reason - no endpoint reports it - so those cards are muted and unbadged as live.
 * Policy create/edit/test are disabled: `/operations/oncall/policies` is read-only, and the
 * fake "Create Escalation Policy" modal that used to accept a name and a description and then
 * silently discard them has been deleted rather than left to look like a working form.
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons';
import StatCard, { type StatCardVariant } from '../StatCard';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import {
  useOnCall,
  useEscalationPolicies,
  type OnCallCurrentWire,
  type OnCallScheduleWire,
  type OnCallPersonWire,
  type OnCallPerson,
  type OnCallShift,
  type EscalationPolicyWire,
  type OpsReadProvenance,
} from './useOpsLiveData';
import {
  governPagerDutyApi,
  type MultiCloudConnectorStatus,
  type MultiCloudAuthState,
  type PagerDutySchedulesResponse,
} from '../../../api/client';

type TabId = 'current' | 'schedule' | 'policies' | 'channels' | 'history';

/**
 * The reads this tab COUNTS for its page badge. It never ORs them.
 *
 * Three, not two: the rotation read, the escalation-policy read, and
 * `GET /govern/pagerduty/schedules`. All three carry a `live` / `source` / `note` triple, so
 * "measured" has the same meaning for each and the denominator is honest.
 *
 * `GET /govern/pagerduty/status` is deliberately NOT in this denominator. It is a connector
 * status with no `live` flag at all (see `governPagerDutyApi` in api/client.ts): it answers
 * `configured` and `connected`, which are presence and acceptance, not a measurement of a
 * population. Counting it would either inflate the numerator for free — the read almost
 * always succeeds — or demand inventing a liveness rule the backend never stated.
 */
const SOURCE_TOTAL = 3;

// ============================================================================
// Helpers
// ============================================================================

/**
 * Parse a backend timestamp as UTC.
 *
 * The operations models serialise `datetime.utcnow()` with no offset, and `Date.parse` reads
 * an offset-less string as LOCAL time, so every shift boundary would move by the viewer's UTC
 * offset. useOpsLiveData.ts carries the same helper for the shapes it maps, but it is
 * module-private there, so this is a deliberate local copy rather than a second convention.
 */
function utcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const hasZone = /(?:Z|z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

function formatTimeRemaining(endMs: number): string {
  const diff = endMs - Date.now();
  if (diff <= 0) return 'ended';
  const hours = Math.floor(diff / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function formatDay(date: Date): string {
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** Display-only initials. Derived from the name, so it asserts nothing the name does not. */
function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0]?.toUpperCase() ?? '')
    .join('');
}

/** Render one stored value without claiming a type for it. */
function scalarText(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

/** The one glyph this tab uses for "not measured". Muted - never success, never alarm. */
function Unmeasured({ why }: { why: string }) {
  return (
    <span className="text-slate-400 cursor-help" title={why}>
      —
    </span>
  );
}

/** Inline "this section has no measured data, and here is why". */
function UnmeasuredNote({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-[11px] text-slate-500 flex items-start gap-2">
      <Icon name="information-circle" className="w-4 h-4 flex-shrink-0 mt-px text-slate-400" />
      <span>{children}</span>
    </div>
  );
}

type NoticeTone = 'neutral' | 'caution' | 'alarm';

const NOTICE_TONES: Record<
  NoticeTone,
  { wrap: string; icon: IconName; iconClass: string; title: string; body: string }
> = {
  neutral: {
    wrap: 'bg-slate-50/80 border-slate-200',
    icon: 'information-circle',
    iconClass: 'text-slate-400',
    title: 'text-slate-700',
    body: 'text-slate-500',
  },
  caution: {
    wrap: 'bg-amber-50 border-amber-200',
    icon: 'exclamation-triangle',
    iconClass: 'text-amber-500',
    title: 'text-amber-900',
    body: 'text-amber-800',
  },
  alarm: {
    wrap: 'bg-rose-50 border-rose-200',
    icon: 'exclamation-circle',
    iconClass: 'text-rose-500',
    title: 'text-rose-900',
    body: 'text-rose-800',
  },
};

function ReadNotice({
  tone,
  title,
  detail,
}: {
  tone: NoticeTone;
  title: string;
  detail?: string | null;
}) {
  const style = NOTICE_TONES[tone];
  return (
    <div className={`flex items-start gap-2 px-3 py-2 rounded-lg border ${style.wrap}`}>
      <Icon name={style.icon} className={`w-4 h-4 flex-shrink-0 mt-0.5 ${style.iconClass}`} />
      <div className="min-w-0">
        <div className={`text-[11px] font-semibold ${style.title}`}>{title}</div>
        {detail && <p className={`text-[11px] mt-0.5 leading-relaxed ${style.body}`}>{detail}</p>}
      </div>
    </div>
  );
}

interface Notice {
  tone: NoticeTone;
  title: string;
  detail: string | null;
}

/**
 * Turn one read's four-outcome provenance into at most one notice.
 *
 * `note` is rendered verbatim in every arm: it is the store's own words about what happened,
 * and paraphrasing it is how "a measured zero" became "no data" in the first place.
 */
function provenanceNotice(prov: OpsReadProvenance, subject: string): Notice | null {
  if (prov.state === 'rows') {
    // A caveat on a successful read still has to be said. No caveat means nothing to say.
    return prov.note ? { tone: 'caution', title: `Caveat on the ${subject} read`, detail: prov.note } : null;
  }
  if (prov.state === 'measured-empty') {
    return {
      tone: 'neutral',
      title: `The ${subject} store answered, and it is empty.`,
      detail: prov.note,
    };
  }
  if (prov.state === 'not-configured') {
    return { tone: 'neutral', title: `No store is configured for ${subject}.`, detail: prov.note };
  }
  return {
    tone: 'alarm',
    title: `Could not read ${subject}. That is unknown, not zero.`,
    detail: prov.note,
  };
}

// ============================================================================
// Coverage - the distinction this tab exists to get right
// ============================================================================

type Coverage =
  | { kind: 'covered' }
  | { kind: 'no-rotation' }
  | { kind: 'gap'; shifts: number }
  | { kind: 'unknown'; why: string };

function coverageOf(current: OnCallCurrentWire | null, shiftsDefined: number | null): Coverage {
  if (current === null) {
    return {
      kind: 'unknown',
      why:
        'The current-shift read did not complete, so who is on call right now is unknown. ' +
        'Unknown is not "nobody".',
    };
  }
  if (current.primary) return { kind: 'covered' };
  if (shiftsDefined === null) {
    return {
      kind: 'unknown',
      why:
        `This answer came from '${current.source}', which reports the current shift only and ` +
        'cannot say how many rotations exist. So an empty answer cannot be told apart from an ' +
        'unconfigured rotation, and neither is claimed.',
    };
  }
  // 0 means nobody ever configured a rotation: neutral, and deliberately NOT an incident.
  if (shiftsDefined === 0) return { kind: 'no-rotation' };
  // Shifts exist and none covers this hour. This is the one arm that earns an alarm colour.
  return { kind: 'gap', shifts: shiftsDefined };
}

/** Copy for what would have to exist before a rotation could be read at all. */
const ROTATION_PREREQS = [
  'Set PAGERDUTY_API_KEY on the backend to read a live PagerDuty rotation.',
  'Or write shifts into the operations store named by GOVERN_OPERATIONS_TABLE_NAME - no endpoint in this platform creates a shift, so a locally stored rota has to be written directly.',
];

// ============================================================================
// PagerDuty: READ, never inferred
// ============================================================================

/**
 * The PagerDuty connector reads this tab makes, and why there are two of them.
 *
 * WHAT THIS REPLACED
 * ------------------
 * The Paging Channels panel used to decide PagerDuty's state from the ROTATION payload:
 * `current.source === 'pagerduty'` meant "answered", anything else meant "not the source of
 * this answer". That is an inference off another endpoint's provenance string, and it is
 * wrong in both directions. In this account `/govern/operations/oncall/current` answers
 * `source: "dynamodb"`, so the panel rendered "Not the source of this answer" — technically
 * true, and useless. It cannot distinguish the three states that matter:
 *
 *   not configured              no token is stored. Nothing was ever asked.
 *   configured, not connected   a token IS stored and PagerDuty has refused it. This is the
 *                               state an operator most needs to see, and the old inference
 *                               rendered it identically to "not configured".
 *   connected                   PagerDuty accepted the credentials.
 *
 * and it could say nothing at all about the rotation count, which `UNREPORTED_CHANNELS`
 * below used to claim nothing reported — while `/govern/pagerduty/schedules` is exactly that
 * read.
 *
 * WHY TWO READS AND NOT ONE
 * -------------------------
 * `status` is configuration: whether a credential is stored (`configured`) and whether
 * PagerDuty accepted it (`connected`), plus `auth_state` carrying the measured verdict of
 * the last token exchange. It has NO `live` flag, deliberately — see api/client.ts.
 *
 * `schedules` is a population with the full `live` / `source` / `note` triple, and it is the
 * only read that can report a PagerDuty rotation COUNT. `/govern/pagerduty/oncall` cannot:
 * PagerDuty's /oncalls answers for the shift covering now and returns `shifts_defined: null`
 * always, because 0 would assert "no rotation exists" — the not-an-incident case this tab
 * uses to silence a coverage gap.
 *
 * Neither read is polled: configuration is not telemetry, and nothing here changes between
 * renders. They are also kept in SEPARATE state slots rather than one `Promise.all`, so a
 * failure of either is not reported as an absence in the other.
 */
type PagerDutyStatusRead =
  | { kind: 'loading' }
  | { kind: 'read'; status: MultiCloudConnectorStatus }
  | { kind: 'failed'; error: string };

type PagerDutySchedulesRead =
  | { kind: 'loading' }
  | { kind: 'read'; schedules: PagerDutySchedulesResponse }
  | { kind: 'failed'; error: string };

/**
 * `auth_state` spelled out, mirroring `_SecretsBackedConnector.auth_state()` on the backend
 * and the identical table in AlertCenter.tsx.
 *
 * Rendered ALWAYS, not only on failure, and never folded into `connected`: `rejected`,
 * `unavailable` and `incomplete` are three different things to go and fix.
 */
const PD_AUTH_STATE_COPY: Record<
  MultiCloudAuthState,
  { label: string; detail: string; tone: 'good' | 'bad' | 'neutral' }
> = {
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
 * The connector's headline, from `connected` and `configured` TOGETHER.
 *
 * Three outcomes, not two: `configured && !connected` is a stored token PagerDuty will not
 * accept, and it must read as neither "connected" nor "not set up".
 */
function pagerDutyHeadline(s: MultiCloudConnectorStatus): {
  headline: string;
  tone: 'connected' | 'broken' | 'absent';
} {
  if (s.connected) return { headline: 'Connected', tone: 'connected' };
  if (s.configured) return { headline: 'Configured, but not connected', tone: 'broken' };
  return { headline: 'Not configured', tone: 'absent' };
}

/** Read the two PagerDuty connector endpoints once. Independent slots; no mock fallback. */
function usePagerDutyConnector(): {
  status: PagerDutyStatusRead;
  schedules: PagerDutySchedulesRead;
} {
  const [status, setStatus] = useState<PagerDutyStatusRead>({ kind: 'loading' });
  const [schedules, setSchedules] = useState<PagerDutySchedulesRead>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;

    governPagerDutyApi
      .status()
      .then(s => { if (!cancelled) setStatus({ kind: 'read', status: s }); })
      .catch((e: unknown) => {
        if (!cancelled) {
          setStatus({
            kind: 'failed',
            error: e instanceof Error ? e.message : 'The PagerDuty status read did not complete.',
          });
        }
      });

    governPagerDutyApi
      .schedules()
      .then(r => { if (!cancelled) setSchedules({ kind: 'read', schedules: r }); })
      .catch((e: unknown) => {
        if (!cancelled) {
          setSchedules({
            kind: 'failed',
            error: e instanceof Error ? e.message : 'The PagerDuty schedules read did not complete.',
          });
        }
      });

    return () => { cancelled = true; };
  }, []);

  return { status, schedules };
}

/**
 * The PagerDuty rotation count, as one of three answers.
 *
 * `total` on this payload is only a count when `live` is true. `live: false` with `total: 0`
 * is "nothing was asked, or PagerDuty refused", and rendering that as 0 is the exact defect
 * `shifts_defined: null` exists upstream to prevent.
 */
function pagerDutyRotationCount(
  read: PagerDutySchedulesRead,
): { kind: 'loading' } | { kind: 'measured'; total: number; source: string } | { kind: 'unknown'; why: string } {
  if (read.kind === 'loading') return { kind: 'loading' };
  if (read.kind === 'failed') {
    return {
      kind: 'unknown',
      why: `The PagerDuty schedules read did not complete, so the rotation count is unknown, not zero. ${read.error}`,
    };
  }
  if (read.schedules.live) {
    return { kind: 'measured', total: read.schedules.total, source: read.schedules.source };
  }
  return {
    kind: 'unknown',
    why:
      read.schedules.note ??
      'The schedules read reported live: false, so PagerDuty was not asked or refused. The rotation count is unknown, not zero.',
  };
}

// ============================================================================
// Current On-Call
// ============================================================================

function ContactLinks({ person, compact }: { person: OnCallPersonWire; compact?: boolean }) {
  const email = person.email?.trim() ?? '';
  const phone = person.phone?.trim() ?? '';
  const pad = compact ? 'p-1.5' : 'p-2';
  const size = compact ? 'w-3.5 h-3.5' : 'w-4 h-4';

  return (
    <div className="flex items-center gap-1.5">
      {email ? (
        <a
          href={`mailto:${email}`}
          className={`${pad} rounded-lg bg-blue-100 text-blue-600 hover:bg-blue-200 transition`}
          title={`Email ${email}`}
        >
          <Icon name="envelope" className={size} />
        </a>
      ) : (
        <span
          className={`${pad} rounded-lg bg-slate-100 text-slate-300`}
          title="No email address is stored for this person."
        >
          <Icon name="envelope" className={size} />
        </span>
      )}
      {phone ? (
        <a
          href={`tel:${phone}`}
          className={`${pad} rounded-lg bg-emerald-100 text-emerald-600 hover:bg-emerald-200 transition`}
          title={`Call ${phone}`}
        >
          <Icon name="phone" className={size} />
        </a>
      ) : (
        <span
          className={`${pad} rounded-lg bg-slate-100 text-slate-300`}
          title="No phone number is stored for this person, so there is no voice path to them from here."
        >
          <Icon name="phone" className={size} />
        </span>
      )}
      {/* No Slack affordance. The rotation store carries no Slack handle; the old tab built a
          slack://user link from a hardcoded team id, which resolved to nothing. */}
    </div>
  );
}

function PersonCard({
  person,
  label,
  emphasis,
}: {
  person: OnCallPersonWire;
  label: string;
  emphasis: boolean;
}) {
  return (
    <div
      className={
        emphasis
          ? 'p-4 rounded-lg border-2 border-violet-200 bg-violet-50/50'
          : 'p-4 rounded-lg border border-slate-200 bg-slate-50/50'
      }
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`rounded-full flex items-center justify-center font-semibold flex-shrink-0 ${
              emphasis
                ? 'w-12 h-12 bg-violet-200 text-violet-700 text-sm'
                : 'w-10 h-10 bg-slate-200 text-slate-600 text-xs'
            }`}
          >
            {initialsOf(person.name) || '?'}
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-900 truncate">
              {person.name || 'Unnamed in the rotation store'}
            </div>
            <div className={`text-[11px] font-medium ${emphasis ? 'text-violet-600' : 'text-slate-500'}`}>
              {label}
            </div>
            <div className="text-[10px] text-slate-400 truncate">
              {person.role || 'no role stored'} · escalation level {person.escalation_level}
            </div>
          </div>
        </div>
        <ContactLinks person={person} compact={!emphasis} />
      </div>
    </div>
  );
}

function CurrentOnCallPanel({
  current,
  coverage,
  policyCount,
}: {
  current: OnCallCurrentWire | null;
  coverage: Coverage;
  policyCount: number | null;
}) {
  const shiftEndsMs = utcMs(current?.shift_ends_at);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 bg-gradient-to-r from-violet-50/50 to-indigo-50/50">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-violet-100 flex items-center justify-center">
            <Icon name="users" className="w-5 h-5 text-violet-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Current On-Call</h3>
            <p className="text-[11px] text-slate-500">
              {current?.schedule_name
                ? `Schedule: ${current.schedule_name}`
                : 'Read from the rotation source, not authored here'}
            </p>
          </div>
        </div>
        <div className="text-right">
          <div className="text-[10px] text-slate-500">Shift ends in</div>
          <div className="text-lg font-semibold">
            {coverage.kind === 'covered' && shiftEndsMs !== null ? (
              <span className="text-violet-700">{formatTimeRemaining(shiftEndsMs)}</span>
            ) : (
              <Unmeasured
                why={
                  coverage.kind === 'covered'
                    ? 'A primary is on call but the source did not supply a shift end time.'
                    : 'No shift covers the current hour, so there is no end time to count down to.'
                }
              />
            )}
          </div>
        </div>
      </div>

      <div className="p-5 space-y-4">
        {coverage.kind === 'covered' && current?.primary && (
          <>
            <PersonCard person={current.primary} label="Primary on-call" emphasis />
            {current.secondary ? (
              <PersonCard person={current.secondary} label="Secondary on-call" emphasis={false} />
            ) : (
              <UnmeasuredNote>
                Only one shift covers the current hour, so there is no secondary. That is the
                rotation as stored, not a missing read.
              </UnmeasuredNote>
            )}
          </>
        )}

        {/* shifts_defined === 0. Neutral on purpose: nothing is scheduled, so nothing is
            uncovered. This arm is the one the old tab rendered as a red coverage alarm. */}
        {coverage.kind === 'no-rotation' && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-5 text-center">
            <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto mb-3">
              <Icon name="calendar" className="w-6 h-6 text-slate-400" />
            </div>
            <div className="text-sm font-semibold text-slate-700">
              No on-call rotation has ever been configured
            </div>
            <p className="text-[11px] text-slate-500 mt-1 max-w-md mx-auto">
              The rotation source holds zero shifts. Nobody is scheduled, so nobody is missing -
              this is a measured zero and not a paging incident.
            </p>
            <ul className="mt-3 space-y-1.5 text-left max-w-md mx-auto">
              {ROTATION_PREREQS.map(prereq => (
                <li key={prereq} className="flex items-start gap-2 text-[11px] text-slate-500">
                  <Icon name="arrow-right" className="w-3.5 h-3.5 mt-px text-slate-400 flex-shrink-0" />
                  <span>{prereq}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* shifts_defined > 0 with nobody covering now. The only arm that earns rose. */}
        {coverage.kind === 'gap' && (
          <div className="rounded-lg border-2 border-rose-200 bg-rose-50/60 p-5">
            <div className="flex items-start gap-3">
              <Icon name="exclamation-circle" className="w-6 h-6 text-rose-500 flex-shrink-0" />
              <div>
                <div className="text-sm font-semibold text-rose-900">Nobody is on call right now</div>
                <p className="text-[11px] text-rose-800 mt-1">
                  {coverage.shifts} shift{coverage.shifts === 1 ? '' : 's'}{' '}
                  {coverage.shifts === 1 ? 'is' : 'are'} defined in the rotation, and none of them
                  covers the current hour. This is a real coverage gap: a page raised now would
                  reach nobody through the rotation.
                </p>
              </div>
            </div>
          </div>
        )}

        {coverage.kind === 'unknown' && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-5 text-center">
            <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto mb-3">
              <Icon name="information-circle" className="w-6 h-6 text-slate-400" />
            </div>
            <div className="text-sm font-semibold text-slate-700">Current coverage is not measured</div>
            <p className="text-[11px] text-slate-500 mt-1 max-w-md mx-auto">{coverage.why}</p>
          </div>
        )}

        {/* Escalation chain. Built ONLY from the people the source actually returned; the old
            tab appended whoever in a mock roster happened to hold the string role "AI Ops
            Lead", which invented two tiers out of a display field. */}
        <div className="pt-4 border-t border-slate-100">
          <div className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide mb-3">
            Escalation Chain
          </div>
          {coverage.kind === 'covered' && current?.primary ? (
            <>
              <div className="flex items-center gap-2 flex-wrap">
                {[current.primary, current.secondary]
                  .filter((p): p is OnCallPersonWire => Boolean(p))
                  .map((person, idx, arr) => (
                    <div key={`${person.id}-${idx}`} className="flex items-center gap-2">
                      <div className="flex items-center gap-1.5">
                        <div
                          className={`w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-semibold ${
                            idx === 0 ? 'bg-violet-200 text-violet-700' : 'bg-slate-200 text-slate-600'
                          }`}
                        >
                          {initialsOf(person.name) || '?'}
                        </div>
                        <div className="text-[10px]">
                          <div className="font-medium text-slate-700">
                            {person.name.split(' ')[0] || person.id}
                          </div>
                          <div className="text-slate-400">Level {person.escalation_level}</div>
                        </div>
                      </div>
                      {idx < arr.length - 1 && (
                        <Icon name="chevron-right" className="w-4 h-4 text-slate-300" />
                      )}
                    </div>
                  ))}
              </div>
              <p className="text-[10px] text-slate-400 mt-3">
                {current.escalation_policy
                  ? `Policy on the shift: ${current.escalation_policy}. Its stored levels are on the Escalation Policies tab.`
                  : 'The shift names no escalation policy, so there are no tiers beyond the people above.'}
              </p>
            </>
          ) : (
            <UnmeasuredNote>
              No shift covers the current hour, so there is no chain to show. A chain is the
              people on the covering shift plus the levels of the policy that shift names -
              neither is inferred from a job title.
            </UnmeasuredNote>
          )}
        </div>

        <button
          disabled
          title="No backend route writes an on-call override: /operations/oncall/* is read-only."
          className="w-full mt-2 py-2 px-4 rounded-lg border border-slate-200 bg-slate-50 text-slate-400 text-sm font-medium cursor-not-allowed flex items-center justify-center gap-2"
        >
          <Icon name="arrow-path" className="w-4 h-4" />
          Override Current On-Call
          <span className="text-[10px] font-normal">(read-only - no write route exists)</span>
        </button>

        {policyCount === 0 && (
          <p className="text-[10px] text-slate-400 text-center">
            No escalation policy is stored either, so an override would have nothing to escalate
            through.
          </p>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Schedule
// ============================================================================

/** Display-only colours, assigned by position in the roster. They claim nothing. */
const PERSON_PALETTE = [
  { bg: 'bg-violet-100', text: 'text-violet-700', border: 'border-violet-300' },
  { bg: 'bg-blue-100', text: 'text-blue-700', border: 'border-blue-300' },
  { bg: 'bg-emerald-100', text: 'text-emerald-700', border: 'border-emerald-300' },
  { bg: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-300' },
  { bg: 'bg-rose-100', text: 'text-rose-700', border: 'border-rose-300' },
  { bg: 'bg-cyan-100', text: 'text-cyan-700', border: 'border-cyan-300' },
];

function SchedulePanel({
  schedule,
  shifts,
  team,
  measured,
}: {
  schedule: OnCallScheduleWire | null;
  shifts: OnCallShift[];
  team: OnCallPerson[];
  measured: boolean;
}) {
  const colorFor = useMemo(() => {
    const index = new Map<string, number>();
    team.forEach((person, i) => index.set(person.id, i));
    return (personId: string) => PERSON_PALETTE[(index.get(personId) ?? 0) % PERSON_PALETTE.length];
  }, [team]);

  const nameFor = useMemo(() => {
    const byId = new Map(team.map(person => [person.id, person]));
    return (personId: string) => byId.get(personId)?.name ?? personId;
  }, [team]);

  const days = useMemo(() => {
    const endMs = utcMs(schedule?.week_end);
    // Fall back to the shifts' own earliest start when the source's window is unparseable,
    // so an odd `week_start` degrades to a grid of the shifts that DID arrive rather than to
    // a blank panel that reads as "no rotation".
    const startMs =
      utcMs(schedule?.week_start) ??
      (shifts.length > 0 ? Math.min(...shifts.map(s => s.startTime.getTime())) : null);
    if (startMs === null) return [];
    const span = endMs !== null ? Math.round((endMs - startMs) / 86_400_000) : 7;
    const count = Math.min(Math.max(span, 1), 14);

    const buckets: { date: Date; shifts: OnCallShift[] }[] = [];
    for (let i = 0; i < count; i += 1) {
      const day = new Date(startMs);
      day.setDate(day.getDate() + i);
      day.setHours(0, 0, 0, 0);
      buckets.push({ date: day, shifts: [] });
    }
    for (const shift of shifts) {
      const bucket = buckets.find(b => b.date.toDateString() === shift.startTime.toDateString());
      if (bucket) bucket.shifts.push(shift);
    }
    for (const bucket of buckets) {
      bucket.shifts.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
    }
    return buckets;
  }, [schedule, shifts]);

  const windowLabel = useMemo(() => {
    const startMs = utcMs(schedule?.week_start);
    const endMs = utcMs(schedule?.week_end);
    if (startMs === null || endMs === null) return null;
    return `${formatDay(new Date(startMs))} - ${formatDay(new Date(endMs))}`;
  }, [schedule]);

  const outsideWindow = shifts.length - days.reduce((sum, day) => sum + day.shifts.length, 0);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
        <div className="flex items-center gap-3">
          <Icon name="calendar" className="w-5 h-5 text-indigo-600" />
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Rotation Schedule</h3>
            <p className="text-[11px] text-slate-500">
              {windowLabel
                ? `Window ${windowLabel}, as the source reports it`
                : 'The source did not report a window'}
            </p>
          </div>
        </div>
        <span className="text-[10px] text-slate-500">
          {shifts.length} shift{shifts.length === 1 ? '' : 's'} in this window
        </span>
      </div>

      {team.length > 0 && (
        <div className="px-5 py-2 border-b border-slate-100 flex flex-wrap gap-2">
          {team.map(person => {
            const colors = colorFor(person.id);
            return (
              <span
                key={person.id}
                className={`text-[9px] px-2 py-0.5 rounded-full font-medium ${colors.bg} ${colors.text}`}
              >
                {person.name || person.id}
              </span>
            );
          })}
        </div>
      )}

      {shifts.length === 0 ? (
        <div className="p-8 text-center">
          <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto mb-3">
            <Icon name="calendar" className="w-6 h-6 text-slate-400" />
          </div>
          <div className="text-sm font-semibold text-slate-700">
            {measured ? 'No shift falls in this window' : 'The schedule is not measured'}
          </div>
          <p className="text-[11px] text-slate-500 mt-1 max-w-md mx-auto">
            {measured
              ? 'The schedule source answered and returned nothing for this window. That is a measured zero, not a failed lookup.'
              : 'The schedule read did not complete, so the rotation for this window is unknown rather than empty.'}
          </p>
          {measured && (
            <ul className="mt-3 space-y-1.5 text-left max-w-md mx-auto">
              {ROTATION_PREREQS.map(prereq => (
                <li key={prereq} className="flex items-start gap-2 text-[11px] text-slate-500">
                  <Icon name="arrow-right" className="w-3.5 h-3.5 mt-px text-slate-400 flex-shrink-0" />
                  <span>{prereq}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="p-4">
          <div
            className="grid gap-2"
            style={{ gridTemplateColumns: `repeat(${Math.min(days.length, 7)}, minmax(0, 1fr))` }}
          >
            {days.map(({ date, shifts: dayShifts }) => {
              const isToday = date.toDateString() === new Date().toDateString();
              return (
                <div
                  key={date.toISOString()}
                  className={`p-2 rounded-lg border ${
                    isToday ? 'border-indigo-300 bg-indigo-50/50' : 'border-slate-200'
                  }`}
                >
                  <div
                    className={`text-[10px] font-semibold mb-2 ${
                      isToday ? 'text-indigo-700' : 'text-slate-600'
                    }`}
                  >
                    {date.toLocaleDateString('en-US', { weekday: 'short' })}
                    <span className="ml-1 text-slate-400">{date.getDate()}</span>
                  </div>

                  {dayShifts.length === 0 ? (
                    <div className="text-[9px] text-slate-400 py-1" title="No shift starts on this day.">
                      no shift
                    </div>
                  ) : (
                    dayShifts.map(shift => {
                      const colors = colorFor(shift.personId);
                      return (
                        <div
                          key={shift.id}
                          className={`mb-1 p-1.5 rounded text-[9px] border ${colors.bg} ${colors.text} ${colors.border}`}
                          title={`${nameFor(shift.personId)} · ${shift.type} · ${formatTime(
                            shift.startTime,
                          )} to ${formatTime(shift.endTime)}`}
                        >
                          <div className="font-semibold truncate">
                            {nameFor(shift.personId).split(' ')[0]}
                          </div>
                          <div className="text-[8px] opacity-70">
                            {formatTime(shift.startTime)}-{formatTime(shift.endTime)}
                          </div>
                          <div className="text-[8px] opacity-70">{shift.type}</div>
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>

          {outsideWindow > 0 && (
            <p className="text-[10px] text-slate-400 mt-3">
              {outsideWindow} shift{outsideWindow === 1 ? '' : 's'} returned by the source
              start{outsideWindow === 1 ? 's' : ''} outside the reported window and{' '}
              {outsideWindow === 1 ? 'is' : 'are'} not placed in the grid above.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Escalation policies
// ============================================================================

function PolicyLevels({ levels }: { levels: Record<string, unknown>[] }) {
  if (levels.length === 0) {
    return (
      <div className="text-[11px] text-slate-400">
        This policy stores no levels, so it escalates to nobody.
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {levels.map((level, idx) => (
        <div key={idx} className="p-2 rounded bg-slate-50 border border-slate-100">
          <div className="flex items-center gap-2 mb-1.5">
            <span className="w-5 h-5 rounded-full bg-slate-200 text-[10px] font-semibold text-slate-600 flex items-center justify-center">
              {idx + 1}
            </span>
            <span className="text-[9px] text-slate-400">
              stored order - the level carries no declared tier number
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(level).map(([key, value]) => (
              <span
                key={key}
                className="text-[10px] px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-600"
              >
                <span className="text-slate-400">{key}:</span> {scalarText(value)}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function EscalationPoliciesPanel({
  records,
  total,
  measured,
  source,
}: {
  records: EscalationPolicyWire[];
  total: number;
  measured: boolean;
  source: string;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
        <div className="flex items-center gap-3">
          <Icon name="bell-alert" className="w-5 h-5 text-rose-600" />
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Escalation Policies</h3>
            <p className="text-[11px] text-slate-500">
              {measured
                ? `${total} stored in ${source}`
                : 'Count is unknown - the policy read did not complete'}
            </p>
          </div>
        </div>
        <button
          disabled
          title="No backend route creates an escalation policy: /operations/oncall/policies is read-only."
          className="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-400 text-[11px] font-medium cursor-not-allowed flex items-center gap-1"
        >
          <Icon name="plus" className="w-3.5 h-3.5" />
          Create Policy (read-only API)
        </button>
      </div>

      {records.length === 0 ? (
        <div className="p-8 text-center">
          <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto mb-3">
            <Icon name="bell-alert" className="w-6 h-6 text-slate-400" />
          </div>
          <div className="text-sm font-semibold text-slate-700">
            {measured ? 'No escalation policy is stored' : 'Escalation policies are not measured'}
          </div>
          <p className="text-[11px] text-slate-500 mt-1 max-w-md mx-auto">
            {measured
              ? 'The policy store answered and holds nothing. Until a policy exists, a page escalates to whoever the covering shift names and no further.'
              : 'The policy read did not complete, so whether any policy exists is unknown rather than zero.'}
          </p>
          {measured && (
            <p className="text-[11px] text-slate-500 mt-2 max-w-md mx-auto">
              A policy has to be written into the operations store directly - this platform
              exposes no route that creates one.
            </p>
          )}
        </div>
      ) : (
        <div className="divide-y divide-slate-100">
          {records.map(policy => {
            const isExpanded = expanded === policy.id;
            const levels = policy.levels ?? [];
            return (
              <div key={policy.id} className="p-4">
                <button
                  onClick={() => setExpanded(isExpanded ? null : policy.id)}
                  className="w-full text-left"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 truncate">{policy.name}</div>
                      <div className="text-[11px] text-slate-500 truncate">
                        {policy.description || 'No description stored'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                        {levels.length} level{levels.length === 1 ? '' : 's'}
                      </span>
                      <Icon
                        name={isExpanded ? 'chevron-up' : 'chevron-down'}
                        className="w-4 h-4 text-slate-400"
                      />
                    </div>
                  </div>
                </button>

                {isExpanded && (
                  <div className="mt-4 pt-4 border-t border-slate-100 space-y-4">
                    <div className="flex flex-wrap gap-2 text-[10px]">
                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                        repeat:{' '}
                        {policy.repeat_enabled === undefined
                          ? 'not stored'
                          : policy.repeat_enabled
                            ? `every ${policy.repeat_after_minutes ?? '?'}m`
                            : 'off'}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                        id: {policy.id}
                      </span>
                      {policy.created_at && (
                        <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                          created: {policy.created_at}
                        </span>
                      )}
                    </div>

                    <div>
                      <div className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide mb-2">
                        Stored Levels
                      </div>
                      <PolicyLevels levels={levels} />
                    </div>

                    {/* No trigger conditions and no notification channels: the wire policy has
                        no field for either, and the old tab printed four invented conditions
                        per policy as though they had been configured. */}
                    <UnmeasuredNote>
                      The stored policy carries a name, a description, a repeat setting and the
                      free-form levels above - it has no trigger conditions and names no
                      notification channel, so neither is shown.
                    </UnmeasuredNote>

                    <div className="flex items-center gap-2">
                      <button
                        disabled
                        title="Nothing in this platform can send a test page."
                        className="px-3 py-1.5 rounded bg-slate-100 text-slate-400 text-[10px] font-medium cursor-not-allowed flex items-center gap-1"
                      >
                        <Icon name="beaker" className="w-3.5 h-3.5" />
                        Test Escalation
                      </button>
                      <button
                        disabled
                        title="No backend route updates an escalation policy."
                        className="px-3 py-1.5 rounded bg-slate-100 text-slate-400 text-[10px] font-medium cursor-not-allowed"
                      >
                        Edit Policy
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Paging channels
// ============================================================================

/**
 * Channels this tab cannot report on, and why.
 *
 * Every one of these rendered as an emerald "Connected" dot with a masked integration key.
 * No endpoint in the platform reports the state of any of them, so they are muted and carry a
 * Pending badge - not a green dot, and not a red one either, since nothing detected an outage.
 *
 * PagerDuty is NOT in this list and has not been since `/govern/pagerduty/status` and
 * `/govern/pagerduty/schedules` were wired: its configuration state, its last token exchange
 * and its rotation count are all read, so the card below states them. An earlier version of
 * this note claimed nothing in the platform reported a rotation count, which was true of the
 * rotation endpoint and never true of the schedules endpoint.
 */
const UNREPORTED_CHANNELS: { id: string; name: string; icon: IconName; why: string }[] = [
  {
    id: 'opsgenie',
    name: 'OpsGenie',
    icon: 'bell',
    why: 'No backend reads an OpsGenie team or key, and no endpoint reports whether one is configured.',
  },
  {
    id: 'slack',
    name: 'Slack',
    icon: 'chat-bubble',
    why: 'No on-call paging path posts to Slack, and nothing reports whether a paging webhook exists.',
  },
  {
    id: 'sms',
    name: 'SMS / voice',
    icon: 'phone',
    why: 'No SMS or voice provider is wired to the on-call path. The per-person tel: links above are the only voice route, and only when a number is stored.',
  },
  {
    id: 'email',
    name: 'Email distribution',
    icon: 'envelope',
    why: 'No distribution list is read and no endpoint reports mail delivery for a page.',
  },
];

/**
 * PagerDuty's own state, READ from the connector endpoints.
 *
 * Nothing on this card is derived from the rotation payload. `configured`, `connected` and
 * `auth_state` are rendered as three separate labelled facts because they are three separate
 * questions, and the backend's `detail` / `auth_detail` / `note` sentences are quoted
 * verbatim — they are the things that name the fix, and a substitute written here could only
 * go stale against them.
 */
function PagerDutyChannelCard({
  status,
  schedules,
}: {
  status: PagerDutyStatusRead;
  schedules: PagerDutySchedulesRead;
}) {
  const rotations = pagerDutyRotationCount(schedules);

  if (status.kind === 'loading') {
    return (
      <div className="p-4 rounded-lg border border-slate-200 bg-slate-50/70">
        <div className="flex items-center gap-2">
          <Icon name="spinner" className="w-4 h-4 text-slate-400 animate-spin" />
          <span className="text-[11px] text-slate-500">Reading the PagerDuty connector state…</span>
        </div>
      </div>
    );
  }

  // A failed read is NOT "not configured". The backend never answered, so nothing about
  // PagerDuty was measured, and this says exactly that rather than defaulting to absent.
  if (status.kind === 'failed') {
    return (
      <div className="p-4 rounded-lg border border-rose-200 bg-rose-50/60">
        <div className="flex items-start justify-between gap-2 mb-2">
          <div className="flex items-center gap-2">
            <Icon name="x-circle" className="w-5 h-5 text-rose-500" />
            <div>
              <div className="text-sm font-semibold text-slate-800">PagerDuty</div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                <span className="text-[10px] font-medium text-rose-700">State unread</span>
              </div>
            </div>
          </div>
          <PendingDataBadge api="GET /api/v1/govern/pagerduty/status" />
        </div>
        <p className="text-[11px] text-slate-600">
          The connector status read did not complete, so AVA cannot say whether PagerDuty is
          configured. That is an absence of information, not a measurement — PagerDuty may be
          configured and working.
        </p>
        <p className="text-[11px] text-rose-700 mt-1 font-mono break-all">{status.error}</p>
      </div>
    );
  }

  const s = status.status;
  const { headline, tone } = pagerDutyHeadline(s);
  // Optional on the wire because older backend builds omit it; a missing value is 'unknown'.
  const auth = PD_AUTH_STATE_COPY[s.auth_state ?? 'unknown'];

  const toneClasses = {
    connected: { wrap: 'border-emerald-200 bg-emerald-50/60', dot: 'bg-emerald-500', label: 'text-emerald-700', icon: 'text-emerald-600' },
    broken: { wrap: 'border-rose-200 bg-rose-50/60', dot: 'bg-rose-500', label: 'text-rose-700', icon: 'text-rose-600' },
    absent: { wrap: 'border-slate-200 bg-slate-50/70', dot: 'bg-slate-400', label: 'text-slate-500', icon: 'text-slate-400' },
  }[tone];

  const authChipClasses = {
    good: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    bad: 'bg-rose-50 text-rose-700 border-rose-200',
    neutral: 'bg-slate-50 text-slate-600 border-slate-200',
  }[auth.tone];

  return (
    <div className={`p-4 rounded-lg border ${toneClasses.wrap}`}>
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="flex items-center gap-2">
          <Icon name="bell-alert" className={`w-5 h-5 ${toneClasses.icon}`} />
          <div>
            {/* The backend's own label, not a name invented here. */}
            <div className="text-sm font-semibold text-slate-800">{s.label}</div>
            <div className="flex items-center gap-1.5 mt-0.5">
              <span className={`w-1.5 h-1.5 rounded-full ${toneClasses.dot}`} />
              <span className={`text-[10px] font-medium ${toneClasses.label}`}>{headline}</span>
            </div>
          </div>
        </div>
        {/* Live only when PagerDuty actually issued a token. `configured && !connected` gets
            Pending, not Live: a stored token PagerDuty has refused measures nothing. */}
        {s.connected ? (
          <LiveDataBadge
            source={s.source}
            detail="PagerDuty accepted the stored credentials and issued a token."
          />
        ) : (
          <PendingDataBadge api="PagerDuty REST API (GET /api/v1/govern/pagerduty/status)" />
        )}
      </div>

      {/* The backend's own sentence. It names the fix. */}
      <p className="text-[11px] text-slate-600">{s.detail}</p>
      {s.auth_detail && <p className="text-[11px] text-rose-700 mt-1">{s.auth_detail}</p>}

      {/* configured / connected / auth_state as THREE separate facts, never collapsed. */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-3">
        <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2">
          <div className="text-[9px] text-slate-400 uppercase tracking-wide">Credentials stored</div>
          <div className="flex items-center gap-1.5 mt-0.5">
            <Icon
              name={s.configured ? 'check-circle' : 'x-circle'}
              className={`w-3.5 h-3.5 ${s.configured ? 'text-emerald-500' : 'text-slate-400'}`}
            />
            <span className="text-[11px] font-medium text-slate-700">{s.configured ? 'Yes' : 'No'}</span>
          </div>
          <div className="text-[9px] text-slate-400 mt-0.5">
            Presence of a token, measurable without calling PagerDuty.
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2">
          <div className="text-[9px] text-slate-400 uppercase tracking-wide">PagerDuty accepted them</div>
          <div className="flex items-center gap-1.5 mt-0.5">
            <Icon
              name={s.connected ? 'check-circle' : 'x-circle'}
              className={`w-3.5 h-3.5 ${s.connected ? 'text-emerald-500' : 'text-slate-400'}`}
            />
            <span className="text-[11px] font-medium text-slate-700">{s.connected ? 'Yes' : 'No'}</span>
          </div>
          <div className="text-[9px] text-slate-400 mt-0.5">
            A separate question from the one on the left, and never inferred from it.
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2">
          <div className="text-[9px] text-slate-400 uppercase tracking-wide">Last token exchange</div>
          <div className="mt-0.5">
            <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${authChipClasses}`}>
              {auth.label}
            </span>
          </div>
          <div className="text-[9px] text-slate-400 mt-0.5">{auth.detail}</div>
        </div>
      </div>

      {/* The rotation count the on-call read cannot report. Unknown stays an em-dash. */}
      <div className="flex items-start gap-2 mt-3 px-2.5 py-2 rounded-lg border border-slate-200 bg-white">
        <Icon name="calendar" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-px" />
        <div className="min-w-0">
          <div className="text-[9px] text-slate-400 uppercase tracking-wide">Rotations defined in PagerDuty</div>
          <div className="text-[11px] font-medium text-slate-700 mt-0.5">
            {rotations.kind === 'loading' ? (
              <span className="text-slate-400">reading…</span>
            ) : rotations.kind === 'measured' ? (
              <>
                {rotations.total}{' '}
                <span className="font-normal text-slate-400">
                  measured by <code className="bg-slate-50 px-1 rounded">{rotations.source}</code>
                  {rotations.total === 0 ? ' - PagerDuty answered and has no rotation defined' : ''}
                </span>
              </>
            ) : (
              <Unmeasured why={rotations.why} />
            )}
          </div>
          {rotations.kind === 'unknown' && (
            <p className="text-[10px] text-slate-500 mt-1 leading-relaxed">{rotations.why}</p>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3 mt-2 text-[9px] text-slate-400 flex-wrap">
        <span>
          Last sync:{' '}
          {s.last_sync ? (
            <span className="text-slate-600">{new Date(s.last_sync).toLocaleString()}</span>
          ) : (
            <span title="No successful sync has been recorded. Not the same as a sync that returned nothing.">
              never
            </span>
          )}
        </span>
        <span>
          Reported by <code className="bg-white px-1 rounded">{s.source}</code>
        </span>
      </div>

      {/* What a connected PagerDuty would and would not change. Without this, "connected"
          reads as "AVA pages someone", and nothing here does. */}
      <div className="flex items-start gap-2 mt-3 px-2.5 py-2 rounded-lg bg-white border border-slate-200">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-px" />
        <p className="text-[10px] text-slate-500 leading-relaxed">
          This reports the connector&apos;s state only. Nothing in AVA pages anyone through
          PagerDuty - no code path here creates a PagerDuty incident. A connected token would let
          AVA READ the rotation and the incident feed, which is what the panels on this tab need.
        </p>
      </div>
    </div>
  );
}

function PagingChannelsPanel({
  pagerDutyStatus,
  pagerDutySchedules,
}: {
  pagerDutyStatus: PagerDutyStatusRead;
  pagerDutySchedules: PagerDutySchedulesRead;
}) {
  return (
    <div className="space-y-4">
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <div className="flex items-center gap-3">
            <Icon name="megaphone" className="w-5 h-5 text-blue-600" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Paging Channels</h3>
              <p className="text-[11px] text-slate-500">
                PagerDuty&apos;s state as the connector reports it, and what nothing reports on
              </p>
            </div>
          </div>
        </div>

        <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-3">
          {/* PagerDuty. The one channel whose state is READ rather than inferred. */}
          <PagerDutyChannelCard status={pagerDutyStatus} schedules={pagerDutySchedules} />

          {UNREPORTED_CHANNELS.map(channel => (
            <div key={channel.id} className="p-4 rounded-lg border border-slate-200 bg-slate-50/70">
              <div className="flex items-start justify-between gap-2 mb-2">
                <div className="flex items-center gap-2">
                  <Icon name={channel.icon} className="w-5 h-5 text-slate-400" />
                  <div>
                    <div className="text-sm font-semibold text-slate-800">{channel.name}</div>
                    <div className="flex items-center gap-1.5 mt-0.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-slate-300" />
                      <span className="text-[10px] font-medium text-slate-500">Not measured</span>
                    </div>
                  </div>
                </div>
                <PendingDataBadge api={`${channel.name} paging integration`} />
              </div>
              <div className="text-[11px] text-slate-500">{channel.why}</div>
              <div className="mt-3 flex items-center justify-between">
                <span className="text-[9px] text-slate-400">
                  Last tested <Unmeasured why="No test page has ever been sent from this platform, because no code path can send one." />
                </span>
                <button
                  disabled
                  title="Nothing in this platform can send a test page."
                  className="px-2 py-1 rounded bg-white text-[10px] font-medium text-slate-400 border border-slate-200 cursor-not-allowed"
                >
                  Test
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// History and response statistics
// ============================================================================

const UNMEASURED_SHIFT_STATS: { label: string; sub: string; why: string }[] = [
  {
    label: 'Avg Response Time',
    sub: 'not measured',
    why: 'No page acknowledgement is recorded anywhere, so there is no response interval to average.',
  },
  {
    label: 'Pages per Shift',
    sub: 'not measured',
    why: 'No page is recorded against a shift, and the rotation store holds shift definitions only.',
  },
  {
    label: 'Escalation Rate',
    sub: 'no denominator',
    why: 'A rate needs a page count. With zero pages recorded there is no denominator, so this is not 0%.',
  },
  {
    label: 'After-Hours Share',
    sub: 'no denominator',
    why: 'Splitting pages by hour needs pages. None are recorded, so no share can be computed.',
  },
];

function ShiftHistoryPanel() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {UNMEASURED_SHIFT_STATS.map(stat => (
          <StatCard
            key={stat.label}
            label={stat.label}
            value={<Unmeasured why={stat.why} />}
            variant="muted"
            sub={stat.sub}
            size="sm"
          />
        ))}
      </div>

      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <div className="flex items-center gap-3">
            <Icon name="clock" className="w-5 h-5 text-slate-600" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Shift History</h3>
              <p className="text-[11px] text-slate-500">Past shifts and response metrics</p>
            </div>
          </div>
          <PendingDataBadge api="Shift history / page acknowledgement feed" />
        </div>

        <div className="p-8 text-center">
          <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mx-auto mb-3">
            <Icon name="clock" className="w-6 h-6 text-slate-400" />
          </div>
          <div className="text-sm font-semibold text-slate-700">Shift history is not measured</div>
          <p className="text-[11px] text-slate-500 mt-1 max-w-lg mx-auto">
            Nothing in the platform records a page, an acknowledgement, or a completed shift. The
            rotation store holds shift definitions only, and the on-call read returns a
            permanently empty history for that reason - so this is unknown, not a week of quiet.
          </p>
          <ul className="mt-4 space-y-1.5 text-left max-w-lg mx-auto">
            {[
              'A PagerDuty incident and log-entry read would supply pages, acknowledgements and response intervals per shift.',
              'Or a store that records each page and its acknowledgement against the shift that was covering at the time.',
            ].map(item => (
              <li key={item} className="flex items-start gap-2 text-[11px] text-slate-500">
                <Icon name="arrow-right" className="w-3.5 h-3.5 mt-px text-slate-400 flex-shrink-0" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
          <p className="text-[10px] text-slate-400 mt-4 max-w-lg mx-auto">
            This tab previously showed a week of shifts with response times in emerald and a
            &quot;Best Performer This Week&quot; card naming a person. Every figure in it was
            authored, including the person.
          </p>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Tiles
// ============================================================================

function coverageTile(coverage: Coverage): { value: ReactNode; variant: StatCardVariant; sub: string } {
  if (coverage.kind === 'covered') {
    return { value: 'Covered', variant: 'success', sub: 'a primary is on call now' };
  }
  if (coverage.kind === 'no-rotation') {
    // Muted, not danger: nothing is scheduled, so nothing is uncovered.
    return { value: 'Not configured', variant: 'muted', sub: 'no rotation has ever been defined' };
  }
  if (coverage.kind === 'gap') {
    return {
      value: 'Uncovered',
      variant: 'danger',
      sub: `${coverage.shifts} shift${coverage.shifts === 1 ? '' : 's'} stored, none covers now`,
    };
  }
  return { value: <Unmeasured why={coverage.why} />, variant: 'muted', sub: 'not measured' };
}

// ============================================================================
// Main component
// ============================================================================

function PanelSkeleton({ label }: { label: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-12 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm">
      <Icon name="spinner" className="w-5 h-5 text-indigo-600 animate-spin" />
      <span className="text-sm text-slate-500">{label}</span>
    </div>
  );
}

export default function OnCallCenter() {
  const [activeTab, setActiveTab] = useState<TabId>('current');

  const onCall = useOnCall();
  const policies = useEscalationPolicies();
  // PagerDuty's own connector state. Read, not inferred from the rotation payload's `source`
  // string - see `usePagerDutyConnector`. Deliberately NOT used to fill in
  // `onCall.shiftsDefined`: `/govern/operations/oncall/current` reaches PagerDuty through a
  // PAGERDUTY_API_KEY environment variable and `/govern/pagerduty/*` through a Secrets
  // Manager credential, so they are two connectors that can point at different accounts.
  // Substituting one's rotation count for the other's unknown would be borrowing a number
  // across populations. The count is reported as its own labelled fact instead.
  const { status: pagerDutyStatus, schedules: pagerDutySchedules } = usePagerDutyConnector();

  const coverage = useMemo(
    () => coverageOf(onCall.current, onCall.shiftsDefined),
    [onCall.current, onCall.shiftsDefined],
  );

  const rotationNotice = onCall.loading ? null : provenanceNotice(onCall, 'on-call shifts');
  const policyNotice = policies.loading ? null : provenanceNotice(policies, 'escalation policies');

  // The rotation read's own words. Rendered verbatim because it is the only thing that
  // distinguishes "no PAGERDUTY_API_KEY is set" from "PagerDuty is configured but did not
  // answer" - two different facts that both end with source != 'pagerduty'.
  const currentNote = onCall.current?.note ?? null;

  // The PagerDuty schedules read is the third counted source. It is "measured" only when its
  // own envelope says `live: true` - a resolved request whose envelope says otherwise
  // measured nothing, which is the same rule `classifyRead` applies to the other two.
  const pagerDutySchedulesMeasured =
    pagerDutySchedules.kind === 'read' && pagerDutySchedules.schedules.live === true;
  const measuredSources =
    (onCall.measured ? 1 : 0) + (policies.measured ? 1 : 0) + (pagerDutySchedulesMeasured ? 1 : 0);
  const loadingSources =
    onCall.loading || policies.loading || pagerDutySchedules.kind === 'loading';

  const shiftsTile = (() => {
    if (onCall.loading) return { value: <span className="text-slate-400">…</span>, variant: 'muted' as StatCardVariant, sub: 'reading' };
    if (onCall.shiftsDefined === null) {
      return {
        value: (
          <Unmeasured why="The source did not report how many shifts exist. Unknown is never rendered as 0." />
        ),
        variant: 'muted' as StatCardVariant,
        sub: 'not measured',
      };
    }
    if (onCall.shiftsDefined === 0) {
      // Deliberately muted, never emerald and never rose: a zero here is "nothing configured".
      return { value: 0, variant: 'muted' as StatCardVariant, sub: 'no rotation configured' };
    }
    return {
      value: onCall.shiftsDefined,
      variant: 'info' as StatCardVariant,
      sub: `defined in ${onCall.source}`,
    };
  })();

  const policyTile = (() => {
    if (policies.loading) return { value: <span className="text-slate-400">…</span>, variant: 'muted' as StatCardVariant, sub: 'reading' };
    if (!policies.measured) {
      return {
        value: <Unmeasured why={policies.note ?? 'The escalation-policy read did not complete.'} />,
        variant: 'muted' as StatCardVariant,
        sub: 'read did not complete',
      };
    }
    return {
      value: policies.total,
      // 0 policies is idle, not healthy and not broken, so it must not be emerald.
      variant: policies.total > 0 ? ('info' as StatCardVariant) : ('muted' as StatCardVariant),
      sub: policies.total > 0 ? `stored in ${policies.source}` : 'none stored',
    };
  })();

  const shiftEndsMs = utcMs(onCall.current?.shift_ends_at);
  const coverageStat = coverageTile(coverage);

  const tabs: { id: TabId; label: string; icon: IconName }[] = [
    { id: 'current', label: 'Current On-Call', icon: 'users' },
    { id: 'schedule', label: 'Schedule', icon: 'calendar' },
    { id: 'policies', label: 'Escalation Policies', icon: 'bell-alert' },
    { id: 'channels', label: 'Paging Channels', icon: 'megaphone' },
    { id: 'history', label: 'History & Response', icon: 'clock' },
  ];

  return (
    <div className="space-y-6">
      {/* Page badge COUNTS its sources rather than ORing them: one measured read out of two
          must not badge the whole page Live. */}
      <div className="flex items-center justify-end gap-2">
        <span className="text-[10px] text-slate-500">
          {loadingSources
            ? 'checking sources'
            : `${measuredSources} of ${SOURCE_TOTAL} sources measured`}
        </span>
        {!loadingSources &&
          (measuredSources === SOURCE_TOTAL ? (
            <LiveDataBadge
              live={measuredSources === SOURCE_TOTAL}
              source={onCall.source}
              detail={`Rotation read from ${onCall.source}; escalation policies read from ${policies.source}; PagerDuty rotations read from ${
                pagerDutySchedules.kind === 'read' ? pagerDutySchedules.schedules.source : 'pagerduty-schedules'
              }. Measured, including where the measurement is zero.`}
            />
          ) : (
            <PendingDataBadge api="On-call rotation / escalation policies / PagerDuty schedules" />
          ))}
      </div>

      <div className="flex items-center gap-1 bg-slate-100 rounded-lg p-1 overflow-x-auto">
        {tabs.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-md text-[11px] font-medium transition whitespace-nowrap ${
              activeTab === tab.id
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-800'
            }`}
          >
            <Icon name={tab.icon} className="w-4 h-4" />
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'current' && (
        <div className="space-y-4">
          {rotationNotice && <ReadNotice {...rotationNotice} />}
          {currentNote && rotationNotice?.detail !== currentNote && (
            <ReadNotice
              tone="neutral"
              title="What the rotation source said about this read"
              detail={currentNote}
            />
          )}

          {onCall.loading ? (
            <PanelSkeleton label="Reading the on-call rotation…" />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <CurrentOnCallPanel
                current={onCall.current}
                coverage={coverage}
                policyCount={policies.measured ? policies.total : null}
              />
              <div className="grid grid-cols-2 gap-3 content-start">
                <StatCard
                  label="Coverage Right Now"
                  value={coverageStat.value}
                  variant={coverageStat.variant}
                  sub={coverageStat.sub}
                  size="sm"
                />
                <StatCard
                  label="Shifts Defined"
                  value={shiftsTile.value}
                  variant={shiftsTile.variant}
                  sub={shiftsTile.sub}
                  size="sm"
                />
                <StatCard
                  label="Escalation Policies"
                  value={policyTile.value}
                  variant={policyTile.variant}
                  sub={policyTile.sub}
                  size="sm"
                />
                <StatCard
                  label="Shift Ends In"
                  value={
                    coverage.kind === 'covered' && shiftEndsMs !== null ? (
                      formatTimeRemaining(shiftEndsMs)
                    ) : (
                      <Unmeasured why="No shift covers the current hour, or the source supplied no end time. There is nothing to count down." />
                    )
                  }
                  variant={coverage.kind === 'covered' && shiftEndsMs !== null ? 'info' : 'muted'}
                  sub={onCall.current?.schedule_name ?? 'no covering shift'}
                  size="sm"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'schedule' && (
        <div className="space-y-4">
          {rotationNotice && <ReadNotice {...rotationNotice} />}
          {onCall.loading ? (
            <PanelSkeleton label="Reading the rotation schedule…" />
          ) : (
            <SchedulePanel
              schedule={onCall.schedule}
              shifts={onCall.data?.weeklySchedule ?? []}
              team={onCall.data?.team ?? []}
              measured={onCall.measured}
            />
          )}
        </div>
      )}

      {activeTab === 'policies' && (
        <div className="space-y-4">
          {policyNotice && <ReadNotice {...policyNotice} />}
          {policies.loading ? (
            <PanelSkeleton label="Reading escalation policies…" />
          ) : (
            <EscalationPoliciesPanel
              records={policies.records}
              total={policies.total}
              measured={policies.measured}
              source={policies.source}
            />
          )}
        </div>
      )}

      {activeTab === 'channels' && (
        <div className="space-y-4">
          {currentNote && (
            <ReadNotice
              tone="neutral"
              title="What the rotation source said about this read"
              detail={currentNote}
            />
          )}
          {/* The PagerDuty connector's own words about the schedules read. Separate from the
              rotation note above because they are two different connectors answering about
              two different things, and a reader has to be able to tell which said which. */}
          {pagerDutySchedules.kind === 'read' && pagerDutySchedules.schedules.note && (
            <ReadNotice
              tone={pagerDutySchedules.schedules.live ? 'caution' : 'neutral'}
              title={
                pagerDutySchedules.schedules.live
                  ? 'Caveat on the PagerDuty schedules read'
                  : 'What the PagerDuty connector said about its schedules read'
              }
              detail={pagerDutySchedules.schedules.note}
            />
          )}
          {pagerDutySchedules.kind === 'failed' && (
            <ReadNotice
              tone="alarm"
              title="Could not read the PagerDuty schedules. The rotation count is unknown, not zero."
              detail={pagerDutySchedules.error}
            />
          )}
          {/* This tab no longer waits on the rotation read: the PagerDuty card is built from
              the connector endpoints, so there is nothing here that the rotation payload
              gates. The channel cards render as soon as the connector reads resolve. */}
          <PagingChannelsPanel
            pagerDutyStatus={pagerDutyStatus}
            pagerDutySchedules={pagerDutySchedules}
          />
        </div>
      )}

      {activeTab === 'history' && <ShiftHistoryPanel />}
    </div>
  );
}
