/**
 * THE ORPHANED READ: four states, not two.
 *
 * Two Govern pages consumed endpoints that had shipped wrapped-and-unused, and each
 * one carries a payload shape that cannot be read the way the module's other
 * payloads are read:
 *
 *   1. `governBedrockAssetsApi` (PromptGovernance → Managed Assets) answers
 *      `{ ...rows, live, note }` with **no `source` field** — verified against the
 *      live endpoint and `govern_bedrock_assets_service.py`. A badge that reads
 *      `payload.source` here renders `undefined`. Worse, `live: false` is how the
 *      service reports that the Bedrock call failed while still returning HTTP 200,
 *      so "the AWS API refused" and "the account has no Flows" are DIFFERENT
 *      findings arriving in the same successful HTTP response.
 *
 *   2. `GET /govern/a2a-trust/identities` (A2AGovernance → Registered Identities)
 *      returns a **bare JSON array** — no `live`/`source`/`note` envelope at all.
 *      There is no flag to consult, so the only honest signal is whether the
 *      request resolved. The previous code in this file's sibling component did
 *      `.catch(() => fall back to fixtures)`, which made a dead store render as a
 *      configured one.
 *
 * And the judgement call these tests pin down: the identities endpoint returns REAL
 * ROWS from a real DynamoDB scan, but on the reference account not one of their ids
 * matches any of the 38 agents AWS actually reports. Rows from AVA's own store are
 * not the same claim as agents discovered in AWS. Badging them Live is a defect;
 * so is hiding genuinely registered identities as mock. Both directions are tested.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies
 * cannot be rendered. These derivations are pure precisely so the rules above are
 * verifiable — the established pattern in this module.
 */

import { describe, it, expect } from 'vitest';
import type { ReadOutcome } from '../components/govern/data/dataGovernanceDerive';
import {
  deriveEnvelopeState,
  measuredNumber,
  measuredRows,
  isMeasuredEmpty,
  deriveArrayState,
  arrayCount,
  normalizeAgentKey,
  deriveIdentityProvenance,
  identitiesMayClaimLive,
  looksBatchSeeded,
  type IdentityLike,
} from '../components/govern/assetReadState';

// ─────────────── The real payloads, verbatim from the live backend ───────────────

/** GET /api/v1/govern/bedrock-assets/overview — probed 2026-10-22. */
const LIVE_EMPTY_OVERVIEW = {
  flows_count: 0,
  prompts_count: 0,
  flows: [] as { id: string }[],
  prompts: [] as { id: string }[],
  live: true,
  note: '0 flows, 0 prompts',
};

/** GET /api/v1/govern/a2a-trust/identities — probed 2026-10-22, 6 rows. */
const LIVE_IDENTITIES: IdentityLike[] = [
  { agent_id: 'model-router-01', name: 'Model Router Agent', role_arn: null, created_at: '2026-09-02T00:00:00', updated_at: '2026-09-02T00:00:00' },
  { agent_id: 'fraud-detection-01', name: 'Fraud Detection Agent', role_arn: null, created_at: '2026-09-02T00:00:00', updated_at: '2026-09-02T00:00:00' },
  { agent_id: 'payments-01', name: 'Payments Orchestrator', role_arn: null, created_at: '2026-09-02T00:00:00', updated_at: '2026-09-02T00:00:00' },
  { agent_id: 'external-partner-01', name: 'External Partner Agent', role_arn: null, created_at: '2026-09-02T00:00:00', updated_at: '2026-09-02T00:00:00' },
  { agent_id: 'core-banking-01', name: 'Core Banking Service Agent', role_arn: null, created_at: '2026-09-02T00:00:00', updated_at: '2026-09-02T00:00:00' },
  { agent_id: 'customer-service-01', name: 'Customer Service Agent', role_arn: null, created_at: '2026-09-02T00:00:00', updated_at: '2026-09-02T00:00:00' },
];

/** A sample of GET /api/v1/govern/agentcore/agents — the 38 agents AWS reports. */
const LIVE_FLEET_IDS = [
  'universal_router-x1bxjW4Ww2',
  'fraud_detection_probe-AbCdEfGhIj',
  'I80VGPSASJ',
  'soctriage_soctriage-3fyx952cqW',
  'dora_specialist-p0kLpu4jcI',
];

// ───────────────────── Envelope reads: live/note, and no source ─────────────────────

describe('deriveEnvelopeState — the four states of an enveloped read', () => {
  it('a null read is loading: not empty, not broken', () => {
    expect(deriveEnvelopeState(null).kind).toBe('loading');
  });

  it('a REJECTED request is failed, and keeps the error', () => {
    const s = deriveEnvelopeState({ ok: false, error: 'Network Error' } as ReadOutcome<typeof LIVE_EMPTY_OVERVIEW>);
    expect(s.kind).toBe('failed');
    if (s.kind === 'failed') expect(s.error).toBe('Network Error');
  });

  it('HTTP 200 with live:false is `unavailable`, NOT an empty estate', () => {
    // This is exactly what govern_bedrock_assets_service returns when the Bedrock
    // call raises ClientError/BotoCoreError: a successful HTTP response describing
    // a failed AWS call.
    const s = deriveEnvelopeState({
      ok: true,
      value: { ...LIVE_EMPTY_OVERVIEW, live: false, note: 'API unavailable: ClientError' },
    });
    expect(s.kind).toBe('unavailable');
    if (s.kind === 'unavailable') expect(s.note).toBe('API unavailable: ClientError');
  });

  it('an ABSENT live field is not a claim of liveness', () => {
    const s = deriveEnvelopeState({
      ok: true,
      value: { note: null } as { live?: boolean; note?: string | null },
    });
    expect(s.kind).toBe('unavailable');
  });

  it('live:true is a measurement, and carries the note through', () => {
    const s = deriveEnvelopeState({ ok: true, value: LIVE_EMPTY_OVERVIEW });
    expect(s.kind).toBe('measured');
    if (s.kind === 'measured') expect(s.note).toBe('0 flows, 0 prompts');
  });

  it('the three non-measured states are all DISTINGUISHABLE from each other', () => {
    const kinds = [
      deriveEnvelopeState(null).kind,
      deriveEnvelopeState({ ok: false, error: 'x' } as ReadOutcome<typeof LIVE_EMPTY_OVERVIEW>).kind,
      deriveEnvelopeState({ ok: true, value: { ...LIVE_EMPTY_OVERVIEW, live: false } }).kind,
      deriveEnvelopeState({ ok: true, value: LIVE_EMPTY_OVERVIEW }).kind,
    ];
    expect(new Set(kinds).size).toBe(4);
  });
});

describe('measuredNumber / measuredRows — no path prints a fabricated zero', () => {
  it('the live-and-empty account yields a MEASURED 0 for both counts', () => {
    const s = deriveEnvelopeState({ ok: true, value: LIVE_EMPTY_OVERVIEW });
    expect(measuredNumber(s, v => v.flows_count)).toBe(0);
    expect(measuredNumber(s, v => v.prompts_count)).toBe(0);
    expect(isMeasuredEmpty(s, v => [v.flows_count, v.prompts_count])).toBe(true);
  });

  it('a failed read yields null, never 0 — the whole defect in one assertion', () => {
    const broken = deriveEnvelopeState({ ok: false, error: 'ECONNREFUSED' } as ReadOutcome<typeof LIVE_EMPTY_OVERVIEW>);
    expect(measuredNumber(broken, v => v.flows_count)).toBeNull();
    expect(measuredRows(broken, v => v.flows)).toEqual([]);
    // Same zero rows as the clean estate, but a different printed count.
    const clean = deriveEnvelopeState({ ok: true, value: LIVE_EMPTY_OVERVIEW });
    expect(measuredRows(broken, v => v.flows)).toEqual(measuredRows(clean, v => v.flows));
    expect(measuredNumber(broken, v => v.flows_count))
      .not.toBe(measuredNumber(clean, v => v.flows_count));
  });

  it('live:false yields null too — an unavailable API is not a clean estate', () => {
    const s = deriveEnvelopeState({ ok: true, value: { ...LIVE_EMPTY_OVERVIEW, live: false } });
    expect(measuredNumber(s, v => v.flows_count)).toBeNull();
    expect(isMeasuredEmpty(s, v => [v.flows_count, v.prompts_count])).toBe(false);
  });

  it('isMeasuredEmpty is false as soon as anything was found', () => {
    const s = deriveEnvelopeState({
      ok: true,
      value: { ...LIVE_EMPTY_OVERVIEW, prompts_count: 2, prompts: [{ id: 'p1' }, { id: 'p2' }] },
    });
    expect(isMeasuredEmpty(s, v => [v.flows_count, v.prompts_count])).toBe(false);
    expect(measuredRows(s, v => v.prompts)).toHaveLength(2);
  });

  it('a non-numeric pick is not coerced into a number', () => {
    const s = deriveEnvelopeState({
      ok: true,
      value: { ...LIVE_EMPTY_OVERVIEW, flows_count: undefined as unknown as number },
    });
    expect(measuredNumber(s, v => v.flows_count)).toBeNull();
  });
});

// ───────────────── Bare-array reads: the fetch IS the only signal ─────────────────

describe('deriveArrayState — an endpoint with no envelope to read', () => {
  it('a rejection is failed, with a null count', () => {
    const s = deriveArrayState({ ok: false, error: '500' } as ReadOutcome<IdentityLike[]>);
    expect(s.kind).toBe('failed');
    expect(arrayCount(s)).toBeNull();
  });

  it('an empty array from a RESOLVED request is a measured zero', () => {
    const s = deriveArrayState<IdentityLike>({ ok: true, value: [] });
    expect(s.kind).toBe('measured');
    expect(arrayCount(s)).toBe(0);
  });

  it('"nothing registered" and "could not ask" are distinguishable', () => {
    const empty = deriveArrayState<IdentityLike>({ ok: true, value: [] });
    const broken = deriveArrayState({ ok: false, error: 'boom' } as ReadOutcome<IdentityLike[]>);
    expect(arrayCount(empty)).not.toBe(arrayCount(broken));
  });

  it('the six live rows come through as a measurement', () => {
    const s = deriveArrayState({ ok: true, value: LIVE_IDENTITIES });
    expect(arrayCount(s)).toBe(6);
  });

  it('a non-array body on a resolved request degrades to [] rather than throwing', () => {
    const s = deriveArrayState({ ok: true, value: null as unknown as IdentityLike[] });
    expect(s.kind).toBe('measured');
    expect(arrayCount(s)).toBe(0);
  });
});

// ─────────────────────── Identity key matching: exact, not fuzzy ───────────────────────

describe('normalizeAgentKey', () => {
  it('strips the generated AgentCore runtime suffix', () => {
    expect(normalizeAgentKey('universal_router-x1bxjW4Ww2')).toBe('universalrouter');
  });

  it('folds the dash/underscore naming split', () => {
    expect(normalizeAgentKey('soc-triage-agent')).toBe(normalizeAgentKey('soc_triage_agent'));
  });

  it('leaves a short opaque Bedrock agent id intact', () => {
    // 10 chars but not preceded by a dash, so the suffix rule must not fire.
    expect(normalizeAgentKey('I80VGPSASJ')).toBe('i80vgpsasj');
  });

  it('does NOT make model-router-01 match universal_router — a loose match is the defect in reverse', () => {
    expect(normalizeAgentKey('model-router-01')).not.toBe(normalizeAgentKey('universal_router-x1bxjW4Ww2'));
  });
});

// ───────────────────── The provenance judgement, in both directions ─────────────────────

describe('deriveIdentityProvenance — registry rows vs discovered agents', () => {
  it('the LIVE case: six real rows, zero in the real fleet => seeded', () => {
    const p = deriveIdentityProvenance(
      deriveArrayState({ ok: true, value: LIVE_IDENTITIES }),
      LIVE_FLEET_IDS,
    );
    expect(p.verdict).toBe('seeded');
    expect(p.registered).toBe(6);
    expect(p.fleetBacked).toBe(0);
    expect(p.registryOnly).toBe(6);
    // None is bound to an AWS principal either — role_arn is null on every row.
    expect(p.roleBound).toBe(0);
    // And therefore it may NOT wear a Live badge.
    expect(identitiesMayClaimLive(p)).toBe(false);
  });

  it('the OTHER direction: a genuinely registered real agent is NOT hidden as mock', () => {
    const p = deriveIdentityProvenance(
      deriveArrayState({
        ok: true,
        value: [
          { agent_id: 'universal_router', name: 'Router', role_arn: 'arn:aws:iam::000000000000:role/r' },
          ...LIVE_IDENTITIES,
        ],
      }),
      LIVE_FLEET_IDS,
    );
    expect(p.verdict).toBe('fleet-backed');
    expect(p.fleetBacked).toBe(1);
    expect(p.registryOnly).toBe(6);
    expect(p.roleBound).toBe(1);
    expect(identitiesMayClaimLive(p)).toBe(true);
  });

  it('an unreadable FLEET leaves provenance unverified — not seeded, and not Live', () => {
    const p = deriveIdentityProvenance(deriveArrayState({ ok: true, value: LIVE_IDENTITIES }), null);
    expect(p.verdict).toBe('unverified');
    expect(p.fleetBacked).toBeNull();
    expect(p.registryOnly).toBeNull();
    expect(p.fleetTotal).toBeNull();
    // Unprovable is not measured: withholding the Live badge is the point.
    expect(identitiesMayClaimLive(p)).toBe(false);
    // Every per-row verdict is unknown, never a confident false.
    expect(p.rows.every(r => r.fleetBacked === null)).toBe(true);
  });

  it('an unreadable REGISTRY is `unread` with a null count — never "no identities"', () => {
    const p = deriveIdentityProvenance(
      deriveArrayState({ ok: false, error: 'timeout' } as ReadOutcome<IdentityLike[]>),
      LIVE_FLEET_IDS,
    );
    expect(p.verdict).toBe('unread');
    expect(p.registered).toBeNull();
    expect(p.rows).toEqual([]);
    expect(identitiesMayClaimLive(p)).toBe(false);
  });

  it('an EMPTY registry is `empty` — a measured answer, distinct from `unread`', () => {
    const p = deriveIdentityProvenance(deriveArrayState<IdentityLike>({ ok: true, value: [] }), LIVE_FLEET_IDS);
    expect(p.verdict).toBe('empty');
    expect(p.registered).toBe(0);
    expect(identitiesMayClaimLive(p)).toBe(false);
  });

  it('an empty FLEET is a measurement, so unmatched rows are seeded rather than unverified', () => {
    const p = deriveIdentityProvenance(deriveArrayState({ ok: true, value: LIVE_IDENTITIES }), []);
    expect(p.verdict).toBe('seeded');
    expect(p.fleetBacked).toBe(0);
    expect(p.fleetTotal).toBe(0);
  });

  it('every verdict except fleet-backed is withheld from the Live badge', () => {
    const verdicts = [
      deriveIdentityProvenance(deriveArrayState({ ok: true, value: LIVE_IDENTITIES }), LIVE_FLEET_IDS),
      deriveIdentityProvenance(deriveArrayState({ ok: true, value: LIVE_IDENTITIES }), null),
      deriveIdentityProvenance(deriveArrayState<IdentityLike>({ ok: true, value: [] }), LIVE_FLEET_IDS),
      deriveIdentityProvenance(deriveArrayState({ ok: false, error: 'x' } as ReadOutcome<IdentityLike[]>), LIVE_FLEET_IDS),
    ];
    expect(verdicts.map(identitiesMayClaimLive)).toEqual([false, false, false, false]);
  });
});

describe('looksBatchSeeded — supporting evidence, never the sole basis', () => {
  it('fires on the live rows: one identical midnight timestamp across all six', () => {
    expect(looksBatchSeeded(deriveArrayState({ ok: true, value: LIVE_IDENTITIES }))).toBe(true);
  });

  it('does not fire when the timestamps differ, as self-registration would produce', () => {
    const rows: IdentityLike[] = [
      { agent_id: 'a', created_at: '2026-09-02T11:14:07' },
      { agent_id: 'b', created_at: '2026-09-18T03:41:52' },
    ];
    expect(looksBatchSeeded(deriveArrayState({ ok: true, value: rows }))).toBe(false);
  });

  it('does not fire on identical NON-midnight stamps — a bulk import is not proof of a fixture', () => {
    const rows: IdentityLike[] = [
      { agent_id: 'a', created_at: '2026-09-02T11:14:07' },
      { agent_id: 'b', created_at: '2026-09-02T11:14:07' },
    ];
    expect(looksBatchSeeded(deriveArrayState({ ok: true, value: rows }))).toBe(false);
  });

  it('does not fire on a single row, on missing stamps, or on an unread registry', () => {
    expect(looksBatchSeeded(deriveArrayState({ ok: true, value: [LIVE_IDENTITIES[0]] }))).toBe(false);
    expect(looksBatchSeeded(deriveArrayState({ ok: true, value: [{ agent_id: 'a' }, { agent_id: 'b' }] }))).toBe(false);
    expect(looksBatchSeeded(deriveArrayState({ ok: false, error: 'x' } as ReadOutcome<IdentityLike[]>))).toBe(false);
  });
});
