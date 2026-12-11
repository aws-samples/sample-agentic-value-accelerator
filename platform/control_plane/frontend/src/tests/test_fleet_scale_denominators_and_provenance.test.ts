/**
 * Fleet-at-Scale: the denominators, and the mapper constants that were read as data.
 *
 * THREE DEFECTS, ONE FILE
 * -----------------------
 * 1. `segmentBy` divided `compliant` by `total` and typed `pctCompliant` as `number`
 *    defaulting to 0, while `summarize` in the SAME module divided by the determined set
 *    and returned null — so a segment of agents nobody could assess published
 *    `0% compliant` in the rose band of a heatmap cell. It also had no `unknown` bucket,
 *    so its three counts silently summed to less than `total`.
 *
 * 2. `toScaleAgent` read every one of `useAgentRegistry`'s mapper CONSTANTS as data:
 *    `scopeLevel: 3`, `openCount: 0`, `guardrailId: undefined`, a status-derived
 *    environment, and a `deriveGovernanceStatus` whose fall-through was `'compliant'`.
 *    Three of those four values were identical for every agent in the account by
 *    construction, and `needsAttention` reads `!== 'compliant'`, so the fabricated pass
 *    also kept every discovered agent OUT of the attention queue.
 *
 * 3. `toClientQueue` dropped the backend's nine-arm `reasons` list — published, declared
 *    on `FleetExceptionAgent`, and re-derived client-side in a shorter form.
 *
 * WHY THE FIXTURES LOOK LIKE THIS
 * -------------------------------
 * The denominator fixtures CROSS THE BRANCH BOUNDARY: one determined agent beside three
 * unknown ones, so `compliant/determined` is 100% and `compliant/total` is 25%. A fixture
 * where the two coincide cannot fail the mutation that swaps them, which is the exact
 * shape of the five unfailable gates this repo has already paid for.
 *
 * Every assertion is on a VALUE, not on a type: `tsc` cannot catch `?? 0` or `!flag`.
 */
import { describe, it, expect } from 'vitest';
import {
  segmentBy,
  segmentPctCompliant,
  summarize,
  needsAttention,
  attentionScore,
  type ScaleAgent,
} from '../components/govern/fleetScaleData';
import {
  toScaleAgent,
  toClientQueue,
  toClientSegments,
  hasMapperInventedGovernance,
} from '../components/govern/useFleetScale';
import type { AgentRegistryEntry } from '../components/govern/mockData';
import type {
  FleetExceptionsResponse,
  FleetSegmentsResponse,
} from '../api/client';

// ─────────────────────── fixtures ───────────────────────

const agent = (over: Partial<ScaleAgent> = {}): ScaleAgent => ({
  id: 'agt-1',
  name: 'agent-1',
  businessUnit: 'Retail Banking',
  environment: null,
  provider: 'aws',
  scopeLevel: null,
  status: null,
  governanceStatus: 'unknown',
  riskScore: null,
  openIncidents: null,
  hasPolicy: null,
  model: '',
  ...over,
});

/**
 * The registry row `discoveredAgentToAgent` actually produces, field for field — every
 * governance attribute a mapper constant. `id` carries the `live-` prefix the mapper
 * assigns, which is the only signal available that these values were not recorded.
 */
const discoveredRow = (over: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry => ({
  id: 'live-agentcore-runtime-soctriage-abc123',
  name: 'soctriage_soctriage',
  description: 'No description recorded on this AgentCore runtime.',
  owner: 'AWS Account',
  productOwner: 'Platform',
  businessPurpose: 'No business purpose recorded.',
  status: 'production',
  scopeLevel: 3,
  securityClassification: 'confidential',
  framework: 'Bedrock AgentCore',
  model: 'bedrock',
  version: 'v1',
  firstDeployed: '2026-10-01',
  lastUpdated: '2026-10-01',
  rateLimit: { rpm: 100, tpm: 50000 },
  approvalState: 'approved',
  tools: [],
  invokesAgents: [],
  dataAccess: [],
  guardrailId: undefined,
  metrics: { invocations30d: 0, errorRate: 0, p95LatencyMs: 0, avgCostPerDay: 0 },
  incidents: { count90d: 0, openCount: 0 },
  versionHistory: [],
  ...over,
});

/** A SEEDED registry row: no mapper prefix, so its declared values ARE the data. */
const seededRow = (over: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry =>
  discoveredRow({
    id: 'agent-kyc-reviewer',
    owner: 'Risk & Compliance',
    guardrailId: 'gr-abc',
    scopeLevel: 2,
    status: 'production',
    incidents: { count90d: 1, openCount: 0 },
    ...over,
  });

// ─────────────── 1. segment denominators ───────────────

describe('segmentPctCompliant — the denominator is the DETERMINED agents', () => {
  it('returns 100 for one compliant beside three undetermined, NOT 25', () => {
    // The crossing fixture. Over `total` this is 25%; over `determined` it is 100%.
    expect(segmentPctCompliant({ compliant: 1, reviewNeeded: 0, blocked: 0 })).toBe(100);
  });

  it('returns null when nothing in the segment could be determined — never 0', () => {
    expect(segmentPctCompliant({ compliant: 0, reviewNeeded: 0, blocked: 0 })).toBeNull();
  });

  it('still returns a real 0 for a segment that was assessed and failed', () => {
    // The paired half: a measured failure must survive, or the fix trades one lie for
    // another.
    expect(segmentPctCompliant({ compliant: 0, reviewNeeded: 2, blocked: 1 })).toBe(0);
  });
});

describe('segmentBy — four buckets that partition the segment', () => {
  const fleet = [
    agent({ id: 'a', governanceStatus: 'compliant' }),
    agent({ id: 'b', governanceStatus: 'unknown' }),
    agent({ id: 'c', governanceStatus: 'unknown' }),
    agent({ id: 'd', governanceStatus: 'unknown' }),
  ];

  it('publishes the unknown bucket so the counts sum to total', () => {
    const [row] = segmentBy(fleet, a => a.businessUnit);
    expect(row.total).toBe(4);
    expect(row.unknown).toBe(3);
    expect(row.compliant + row.reviewNeeded + row.blocked + row.unknown).toBe(row.total);
  });

  it('divides by the determined agents, so the crossing fixture reads 100%', () => {
    expect(segmentBy(fleet, a => a.businessUnit)[0].pctCompliant).toBe(100);
  });

  it('agrees with summarize over the same fleet — one word, one denominator', () => {
    // These two disagreed for one quantity, which is the whole defect.
    expect(segmentBy(fleet, a => a.businessUnit)[0].pctCompliant)
      .toBe(summarize(fleet).pctCompliant);
  });

  it('publishes null, not 0%, for a segment nobody could assess', () => {
    const allUnknown = [agent({ id: 'x' }), agent({ id: 'y' })];
    expect(segmentBy(allUnknown, a => a.businessUnit)[0].pctCompliant).toBeNull();
  });

  it('groups a null business unit under the not-determined key, not into a real one', () => {
    const rows = segmentBy(
      [agent({ id: 'a', businessUnit: null }), agent({ id: 'b', businessUnit: 'Treasury' })],
      a => a.businessUnit,
    );
    expect(rows.map(r => r.key).sort()).toEqual(['Treasury', 'not determined']);
  });
});

describe('toClientSegments — the server null is forwarded, never coalesced', () => {
  const response = (segments: unknown[]): FleetSegmentsResponse =>
    ({ group_by: 'businessUnit', segments, live: true, source: 's' } as FleetSegmentsResponse);

  it('forwards a null pct_compliant as null', () => {
    const [row] = toClientSegments(response([{
      key: 'Treasury', total: 7, compliant: 0, review_needed: 0, blocked: 0,
      unknown: 7, critical: 0, high: 0, pct_compliant: null,
    }]));
    expect(row.pctCompliant).toBeNull();
    expect(row.unknown).toBe(7);
  });

  it('forwards a measured 0 as 0, which is a different fact', () => {
    const [row] = toClientSegments(response([{
      key: 'Treasury', total: 3, compliant: 0, review_needed: 2, blocked: 1,
      unknown: 0, critical: 0, high: 0, pct_compliant: 0,
    }]));
    expect(row.pctCompliant).toBe(0);
  });

  it('derives unknown from the partition when an older backend omits it', () => {
    const [row] = toClientSegments(response([{
      key: 'Treasury', total: 9, compliant: 1, review_needed: 1, blocked: 1,
      critical: 0, high: 0, pct_compliant: 33,
    }]));
    expect(row.unknown).toBe(6);
  });
});

// ─────────────── 2. mapper constants are not data ───────────────

describe('hasMapperInventedGovernance — which rows carry fabricated metadata', () => {
  it('flags the three mapper prefixes', () => {
    expect(hasMapperInventedGovernance({ id: 'live-agentcore-runtime-x' })).toBe(true);
    expect(hasMapperInventedGovernance({ id: 'frontier-nova-act' })).toBe(true);
    expect(hasMapperInventedGovernance({ id: 'build-mcp-srv-1' })).toBe(true);
  });

  it('does NOT flag a seeded registry row, whose declarations are the data', () => {
    expect(hasMapperInventedGovernance({ id: 'agent-kyc-reviewer' })).toBe(false);
  });
});

describe('toScaleAgent — a mapper constant arrives as null, not as a measurement', () => {
  const scaled = toScaleAgent(discoveredRow());

  it('does not report the hardcoded scopeLevel 3 as a declared autonomy scope', () => {
    expect(scaled.scopeLevel).toBeNull();
  });

  it('does not derive an environment from a status that is itself derived', () => {
    // It returned 'prod' here, and 'dev' for anything it did not recognise — the single
    // most reassuring thing you can say about an ungoverned runtime.
    expect(scaled.environment).toBeNull();
  });

  it('does not publish a governance verdict of compliant for an unassessed agent', () => {
    expect(scaled.governanceStatus).toBe('unknown');
    expect(scaled.governanceStatus).not.toBe('compliant');
  });

  it('does not score risk from five constants', () => {
    expect(scaled.riskScore).toBeNull();
  });

  it('does not report the hardcoded openCount 0 as a measured zero', () => {
    expect(scaled.openIncidents).toBeNull();
  });

  it('does not turn an unset guardrailId into a measured missing policy', () => {
    // `!!agent.guardrailId` produced `false`, i.e. a CONFIRMED absent guardrail, and
    // `attentionScore` charges 20 points for exactly that.
    expect(scaled.hasPolicy).toBeNull();
    expect(attentionScore(scaled)).toBe(attentionScore({ ...scaled, hasPolicy: null }));
  });

  it('does not use an owner placeholder as a business unit', () => {
    expect(scaled.businessUnit).toBeNull();
  });

  it('lands the agent IN the attention queue, because it cannot be proven governed', () => {
    // The fabricated 'compliant' kept every discovered agent out of it.
    expect(needsAttention(scaled)).toBe(true);
  });

  it('still reads a SEEDED row\'s declarations as the data they are', () => {
    const s = toScaleAgent(seededRow());
    expect(s.scopeLevel).toBe(2);
    expect(s.environment).toBe('prod');
    expect(s.hasPolicy).toBe(true);
    expect(s.openIncidents).toBe(0);
    expect(s.riskScore).not.toBeNull();
    expect(s.businessUnit).toBe('Risk & Compliance');
    expect(s.governanceStatus).toBe('compliant');
  });

  it('still honours a measured guardrail on a live row', () => {
    const s = toScaleAgent(discoveredRow({ guardrailId: 'gr-xyz' }));
    expect(s.hasPolicy).toBe(true);
  });
});

// ─────────────── 3. the server's reasons reach the view ───────────────

describe('toClientQueue — the published reason list is forwarded, not dropped', () => {
  const queueResponse = (reasons: string[]): FleetExceptionsResponse =>
    ({
      queue: [{
        id: 'agentcore-soctriage', name: 'soctriage', business_unit: 'not determined',
        environment: null, provider: 'aws', scope_level: null,
        governance_status: 'unknown', risk_score: null, open_incidents: 0,
        has_policy: null, network_mode: 'PUBLIC', attention_score: 40, reasons,
      }],
      queue_size: 1, total_needing_attention: 1, limit: 100, live: true, source: 's',
    } as FleetExceptionsResponse);

  it('carries every arm the server published', () => {
    const arms = [
      'governance not determined',
      'policy state unreadable',
      '3 open incident reference(s) naming this agent are demo seed and are excluded from every verdict',
      'no autonomy scope declared',
      'public network mode',
    ];
    const [row] = toClientQueue(queueResponse(arms));
    expect(row.reasons).toEqual(arms);
  });

  it('marks the row as server-produced so a view can say which producer made it', () => {
    expect(toClientQueue(queueResponse(['blocked']))[0].producer).toBe('server');
  });

  it('keeps the seeded-incident disclosure, which no client derivation can reach', () => {
    const [row] = toClientQueue(queueResponse([
      '5 open incident reference(s) naming this agent are demo seed and are excluded from every verdict',
    ]));
    expect(row.reasons?.join(' ')).toContain('demo seed');
    // And the measured count stays a measured zero rather than being inflated by them.
    expect(row.openIncidents).toBe(0);
  });
});
