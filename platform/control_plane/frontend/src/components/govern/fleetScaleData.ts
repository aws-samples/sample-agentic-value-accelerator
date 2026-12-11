/**
 * fleetScaleData — synthetic large-fleet generator + aggregation for the
 * "Fleet at Scale" view. Demonstrates how the Govern dashboard behaves at
 * 10,000+ agents using a deterministic, pre-aggregated model (no per-agent
 * rows rendered; the view consumes rollups + a bounded exception queue).
 *
 * Mirrors the real AgentRegistryEntry governance fields (scope, status,
 * provider, governanceStatus, incidents, riskScore) but generated at scale so
 * the aggregation/exception patterns can be proven before wiring to a real
 * Config-aggregator / pre-aggregation backend.
 */
import type { AgentStatus, AgentProvider, GovernanceStatus } from './mockData';
import type { AgentScopeLevel } from './autonomyLadder';

/**
 * One agent in the fleet-scale view.
 *
 * Five fields are nullable, and the synthetic generator below NEVER produces a null —
 * only the server path does. That asymmetry is the point: on a real Bedrock/AgentCore
 * estate AWS publishes no environment tag, no autonomy scope and no per-agent incident
 * count, and AgentCore's control plane exposes neither the model nor any policy field. A
 * non-nullable shape left the server mapper no way to say so, so it invented values and
 * the whole fleet scored identically. Render null as "not determined"; never `?? 0`,
 * because 0 is a real risk score and `false` is a real "unprotected" finding.
 */
export interface ScaleAgent {
  id: string;
  name: string;
  /**
   * null when unmeasured. The registry path derives this from `AgentRegistryEntry.owner`,
   * which the live mappers stamp with a placeholder ('AWS Account', 'Build Module',
   * 'AWS Frontier Agents') because neither AWS list call returns an owner — so those
   * strings became SEGMENT KEYS on the compliance heatmap and read as measured
   * organisational units. Group a null under `NOT_DETERMINED`, never into a real segment.
   */
  businessUnit: string | null;
  environment: 'prod' | 'pilot' | 'dev' | null;
  provider: AgentProvider;
  scopeLevel: AgentScopeLevel | null;
  /**
   * null when unmeasured. `status` is derived from `environment`, so it inherits that
   * field's unmeasurability; it is nullable rather than widening the shared AgentStatus
   * union, which the agent registry also uses.
   */
  status: AgentStatus | null;
  governanceStatus: GovernanceStatus;
  riskScore: number | null;       // 0-100, or null when its inputs are unmeasured
  openIncidents: number | null;
  hasPolicy: boolean | null;      // active policy attached; null = could not be read
  model: string;
  /** AgentCore networkConfiguration.networkMode (PUBLIC | VPC); '' when not applicable. */
  networkMode?: string | null;
  /**
   * Why the SERVER flagged this agent, verbatim from `/govern/fleet/exceptions`.
   *
   * The backend builds a nine-arm `reasons` list in which every entry names either a
   * measured fact or the measurement that is missing ("policy state unreadable", not "no
   * policy attached"). It is published, it is declared on `FleetExceptionAgent` in
   * `client.ts`, and `toClientQueue` dropped it — so `FleetScaleView` re-derived a
   * shorter list client-side from the same fields, losing the arms that depend on
   * server-only state. Present means server-produced; absent means the row came from the
   * client fallback and the view derives its own (see `producer`).
   */
  reasons?: string[];
  /**
   * WHICH PRODUCER BUILT THIS ROW. 'server' = the exceptions fan-out; 'client' = local
   * aggregation over the registry. A view that renders both must say which one it is
   * showing: they measure different things and the client one is a fallback.
   */
  producer?: 'server' | 'client';
}

export const BUSINESS_UNITS = [
  'Retail Banking', 'Capital Markets', 'Wealth Management', 'Risk & Fraud',
  'Operations', 'Customer Service', 'Compliance', 'Insurance', 'Treasury', 'Digital Channels',
];
const PROVIDERS: AgentProvider[] = ['aws', 'azure', 'gcp', 'servicenow', 'salesforce', 'copilot_studio', 'custom'];
const MODELS = ['Claude Opus 4.7', 'Claude Sonnet 4.5', 'Claude Haiku 4.5', 'Nova Pro', 'Nova Lite'];

// Deterministic [0,1) pseudo-noise from an integer seed (no Math.random).
function noise(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/** Generate a deterministic fleet of `count` agents. */
export function generateFleet(count: number): ScaleAgent[] {
  const agents: ScaleAgent[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const bu = BUSINESS_UNITS[i % BUSINESS_UNITS.length];
    const provider = PROVIDERS[Math.floor(noise(i * 3 + 1) * PROVIDERS.length)];
    // Scope skews toward lower levels (most agents are constrained).
    const sr = noise(i * 3 + 2);
    const scopeLevel: AgentScopeLevel = sr < 0.4 ? 1 : sr < 0.7 ? 2 : sr < 0.9 ? 3 : 4;
    const er = noise(i * 3 + 3);
    const environment = er < 0.6 ? 'prod' : er < 0.85 ? 'pilot' : 'dev';
    const status: AgentStatus = environment === 'prod' ? 'production' : environment === 'pilot' ? 'pilot' : 'development';
    const openIncidents = noise(i * 5 + 4) > 0.92 ? 1 + Math.floor(noise(i * 5 + 5) * 3) : 0;
    const hasPolicy = noise(i * 7 + 6) > 0.18; // ~82% have an active policy

    // Risk rises with scope, prod, incidents, and missing policy.
    const risk = Math.min(100, Math.round(
      (scopeLevel - 1) * 16
      + (environment === 'prod' ? 18 : environment === 'pilot' ? 8 : 0)
      + openIncidents * 14
      + (hasPolicy ? 0 : 16)
      + noise(i * 11 + 7) * 18,
    ));

    // Governance status derives from risk + policy + incidents.
    let governanceStatus: GovernanceStatus;
    if (!hasPolicy && (scopeLevel >= 3 || environment === 'prod')) governanceStatus = 'blocked';
    else if (risk >= 70 || openIncidents > 0) governanceStatus = 'review_needed';
    else governanceStatus = 'compliant';

    agents[i] = {
      id: `agt-${String(i).padStart(5, '0')}`,
      name: `${bu.split(' ')[0]}-Agent-${i}`,
      businessUnit: bu,
      environment,
      provider,
      scopeLevel,
      status,
      governanceStatus,
      riskScore: risk,
      openIncidents,
      hasPolicy,
      model: MODELS[Math.floor(noise(i * 13 + 8) * MODELS.length)],
    };
  }
  return agents;
}

// ─────────────────────────── Aggregation ───────────────────────────

export type RiskTier = 'critical' | 'high' | 'medium' | 'low';
/** null in, null out. An unscored agent is NOT 'low' — that tier reads as a clean bill. */
export function riskTier(score: number | null): RiskTier | null {
  if (score === null) return null;
  if (score >= 75) return 'critical';
  if (score >= 50) return 'high';
  if (score >= 25) return 'medium';
  return 'low';
}

export interface FleetSummary {
  total: number;
  /** `unknown` here means "could not be determined", not a violation. */
  governance: Record<GovernanceStatus, number>;
  risk: Record<RiskTier, number>;
  scope: Record<AgentScopeLevel, number>;
  /** Agents whose risk composite had too few measured inputs. Keep OUT of `risk.low`. */
  riskNotDetermined: number;
  /** Agents with no declared autonomy scope. Keep OUT of `scope[1]`. */
  scopeNotDetermined: number;
  prodFullAgency: number | null;  // prod + scope 4; null when either input is unmeasured
  openIncidents: number | null;   // total open incidents; null when no source was joined
  unprotected: number | null;     // MEASURED as having no policy; null when none readable
  /** Agents whose policy state could not be read at all. */
  policyUnmeasured: number;
  /** AgentCore runtimes measured as networkMode=PUBLIC; null when none readable. */
  publicNetwork: number | null;
  /** Agents bound to a registered use case via the `ava:use-case-id` tag. */
  inInventory: number;
  /** Shadow A.I.: agents carrying no use-case tag at all (HKMA Principle A.3). */
  notInInventory: number;
  /** Agents tagged to a `uc-` id no registered use case claims — a broken reference. */
  danglingUseCaseRefs: number;
  /**
   * Agents whose attribution could not be established at all — UNKNOWN, not absent.
   * A plain number, so 0 is a MEASURED zero.
   */
  inventoryUnreadable: number;
  /**
   * inInventory + notInInventory + danglingUseCaseRefs. THE denominator for any
   * "N are untagged" sentence — `total` is not, because it includes the agents nothing
   * could look at. When `inventoryUnreadable > 0` the three counts are floors over this.
   */
  inventoryMeasured: number;
  /**
   * How attribution was established, from the server. Empty string on the client-side
   * aggregation path, which reads no tags at all.
   */
  inventoryMethod: string;
  /**
   * Whether the registry read that splits `inInventory` from `danglingUseCaseRefs`
   * succeeded. When false, `danglingUseCaseRefs` must NOT be rendered as a finding.
   */
  useCaseResolutionMeasured: boolean;
  /** Agents with no named accountable owner (HKMA A.2); null when unreadable. */
  ownerless: number | null;
  needsAttention: number;         // size of the exception set
  monthlyCostEstimate: number;    // rough Σ
  /** Share of the DETERMINED agents, not of the fleet. null when none determined. */
  pctCompliant: number | null;
}

export interface SegmentRow {
  key: string;
  total: number;
  compliant: number;
  reviewNeeded: number;
  blocked: number;
  /**
   * The FOURTH bucket, which this row did not have. Without it
   * `compliant + reviewNeeded + blocked` did not sum to `total` and nothing said why, so
   * a consumer could not tell a segment of compliant agents from a segment nobody
   * assessed. NOT a violation count.
   */
  unknown: number;
  critical: number;
  high: number;
  /**
   * Share of the DETERMINED agents in this segment, or `null` when none could be
   * determined. NOT a share of `total`.
   *
   * It was `number` and divided by `total`, defaulting to 0 — so a segment of ten agents
   * whose governance nobody could read published `0% compliant` in the red band of a
   * heatmap cell, which reads as a measured failure rather than as ten unanswered
   * questions. `FleetSummary.pctCompliant` has always divided by the determined set and
   * returned null when there is none; this row contradicted it. Render null as an em
   * dash, never `?? 0`.
   */
  pctCompliant: number | null;
}

/** attentionScore — drives the exception queue ordering. */
export function attentionScore(a: ScaleAgent): number {
  const gov = a.governanceStatus === 'blocked' ? 100 : a.governanceStatus === 'review_needed' ? 50 : a.governanceStatus === 'unknown' ? 20 : 0;
  const env = a.environment === 'prod' ? 30 : a.environment === 'pilot' ? 10 : 0;
  // An unmeasured term contributes nothing. This stays a plain number because it only
  // ORDERS the queue — it is never published as an assessment of an agent, so ranking on
  // whatever was actually read is correct here. Note `hasPolicy === false`, not
  // `!hasPolicy`: an unreadable policy state must not be charged the same 20 points as a
  // confirmed missing policy.
  const scope = a.scopeLevel !== null ? (a.scopeLevel - 1) * 15 : 0;
  return gov
    + (a.riskScore ?? 0)
    + scope
    + (a.openIncidents ?? 0) * 25
    + env
    + (a.hasPolicy === false ? 20 : 0);
}

export function needsAttention(a: ScaleAgent): boolean {
  // "Not determined" counts — an agent you cannot prove is governed is an exception. The
  // reason string shown to the operator has to say that rather than imply a violation.
  return a.governanceStatus !== 'compliant'
    || (a.openIncidents !== null && a.openIncidents > 0)
    || (a.scopeLevel === 4 && a.environment === 'prod');
}

/** Single-pass fleet summary — the only thing the hero needs (no row rendering). */
export function summarize(agents: ScaleAgent[]): FleetSummary {
  const s: FleetSummary = {
    total: agents.length,
    governance: { compliant: 0, review_needed: 0, blocked: 0, unknown: 0 },
    risk: { critical: 0, high: 0, medium: 0, low: 0 },
    scope: { 1: 0, 2: 0, 3: 0, 4: 0 },
    riskNotDetermined: 0,
    scopeNotDetermined: 0,
    prodFullAgency: null,
    openIncidents: null,
    unprotected: null,
    policyUnmeasured: 0,
    publicNetwork: null,
    // The synthetic generator produces no use-case bindings, so client-side aggregation
    // reports the whole fleet as unbound. That is accurate for generated data - it has no
    // inventory behind it - and the server path is where the real counts come from.
    inInventory: 0,
    notInInventory: agents.length,
    danglingUseCaseRefs: 0,
    // The synthetic fleet has no tags to fail to read, so 0 unreadable is a true
    // statement about it and `inventoryMeasured` is the whole generated fleet. The
    // method is the empty string because this path performs no attribution read at all —
    // deliberately not a plausible-sounding description of one.
    inventoryUnreadable: 0,
    inventoryMeasured: agents.length,
    inventoryMethod: '',
    // No registry is consulted here either, so the in/dangling split is not measured.
    // That keeps the "broken ref" finding suppressed on the synthetic path, where all
    // `agents.length` agents are notInInventory and `danglingUseCaseRefs` is 0 anyway.
    useCaseResolutionMeasured: false,
    ownerless: null,
    needsAttention: 0,
    monthlyCostEstimate: 0,
    pctCompliant: null,
  };
  // Denominators, so a published 0 always means a measured zero rather than an
  // unanswered question.
  let policyMeasured = 0, unprotected = 0;
  let netMeasured = 0, publicNet = 0;
  let incidentsMeasured = 0, incidentsTotal = 0;
  let blastMeasurable = 0, prodFullAgency = 0;

  for (const a of agents) {
    s.governance[a.governanceStatus]++;

    const tier = riskTier(a.riskScore);
    if (tier === null) s.riskNotDetermined++; else s.risk[tier]++;

    if (a.scopeLevel === null) s.scopeNotDetermined++; else s.scope[a.scopeLevel]++;

    if (a.hasPolicy === null) s.policyUnmeasured++;
    else { policyMeasured++; if (a.hasPolicy === false) unprotected++; }

    if (a.networkMode) {
      netMeasured++;
      if (a.networkMode.toUpperCase() === 'PUBLIC') publicNet++;
    }

    if (a.openIncidents !== null) { incidentsMeasured++; incidentsTotal += a.openIncidents; }

    if (a.scopeLevel !== null && a.environment !== null) {
      blastMeasurable++;
      if (a.environment === 'prod' && a.scopeLevel === 4) prodFullAgency++;
    }

    if (needsAttention(a)) s.needsAttention++;
  }

  s.unprotected = policyMeasured > 0 ? unprotected : null;
  s.publicNetwork = netMeasured > 0 ? publicNet : null;
  s.openIncidents = incidentsMeasured > 0 ? incidentsTotal : null;
  s.prodFullAgency = blastMeasurable > 0 ? prodFullAgency : null;

  // Denominator is the DETERMINED agents, not the fleet: over the fleet, a handful of
  // review-needed agents beside many undeterminable ones renders a near-0% that reads as
  // a fleet-wide failure rather than as unanswered questions.
  const determined = s.governance.compliant + s.governance.review_needed + s.governance.blocked;
  s.pctCompliant = determined > 0 ? Math.round((s.governance.compliant / determined) * 100) : null;
  return s;
}

/**
 * The label every unmeasured grouping key and rendered value uses, so one string is
 * searchable across the API, the aggregations and the UI.
 */
export const NOT_DETERMINED = 'not determined';

/**
 * Share of the DETERMINED agents in a segment, or null. EXPORTED AND PURE so the
 * denominator can be value-asserted — it was an inline expression dividing by `total`,
 * which is why it disagreed with `summarize`'s version for as long as it did.
 */
export function segmentPctCompliant(
  row: Pick<SegmentRow, 'compliant' | 'reviewNeeded' | 'blocked'>,
): number | null {
  const determined = row.compliant + row.reviewNeeded + row.blocked;
  if (determined <= 0) return null;
  return Math.round((row.compliant / determined) * 100);
}

/** Group agents by a key function into governance segment rows. */
export function segmentBy(agents: ScaleAgent[], keyOf: (a: ScaleAgent) => string | null): SegmentRow[] {
  const map = new Map<string, SegmentRow>();
  for (const a of agents) {
    // A null key becomes its own visible segment. Folding it into an existing one (the
    // environment lens used to default to 'dev') hides the unmeasured population inside
    // a segment an operator reads as a measurement.
    const key = keyOf(a) ?? NOT_DETERMINED;
    let row = map.get(key);
    if (!row) { row = { key, total: 0, compliant: 0, reviewNeeded: 0, blocked: 0, unknown: 0, critical: 0, high: 0, pctCompliant: null }; map.set(key, row); }
    row.total++;
    if (a.governanceStatus === 'compliant') row.compliant++;
    else if (a.governanceStatus === 'review_needed') row.reviewNeeded++;
    else if (a.governanceStatus === 'blocked') row.blocked++;
    // The fourth bucket. It was missing, so the three counts silently summed to less
    // than `total` and the shortfall was invisible to every consumer.
    else row.unknown++;
    const t = riskTier(a.riskScore);
    if (t === 'critical') row.critical++;
    else if (t === 'high') row.high++;
  }
  // DENOMINATOR IS THE DETERMINED SET, not `total`, and null rather than 0 when there is
  // none — matching `summarize` above, which this loop used to contradict.
  for (const row of map.values()) row.pctCompliant = segmentPctCompliant(row);
  return Array.from(map.values()).sort((a, b) => b.total - a.total);
}

/** Top-N exception queue (bounded — never returns the whole fleet). */
export function exceptionQueue(agents: ScaleAgent[], limit = 100): ScaleAgent[] {
  return agents
    .filter(needsAttention)
    .sort((a, b) => attentionScore(b) - attentionScore(a))
    .slice(0, limit);
}

/** Inventory breakdown by an arbitrary key (for the Registry lens). */
export interface InventoryRow { key: string; count: number; pctOfFleet: number }
export function inventoryBy(agents: ScaleAgent[], keyOf: (a: ScaleAgent) => string | null): InventoryRow[] {
  const map = new Map<string, number>();
  for (const a of agents) {
    const key = keyOf(a) || NOT_DETERMINED;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  const total = agents.length || 1;
  return Array.from(map.entries())
    .map(([key, count]) => ({ key, count, pctOfFleet: Math.round((count / total) * 100) }))
    .sort((a, b) => b.count - a.count);
}
