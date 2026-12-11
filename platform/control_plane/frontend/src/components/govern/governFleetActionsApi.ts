/**
 * Fleet-controls API client. The REQUEST HELPERS live here; the wire TYPES do not.
 *
 * WHY THE TYPES MOVED TO `api/client.ts`
 * --------------------------------------
 * They used to be declared here, with a note saying `api/client.ts` was too contended to
 * touch and that consolidating later would be "a copy-paste and a re-point of the import".
 * In the meantime there were two hand-maintained copies of a wire contract that must agree
 * with one backend model, and they had already drifted: this copy widened `action` to
 * `string` where the backend has an 11-member `FleetActionId` enum (so an exhaustive
 * switch could miss a member with no type error) and marked three `BlastRadius` counts
 * `?: number | null` where the backend always sends the key.
 *
 * `api/client.ts` now holds the canonical declarations, transcribed from
 * `backend/src/models/govern_fleet_actions.py`, and this module RE-EXPORTS them. Every
 * existing `import { ... } from './governFleetActionsApi'` keeps working, and there is no
 * longer a second place for the contract to rot.
 *
 * THE ONE RULE THESE TYPES ENFORCE
 * --------------------------------
 * `outcome` is a union, not a string, and `'applied'` is only one of seven members. The
 * component switches on it exhaustively so there is no fall-through arm that can land on a
 * reassuring verdict - which is exactly the defect being fixed here. `EmergencyControls`
 * previously awaited a `setTimeout` and rendered success unconditionally.
 */

import client from '../../api/client';

export type {
  FleetActionId,
  Achievability,
  ActionOutcome,
  TargetOutcome,
  RoleCoOccupant,
  ActionTarget,
  BlastRadius,
  UndoDescriptor,
  FleetActionResponse,
  FleetActionCatalogRow,
  FleetActionCatalogResponse,
} from '../../api/client';

import type { FleetActionResponse, FleetActionCatalogResponse } from '../../api/client';

const BASE = '/api/v1/govern/agent-killswitch/fleet';

/**
 * Every write defaults `dryRun` to true, mirroring the backend's own default. Pass false
 * only behind an explicit, confirmed user action.
 */
export const governFleetActionsApi = {
  catalog: async (): Promise<FleetActionCatalogResponse> =>
    (await client.get(`${BASE}/catalog`)).data,

  kill: async (
    reason: string,
    dryRun = true,
    acknowledgeBlastRadius = false,
  ): Promise<FleetActionResponse> =>
    (await client.post(`${BASE}/kill`, {
      reason,
      dry_run: dryRun,
      acknowledge_blast_radius: acknowledgeBlastRadius,
    })).data,

  killUndo: async (
    reason: string,
    dryRun = true,
    acknowledgeBlastRadius = false,
  ): Promise<FleetActionResponse> =>
    (await client.post(`${BASE}/kill/undo`, {
      reason,
      dry_run: dryRun,
      acknowledge_blast_radius: acknowledgeBlastRadius,
    })).data,

  restrictRole: async (
    agentId: string,
    reason: string,
    dryRun = true,
    acknowledgeCoOccupants = false,
  ): Promise<FleetActionResponse> =>
    (await client.post(`${BASE}/restrict-role`, {
      agent_id: agentId,
      reason,
      dry_run: dryRun,
      acknowledge_co_occupants: acknowledgeCoOccupants,
    })).data,

  logOnly: async (
    reason: string,
    mode: 'LOG_ONLY' | 'ACTIVE' = 'LOG_ONLY',
    dryRun = true,
  ): Promise<FleetActionResponse> =>
    (await client.post(`${BASE}/log-only`, { reason, mode, dry_run: dryRun })).data,

  patternFilter: async (
    guardrailId: string,
    pattern: string,
    reason: string,
    dryRun = true,
    patternName?: string,
  ): Promise<FleetActionResponse> =>
    (await client.post(`${BASE}/pattern-filter`, {
      guardrail_id: guardrailId,
      pattern,
      reason,
      dry_run: dryRun,
      ...(patternName ? { pattern_name: patternName } : {}),
    })).data,

  patternFilterUndo: async (
    guardrailId: string,
    reason: string,
    dryRun = true,
    patternName?: string,
  ): Promise<FleetActionResponse> =>
    (await client.post(`${BASE}/pattern-filter/undo`, {
      guardrail_id: guardrailId,
      // Required by the shared request model and IGNORED on the undo path, which
      // identifies the regex by NAME. Sending a placeholder is correct here.
      pattern: 'ignored-on-undo',
      reason,
      dry_run: dryRun,
      ...(patternName ? { pattern_name: patternName } : {}),
    })).data,

  /**
   * The honest 200 for an action AWS offers no mechanism for. Returns
   * `outcome: 'unavailable'` plus a `missing` string; it is deliberately not a 4xx,
   * because a 4xx reads as transient when the fact is permanent.
   */
  attempt: async (action: string, reason: string): Promise<FleetActionResponse> =>
    (await client.post(`${BASE}/attempt/${encodeURIComponent(action)}`, { reason })).data,
};
