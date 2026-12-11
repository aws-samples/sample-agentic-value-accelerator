/**
 * agentDeepLinkResolve — classifying an agent id that arrived in a URL.
 *
 * ## Why this is a separate module from `ActOnAgentLink.tsx`
 *
 * Two reasons, and the first one is a real bug avoided rather than a preference.
 *
 *  1. **Import cycle.** `ActOnAgentLink.tsx` imports `EMERGENCY_CONTROLS_ANCHOR` from
 *     `EmergencyControls.tsx` so the link's fragment and the DOM id it targets are the
 *     SAME symbol and cannot drift. `EmergencyControls` renders `AgentKillSwitchPanel`,
 *     and the panel is the consumer of this resolver — so putting the resolver in
 *     `ActOnAgentLink.tsx` closes the loop
 *     `EmergencyControls -> panel -> ActOnAgentLink -> EmergencyControls`. That cycle
 *     happens to survive today only because the anchor is referenced inside a function
 *     body rather than at module scope; one future top-level reference turns it into a
 *     temporal-dead-zone crash on the fleet page. Breaking the edge here is cheaper than
 *     relying on that.
 *  2. **Testability.** vitest here runs `src/**\/*.test.ts` with no jsdom. A pure `.ts`
 *     module is unit-testable with no React, no Router context and no transitive pull on
 *     the axios client — the same reason `agentKillSwitchDerive.ts` exists.
 *
 * ## The one rule
 *
 * **A URL may PRESELECT. A URL may never ACT.** `selectedIdFromResolution` is the only
 * producer of the id the picker receives and returns '' for every verdict but `matched`.
 * Nothing here can reach a reason, a dry-run preview, an acknowledgement or a typed
 * confirmation — those are operator actions, and server-side a forged confirmation is
 * byte-identical to a real one, so the UI is the only layer that can hold the line.
 */
import type { KillSwitchTarget } from './agentKillSwitchDerive';

/**
 * The platform prefixes `GovernAgentKillSwitchService.resolve_execution_role` understands.
 * Mirrored from `killSwitchAgentId` in `agentKillSwitchDerive`, which is the producer.
 */
export const KILL_SWITCH_PREFIXES = ['agentcore-', 'bedrock-'] as const;

/** Defensive ceiling. AWS runtime ids run ~40 chars; this is a sanity bound, not a rule. */
export const MAX_PRESELECT_LENGTH = 200;

export type PreselectResolution =
  /** No `?agent=` was supplied. The panel behaves exactly as it did before deep links. */
  | { kind: 'none' }
  /**
   * An id was supplied but AWS discovery has not answered, so it can be neither confirmed
   * nor denied. Deliberately NOT `not-found`: an unanswered read is not a measured
   * absence, and "no such agent" from an empty list is a fabricated verdict.
   */
  | { kind: 'pending'; requested: string }
  /** The id is one of the discovered, targetable agents. The only kind that selects. */
  | { kind: 'matched'; requested: string; target: KillSwitchTarget }
  /** Discovery answered and nothing matched. `discovered` is the denominator. */
  | { kind: 'not-found'; requested: string; discovered: number }
  /** The id cannot be a kill-switch id at all. `reason` is rendered verbatim. */
  | { kind: 'malformed'; requested: string; reason: string };

export interface PreselectInputs {
  /** The raw `?agent=` value, or null/undefined when absent. */
  requested: string | null | undefined;
  /** `killSwitchTargets(agents).targets` — the agents the switch can actually act on. */
  targets: readonly KillSwitchTarget[];
  /**
   * False while no agent list exists yet (`agents === undefined`) or a fetch is in
   * flight. Gates `not-found`, the only verdict that needs a denominator.
   */
  discoveryAnswered: boolean;
}

/**
 * Classify a deep-linked agent id. Pure, total, and the only thing allowed to decide that
 * a preselect is usable.
 *
 * Matching is EXACT and case-sensitive. AgentCore runtime ids carry mixed case
 * (`agentcore-hallucinator_guardian-k5TFhb47tF` — measured live, 2026-10-28) and the
 * kill-switch endpoints are case-sensitive, so case-folding a near-miss into a match
 * would select a different agent than the link named. A case difference is `not-found`,
 * which is the honest answer; the manual id field is still there.
 */
export function resolvePreselectedAgent(inputs: PreselectInputs): PreselectResolution {
  const requested = (inputs.requested ?? '').trim();
  if (!requested) return { kind: 'none' };

  if (requested.length > MAX_PRESELECT_LENGTH) {
    return {
      kind: 'malformed',
      requested: requested.slice(0, MAX_PRESELECT_LENGTH),
      reason: `The linked id is ${requested.length} characters long, which no AWS agent id is.`,
    };
  }
  if (/\s/.test(requested)) {
    return {
      kind: 'malformed',
      requested,
      reason: 'The linked id contains whitespace, which no AWS agent id does.',
    };
  }
  if (!KILL_SWITCH_PREFIXES.some(p => requested.startsWith(p))) {
    return {
      kind: 'malformed',
      requested,
      reason:
        'The linked id carries no platform prefix. The kill switch needs '
        + '"agentcore-<runtimeId>" or "bedrock-<agentId>", because the prefix selects '
        + 'which control-plane API resolves the execution role — a bare id makes the '
        + 'backend try both and silently use whichever answers.',
    };
  }

  const target = inputs.targets.find(t => t.killSwitchId === requested);
  if (target) return { kind: 'matched', requested, target };

  if (!inputs.discoveryAnswered) return { kind: 'pending', requested };
  return { kind: 'not-found', requested, discovered: inputs.targets.length };
}

/**
 * The value to put in the picker, and the ONLY producer of it.
 *
 * Every non-`matched` kind yields the empty string, so an unrecognised link can never
 * populate `agentId`. There is no argument a caller can pass to force a non-empty return
 * — the same shape as `acknowledgementToSend` in `fleetActionDerive`, and for the same
 * reason: a dangerous value must have exactly one inspectable origin.
 */
export function selectedIdFromResolution(resolution: PreselectResolution): string {
  return resolution.kind === 'matched' ? resolution.target.killSwitchId : '';
}
