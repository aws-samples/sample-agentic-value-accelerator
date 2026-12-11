/**
 * agentKillSwitchDerive — every predicate behind the REAL agent kill switch UI, as pure
 * functions over the wire payloads.
 *
 * `AgentKillSwitchPanel.tsx` holds no logic of its own. That is deliberate for two
 * reasons:
 *
 *  1. vitest here runs `src/**\/*.test.ts` with no jsdom and no React Testing Library, so
 *     a component test is not possible in this repo. Logic that cannot be tested where it
 *     lives has to move somewhere it can be — and the logic guarding a DESTRUCTIVE
 *     control is the last place to accept "it looked right".
 *  2. The honesty rules this surface has to obey are stateable as properties, and
 *     `test_agent_killswitch_derive.test.ts` asserts them over generated inputs.
 *
 * ## The four rules every function here obeys
 *
 * - **`armed === true` or it is not armed-displayed.** `armed: null` means IAM could not
 *   be read, which is UNKNOWN, not "not armed". Rendering null as a clear state would be
 *   a false all-clear on the one control an operator checks during an incident — see the
 *   backend's own note in `models/govern_agent_killswitch.py::AgentKillSwitchState.armed`.
 *   `armedDisplay` goes one step further than the wire contract and refuses `armed: false`
 *   as a clear state unless `live === true`, because an absent reading and a measured
 *   absence are not the same claim.
 * - **A limb that did not report is not a limb that succeeded.** `limbRows` always yields
 *   all three limbs of HKMA R.4.3 in fixed order, with `result: null` for any the response
 *   omitted. A missing row renders as "did not report", never as a check.
 * - **A dry run is never an enforcement.** `armVerdict` reads `dry_run` FIRST, so no
 *   combination of limb outcomes can promote a plan to an applied action. It also names
 *   the inverse case nothing else does: a LIVE run whose limbs all failed is
 *   `live-no-effect` — the agent is still running, and saying nothing there is the most
 *   dangerous available silence.
 * - **Nothing is assumed about armability.** The probe behind `armabilityFromDimension`
 *   returns three-valued (`ready` / `unavailable` / unknown) and this module keeps the
 *   fourth state the UI genuinely has — `not-probed` — separate from all of them.
 */
import type {
  AgentKillSwitchResponse,
  AgentKillSwitchState,
  AwsDiscoveredAgent,
  DimensionScore,
  KillSwitchLimbName,
  KillSwitchLimbOutcome,
  KillSwitchLimbResult,
} from '../../api/client';

/**
 * The three limbs of HKMA R.4.3, in the order the backend reports them. Fixed, because
 * the UI renders this list verbatim rather than iterating the response — that is what
 * makes an omitted limb visible instead of invisible.
 */
export const KILL_SWITCH_LIMBS = [
  'access_revocation',
  'session_termination',
  'inbound_block',
] as const satisfies readonly KillSwitchLimbName[];

export const LIMB_LABELS: Record<KillSwitchLimbName, string> = {
  access_revocation: 'Access revocation',
  session_termination: 'Session termination',
  inbound_block: 'Inbound block',
};

/**
 * What each limb is for, in the operator's terms. Rendered beside the outcome so the
 * detail string (which names an AWS API) is not the only explanation on screen.
 */
export const LIMB_PURPOSE: Record<KillSwitchLimbName, string> = {
  access_revocation:
    'Attaches an inline Deny to the agent’s execution role. Binds mid-session, and is the limb that actually stops the agent acting.',
  session_termination:
    'StopRuntimeSession for session ids YOU supply. AWS exposes no way to enumerate live runtime sessions, so this limb can never cover sessions you did not name.',
  inbound_block:
    'Refusing new invocations at the endpoint. Not implemented on purpose — it would need a change that is not cheaply reversible.',
};

/** Backend bounds on `AgentKillSwitchRequest.reason`. Mirrored so the UI fails fast. */
export const MIN_REASON_LENGTH = 8;
export const MAX_REASON_LENGTH = 500;

/**
 * The id form the kill-switch endpoints accept, derived from a discovered agent.
 *
 * `GovernAgentKillSwitchService.resolve_execution_role` accepts `agentcore-<id>`,
 * `bedrock-<id>` or a bare id, and uses the prefix to choose which control-plane API to
 * ask. Returns null rather than guessing for an unrecognised platform: arming the wrong
 * role is worse than not arming, and a bare id would make the backend probe BOTH
 * platforms and silently pick whichever answered.
 */
export function killSwitchAgentId(
  agent: Pick<AwsDiscoveredAgent, 'id' | 'platform'>,
): string | null {
  if (!agent.id) return null;
  if (agent.platform === 'agentcore-runtime') return `agentcore-${agent.id}`;
  if (agent.platform === 'bedrock-agent') return `bedrock-${agent.id}`;
  return null;
}

/** One selectable agent, plus why it is not selectable when it is not. */
export interface KillSwitchTarget {
  /** The id to send to the endpoints. */
  killSwitchId: string;
  /** AWS's own name for the agent. */
  name: string;
  platform: string;
  status: string;
}

/**
 * The agents a kill switch can actually act on, and the ones it cannot.
 *
 * Discovery is multi-platform and the switch is not: an agent whose platform does not map
 * to a resolvable id is reported in `unsupported` rather than dropped, so the picker can
 * say "3 of 31 discovered agents are not targetable" instead of quietly showing 28.
 */
export function killSwitchTargets(agents: readonly AwsDiscoveredAgent[]): {
  targets: KillSwitchTarget[];
  unsupported: AwsDiscoveredAgent[];
} {
  const targets: KillSwitchTarget[] = [];
  const unsupported: AwsDiscoveredAgent[] = [];
  for (const a of agents) {
    const killSwitchId = killSwitchAgentId(a);
    if (killSwitchId === null) {
      unsupported.push(a);
      continue;
    }
    targets.push({
      killSwitchId,
      name: a.name || killSwitchId,
      platform: a.platform,
      status: a.status || '',
    });
  }
  return { targets, unsupported };
}

export type ArmedKey = 'armed' | 'not-armed' | 'unknown';

export interface ArmedDisplay {
  key: ArmedKey;
  label: string;
  /** Why this is the state being shown. Always set — an operator needs the basis. */
  basis: string;
}

/**
 * How to render `AgentKillSwitchState.armed`. The whole honesty gate of this surface.
 *
 * `armed === true` is the ONLY input that produces `armed`. Everything else that is not a
 * confirmed, live-read absence is `unknown`, including `armed: false` on a response whose
 * `live` is false — the backend only emits that combination on its unresolvable-role path,
 * where it explicitly says the state is unknown.
 */
export function armedDisplay(state: AgentKillSwitchState): ArmedDisplay {
  if (state.armed === true) {
    return {
      key: 'armed',
      label: 'ARMED',
      basis: state.policy_name
        ? `Inline policy ${state.policy_name} is present on this agent's execution role.`
        : "The deny policy is present on this agent's execution role.",
    };
  }
  if (state.armed === false && state.live === true) {
    return {
      key: 'not-armed',
      label: 'NOT ARMED',
      basis: 'IAM was read and the deny policy is confirmed absent.',
    };
  }
  if (state.armed === false) {
    return {
      key: 'unknown',
      label: 'UNKNOWN',
      basis:
        'The response reported no deny policy but did not report a live IAM read, so this is not a measured absence.',
    };
  }
  return {
    key: 'unknown',
    label: 'UNKNOWN',
    basis:
      'IAM could not be read for this agent. This is NOT a statement that the kill switch is off — the state is genuinely unknown.',
  };
}

/** Semantic tone for a limb outcome. The component maps these to colour; this does not. */
export type LimbTone = 'applied' | 'planned' | 'skipped' | 'failed' | 'unavailable' | 'unreported';

/**
 * One rendered limb row. `result === null` means the response carried no row for this
 * limb, which is `unreported` — distinct from every outcome the backend can send, and
 * never shown as a success.
 */
export interface LimbRow {
  limb: KillSwitchLimbName | string;
  label: string;
  purpose: string | null;
  result: KillSwitchLimbResult | null;
  tone: LimbTone;
}

const OUTCOME_TONE: Record<KillSwitchLimbOutcome, LimbTone> = {
  applied: 'applied',
  planned: 'planned',
  skipped: 'skipped',
  failed: 'failed',
  unavailable: 'unavailable',
};

/**
 * All three limbs in fixed order with whatever the response said about each, plus any
 * limb name the response carried that this build does not know about (appended rather
 * than discarded — an unrecognised limb is information, and dropping it would hide a
 * backend that had grown a fourth).
 */
export function limbRows(resp: AgentKillSwitchResponse | null): LimbRow[] {
  const byLimb = new Map<string, KillSwitchLimbResult>();
  for (const l of resp?.limbs ?? []) {
    // First write wins, so a duplicated limb cannot have its outcome overwritten by a
    // later, weaker row without the duplicate being visible in `extra` below.
    if (!byLimb.has(l.limb)) byLimb.set(l.limb, l);
  }
  const rows: LimbRow[] = KILL_SWITCH_LIMBS.map((limb) => {
    const result = byLimb.get(limb) ?? null;
    return {
      limb,
      label: LIMB_LABELS[limb],
      purpose: LIMB_PURPOSE[limb],
      result,
      tone: result ? OUTCOME_TONE[result.outcome] ?? 'unreported' : 'unreported',
    };
  });
  for (const [name, result] of byLimb) {
    if ((KILL_SWITCH_LIMBS as readonly string[]).includes(name)) continue;
    rows.push({
      limb: name,
      label: name,
      purpose: null,
      result,
      tone: OUTCOME_TONE[result.outcome] ?? 'unreported',
    });
  }
  return rows;
}

/** Limb names the response did not mention at all. */
export function unreportedLimbs(resp: AgentKillSwitchResponse | null): KillSwitchLimbName[] {
  const seen = new Set((resp?.limbs ?? []).map((l) => l.limb));
  return KILL_SWITCH_LIMBS.filter((l) => !seen.has(l));
}

/**
 * What an arm response licenses the UI to say.
 *
 *  - `plan`            a dry run. Nothing was applied, whatever the limbs say.
 *  - `armed`           a live run with at least one APPLIED limb.
 *  - `live-no-effect`  a live run that applied NOTHING. The agent is still running, and
 *                      this is the case a naive "the call succeeded" reading gets wrong.
 *  - `contradiction`   `dry_run: true` with `armed: true`, which the backend contract
 *                      forbids. Surfaced rather than resolved: a response that breaks its
 *                      own contract is not something a UI should quietly pick a side on.
 */
export type ArmVerdict = 'plan' | 'armed' | 'live-no-effect' | 'contradiction';

export function armVerdict(resp: AgentKillSwitchResponse): ArmVerdict {
  if (resp.dry_run) return resp.armed === true ? 'contradiction' : 'plan';
  return resp.armed === true ? 'armed' : 'live-no-effect';
}

/**
 * What a disarm response licenses the UI to say. `armed` is always false on a disarm
 * response, so the arm verdict's test would read every disarm as `live-no-effect`; the
 * signal here is the access-revocation limb instead.
 */
export type DisarmVerdict = 'plan' | 'removed' | 'live-no-effect';

export function disarmVerdict(resp: AgentKillSwitchResponse): DisarmVerdict {
  if (resp.dry_run) return 'plan';
  const revoked = (resp.limbs ?? []).some(
    (l) => l.limb === 'access_revocation' && l.outcome === 'applied',
  );
  return revoked ? 'removed' : 'live-no-effect';
}

/**
 * Why the reason field is not yet acceptable, or null when it is.
 *
 * The reason is the audit record HKMA R.4's "auditable records" expects, and the backend
 * enforces `min_length=8`. Validating here as well means the operator is told before the
 * request, not by a 422 during an incident.
 */
export function reasonProblem(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return 'A reason is required. It is the audit record for this action, not a formality.';
  }
  if (trimmed.length < MIN_REASON_LENGTH) {
    return `A reason must be at least ${MIN_REASON_LENGTH} characters — the backend rejects shorter.`;
  }
  if (trimmed.length > MAX_REASON_LENGTH) {
    return `A reason must be at most ${MAX_REASON_LENGTH} characters (currently ${trimmed.length}).`;
  }
  return null;
}

/**
 * Session ids from free text. Whitespace- or comma-separated, de-duplicated in first-seen
 * order so a pasted list with a repeat does not inflate the "would stop N sessions" count.
 */
export function parseSessionIds(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,]+/)) {
    if (!part) continue;
    if (seen.has(part)) continue;
    seen.add(part);
    out.push(part);
  }
  return out;
}

/**
 * The typed-confirmation gate on the destructive step. The operator must type the target
 * agent id EXACTLY — case-sensitive, after trimming surrounding whitespace only.
 *
 * The id rather than a fixed word like "ARM" on purpose: a fixed word confirms intent to
 * arm something, while the id confirms intent to arm THIS agent, and selecting the wrong
 * row from a 31-agent picker is the realistic error here.
 */
export function confirmationSatisfied(typed: string, agentId: string): boolean {
  if (!agentId) return false;
  return typed.trim() === agentId;
}

/**
 * Identity of the inputs a dry-run preview covered.
 *
 * The live arm is gated on a preview of the SAME inputs, so editing the reason or the
 * session list after previewing invalidates the preview instead of silently arming
 * against something nobody previewed.
 */
export function previewKey(agentId: string, reason: string, sessionIds: readonly string[]): string {
  return JSON.stringify([agentId, reason.trim(), [...sessionIds]]);
}

/**
 * The execution role a dry-run preview resolved, to be sent back as `expected_role` on the
 * live arm. `previewKey` guarantees the preview covered the same INPUTS; this guarantees the
 * write lands on the same ROLE.
 *
 * The race it closes: the panel renders a role, the operator approves that role, and the
 * arm then re-resolves the agent and writes an IAM Deny to whatever it finds. If the agent
 * moved execution role in between — a redeploy, a manual change, a role-isolation migration
 * — the Deny lands on a role the operator never saw and never approved. The backend REFUSES
 * the access-revocation limb when the agent no longer resolves to the stated role, so
 * sending this value converts a silent redirect into a refusal.
 *
 * Read from the `access_revocation` limb specifically: that is the limb that writes IAM, and
 * the other two never carry a role. `target` is a masked ARN tail, which the backend accepts
 * alongside a full ARN and a bare role name.
 *
 * Returns null — never `''`, never a placeholder — when no role was resolved. That is a
 * MEASURED absence: the limb reports no target when the role could not be read, so nothing
 * was shown and nothing was approved, and "no expectation stated" is the truthful request.
 * The empty string specifically must not be returned: the backend normalises `?expected_role=`
 * to absent precisely because it cannot distinguish an operator's intent from a client
 * serialising `undefined`, so emitting `''` would quietly opt out of the guard while looking
 * like it had been used. A whitespace-only target is treated the same way.
 */
export function previewedExpectedRole(preview: AgentKillSwitchResponse | null): string | null {
  const target = preview?.limbs.find((l) => l.limb === 'access_revocation')?.target;
  return (target || '').trim() ? (target as string) : null;
}

/**
 * `AgentKillSwitchResponse.at` as a Date, correcting for the backend's naive UTC.
 *
 * The field is `datetime.utcnow()`, which FastAPI serialises WITHOUT a timezone
 * designator ("2026-10-21T16:45:33.123456"). `new Date(...)` on a date-time string with
 * no offset is interpreted as LOCAL time, so rendering it raw shifts the audit timestamp
 * of an arm by the viewer's UTC offset — silently, and in the direction that makes an
 * incident timeline wrong. A trailing `Z` is appended when, and only when, the string
 * carries no designator of its own.
 *
 * Returns null for an unparseable value rather than `Invalid Date`, so the caller renders
 * nothing instead of the word "Invalid".
 */
export function responseTimestamp(at: string | null | undefined): Date | null {
  if (!at) return null;
  // Matches a trailing `Z`, `+hh:mm`, `-hh:mm`, `+hhmm` or `+hh`. A bare date ("2026-10-21")
  // is already UTC by spec, so it is left alone.
  const hasZone = /(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/.test(at);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(at);
  const d = new Date(hasZone || dateOnly ? at : `${at}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Whether this deployment can arm at all. `not-probed` is the UI's own fourth state. */
export type ArmabilityState = 'ready' | 'unavailable' | 'unknown' | 'not-probed';

export interface Armability {
  state: ArmabilityState;
  detail: string | null;
}

/** The posture finding this reads. Produced by `probe_agent_killswitch_armable`. */
export const ARMABILITY_FINDING_ITEM = 'agent_killswitch_armable';

/**
 * Armability, from the `killswitch_ready` posture dimension.
 *
 * `probe_agent_killswitch_armable` simulates `iam:PutRolePolicy` against the BACKEND's own
 * role, so this is a deployment-level fact and not a per-agent one — the UI must say so.
 * It is three-valued at the source (`ready` / `unavailable` / `unknown`, where unknown
 * means the simulation itself could not run), and this function adds `not-probed` for the
 * case where the dimension was never fetched or carried no such finding. Those four are
 * kept apart because only one of them licenses "arming will work".
 */
export function armabilityFromDimension(dim: DimensionScore | null): Armability {
  if (!dim) return { state: 'not-probed', detail: null };
  const finding = (dim.findings ?? []).find((f) => f.item === ARMABILITY_FINDING_ITEM);
  if (!finding) return { state: 'not-probed', detail: null };
  const detail = finding.detail ?? null;
  if (finding.status === 'ready') return { state: 'ready', detail };
  if (finding.status === 'unavailable') return { state: 'unavailable', detail };
  return { state: 'unknown', detail };
}
