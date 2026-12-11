/**
 * Fleet-controls derivations. Every honesty gate lives here so it can be tested without a
 * renderer, the same split `agentKillSwitchDerive.ts` uses.
 *
 * THE DEFECT THIS FILE EXISTS TO PREVENT
 * --------------------------------------
 * `EmergencyControls.executeAction` awaited a `setTimeout` and then set a result object
 * unconditionally. There was no verdict function at all, so there was nothing that COULD
 * report failure. The rule encoded below is that a verdict is derived from the response in
 * a fixed order, and the final arm is `'failed'` - never a reassuring default.
 *
 * Four orderings are load-bearing:
 *
 *   1. A contradiction is tested FIRST. `dry_run: true` with `outcome: 'applied'`, or
 *      `outcome: 'applied'` with no applied target, violates the backend contract; the
 *      honest reading is "treat the state as unknown", not either of the two things the
 *      response says.
 *   2. `dry_run` is tested before any success value, so a plan can never be promoted to an
 *      enforcement by a stray field.
 *   3. `'partial'` and `'no_change'` are their own verdicts, not folded into `'applied'`.
 *      "Applied" is the reading that stops an operator looking.
 *   4. `'refused'` and `'unavailable'` are kept apart. Refused means a precondition failed
 *      and is fixable by the operator; unavailable means AWS has no mechanism and never
 *      will be.
 */

import type {
  Achievability,
  ActionTarget,
  BlastRadius,
  FleetActionCatalogRow,
  FleetActionResponse,
} from './governFleetActionsApi';

export const MIN_REASON_LENGTH = 8;
export const MAX_REASON_LENGTH = 500;

export type FleetVerdictKey =
  | 'contradiction'
  | 'plan'
  | 'applied'
  | 'partial'
  | 'no-change'
  | 'refused'
  | 'unavailable'
  | 'failed';

/**
 * The verdict for one response.
 *
 * `destructive` drives the tone: an APPLIED containment is a serious event in both
 * directions and must not render as a green success - the kill-switch panel already makes
 * that choice and this follows it.
 */
export function actionVerdict(resp: FleetActionResponse): FleetVerdictKey {
  const appliedTargets = resp.targets.filter(t => t.outcome === 'applied').length;

  // 1. Contradictions first. Either of these means the response cannot be trusted at
  //    face value, and picking one of its two claims would be guessing.
  if (resp.dry_run && resp.outcome === 'applied') return 'contradiction';
  if (resp.dry_run && appliedTargets > 0) return 'contradiction';
  if (resp.outcome === 'applied' && appliedTargets === 0) return 'contradiction';

  // 2. A plan is a plan.
  if (resp.dry_run) {
    // A refusal on the dry path is still a refusal - it tells the operator the live run
    // would not be permitted either, which is the whole value of previewing.
    if (resp.outcome === 'refused') return 'refused';
    if (resp.outcome === 'unavailable') return 'unavailable';
    return 'plan';
  }

  switch (resp.outcome) {
    case 'applied':
      return 'applied';
    case 'partial':
      return 'partial';
    case 'no_change':
      return 'no-change';
    case 'refused':
      return 'refused';
    case 'unavailable':
      return 'unavailable';
    case 'planned':
      // A live run reporting `planned` is incoherent: the field means no write was made,
      // but dry_run says one was intended.
      return 'contradiction';
    case 'failed':
      return 'failed';
    default:
      // 3. No reassuring fall-through. An outcome this build does not recognise is NOT
      //    evidence that anything worked.
      return 'failed';
  }
}

/** True when the verdict means nothing in AWS changed. */
export function changedNothing(key: FleetVerdictKey): boolean {
  return key === 'plan' || key === 'refused' || key === 'unavailable'
    || key === 'failed' || key === 'no-change';
}

/**
 * Why a reason is unacceptable, or null.
 *
 * Mirrors the backend's `min_length=8` so the operator is told before the round trip
 * rather than by a 422. Trimmed length, because eight spaces is not a reason.
 */
export function reasonProblem(reason: string): string | null {
  const t = (reason ?? '').trim();
  if (t.length === 0) return 'A reason is required — it is the audit record for this action.';
  if (t.length < MIN_REASON_LENGTH) {
    return `At least ${MIN_REASON_LENGTH} characters (${t.length} so far). The backend rejects anything shorter.`;
  }
  if (t.length > MAX_REASON_LENGTH) {
    return `At most ${MAX_REASON_LENGTH} characters (${t.length} so far).`;
  }
  return null;
}

/**
 * Identity of the inputs a preview covers.
 *
 * A live run is unreachable unless a dry run has previewed THESE EXACT inputs; editing the
 * reason or the target invalidates it. Without this, an operator could preview one target
 * and arm another.
 */
export function previewKey(parts: Array<string | boolean | undefined | null>): string {
  return parts.map(p => String(p ?? '')).join('\u0000');
}

/** The typed confirmation must match the target exactly, ignoring surrounding space. */
export function confirmationSatisfied(typed: string, expected: string): boolean {
  const e = (expected ?? '').trim();
  return e.length > 0 && (typed ?? '').trim() === e;
}

/**
 * What the operator must TYPE before a live run, per action.
 *
 * NOTE WHAT THIS FUNCTION CANNOT SEE: there is no `agentId` parameter. `restrict-role`'s
 * confirmation used to be `agentId.trim()` - the id the operator had just picked from a
 * dropdown, so typing it back proved only intent to click. The quantity that matters there
 * is how many OTHER agents share the resolved execution role, which is unreadable without
 * the plan and is exactly what `acknowledge_co_occupants` refers to. Keeping the agent id
 * out of the signature is what stops that regressing: a future author cannot reach for it.
 *
 * `kill` follows the same principle and always has - `blast_radius.agents` is a number only
 * a reader of the blast radius can produce.
 *
 * An empty string means "no confirmation value is available", which
 * `confirmationSatisfied` treats as unsatisfiable, so the live run stays blocked. That is
 * the correct reading of an absent or unmeasured plan; it is never turned into a zero.
 */
export function confirmationTarget(
  actionId: string,
  inputs: {
    preview: FleetActionResponse | null | undefined;
    /** LOG_ONLY | ACTIVE, for `logonly`. */
    mode?: string;
    /** The guardrail id, for `pattern-match`. */
    guardrailId?: string;
  },
): string {
  switch (actionId) {
    case 'kill': {
      const agents = inputs.preview?.blast_radius?.agents;
      return agents != null ? String(agents) : '';
    }
    case 'restrict-role': {
      const co = coOccupantCount(inputs.preview);
      return co === null ? '' : String(co);
    }
    case 'logonly':
      return (inputs.mode ?? '').trim();
    case 'pattern-match':
      return (inputs.guardrailId ?? '').trim();
    default:
      return '';
  }
}

// ───────────────────────────── the acknowledgement ─────────────────────────────
//
// THE DEFECT THIS SECTION EXISTS TO PREVENT
// -----------------------------------------
// `EmergencyControls.call()` contained, literally:
//
//     const ack = true;   // Only ever sent on a live run that already passed every gate.
//
// and sent it as `acknowledge_blast_radius` / `acknowledge_co_occupants`. So the flag was
// true on 100% of live runs from this UI, and the comment's claim was circular: the gate it
// says the run "already passed" IS this flag.
//
// The backend refusal is real and unchanged. `govern_fleet_actions_service.py` refuses a
// live `restrict-role` on a SHARED role when `acknowledge_co_occupants` is absent, and a
// live fleet kill whenever `acknowledge_blast_radius` is absent. The request model
// documents the field as "the operator's statement that they read that list". A client-side
// constant makes that statement on the operator's behalf, which is the one thing it must
// never do - and it is undetectable server-side, because a forged acknowledgement is
// byte-identical to a real one.
//
// So the value now comes from an operator action, and the three functions below are the
// whole of that decision, here rather than in the component so it is testable without a
// renderer. `acknowledgementToSend` is deliberately the ONLY producer of the boolean that
// goes on the wire: its single caller passes the operator's own state, and there is no
// argument any caller can set to force a true.

export interface AcknowledgementRequirement {
  /** True when a live run needs an explicit acknowledgement from the operator. */
  required: boolean;
  /**
   * What is being acknowledged, in MEASURED terms taken from the plan - never a generic
   * "I understand". A confirmation whose text is the same every time is one people learn
   * to click through, which is the failure mode this whole file guards against. Null only
   * when nothing needs acknowledging.
   */
  statement: string | null;
}

/**
 * How many OTHER agents a plan's targets reach, or null when that is not known.
 *
 * Null - not 0 - when there is no plan or the plan produced no target, because "no measured
 * co-occupants" and "nothing measured" are different facts and only one of them is safe to
 * act on. Callers turn null into a blocked live run, never into a zero.
 */
export function coOccupantCount(resp: FleetActionResponse | null | undefined): number | null {
  if (!resp || resp.targets.length === 0) return null;
  return resp.targets.reduce((n, t) => n + t.co_occupants.length, 0);
}

/** Every co-occupant name across a plan's targets, AVA's own machinery flagged. */
function coOccupantNames(resp: FleetActionResponse | null | undefined): string[] {
  if (!resp) return [];
  return resp.targets.flatMap(t =>
    t.co_occupants.map(c => `${c.name}${c.is_ava_machinery ? " (AVA's own machinery)" : ''}`),
  );
}

/**
 * Whether this action's live run needs an acknowledgement, and of what.
 *
 * Mirrors the backend's OWN predicate rather than demanding one unconditionally:
 *
 *  - `kill` / its undo: required on every live run. `_fleet_refusal` refuses a live fleet
 *    kill with `acknowledge_blast_radius` absent, whatever the radius - and the undo is
 *    subject to the same check, deliberately, because removing a containment during an
 *    incident is as consequential as applying one.
 *  - `restrict-role`: required only when the plan reports co-occupants, which is exactly
 *    where `restrict_role` refuses. An unshared role needs no acknowledgement server-side,
 *    and asking for one anyway would train the click-through this is trying to prevent.
 *  - everything else: no acknowledgement field exists on the request, so none is asked for.
 *
 * When the client thinks none is needed and the backend disagrees - a role that gained an
 * occupant between the plan and the live run - the backend refuses and nothing is written.
 * That is the safe direction, and it is why this predicate being slightly behind the estate
 * cannot cause an unacknowledged write.
 */
export function acknowledgementRequirement(
  actionId: string,
  preview: FleetActionResponse | null | undefined,
): AcknowledgementRequirement {
  if (actionId === 'kill') {
    const headline = blastRadiusSummary(preview?.blast_radius).headline;
    return {
      required: true,
      statement: headline
        ? `this stops ${headline}, named in the plan above`
        : 'the plan did not measure a blast radius, so the number of agents this stops is UNKNOWN',
    };
  }

  if (actionId === 'restrict-role') {
    const co = coOccupantCount(preview);
    if (co === null) {
      return {
        required: false,
        statement: null,
      };
    }
    if (co === 0) {
      return { required: false, statement: null };
    }
    return {
      required: true,
      statement:
        `this also stops ${co} agent(s) you did not name, who share the execution role: `
        + `${coOccupantNames(preview).join(', ')}`,
    };
  }

  return { required: false, statement: null };
}

/** True when a live run needs an acknowledgement the operator has not given. */
export function acknowledgementMissing(
  requirement: AcknowledgementRequirement,
  operatorAcknowledged: boolean,
): boolean {
  return requirement.required && operatorAcknowledged !== true;
}

/**
 * The value to put on the wire for `acknowledge_*`.
 *
 * The ONLY input that can make this true is `operatorAcknowledged`, and only on the run the
 * acknowledgement governs. A dry run never asserts one: the dry run is what PRODUCES the
 * list being acknowledged, so an acknowledgement sent with it would predate the thing it
 * refers to.
 */
export function acknowledgementToSend(opts: {
  dryRun: boolean;
  operatorAcknowledged: boolean;
}): boolean {
  return opts.dryRun !== true && opts.operatorAcknowledged === true;
}

export interface BlastRadiusSummary {
  /** Headline sentence. Null when nothing was measured — NOT a zero. */
  headline: string | null;
  /** True when the counts are a floor, which blocks a live run server-side. */
  isFloor: boolean;
  /** The gap that matters: you named N, this reaches M. */
  understated: boolean;
  warnings: string[];
}

/**
 * Reduce a blast radius to what an operator has to read before consenting.
 *
 * `agents == null` is UNMEASURED and renders as such. Substituting 0 would assert an empty
 * fleet from a failed read, which is the honesty rule this repo applies everywhere.
 */
export function blastRadiusSummary(radius: BlastRadius | null | undefined): BlastRadiusSummary {
  if (!radius) {
    return { headline: null, isFloor: false, understated: false, warnings: [] };
  }
  const { roles, agents, agents_requested: requested } = radius;
  const measured = typeof agents === 'number' && typeof roles === 'number';

  const warnings: string[] = [];
  if (!radius.complete) {
    warnings.push(
      'The fleet-wide execution-role walk did not complete, so these counts are a FLOOR. '
      + 'A live run is refused over an incomplete walk: an agent whose role is unknown may '
      + 'sit on a role about to be denied.',
    );
  }
  if (radius.ava_machinery.length > 0) {
    warnings.push(
      `${radius.ava_machinery.length} agent(s) here are AVA's OWN machinery `
      + `(${radius.ava_machinery.join(', ')}). universal_router backs demo-up.sh --traces; `
      + 'the others are eval/test infrastructure. Disclosed, not exempted — some share a '
      + 'role with governed agents, so they cannot be skipped independently.',
    );
  }
  if (radius.default_service_roles.length > 0) {
    warnings.push(
      `${radius.default_service_roles.length} DEFAULT service role(s) are in the radius `
      + `(${radius.default_service_roles.join(', ')}). AWS assigns these to agents that do `
      + 'not exist yet, so a Deny there binds a future deployment rather than containing a '
      + 'known agent.',
    );
  }

  const understated =
    typeof agents === 'number' && typeof requested === 'number' && agents > requested;

  return {
    headline: measured
      ? `${agents} agent(s) across ${roles} execution role(s)`
        + (understated ? ` — you named ${requested}` : '')
      : null,
    isFloor: !radius.complete,
    understated,
    warnings,
  };
}

/** Targets whose role is shared, i.e. the ones with collateral. */
export function sharedTargets(targets: ActionTarget[]): ActionTarget[] {
  return targets.filter(t => t.co_occupants.length > 0);
}

export type AchievabilityKey = 'live' | 'authoring' | 'unavailable';

export function achievabilityKey(a: Achievability): AchievabilityKey {
  if (a === 'achievable') return 'live';
  if (a === 'authoring_only') return 'authoring';
  return 'unavailable';
}

/**
 * The sentence shown in place of an Execute button.
 *
 * Never returns empty for a non-achievable action: a disabled control with no stated
 * reason is the thing this replaces. When the backend somehow sends no `missing`, that
 * absence is reported as an absence rather than being papered over with "unavailable".
 */
export function unavailableExplanation(row: FleetActionCatalogRow): string {
  if (row.achievable === 'achievable') return '';
  if (row.missing && row.missing.trim().length > 0) return row.missing;
  return (
    'This action is not achievable, but the backend returned no explanation for why. '
    + 'Treat that as a gap in the catalog, not as a reason to try it.'
  );
}

/**
 * Can the live button be enabled?
 *
 * Every condition is re-checked in the click handler too. This is the one call that causes
 * an outage, so the gate is duplicated on purpose.
 */
export function liveRunBlocked(opts: {
  achievable: Achievability;
  reasonIssue: string | null;
  previewCoversInputs: boolean;
  confirmationOk: boolean;
  busy: boolean;
  /** Set when the plan reported a refusal — a live run would be refused identically. */
  planRefused: boolean;
  /**
   * Set when this action needs an acknowledgement the operator has not given — see
   * `acknowledgementMissing`. Required rather than optional: the flag it gates used to be a
   * hardcoded `true`, and a field a new call site can omit is how that comes back.
   */
  acknowledgementMissing: boolean;
}): string | null {
  if (opts.achievable !== 'achievable') {
    return 'This action has no AWS mechanism, so there is nothing to run.';
  }
  if (opts.busy) return 'A request is already in flight.';
  if (opts.reasonIssue) return opts.reasonIssue;
  if (!opts.previewCoversInputs) {
    return 'Blocked until a dry run has previewed these exact inputs. A live run is never one click, and never against inputs nobody previewed.';
  }
  if (opts.planRefused) {
    return 'The dry run was REFUSED, so a live run would be refused identically. Resolve the stated precondition first.';
  }
  // Before the typed confirmation, because the acknowledgement is about READING the plan
  // and the typed value is the last keystroke before the write.
  if (opts.acknowledgementMissing) {
    return 'Blocked until you acknowledge the agents this reaches, listed in the plan above. The backend refuses a live run without it, and this UI will not assert it on your behalf.';
  }
  if (!opts.confirmationOk) return 'Type the confirmation value exactly to proceed.';
  return null;
}
