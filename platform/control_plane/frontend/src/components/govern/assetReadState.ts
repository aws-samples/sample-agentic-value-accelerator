/**
 * assetReadState — the states an inventory read can be in, for the two payload
 * shapes that cannot honestly be read the same way.
 *
 * WHY TWO SHAPES
 * --------------
 * 1. ENVELOPE — `GET /govern/bedrock-assets/{overview,flows,prompts}` answer
 *    `{ ...rows, live, note }`. Verified against the live backend and against
 *    `govern_bedrock_assets_service.py`: these responses carry `live` and `note`
 *    but **no `source` field** (unlike almost every other Govern payload, which
 *    carries the full `live`/`source`/`note` triple). So a badge here must NOT
 *    try to read `source` off the payload — it names the AWS API the service
 *    actually calls instead. `live: false` is how the service reports that the
 *    Bedrock call itself failed (ClientError/BotoCoreError) while still
 *    returning HTTP 200, so that case is a FOURTH state, not an empty estate.
 *
 * 2. BARE ARRAY — `GET /govern/a2a-trust/identities` returns a naked JSON array
 *    with no envelope at all. There is no `live` flag to read, so the only
 *    available signal is whether the request resolved. A resolved request means
 *    the DynamoDB scan ran; a rejected one means nobody looked.
 *
 * THE RULE THIS FILE EXISTS TO ENFORCE
 * ------------------------------------
 * A read that FAILED must never render identically to a read that SUCCEEDED and
 * found nothing. "There are no managed Bedrock Prompts in this account" is a
 * real, valuable, measured governance answer. "We could not ask" is the
 * opposite. Every helper below returns `null` for a count it did not measure, so
 * no call site can print a fabricated zero.
 *
 * vitest here runs with no jsdom, so component bodies cannot be rendered. These
 * derivations are pure on purpose — see test_asset_read_state.test.ts.
 */

import type { ReadOutcome } from './data/dataGovernanceDerive';

// ───────────────────────── Envelope reads (live / note) ─────────────────────────

/** The minimum an envelope payload must carry for its liveness to be readable. */
export interface LiveNoteEnvelope {
  live?: boolean;
  note?: string | null;
}

export type EnvelopeState<T> =
  /** The request is still in flight. Not zero, not empty, not broken. */
  | { kind: 'loading' }
  /** The request itself rejected — transport, auth, 5xx. Nobody looked. */
  | { kind: 'failed'; error: string }
  /**
   * HTTP 200, but the payload said `live: false` — the service reached us and
   * told us the upstream AWS call did not succeed. Its `note` carries the reason
   * (e.g. "API unavailable: ClientError"). Distinct from `failed` because the
   * control plane is healthy and the remediation is different (IAM / region /
   * service enablement, not "is the backend up").
   */
  | { kind: 'unavailable'; note: string | null }
  /** A real measurement. `value` may legitimately describe an empty estate. */
  | { kind: 'measured'; value: T; note: string | null };

/**
 * Collapse a settled envelope read into its state.
 *
 * An ABSENT `live` field is not a claim of liveness — it maps to `unavailable`,
 * matching the rule the rest of this module already enforces.
 */
export function deriveEnvelopeState<T extends LiveNoteEnvelope>(
  read: ReadOutcome<T> | null,
): EnvelopeState<T> {
  if (read == null) return { kind: 'loading' };
  if (!read.ok) return { kind: 'failed', error: read.error };
  const note = read.value.note ?? null;
  if (read.value.live !== true) return { kind: 'unavailable', note };
  return { kind: 'measured', value: read.value, note };
}

/**
 * A count the UI is allowed to print. `null` in every state except `measured`,
 * so "0 flows" can only ever appear when a real ListFlows call returned none.
 */
export function measuredNumber<T extends LiveNoteEnvelope>(
  state: EnvelopeState<T>,
  pick: (value: T) => number | null | undefined,
): number | null {
  if (state.kind !== 'measured') return null;
  const n = pick(state.value);
  return typeof n === 'number' ? n : null;
}

/** Rows the UI is allowed to render. Always `[]` outside `measured`. */
export function measuredRows<T extends LiveNoteEnvelope, R>(
  state: EnvelopeState<T>,
  pick: (value: T) => R[] | null | undefined,
): R[] {
  if (state.kind !== 'measured') return [];
  return pick(state.value) ?? [];
}

/** True only for a successful read that found nothing — the "clean estate" answer. */
export function isMeasuredEmpty<T extends LiveNoteEnvelope>(
  state: EnvelopeState<T>,
  counts: (value: T) => number[],
): boolean {
  if (state.kind !== 'measured') return false;
  return counts(state.value).every(n => n === 0);
}

// ───────────────────────── Bare-array reads (no envelope) ─────────────────────────

export type ArrayState<R> =
  | { kind: 'loading' }
  | { kind: 'failed'; error: string }
  /**
   * The request resolved. For a bare-array endpoint this IS the measurement:
   * the payload carries no `live` flag to consult, so a successful fetch is the
   * only liveness signal that exists. `rows` may be empty, which is a measured
   * "nothing registered" — never confuse it with `failed`.
   */
  | { kind: 'measured'; rows: R[] };

/** Collapse a settled bare-array read into its state. */
export function deriveArrayState<R>(read: ReadOutcome<R[]> | null): ArrayState<R> {
  if (read == null) return { kind: 'loading' };
  if (!read.ok) return { kind: 'failed', error: read.error };
  return { kind: 'measured', rows: Array.isArray(read.value) ? read.value : [] };
}

/** `null` unless the array read actually resolved. */
export function arrayCount<R>(state: ArrayState<R>): number | null {
  return state.kind === 'measured' ? state.rows.length : null;
}

// ─────────────────── A2A identity provenance: registry vs real fleet ───────────────────

/**
 * A row from `GET /govern/a2a-trust/identities`. Written out here rather than
 * imported so the derivation has no dependency on the API client.
 */
export interface IdentityLike {
  agent_id: string;
  name?: string;
  role_arn?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/**
 * Normalize an id for cross-source comparison. AgentCore runtime ids carry a
 * generated suffix (`universal_router-x1bxjW4Ww2`), and naming conventions differ
 * on `-` vs `_`, so both sides are reduced to lowercase alphanumerics and the
 * runtime suffix is stripped.
 *
 * Deliberately NOT a substring or fuzzy match. A loose matcher that reported a
 * seeded row as fleet-backed would be the same defect in the other direction.
 */
export function normalizeAgentKey(raw: string): string {
  const withoutSuffix = raw.replace(/-[A-Za-z0-9]{10}$/, '');
  return withoutSuffix.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export interface IdentityProvenance {
  /** Rows the registry returned. `null` when the registry read did not resolve. */
  registered: number | null;
  /**
   * Registry rows whose `agent_id` corresponds to an agent actually discovered
   * in AWS. `null` when the fleet read did not resolve — unknown, not zero.
   */
  fleetBacked: number | null;
  /** Registry rows with no counterpart in the discovered fleet. `null` if unknown. */
  registryOnly: number | null;
  /** Registry rows carrying an IAM `role_arn`. `null` when the registry read failed. */
  roleBound: number | null;
  /** Agents AWS discovered, for the denominator. `null` when that read failed. */
  fleetTotal: number | null;
  /** Per-row verdict, in registry order. Empty unless the registry read resolved. */
  rows: { agent_id: string; fleetBacked: boolean | null }[];
  /**
   * The headline judgement:
   *  - `seeded`    — the registry answered with rows and NONE map to a discovered
   *                  agent. These are rows in AVA's own store, not AWS inventory.
   *  - `fleet-backed` — at least one row maps to a real discovered agent.
   *  - `empty`     — the registry answered with no rows at all.
   *  - `unverified`— the registry answered but the fleet could not be read, so
   *                  provenance is genuinely unknown. Never badge this Live.
   *  - `unread`    — the registry itself did not answer.
   */
  verdict: 'seeded' | 'fleet-backed' | 'empty' | 'unverified' | 'unread';
}

export function deriveIdentityProvenance(
  identities: ArrayState<IdentityLike>,
  fleetIds: string[] | null,
): IdentityProvenance {
  if (identities.kind !== 'measured') {
    return {
      registered: null, fleetBacked: null, registryOnly: null, roleBound: null,
      fleetTotal: fleetIds ? fleetIds.length : null, rows: [], verdict: 'unread',
    };
  }

  const fleetKeys = fleetIds == null ? null : new Set(fleetIds.map(normalizeAgentKey));
  const rows = identities.rows.map(i => ({
    agent_id: i.agent_id,
    fleetBacked: fleetKeys == null ? null : fleetKeys.has(normalizeAgentKey(i.agent_id)),
  }));

  const registered = rows.length;
  const roleBound = identities.rows.filter(i => !!i.role_arn).length;
  const fleetBacked = fleetKeys == null ? null : rows.filter(r => r.fleetBacked === true).length;

  let verdict: IdentityProvenance['verdict'];
  if (registered === 0) verdict = 'empty';
  else if (fleetBacked == null) verdict = 'unverified';
  else if (fleetBacked > 0) verdict = 'fleet-backed';
  else verdict = 'seeded';

  return {
    registered,
    fleetBacked,
    registryOnly: fleetBacked == null ? null : registered - fleetBacked,
    roleBound,
    fleetTotal: fleetIds == null ? null : fleetIds.length,
    rows,
    verdict,
  };
}

/**
 * Whether the identity table may wear a Live badge.
 *
 * Only `fleet-backed` qualifies. Rows that exist solely in AVA's DynamoDB table
 * describe AVA's own configuration, not the customer's AWS estate; presenting
 * them as Live AWS inventory is the exact defect this gate prevents. `unverified`
 * is withheld too — an unprovable claim is not a measurement.
 */
export function identitiesMayClaimLive(p: IdentityProvenance): boolean {
  return p.verdict === 'fleet-backed';
}

/**
 * All timestamps identical, at exact midnight, is the signature of a batch seed
 * rather than of agents registering themselves over time. Reported as supporting
 * evidence next to the fleet cross-check, never as the sole basis for a verdict.
 */
export function looksBatchSeeded(identities: ArrayState<IdentityLike>): boolean {
  if (identities.kind !== 'measured' || identities.rows.length < 2) return false;
  const stamps = identities.rows.map(i => i.created_at ?? '');
  if (stamps.some(s => !s)) return false;
  const allSame = new Set(stamps).size === 1;
  const allMidnight = stamps.every(s => s.includes('T00:00:00'));
  return allSame && allMidnight;
}
