/**
 * ActOnAgentLink — the ONE place that knows how to send an operator from a registry row
 * to the fleet kill switch with that agent already selected.
 *
 * ## The rule this whole module exists to enforce
 *
 * **A URL may PRESELECT. A URL may never ACT.**
 *
 * The link produced here carries exactly one search parameter — `agent` — plus the
 * fragment that scrolls the controls panel into view. It carries no `arm`, no `dry_run`,
 * no acknowledgement, and no typed-confirmation value, and there is no code path by which
 * it could grow one: `fleetKillSwitchLink` builds the query from a single
 * `URLSearchParams.set('agent', …)` and `test_registry_deeplink_gates.test.ts` parses the
 * result and asserts the parameter key set is exactly `['agent']`.
 *
 * That matters because of what is on the other end. `AgentKillSwitchPanel`'s live arm
 * attaches an inline IAM Deny to an agent's execution role, which binds mid-session and
 * is a real outage for that agent. Three operator-supplied values stand between a page
 * load and that write: a reason (>= 8 chars), a dry-run PREVIEW of the same inputs, and
 * the agent id typed back by hand. A link that filled in any of them would convert a
 * navigation into an enforcement, and a forged confirmation is byte-identical to a real
 * one — the backend cannot tell them apart, so the UI is the only place this can be held.
 * Preselection is a READ: it causes one `GET …/state` call and nothing else.
 *
 * ## The consumer half
 *
 * `resolvePreselectedAgent` is re-exported from here so there is ONE import site for the
 * whole contract, but it is DEFINED in `agentDeepLinkResolve.ts` — this file imports
 * `EmergencyControls` for the anchor, and `EmergencyControls` renders the panel that
 * consumes the resolver, so defining it here would close an import cycle. That module's
 * header has the detail.
 *
 * It exists to kill a specific defect: seeding the
 * picker's `<select value={…}>` with an id that is not in its option list renders a
 * VISUALLY EMPTY picker while `agentId` is a real non-empty string. Everything downstream
 * — the measured-state read, the reason field, the preview button — then behaves as
 * though a target were chosen, from a control that reads "— select an agent —". So an
 * unrecognised id resolves to `not-found` or `malformed` and seeds NOTHING; only
 * `matched` yields an id, via `selectedIdFromResolution`, which is the single producer of
 * that string.
 *
 * Absent is not zero and unreadable is not absent: while AWS discovery has not answered,
 * the resolution is `pending`, never `not-found`. Saying "no such agent" because the list
 * has not loaded yet would be a fabricated verdict.
 */
import type { ReactElement } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from './icons';
import { EMERGENCY_CONTROLS_ANCHOR } from './EmergencyControls';

/** The route that mounts `FleetOverview`, which mounts `EmergencyControls`. */
export const FLEET_CONTROLS_PATH = '/govern/fleet';

/**
 * The single search-parameter name the deep link uses. Exported so the reader
 * (`EmergencyControls`) and the writer (here) name the same thing.
 */
export const AGENT_PARAM = 'agent';

/**
 * The URL that opens the fleet kill switch with `killSwitchId` preselected.
 *
 * `killSwitchId` is the PREFIXED form (`agentcore-<runtimeId>` / `bedrock-<agentId>`) —
 * see `killSwitchAgentId` in `agentKillSwitchDerive`. A bare id makes the backend probe
 * both control planes and silently pick whichever answers, so the prefix is not cosmetic.
 *
 * A blank id yields the panel's URL with NO `agent` parameter rather than `?agent=`: an
 * empty preselect is the same thing as no preselect, and emitting the key would make the
 * panel render a "could not resolve" notice for a request nobody made.
 */
export function fleetKillSwitchLink(killSwitchId: string): string {
  const id = (killSwitchId ?? '').trim();
  if (!id) return `${FLEET_CONTROLS_PATH}#${EMERGENCY_CONTROLS_ANCHOR}`;
  const params = new URLSearchParams();
  params.set(AGENT_PARAM, id);
  return `${FLEET_CONTROLS_PATH}?${params.toString()}#${EMERGENCY_CONTROLS_ANCHOR}`;
}

/**
 * Re-exported so a consumer has ONE import site for the whole deep-link contract: the
 * producer (`fleetKillSwitchLink`), the affordance (`ActOnAgentLink`) and the consumer-side
 * verdict (`resolvePreselectedAgent`). The definitions live in `agentDeepLinkResolve.ts`
 * because this file imports `EmergencyControls` and the panel that consumes the resolver is
 * rendered BY `EmergencyControls` - see that module's header for the cycle this avoids.
 */
export {
  resolvePreselectedAgent,
  selectedIdFromResolution,
  KILL_SWITCH_PREFIXES,
  MAX_PRESELECT_LENGTH,
  type PreselectResolution,
  type PreselectInputs,
} from './agentDeepLinkResolve';

// ────────────────────────────────── the link itself ──────────────────────────────────

export interface ActOnAgentLinkProps {
  /** The prefixed kill-switch id, or null when this row has no resolvable target. */
  killSwitchId: string | null;
  /** The agent's name, for the accessible label. Never used to build the URL. */
  agentLabel: string;
  /**
   * Why the link is unavailable. When set, a non-interactive span is rendered carrying
   * this text — a disabled control with no reason is indistinguishable from a bug.
   */
  disabledReason?: string;
  className?: string;
  /**
   * Render the short label ("Act") instead of the full one ("Act on this agent").
   *
   * Added 2026-11-12 for the Agent Registry's per-row Act column. That table has ten
   * columns inside an `overflow-hidden` card, and the full label either wrapped to three
   * lines per row or pushed the column past the clip boundary where it could not be
   * reached at all — both measured by driving the page.
   *
   * ONLY THE VISIBLE TEXT SHORTENS. `aria-label` and `title` keep the full sentences in
   * both modes, including the "selecting is a read — nothing is armed" clause, because
   * that clause is the thing that stops an operator believing the link is destructive.
   * Shrink what you RENDER, never what the control says about itself.
   */
  compact?: boolean;
}

const BASE =
  'inline-flex items-center gap-1 text-[10px] font-medium rounded px-1.5 py-0.5 '
  + 'focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1';

/**
 * "Act on this agent" — a navigation affordance, deliberately not a button.
 *
 * It is an anchor so the browser's own semantics apply (middle-click, copy link), and
 * because a `<button>` beside a destructive control invites the reading that clicking it
 * does something to the agent. It does not: it changes the page.
 *
 * `stopPropagation` is mandatory and not optional politeness — the registry row this sits
 * inside is itself the expand toggle, so without it one click both navigates away and
 * toggles a panel the operator will never see.
 */
export function ActOnAgentLink({
  killSwitchId,
  agentLabel,
  disabledReason,
  className,
  compact,
}: ActOnAgentLinkProps): ReactElement {
  const id = (killSwitchId ?? '').trim();
  const blocked = disabledReason ?? (id ? null : 'This record has no resolvable fleet agent id, so the kill switch has no target to act on.');
  const label = compact ? 'Act' : 'Act on this agent';

  if (blocked) {
    return (
      <span
        aria-disabled="true"
        title={blocked}
        className={`${BASE} border border-dashed border-slate-300 text-slate-400 cursor-not-allowed ${className ?? ''}`}
      >
        <Icon name="no-symbol" className="w-3 h-3" strokeWidth={2} />
        {label}
      </span>
    );
  }

  return (
    <Link
      to={fleetKillSwitchLink(id)}
      onClick={e => e.stopPropagation()}
      aria-label={`Open the fleet kill switch with ${agentLabel} preselected. This only selects the agent; arming requires a reason, a dry run and a typed confirmation.`}
      title="Opens the fleet kill switch with this agent selected. Selecting is a read — nothing is armed."
      className={`${BASE} border border-slate-200 text-blue-700 hover:bg-blue-50 hover:border-blue-200 focus-visible:ring-blue-400 ${className ?? ''}`}
    >
      <Icon name="arrow-top-right-on-square" className="w-3 h-3" strokeWidth={2} />
      {label}
    </Link>
  );
}

export default ActOnAgentLink;
