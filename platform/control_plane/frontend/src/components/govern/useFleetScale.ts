/**
 * useFleetScale — Adapts real agent registry data to the fleet-scale view.
 *
 * Bridges useAgentRegistry → fleetScaleData aggregation functions, allowing
 * FleetScaleView to render real data with the same summary-first, bounded-queue
 * pattern designed for 10k+ agents.
 *
 * Usage:
 *   const { fleet, summary, segments, queue, loading } = useFleetScale();
 *   // Pass to FleetScaleView or render directly
 */

import { useMemo, useCallback, useEffect, useState } from 'react';
import { useAgentRegistry } from './useAgentRegistry';
import type { AgentRegistryEntry, GovernanceStatus, AgentProvider } from './mockData';
import type { AgentScopeLevel } from './autonomyLadder';
import {
  governFleetApi,
  type FleetSummaryResponse,
  type FleetSegmentRow,
  type FleetSegmentsResponse,
  type FleetExceptionsResponse,
  type FleetInventoryResponse,
  type AwsRegionProvenance,
} from '../../api/client';
import {
  type ScaleAgent,
  type FleetSummary,
  type SegmentRow,
  summarize,
  segmentBy,
  exceptionQueue,
  inventoryBy,
  type InventoryRow,
} from './fleetScaleData';
import { isOwnerUnmeasured } from './agentRegistryProvenance';

/**
 * Is this registry row's governance metadata INVENTED BY A MAPPER rather than recorded?
 *
 * `useAgentRegistry`'s live mappers stamp a constant onto every row they build:
 * `scopeLevel: 3`, `securityClassification: 'confidential'`, `approvalState: 'approved'`,
 * `incidents: {count90d: 0, openCount: 0}`, `guardrailId: undefined`,
 * `rateLimit: {rpm: 100, tpm: 50000}`. Neither `ListAgents` nor `ListAgentRuntimes`
 * publishes any of them — see the long comments on `discoveredAgentToAgent`.
 *
 * So every one of those fields is UNMEASURED for a mapper-built row, and this file used
 * to read all of them as data: it derived an environment, a risk score and a
 * `'compliant'` governance verdict from constants and handed them to `summarize` and
 * `segmentBy` under a Live badge. Three of the four values were the same for every agent
 * in the account, by construction.
 *
 * The prefixes are the mappers' own, assigned in `useAgentRegistry`:
 *   `live-`     AWS-discovered agent or an AVA deployment
 *   `frontier-` AWS Frontier catalog entry (no runtime)
 *   `build-`    Build-module definition (no runtime)
 * Seeded `AGENT_REGISTRY` / `EXTERNAL_AGENTS` rows carry no prefix, and for those the
 * declared values ARE the data — the registry entry is where they were recorded.
 */
export function hasMapperInventedGovernance(agent: Pick<AgentRegistryEntry, 'id'>): boolean {
  return /^(live-|frontier-|build-)/.test(agent.id);
}

/**
 * Convert an AgentRegistryEntry to a ScaleAgent for aggregation.
 * ScaleAgent is the minimal shape needed by the scale-view aggregation functions.
 *
 * EVERY UNMEASURED FIELD ARRIVES AS `null`. `ScaleAgent` was widened to allow that
 * precisely so this mapper could say so; before, it filled each one with the most
 * reassuring available value.
 */
function toScaleAgent(agent: AgentRegistryEntry): ScaleAgent {
  const invented = hasMapperInventedGovernance(agent);
  const governanceStatus: GovernanceStatus =
    agent.governanceStatus ?? deriveGovernanceStatus(agent, invented);
  // `?? derive` keeps a DECLARED score (the seeded rows carry one); for a mapper row
  // there is nothing to derive from, so it is null and the risk tile reads "not
  // determined" instead of putting every agent in the same band.
  const riskScore = agent.riskScore ?? deriveRiskScore(agent, invented);

  return {
    id: agent.id,
    name: agent.name,
    // A placeholder owner is not a business unit. `'AWS Account'`, `'Build Module'` and
    // `'AWS Frontier Agents'` were segment KEYS on the compliance heatmap, so the rows
    // read as measured organisational units. null groups them under 'not determined'.
    businessUnit: isOwnerUnmeasured(agent.owner) ? null : agent.owner,
    environment: statusToEnvironment(agent.status, invented),
    provider: agent.provider ?? 'aws',
    scopeLevel: invented ? null : agent.scopeLevel,
    status: invented ? null : agent.status,
    governanceStatus,
    riskScore,
    // The live mappers hardcode `openCount: 0`, so a 0 from one of them means "not
    // measured", not "no open incidents". The measured per-agent count lives on
    // `/govern/fleet/exceptions` and reaches this view through `toClientQueue`.
    openIncidents: invented ? null : agent.incidents.openCount,
    // `!!agent.guardrailId` turned "the mapper never set one" into a measured
    // `false`, i.e. a confirmed missing policy — a finding manufactured from an
    // unread field, and `attentionScore` charges 20 points for exactly that.
    hasPolicy: agent.guardrailId ? true : (invented ? null : false),
    model: agent.model,
  };
}

function statusToEnvironment(
  status: AgentRegistryEntry['status'],
  invented: boolean,
): 'prod' | 'pilot' | 'dev' | null {
  // null, not 'dev'. The default arm labelled an agent with no environment signal a DEV
  // agent, which is the single most reassuring thing you can say about an ungoverned
  // runtime — `toClientQueue` already fixed the identical ternary on the server path and
  // documents it there. For a mapper row `status` is itself derived from the AWS
  // deployment status, which is not an environment.
  if (invented) return null;
  switch (status) {
    case 'production': return 'prod';
    case 'pilot': return 'pilot';
    case 'development': return 'dev';
    default: return null;
  }
}

function deriveGovernanceStatus(
  agent: AgentRegistryEntry,
  invented: boolean,
): GovernanceStatus {
  // 'unknown', not 'compliant'. Every input below is a mapper constant on a live row, so
  // the fall-through declared each of the account's discovered agents GOVERNANCE
  // COMPLIANT — and `needsAttention` reads `!== 'compliant'`, so it also kept them out of
  // the attention queue. The backend's `_derive_governance_status` reaches the same
  // verdict for the same reason and names the five attributes a real `compliant`
  // requires.
  if (invented) return 'unknown';
  if (agent.approvalState === 'pending') return 'review_needed';
  if (agent.incidents.openCount > 0) return 'review_needed';
  if (!agent.guardrailId && agent.scopeLevel >= 3) return 'review_needed';
  return 'compliant';
}

function deriveRiskScore(agent: AgentRegistryEntry, invented: boolean): number | null {
  // null, not a number. All five terms are mapper constants on a live row, so this
  // returned an identical score for every agent in the account — and 0 is the lowest
  // risk band, so even the honest-looking floor read as a clean bill of health.
  if (invented) return null;
  let score = 0;
  score += (agent.scopeLevel - 1) * 16;
  score += agent.status === 'production' ? 18 : agent.status === 'pilot' ? 8 : 0;
  score += agent.incidents.openCount * 14;
  score += agent.guardrailId ? 0 : 16;
  score += agent.securityClassification === 'restricted' ? 12 : agent.securityClassification === 'confidential' ? 6 : 0;
  return Math.min(100, score);
}

export interface UseFleetScaleResult {
  loading: boolean;
  error: string | null;
  source: 'live' | 'demo' | 'mixed';
  fleet: ScaleAgent[];
  summary: FleetSummary;
  /**
   * Live-only fleet (registry `liveAgents`, i.e. no demo agents) and its rollup.
   * A view badged "Live" must aggregate over these, otherwise demo agents inflate
   * the heatmap / % compliant under a Live badge.
   */
  liveFleet: ScaleAgent[];
  liveSummary: FleetSummary;
  refresh: () => void;
}

export function useFleetScale(): UseFleetScaleResult {
  const registry = useAgentRegistry();

  const fleet = useMemo<ScaleAgent[]>(
    () => registry.agents.map(toScaleAgent),
    [registry.agents],
  );

  const summary = useMemo<FleetSummary>(
    () => summarize(fleet),
    [fleet],
  );

  const liveFleet = useMemo<ScaleAgent[]>(
    () => registry.liveAgents.map(toScaleAgent),
    [registry.liveAgents],
  );

  const liveSummary = useMemo<FleetSummary>(
    () => summarize(liveFleet),
    [liveFleet],
  );

  return {
    loading: registry.loading,
    error: registry.error,
    source: registry.source,
    fleet,
    summary,
    liveFleet,
    liveSummary,
    refresh: registry.refresh,
  };
}

export interface UseFleetScaleAggregatedResult extends UseFleetScaleResult {
  groupBy: 'businessUnit' | 'provider' | 'environment';
  setGroupBy: (g: 'businessUnit' | 'provider' | 'environment') => void;
  segments: SegmentRow[];
  queue: ScaleAgent[];
  filterKey: string | null;
  setFilterKey: (k: string | null) => void;
  byModel: InventoryRow[];
  byProvider: InventoryRow[];
}

export function useFleetScaleAggregated(queueLimit = 100): UseFleetScaleAggregatedResult {
  const base = useFleetScale();
  const [groupBy, setGroupBy] = useState<'businessUnit' | 'provider' | 'environment'>('businessUnit');
  const [filterKey, setFilterKey] = useState<string | null>(null);

  const keyOf = useCallback(
    (a: ScaleAgent) =>
      groupBy === 'businessUnit' ? a.businessUnit : groupBy === 'provider' ? a.provider : a.environment,
    [groupBy],
  );

  const segments = useMemo(() => segmentBy(base.fleet, keyOf), [base.fleet, keyOf]);

  const queue = useMemo(() => {
    const pool = filterKey ? base.fleet.filter(a => keyOf(a) === filterKey) : base.fleet;
    return exceptionQueue(pool, queueLimit);
  }, [base.fleet, filterKey, keyOf, queueLimit]);

  const byModel = useMemo(() => inventoryBy(base.fleet, a => a.model), [base.fleet]);
  const byProvider = useMemo(() => inventoryBy(base.fleet, a => a.provider), [base.fleet]);

  return {
    ...base,
    groupBy,
    setGroupBy: (g) => { setGroupBy(g); setFilterKey(null); },
    segments,
    queue,
    filterKey,
    setFilterKey,
    byModel,
    byProvider,
  };
}

export { toScaleAgent };

// ─────────────────────── Server-side fleet-scale aggregation ───────────────────────
// The purpose-built /api/v1/govern/fleet/{summary,segments,exceptions,inventory}
// endpoints pre-compute the same rollups client-side aggregation produces, but on
// the server for 10k+ agents. Each block is gated on its response `.live`; when a
// block is not live it is returned null so the caller falls back to client-side
// aggregation (graceful mock fallback, never a crash).

/** Map the server FleetSummary response to the client-side FleetSummary shape. */
function toClientSummary(r: FleetSummaryResponse): FleetSummary {
  const s = r.summary;
  return {
    total: s.total,
    governance: {
      compliant: s.governance.compliant,
      review_needed: s.governance.review_needed,
      blocked: s.governance.blocked,
      unknown: s.governance.unknown,
    },
    risk: { critical: s.risk.critical, high: s.risk.high, medium: s.risk.medium, low: s.risk.low },
    scope: { 1: s.scope['1'], 2: s.scope['2'], 3: s.scope['3'], 4: s.scope['4'] },
    // Forwarded, never coalesced. These nulls are the server stating that the attribute
    // has no AWS source on this estate; `?? 0` here would turn "nobody could check" back
    // into "no unprotected agents, no prod full-agency exposure, 0% compliant".
    riskNotDetermined: s.risk.not_determined,
    scopeNotDetermined: s.scope.not_determined,
    prodFullAgency: s.prod_full_agency,
    openIncidents: s.open_incidents,
    unprotected: s.unprotected,
    policyUnmeasured: s.policy_unmeasured,
    publicNetwork: s.public_network,
    inInventory: s.in_inventory,
    notInInventory: s.not_in_inventory,
    danglingUseCaseRefs: s.dangling_use_case_refs,
    // Forwarded, not derived. `inventoryMeasured` must come from the server rather than
    // be recomputed as `total - inventoryUnreadable` here: that subtraction is only
    // correct while the four buckets partition the fleet, which is the server's
    // invariant to assert, not this mapper's to assume.
    inventoryUnreadable: s.inventory_unreadable,
    inventoryMeasured: s.inventory_measured,
    inventoryMethod: s.inventory_method,
    useCaseResolutionMeasured: s.use_case_resolution_measured,
    ownerless: s.ownerless,
    needsAttention: s.needs_attention,
    monthlyCostEstimate: 0,
    pctCompliant: s.pct_compliant,
  };
}

/**
 * The segment row AS THE BACKEND NOW PUBLISHES IT.
 *
 * `client.ts`'s `FleetSegmentRow` still declares `pct_compliant: number` and carries no
 * `unknown`, which is stale: `models/govern_fleet.SegmentRow` makes the first
 * `Optional[int]` (None when no agent's governance could be determined) and adds the
 * second as the fourth governance bucket. Widened locally rather than silently coerced,
 * so the null arrives as a null instead of being read as a measured 0% — see
 * `outside_file_edits_needed` for the one-line `client.ts` correction this stands in for.
 */
type ServerSegmentRow = Omit<FleetSegmentRow, 'pct_compliant'> & {
  pct_compliant?: number | null;
  unknown?: number;
};

/**
 * Map the server segments response to client-side SegmentRow[].
 *
 * EXPORTED so the null-forwarding can be value-asserted. `tsc` cannot catch a `?? 0`,
 * and a `?? 0` on `pct_compliant` is exactly the defect: it would turn the server's
 * "no agent in this segment could be assessed" back into a measured 0% in a red cell.
 */
export function toClientSegments(r: FleetSegmentsResponse): SegmentRow[] {
  return (r.segments as readonly ServerSegmentRow[]).map((s): SegmentRow => ({
    key: s.key,
    total: s.total,
    compliant: s.compliant,
    reviewNeeded: s.review_needed,
    blocked: s.blocked,
    // `?? derived`, never `?? 0`: a backend that predates the field has not told us the
    // segment is fully determined, and 0 unknown is a strong claim. The subtraction is
    // only valid because the server asserts the four buckets partition the row.
    unknown: s.unknown ?? Math.max(0, s.total - s.compliant - s.review_needed - s.blocked),
    critical: s.critical,
    high: s.high,
    // Forwarded, never coalesced. `?? 0` here would turn the server's "no agent in this
    // segment could be assessed" back into a measured 0% in a red heatmap cell.
    pctCompliant: s.pct_compliant ?? null,
  }));
}

/** Map the server exception queue to client-side ScaleAgent[]. EXPORTED for the gate. */
export function toClientQueue(r: FleetExceptionsResponse): ScaleAgent[] {
  return r.queue.map((e): ScaleAgent => ({
    id: e.id,
    name: e.name,
    businessUnit: e.business_unit,
    environment: e.environment,
    provider: e.provider as AgentProvider,
    scopeLevel: e.scope_level as AgentScopeLevel | null,
    // 'unknown' when the environment is unmeasured. The old ternary chain ended in
    // 'development', so an agent with no environment tag was labelled a dev agent — the
    // single most reassuring thing you can say about an ungoverned runtime.
    status: e.environment === 'prod' ? 'production'
      : e.environment === 'pilot' ? 'pilot'
      : e.environment === 'dev' ? 'development'
      : null,
    governanceStatus: e.governance_status as GovernanceStatus,
    riskScore: e.risk_score,
    openIncidents: e.open_incidents,
    hasPolicy: e.has_policy,
    networkMode: e.network_mode ?? null,
    // The exceptions endpoint does not carry model; it is unused in the queue view.
    model: '',
    // FORWARDED, not dropped. The backend's nine-arm reason list was published, declared
    // on `FleetExceptionAgent`, and thrown away here — so the view re-derived a shorter
    // one from the same row and lost every arm that depends on server-only state
    // (dangling use-case refs, the seeded-incident disclosure, scope/env combinations).
    // Produced and not consumed, which is the identical defect the backend comment on
    // these fields describes one level up.
    reasons: e.reasons,
    producer: 'server',
  }));
}

/** Map a server inventory rows array to client-side InventoryRow[]. */
function toClientInventory(rows: FleetInventoryResponse['by_model']): InventoryRow[] {
  return rows.map(r => ({ key: r.key, count: r.count, pctOfFleet: r.pct_of_fleet }));
}

export interface UseFleetScaleServerOptions {
  enabled: boolean;
  groupBy: 'businessUnit' | 'provider' | 'environment';
  filterKey: string | null;
}

export interface UseFleetScaleServerResult {
  loading: boolean;
  live: boolean;
  note: string | null;
  /**
   * Which governed regions the summary rollup actually covers. A region that did not
   * answer is dropped from the fan-out rather than failing the request, so `total`
   * can be a floor; this is what says so. Null means the response carried no
   * provenance block, i.e. single-region by construction.
   */
  regions: AwsRegionProvenance | null;
  summary: FleetSummary | null;
  segments: SegmentRow[] | null;
  queue: ScaleAgent[] | null;
  byModel: InventoryRow[] | null;
  byProvider: InventoryRow[] | null;
  refresh: () => void;
  /**
   * Provenance for the other three rollups, kept separate from `regions` on purpose.
   * These are four independent fan-outs issued concurrently, so they can disagree: a
   * region can answer the summary call and fail the segments call. Sharing one
   * provenance block would put the summary's coverage on the segment table, which is
   * exactly the kind of borrowed-provenance claim these badges exist to prevent.
   *
   * `segmentRegions` has no badge mounted yet, and that is not an oversight:
   * FleetScaleView derives its segment heatmap client-side from `fleet` and ignores
   * this hook's `segments`. Badging the heatmap with server-segment coverage would
   * describe a fan-out the rendered cells did not come from. It is here so a caller
   * that does render `segments` has the provenance to go with it.
   */
  segmentRegions: AwsRegionProvenance | null;
  queueRegions: AwsRegionProvenance | null;
  inventoryRegions: AwsRegionProvenance | null;
}

/**
 * useFleetScaleServer — fetches the purpose-built server-side fleet-scale
 * aggregations (summary / segments / exceptions / inventory), each gated on its
 * response `.live`. When `enabled` is false (synthetic mode) no request is made.
 */
export function useFleetScaleServer(
  { enabled, groupBy, filterKey }: UseFleetScaleServerOptions,
): UseFleetScaleServerResult {
  const [loading, setLoading] = useState(enabled);
  const [live, setLive] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [regions, setRegions] = useState<AwsRegionProvenance | null>(null);
  const [segmentRegions, setSegmentRegions] = useState<AwsRegionProvenance | null>(null);
  const [queueRegions, setQueueRegions] = useState<AwsRegionProvenance | null>(null);
  const [inventoryRegions, setInventoryRegions] = useState<AwsRegionProvenance | null>(null);
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [segments, setSegments] = useState<SegmentRow[] | null>(null);
  const [queue, setQueue] = useState<ScaleAgent[] | null>(null);
  const [byModel, setByModel] = useState<InventoryRow[] | null>(null);
  const [byProvider, setByProvider] = useState<InventoryRow[] | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      setLive(false);
      setNote(null);
      setRegions(null);
      setSegmentRegions(null);
      setQueueRegions(null);
      setInventoryRegions(null);
      setSummary(null);
      setSegments(null);
      setQueue(null);
      setByModel(null);
      setByProvider(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      const [summaryRes, segmentsRes, exceptionsRes, inventoryRes] = await Promise.all([
        governFleetApi.summary().catch(() => null),
        governFleetApi.segments(groupBy).catch(() => null),
        governFleetApi.exceptions(100, filterKey ?? undefined).catch(() => null),
        governFleetApi.inventory().catch(() => null),
      ]);
      if (cancelled) return;
      setSummary(summaryRes?.live ? toClientSummary(summaryRes) : null);
      setSegments(segmentsRes?.live ? toClientSegments(segmentsRes) : null);
      setQueue(exceptionsRes?.live ? toClientQueue(exceptionsRes) : null);
      if (inventoryRes?.live) {
        setByModel(toClientInventory(inventoryRes.by_model));
        setByProvider(toClientInventory(inventoryRes.by_provider));
      } else {
        setByModel(null);
        setByProvider(null);
      }
      setLive(!!summaryRes?.live);
      setNote(summaryRes?.note ?? null);
      setRegions(summaryRes?.regions ?? null);
      // Each rollup carries its own provenance; a rollup that did not come back live
      // has no coverage to claim, so it reads null rather than borrowing the summary's.
      setSegmentRegions(segmentsRes?.live ? segmentsRes.regions ?? null : null);
      setQueueRegions(exceptionsRes?.live ? exceptionsRes.regions ?? null : null);
      setInventoryRegions(inventoryRes?.live ? inventoryRes.regions ?? null : null);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [enabled, groupBy, filterKey, nonce]);

  const refresh = useCallback(() => setNonce(n => n + 1), []);

  return {
    loading, live, note, regions, summary, segments, queue, byModel, byProvider, refresh,
    segmentRegions, queueRegions, inventoryRegions,
  };
}
