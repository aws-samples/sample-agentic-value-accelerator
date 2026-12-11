/**
 * The registry row id, minted in one place — and the ONE function that converts it back
 * to the fleet id every act endpoint speaks.
 *
 * WHY THIS EXISTS. The same AWS agent is named nine different ways across this codebase.
 * Two of those nine are minted here, inline, in `useAgentRegistry.ts`:
 *
 *   `live-${a.platform}-${a.id}`   (:281)  an AWS-discovered agent
 *   `live-${d.deployment_id}`      (:161)  an AVA deployment
 *
 * while every fleet, kill-switch and inventory-gate endpoint keys agents as
 * `agentcore-<runtimeId>` / `bedrock-<agentId>`. The backend's side of that conversion was
 * collapsed into `core/agent_id.py` on 2026-11-12 (it had been implemented 19 times); this
 * is the frontend's side.
 *
 * THE CONVERSION IS THE DANGEROUS PART, not the minting. Handed an unprefixed id, the
 * kill-switch backend probes BOTH control planes and acts on whichever answers — so a
 * dropped or wrong prefix does not raise, it attaches an IAM Deny to a different agent
 * than the operator clicked. That is why `fleetAgentIdFromRowId` REFUSES with a stated
 * reason rather than falling back to a bare id, and why the prefixes are a mapping that a
 * gate can enumerate rather than two `if`s in a component.
 *
 * `AgentRegistry.tsx` already un-mints this prefix with a regex in two places
 * (`tagEvidenceFor`, and the Act column's target derive). Those are the callers this
 * module exists to collapse; the regex surgery is the symptom of there being no shared
 * definition, not a thing to be proud of.
 */

/** AWS discovery platform -> the prefix every Govern act endpoint routes on. */
export const FLEET_PREFIX_BY_PLATFORM = {
  'agentcore-runtime': 'agentcore-',
  'bedrock-agent': 'bedrock-',
} as const;

export type DiscoveredPlatform = keyof typeof FLEET_PREFIX_BY_PLATFORM;

/** The marker every client-minted registry row id starts with. */
export const ROW_ID_PREFIX = 'live-';

/**
 * The row id for an AWS-discovered agent: `live-<platform>-<bareId>`.
 *
 * Kept as the existing shape deliberately. It is NOT the fleet id and must never be sent
 * to an endpoint — it exists so the client can tell a discovered row from a seeded one
 * (`id.startsWith('live-')` is the predicate the Live badge and several honesty gates use).
 * Changing it would be a wider change than collapsing the mint sites.
 */
export function discoveredRowId(platform: string, bareId: string): string {
  return `${ROW_ID_PREFIX}${platform}-${bareId}`;
}

/** The row id for an AVA deployment: `live-<deploymentId>`. No platform to carry. */
export function deploymentRowId(deploymentId: string): string {
  return `${ROW_ID_PREFIX}${deploymentId}`;
}

export interface FleetTarget {
  /** The prefixed id an act endpoint can route on, or null when none resolves. */
  fleetAgentId: string | null;
  /** Why not. Always set when `fleetAgentId` is null; never set otherwise. */
  reason?: string;
}

/**
 * Convert a registry row id back to the fleet agent id the act endpoints need.
 *
 * Refuses rather than guessing. The bare id is NOT an acceptable fallback: see the module
 * docstring — it routes to an arbitrary control plane.
 *
 * The regex matches the platform from a fixed alternation rather than splitting on `-`,
 * because a real AgentCore runtime id always carries a `-<10 chars>` suffix and both the
 * platform names themselves contain a dash. A `split('-')` implementation passes a simple
 * fixture and truncates every real id.
 */
export function fleetAgentIdFromRowId(
  rowId: string | null | undefined,
  opts: { isDemo?: boolean } = {},
): FleetTarget {
  if (opts.isDemo) {
    return {
      fleetAgentId: null,
      reason:
        'This is a seeded demo row. There is no AWS agent behind it, so there is nothing '
        + 'for an act to reach. Live-discovered rows carry a Live badge.',
    };
  }

  const raw = (rowId ?? '').trim();
  const platforms = Object.keys(FLEET_PREFIX_BY_PLATFORM).join('|');
  const m = new RegExp(`^${ROW_ID_PREFIX}(${platforms})-(.+)$`).exec(raw);
  if (!m) {
    return {
      fleetAgentId: null,
      reason:
        'This record is not a live-discovered AWS runtime — it is a catalog entry, a '
        + 'Build definition, an AVA deployment or an external registration — so no fleet '
        + 'agent id resolves from it. The act endpoints reach running AWS agents only.',
    };
  }

  const [, platform, bareId] = m;
  const prefix = FLEET_PREFIX_BY_PLATFORM[platform as DiscoveredPlatform];
  if (!prefix || !bareId) {
    return {
      fleetAgentId: null,
      reason:
        `This row's platform ("${platform}") maps to no fleet prefix, so the id the `
        + 'endpoints need cannot be built. Nothing is assumed: an unprefixed id would '
        + 'make the backend probe both control planes and act on whichever answered.',
    };
  }
  return { fleetAgentId: `${prefix}${bareId}` };
}
