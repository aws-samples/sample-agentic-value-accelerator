/**
 * AgentRegistry — Centralized inventory of agents, tools, and MCP servers.
 *
 * Closes the AWS agentic-governance gap "Agent, tool, and MCP registry management"
 * plus "Multi-level access and agent permissions" (permissions matrix tab).
 *
 * Tabs:
 *  - Agents:      registry with capabilities, scope, owner, rate limits, incidents, version history
 *  - Tools:       tool inventory with risk level, access type, MCP server, authorized agents
 *  - MCP Servers: server inventory with auth method, health, governed status
 *  - Permissions: agent→tool authorization grid + agent-to-agent (A2A) matrix + user-rights propagation
 */

import { useMemo, useState, useEffect, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  PieChart, Pie, Cell, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
} from 'recharts';
import {
  TOOL_REGISTRY,
  MCP_SERVER_REGISTRY,
  AGENT_PROVIDER_CONFIG,
  EXTERNAL_AGENTS,
  type AgentRegistryEntry,
  type AgentStatus,
  type AgentProvider,
  type GovernanceStatus,
  type ToolRiskLevel,
  tooltipStyle,
} from './mockData';
import { AGENT_SCOPE_META, type AgentScopeLevel } from './autonomyLadder';
// `riskTier` is the codebase's one score→band function and it is `null in, null out`
// ("An unscored agent is NOT 'low' — that tier reads as a clean bill"). `NOT_DETERMINED`
// is the one label every unmeasured grouping key renders. Both are imported rather than
// re-declared so this page cannot drift into a second, more forgiving banding rule.
import { riskTier, NOT_DETERMINED, type RiskTier } from './fleetScaleData';
import { rowButtonProps } from './a11y';
import FleetScaleView from './FleetScaleView';
import AttackSurfaceView from './AttackSurfaceView';
import UnifiedGuide, { AGENT_REGISTRY_GUIDE } from './UnifiedGuide';
import AgentDrawer from './AgentDrawer';
import { useAgentPolicies, type AgentPolicySummary } from './useAgentPolicies';
import GovernTabs, { type GovernTab } from './GovernTabs';
import { useAgentRegistry } from './useAgentRegistry';
import {
  isOwnerUnmeasured,
  isVersionUnmeasured,
  registryPopulation,
  registryPopulationSubLabel,
  REGISTRY_POPULATION_SOURCES,
} from './agentRegistryProvenance';
import { useFleetGovernanceFacts } from './useFleetGovernanceFacts';
import { useGovernModels } from './useGovernModels';
import {
  governAgentCoreApi,
  governCostApi,
  governResourceTagsApi,
  type AwsGateway,
  type AwsGovernanceTaggedResource,
} from '../../api/client';
import InventoryConnectorsCard from './InventoryConnectorsCard';
import AgentCorePostureCard from './AgentCorePostureCard';
import ActOnAgentLink from './ActOnAgentLink';
// `killSwitchAgentId` is no longer imported here: the prefix mapping it provided now lives
// in `registryRowId.FLEET_PREFIX_BY_PLATFORM`, which `fleetAgentIdFromRowId` uses. One
// fewer surface deriving the act id for itself.
import { useAwsConnected } from './useAwsConnected';
import HumanOversight from './HumanOversight';
import A2AGovernance from './A2AGovernance';
import AgentCoreEvaluations from './AgentCoreEvaluations';
import { LiveDataBadge, MockDataBadge } from './DataSourceIndicator';
// `isMeasured` is the codebase's one measured-ness predicate (`typeof x === 'number'`).
// Reused rather than re-declared: a second copy could drift into a truthiness test, which
// is the exact bug the nullable CloudWatch metrics exist to expose.
import { isMeasured } from './aiOpsDerive';
import { NOT_MEASURED } from './KpiProvenance';
import CoreBadge from './CoreBadge';
import Drawer from './Drawer';
import GovernPageLayout from './GovernPageLayout';
import { Icon, type IconName } from './icons';
import { useSecurityHubAIInventory, type SecurityHubAIAsset, type AIAssetType } from './useSecurityHubAIInventory';
import { DataSourceInfo, getPageDataSources } from './DataSourceInfo';
import type { Formatter, ValueType, NameType } from 'recharts/types/component/DefaultTooltipContent';
import { fleetAgentIdFromRowId } from './registryRowId';

type TabId = 'agents' | 'fleet-scale' | 'attack-surface' | 'tools' | 'mcp' | 'permissions' | 'human-oversight' | 'a2a' | 'evaluations' | 'providers';

const TABS: GovernTab[] = [
  { id: 'agents', label: 'Agents' },
  { id: 'fleet-scale', label: 'Registry at Scale' },
  { id: 'attack-surface', label: 'Attack Surface' },
  { id: 'tools', label: 'Tools' },
  { id: 'mcp', label: 'MCP Servers' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'human-oversight', label: 'Human Oversight' },
  { id: 'a2a', label: 'A2A Governance' },
  { id: 'evaluations', label: 'Agentic Evals' },
  { id: 'providers', label: 'Providers' },
];

// Normalized MCP server card — unifies live AgentCore gateways, the Build MCP
// catalog, and the mock registry into one shape the card render can consume.
type McpCardStatus = 'operational' | 'degraded' | 'maintenance' | 'offline';
interface McpCard {
  id: string;
  name: string;
  endpoint: string;
  status: McpCardStatus;
  toolCount: number | null;
  authMethod: string;
  owner: string;
  checked: string;
  uptime30d: number | null;   // health metric — null when not available live
  avgLatencyMs: number | null; // health metric — null when not available live
}

/** Normalize AgentCore / Build / mock status vocabularies to the card status. */
function normMcpStatus(raw: string): McpCardStatus {
  const s = (raw || '').toLowerCase();
  if (s === 'operational' || s === 'ready' || s === 'active' || s === 'available') return 'operational';
  if (s === 'degraded' || s === 'deprecated') return 'degraded';
  if (s === 'maintenance' || s === 'creating' || s === 'updating' || s === 'pending') return 'maintenance';
  return 'offline';
}

const statusBg: Record<AgentStatus, string> = {
  production: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  pilot: 'bg-amber-50 text-amber-700 border-amber-200',
  development: 'bg-blue-50 text-blue-700 border-blue-200',
  retired: 'bg-slate-100 text-slate-500 border-slate-200',
};

const riskBg: Record<ToolRiskLevel, string> = {
  low: 'bg-emerald-50 text-emerald-700',
  medium: 'bg-amber-50 text-amber-700',
  high: 'bg-orange-50 text-orange-700',
  critical: 'bg-rose-50 text-rose-700',
};

function ScopeBadge({ level }: { level: AgentScopeLevel }) {
  const meta = AGENT_SCOPE_META[level];
  return (
    <span
      className="text-[10px] font-semibold px-2 py-0.5 rounded-full"
      style={{ backgroundColor: `${meta.color}18`, color: meta.color }}
      title={meta.description}
    >
      L{level} {meta.name}
    </span>
  );
}

/**
 * Band chips for a DETERMINED risk score. There is deliberately no `null` entry: an
 * undetermined score has no band, and `riskBandMeta[band]` can therefore never be indexed
 * with one. The undetermined arm is rendered separately, in neutral slate — not emerald
 * (which would read as a clean bill) and not rose (which would read as a finding).
 */
const riskBandMeta: Record<RiskTier, { label: string; chip: string }> = {
  critical: { label: 'Critical', chip: 'bg-rose-50 text-rose-700 ring-rose-200' },
  high:     { label: 'High',     chip: 'bg-orange-50 text-orange-700 ring-orange-200' },
  medium:   { label: 'Medium',   chip: 'bg-amber-50 text-amber-700 ring-amber-200' },
  low:      { label: 'Low',      chip: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
};

/** The composite's three inputs, so "1 of 3 measured" is a count rather than a feeling. */
const RISK_INPUT_COUNT = 3;

/**
 * The agent risk composite: a 0-100 score, its band, and WHICH of its inputs were real.
 *
 * THE DEFECT THIS REPLACES
 * ------------------------
 * The score was derived inline, per row, as:
 *
 *   const scopeContribution        = ((a.scopeLevel ?? 1) - 1) * 15;
 *   const openIncidentContribution = (a.incidents?.openCount ?? 0) * 12;
 *   const recentIncidentContrib    = Math.min((a.incidents?.count90d ?? 0) * 4, 16);
 *   const riskScore = Math.max(8, Math.min(100, …the three… + 8));
 *
 * under a comment saying it existed "so agents don't all show an identical score". On a
 * real estate it produced precisely that: `riskScore === 8` for EVERY agent.
 *
 * WHY 8, EVERY TIME. `useAgentRegistry`'s live mappers write a literal
 * `incidents: { count90d: 0, openCount: 0 }` onto every discovered agent, so both incident
 * terms were 0 BY CONSTRUCTION rather than by measurement; and each mapper writes a
 * constant `scopeLevel` (3 for runtimes/harnesses/frontier, 2 for MCP servers, 1 for
 * skills and memory stores — `inferScopeLevel` is a keyword guess over a deployment name
 * that defaults to 3). 8 lands in the 0-24 **Low** band of this page's own declared scale:
 * the single most reassuring verdict on offer, published for a fleet nothing had assessed.
 * It also made `isHighRisk` (`>= 75`) incapable of firing for any agent, ever.
 *
 * NOTE WHAT THE OLD `?.` / `??` WERE: TYPE no-ops. `scopeLevel` and `incidents` are both
 * REQUIRED, non-nullable fields on `AgentRegistryEntry`, so nothing was ever actually
 * coalesced. The values were PRESENT AND INVENTED, which is why widening a type was never
 * going to be the fix. The fix is knowing which SOURCE produced each input, and excluding
 * the ones no source did. The governing fact is stated on `ScaleAgent` in
 * fleetScaleData.ts: "on a real Bedrock/AgentCore estate AWS publishes no environment tag,
 * no autonomy scope and no per-agent incident count… Render null as 'not determined';
 * never `?? 0`."
 */
interface AgentRiskComposite {
  /**
   * 0-100, or `null` when NOT ONE of the three inputs was measured. `number | null` and
   * THE NULL IS THE POINT: an agent nobody could score is not a low-risk agent. Null is
   * excluded from the band, from `isHighRisk` and from every count — never defaulted.
   */
  score: number | null;
  /** The band of `score`. `null` when there is no score; never defaulted to 'low'. */
  band: RiskTier | null;
  /** How many of the three inputs were measured. `0` ⇒ `score` is `null`. */
  measuredInputs: number;
  /** Always `RISK_INPUT_COUNT`; carried so a renderer can print "1 of 3". */
  totalInputs: number;
  /**
   * SOME inputs measured, but not all. Every contribution is non-negative and an
   * unmeasured one contributes nothing, so a partial score is a FLOOR — it can only
   * understate. It is therefore safe to compare against a high-risk threshold, but it must
   * NOT be rendered as a confident band verdict.
   */
  partial: boolean;
  /** Where the score came from. `'none'` ⇔ `score === null`. */
  source: 'declared' | 'derived' | 'none';
  /**
   * Measured open-incident count for this agent: `number | null`, and a measured `0`
   * stays `0`. Kept on the composite because the Incidents cell needs the same
   * distinction and must not fall back to the mapper's literal zero.
   */
  openIncidents: number | null;
  /** One line per input — what it contributed, or why it could not. For the cell title. */
  basis: string[];
}

/**
 * Build the composite from the inputs that were actually measured.
 *
 * `measuredOpenIncidents` is the fleet service's join against the Operations store
 * (`useFleetGovernanceFacts.openIncidentsByName`), which is the ONLY real per-agent
 * incident source in this page: a name absent from that map is unmeasured, and a name
 * present with `0` is a measured zero.
 */
function deriveRiskComposite(
  a: AgentRegistryEntry,
  opts: { isDemo: boolean; measuredOpenIncidents: number | null },
): AgentRiskComposite {
  // INPUT 2 is resolved first because the Incidents cell needs it whether or not the
  // composite scores. Seeded rows author their incident counts (the number IS the data);
  // a live row is measured only when the fleet service reported it. `!== null`, never
  // `|| 0`, so a measured zero survives.
  const openIncidents: number | null = opts.isDemo
    ? a.incidents.openCount
    : opts.measuredOpenIncidents;

  // A seeded row that DECLARES a score (all 11 EXTERNAL_AGENTS do; the 6 AGENT_REGISTRY
  // rows do not) is taken at its word — the declaration is the datum. `!= null` rather
  // than `??`-ing into the derivation so a declared `0` survives as 0 and bands Low.
  if (opts.isDemo && a.riskScore != null) {
    const declared = Math.max(0, Math.min(100, a.riskScore));
    return {
      score: declared,
      band: riskTier(declared),
      measuredInputs: RISK_INPUT_COUNT,
      totalInputs: RISK_INPUT_COUNT,
      partial: false,
      source: 'declared',
      openIncidents,
      basis: ['Score is declared by the seeded registry entry, not derived.'],
    };
  }

  // INPUT 1 — autonomy scope. Real only on a seeded row. No AWS API publishes an autonomy
  // scope, which is exactly what the "High-Scope (L3+)" KPI card below says in its own
  // badge; for a live row `a.scopeLevel` is the mapper's constant, so it is excluded.
  const scopeLevel: AgentScopeLevel | null = opts.isDemo ? a.scopeLevel : null;

  // INPUT 3 — incidents in the last 90 days. Seeded rows author it. Nothing measures it
  // live: the fleet exceptions queue publishes an OPEN count only, and the live mapper's
  // `count90d: 0` is a literal. Excluded rather than charged as "no recent incidents".
  const incidents90d: number | null = opts.isDemo ? a.incidents.count90d : null;

  const basis: string[] = [];
  let measuredInputs = 0;

  let scopeContribution = 0;
  if (scopeLevel !== null) {
    measuredInputs++;
    scopeContribution = (scopeLevel - 1) * 15; // 0, 15, 30, 45
    basis.push(`Autonomy scope L${scopeLevel} → +${scopeContribution}`);
  } else {
    basis.push('Autonomy scope NOT MEASURED — no AWS API publishes one, so it is excluded (not treated as L1).');
  }

  let openIncidentContribution = 0;
  if (openIncidents !== null) {
    measuredInputs++;
    openIncidentContribution = openIncidents * 12;
    basis.push(`${openIncidents} open incident${openIncidents === 1 ? '' : 's'} (measured) → +${openIncidentContribution}`);
  } else {
    basis.push('Open incidents NOT MEASURED — this agent was not in the fleet service’s incident join, so it is excluded (not treated as zero).');
  }

  let recentIncidentContribution = 0;
  if (incidents90d !== null) {
    measuredInputs++;
    recentIncidentContribution = Math.min(incidents90d * 4, 16);
    basis.push(`${incidents90d} incident${incidents90d === 1 ? '' : 's'} in 90d → +${recentIncidentContribution} (capped at 16)`);
  } else {
    basis.push('90-day incident count NOT MEASURED — no live source publishes one, so it is excluded.');
  }

  if (measuredInputs === 0) {
    // Null, not 8, and not 0. Returning the old floor here is the whole defect: the `+8`
    // baseline WAS the entire score for every live agent, and it banded Low.
    return {
      score: null,
      band: null,
      measuredInputs: 0,
      totalInputs: RISK_INPUT_COUNT,
      partial: false,
      source: 'none',
      openIncidents,
      basis,
    };
  }

  // The `+8` baseline means "any agent carries some inherent risk". It is charged ONLY
  // once at least one input is measured, so it can no longer stand in for a score.
  const score = Math.min(
    100,
    8 + scopeContribution + openIncidentContribution + recentIncidentContribution,
  );
  return {
    score,
    band: riskTier(score),
    measuredInputs,
    totalInputs: RISK_INPUT_COUNT,
    partial: measuredInputs < RISK_INPUT_COUNT,
    source: 'derived',
    openIncidents,
    basis,
  };
}

/**
 * Per-agent CloudWatch AgentCore telemetry (AWS/Bedrock-AgentCore), keyed by runtime name.
 *
 * Every field is `number | null` because the backend collector no longer coerces an empty
 * CloudWatch series to 0.0: `null` means "the series was queried and returned no datapoints",
 * `0` means "measured, and it is zero". The three series are measured INDEPENDENTLY, so a row
 * is kept whenever CloudWatch knows the runtime at all and each value carries its own
 * measured-ness. Dropping the row instead would conflate "this runtime published no
 * datapoints" with "this runtime is not an AgentCore runtime at all", and coercing to 0 would
 * turn an unmeasured error count into a clean bill of health. Test with `isMeasured`.
 */
type PerAgentMetric = { invocations: number | null; latencyMs: number | null; errors: number | null };

/**
 * A registry row with every honesty-relevant field resolved.
 *  - `isDemo`            — row came from seeded data (AGENT_REGISTRY / EXTERNAL_AGENTS)
 *  - `invocationsKnown`  — we actually measured invocations (vs. a placeholder 0)
 *  - `tagEvidence`       — the Resource Groups Tagging record this agent joined to
 */
/**
 * The fleet kill-switch target for a registry row, or why there isn't one.
 *
 * THIS FUNCTION EXISTS BECAUSE THE TWO SURFACES DO NOT SHARE AN IDENTITY. A registry row
 * id is minted client-side as `live-<platform>-<id>` (`useAgentRegistry.ts:281`), while
 * every fleet and kill-switch endpoint keys agents as `agentcore-<runtimeId>` /
 * `bedrock-<agentId>` (`killSwitchAgentId` in `agentKillSwitchDerive`). So the prefix has
 * to be un-minted and re-minted, which is the same regex surgery `tagEvidenceFor` already
 * performs a few hundred lines below. That is a defect in the module, not a helper worth
 * being proud of: there are nine distinct ways this codebase names the same AWS agent, and
 * the real fix is one id minted by one function. Until then, this is the honest conversion
 * and it REFUSES rather than guesses.
 *
 * The bare id is not an acceptable fallback. The backend probes both control planes when
 * given an unprefixed id and silently picks whichever answers, so a wrong-platform guess
 * would arm a Deny against a different agent than the row the operator clicked.
 *
 * Every refusal carries a sentence. A disabled control with no reason is indistinguishable
 * from a bug, and on this surface the commonest refusal (a seeded demo row) is a property
 * of the ROW rather than a failure, which the operator cannot know unless told.
 */
export function fleetActTargetFor(
  row: Pick<AgentRegistryEntry, 'id' | 'name'> & { isDemo?: boolean },
): { killSwitchId: string | null; disabledReason?: string } {
  // DELEGATES to `registryRowId.fleetAgentIdFromRowId`. This function used to carry its
  // own `/^live-(agentcore-runtime|bedrock-agent)-(.+)$/` and its own prefix mapping —
  // a third copy of the conversion, alongside `tagEvidenceFor`'s regex below and the two
  // inline mint sites in `useAgentRegistry.ts`. The refusal reasons moved with it, so the
  // sentences an operator reads are now defined once beside the conversion that produces
  // them rather than restated per call site.
  const target = fleetAgentIdFromRowId(row.id, { isDemo: row.isDemo });
  return { killSwitchId: target.fleetAgentId, disabledReason: target.reason };
}

type RegistryRow = AgentRegistryEntry & {
  provider: AgentProvider;
  governanceStatus: GovernanceStatus;
  /**
   * The risk assessment, whose `score` is `number | null`.
   *
   * This REPLACES a `riskScore: number` field that every row carried. Two reasons it is a
   * composite under a new name rather than a widened `riskScore`:
   *
   *  1. The score alone cannot say how much of itself was measured, and a partial score
   *     must declare that it is a floor rather than a verdict.
   *  2. `AgentRegistryEntry.riskScore` is `number | undefined`, which cannot express
   *     "assessed, and the answer is no score". Intersecting a `number | null` over it
   *     would collapse back to `number`, and three sibling components take these rows as
   *     plain `AgentRegistryEntry[]`. The base field is therefore left exactly as the seed
   *     wrote it — AUTHORED OR ABSENT, never fabricated — and nothing reads it directly.
   *     Read `row.risk`, never `row.riskScore ?? 0`.
   */
  risk: AgentRiskComposite;
  isDemo: boolean;
  invocationsKnown: boolean;
  tagEvidence?: AwsGovernanceTaggedResource;
};

/** Seeded rows keep their authored posture; they are simply flagged as demo. */
function normalizeDemoRow(a: AgentRegistryEntry): RegistryRow {
  return {
    ...a,
    provider: a.provider ?? ('aws' as AgentProvider),
    governanceStatus: a.governanceStatus ?? 'unknown',
    // The old line here was `riskScore: a.riskScore ?? 0`, which rendered a fabricated
    // `0` — the bottom of the Low band, i.e. "no risk at all" — for any seeded entry that
    // declared no score. All 11 EXTERNAL_AGENTS happen to declare one, so it never fired
    // today, but it is the dangerous form and it was the only thing standing between the
    // next undeclared seed row and a confident zero. A seeded row's inputs are authored,
    // so it is scored from them; `measuredOpenIncidents` is null because the live incident
    // join does not cover seeded rows (and would be ignored: `isDemo` prefers the author).
    risk: deriveRiskComposite(a, { isDemo: true, measuredOpenIncidents: null }),
    isDemo: true,
    invocationsKnown: true,
  };
}

/**
 * Join a registry id back to its AWS resource-tag record.
 *
 * AWS-discovered agents are keyed `live-<platform>-<awsResourceId>` by
 * useAgentRegistry, and the tagging API returns ARNs whose resource tail is exactly
 * that `<awsResourceId>`. Try the raw id first (so an optional backend-supplied ARN or
 * a plain id both work), then the `live-…` tail. Verified against the live account for
 * both `bedrock:…/agent/<id>` and `bedrock-agentcore:…/runtime/<id>`.
 */
function tagEvidenceFor(
  agentId: string,
  byResourceId: Map<string, AwsGovernanceTaggedResource>,
): AwsGovernanceTaggedResource | undefined {
  const direct = byResourceId.get(agentId);
  if (direct) return direct;
  const m = /^live-(?:bedrock-agent|agentcore-runtime)-(.+)$/.exec(agentId);
  return m ? byResourceId.get(m[1]) : undefined;
}

/**
 * Derive a real governanceStatus from real evidence.
 *
 * Precedence (highest first), chosen so a negative signal is never masked by a positive one:
 *  1. An authored status on the entry — only seeded demo agents carry one, and they are
 *     the ONLY source of 'blocked'. No AWS API attests "blocked", so live agents can
 *     never reach it and we do not synthesize it.
 *  2. Open incidents > 0 → 'review_needed'. A real negative signal outranks good tags:
 *     an agent with an open incident is not "compliant" just because it is tagged.
 *     THE COUNT MUST BE THE MEASURED ONE. This test used to read
 *     `(a.incidents?.openCount ?? 0) > 0`, and `a.incidents.openCount` is the live
 *     mapper's literal `0` for every discovered agent — so a documented precedence rule
 *     could not fire for a single live row, and a tagged agent with a real open incident
 *     was published 'compliant'. `measuredOpenIncidents` is the fleet service's join
 *     against the Operations store: `null` means unmeasured (the rule abstains and
 *     precedence falls through to the tag evidence), and a measured `0` correctly does
 *     NOT trigger the rule.
 *  3. Joined to a tagged AI-estate resource:
 *       governed && has_owner → 'compliant'      (governance tag AND an accountable owner)
 *       otherwise             → 'review_needed'  (present in the estate, tags incomplete)
 *  4. No join to any tagged resource → 'unknown'. Genuinely unknown; do not guess.
 *
 * Source of truth for 3: ResourceGroupsTaggingAPI GetResources via
 * GET /govern/governance/resource-tags. `governed` = carries a governance tag;
 * `has_owner` = carries an owner tag.
 */
function deriveGovernanceStatus(
  a: AgentRegistryEntry,
  evidence: AwsGovernanceTaggedResource | undefined,
  /** Measured open incidents for this agent. `null` = unmeasured, so rule 2 abstains. */
  measuredOpenIncidents: number | null,
): GovernanceStatus {
  if (a.governanceStatus) return a.governanceStatus;
  if (measuredOpenIncidents !== null && measuredOpenIncidents > 0) return 'review_needed';
  if (evidence) return evidence.governed && evidence.has_owner ? 'compliant' : 'review_needed';
  return 'unknown';
}

// `PLACEHOLDER_OWNERS` and `isOwnerUnmeasured` MOVED to `agentRegistryProvenance.ts`,
// where they are importable and value-assertable. Two reasons, both measured:
//
//   * the set covered exactly ONE of the five owner literals the mappers write
//     ('AWS Account'), so 'Platform Team', 'AWS Frontier Agents', 'Build Module' x5 and
//     'Platform' rendered as measured owners in the same column, beside rows correctly
//     showing NOT MEASURED for the identical fabrication; and
//   * `AgentDrawer` and `useFleetScale` both need the predicate, and neither could reach
//     it from inside this component.
//
// See that module's header for the three-state argument and for why this is deliberately
// NOT wired into `isOwnerless`.

export default function AgentRegistry() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabFromUrl = searchParams.get('tab') as TabId | null;
  const agentFromUrl = searchParams.get('agent');
  const providerFromUrl = searchParams.get('provider') as AgentProvider | null;
  const [tab, setTab] = useState<TabId>(tabFromUrl && TABS.some(t => t.id === tabFromUrl) ? tabFromUrl : 'agents');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | AgentStatus>('all');
  const [attentionFilter, setAttentionFilter] = useState<'all' | 'needs-attention' | 'ownerless' | 'inactive' | 'high-risk'>('all');
  const [useRealFleetData, setUseRealFleetData] = useState(false);
  // Derive provider and agent from URL - URL is source of truth
  const providerFilter: 'all' | AgentProvider = providerFromUrl && Object.keys(AGENT_PROVIDER_CONFIG).includes(providerFromUrl)
    ? providerFromUrl as AgentProvider
    : 'all';
  const openAgent = agentFromUrl;

  // Sync tab with URL param - use useMemo to compute without effect
  const effectiveTab = useMemo(() => {
    if (tabFromUrl && TABS.some(t => t.id === tabFromUrl)) {
      return tabFromUrl as TabId;
    }
    return tab;
  }, [tabFromUrl, tab]);

  // Update local tab state when URL changes (one-way sync from URL)
  useEffect(() => {
    if (effectiveTab !== tab) {
      setTab(effectiveTab);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveTab]);

  const setProviderFilter = (provider: 'all' | AgentProvider) => {
    if (provider === 'all') {
      searchParams.delete('provider');
    } else {
      searchParams.set('provider', provider);
    }
    setSearchParams(searchParams, { replace: true });
  };

  const setOpenAgent = (agentId: string | null) => {
    if (agentId) {
      searchParams.set('agent', agentId);
    } else {
      searchParams.delete('agent');
    }
    setSearchParams(searchParams, { replace: true });
  };

  const handleTabChange = (newTab: TabId) => {
    setTab(newTab);
    if (newTab === 'agents') {
      searchParams.delete('tab');
    } else {
      searchParams.set('tab', newTab);
    }
    setSearchParams(searchParams, { replace: true });
  };

  // Live Cedar policy posture from Secure (/secure/policy). Read-only here.
  const policies = useAgentPolicies();

  // Live agent data from deployments + mock fallback, combined with external agents.
  const agentRegistry = useAgentRegistry();
  const { awsConnected } = useAwsConnected();

  // Ids of the genuinely live inventory (AWS-discovered runtimes, AVA deployments, Build
  // registries, AWS catalog). `agentRegistry.agents` deliberately appends the 6
  // AGENT_REGISTRY demo entries on top of this, so this set is the only way to tell a
  // real row from a seeded one — headline KPIs aggregate over the live subset only.
  const liveAgentIds = useMemo(
    () => new Set(agentRegistry.liveAgents.map(a => a.id)),
    [agentRegistry.liveAgents],
  );

  // Real governance evidence: Resource Groups Tagging coverage of the AI estate.
  // Every sampled resource carries its (account-masked) ARN plus the actual
  // owner/project/env/scope tag booleans, which lets an AWS-discovered agent be joined
  // to genuine tag evidence instead of being pinned to 'unknown' forever.
  // Join key (verified against the live account): the ARN's resource tail equals the
  // discovered agent id — e.g. `.../agent/I80VGPSASJ` and `.../runtime/<name>-<suffix>`.
  const [tagResources, setTagResources] = useState<AwsGovernanceTaggedResource[]>([]);
  const [tagsLive, setTagsLive] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // max_samples is validated server-side as le=100 (govern_resource_tags.py) — asking for
    // more returns 422 and would silently kill every derived governance status. 100 covers
    // the whole AI estate today (59 resources).
    governResourceTagsApi.coverage(1000, 100)
      .then(r => {
        if (cancelled) return;
        setTagResources(r.sample_resources ?? []);
        setTagsLive(!!r.live);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const tagEvidenceByResourceId = useMemo(() => {
    const m = new Map<string, AwsGovernanceTaggedResource>();
    for (const r of tagResources) {
      const tail = (r.arn ?? '').split('/').pop();
      if (tail && !m.has(tail)) m.set(tail, r);
    }
    return m;
  }, [tagResources]);

  // Real AWS provider spend (Cost Explorer resource-level, GetCostAndUsageWithResources).
  // Deliberately PROVIDER-level only: per-agent attribution is not achievable from this
  // endpoint — its rows are inference-profile / guardrail resources that share no
  // identifier with any agent id, and AgentCore spend bills under a Cost Explorer service
  // value the endpoint's filter excludes. Dedupe on resource_arn, never resource_id:
  // resource_id is an ARN tail, so two distinct `...-v1:0` rows both collapse to "0".
  // The window is capped server-side at 14 days, so normalize with the response's own
  // window_days rather than assuming 30.
  const [awsCost, setAwsCost] = useState<
    { monthly: number; live: boolean; windowDays: number; periodStart: string; periodEnd: string } | null
  >(null);
  useEffect(() => {
    let cancelled = false;
    governCostApi.byResource(14)
      .then(r => {
        if (cancelled || !r.live) return;
        const seen = new Set<string>();
        let total = 0;
        for (const row of r.by_resource ?? []) {
          const key = row.resource_arn ?? row.resource_id;
          if (!key || seen.has(key)) continue;
          seen.add(key);
          total += row.amount ?? 0;
        }
        const windowDays = r.window_days > 0 ? r.window_days : 1;
        setAwsCost({
          monthly: (total / windowDays) * 30,
          live: true,
          windowDays,
          periodStart: r.period_start,
          periodEnd: r.period_end,
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Security Hub AI inventory - for importing discovered assets
  const securityHubRaw = useSecurityHubAIInventory();
  // Derive convenience properties from the hook result
  const securityHubInventory = useMemo(() => {
    const assets = securityHubRaw.discoveredAssets ?? [];
    const unregisteredAssets = assets.filter(a => a.registrationStatus === 'unregistered');
    const byType = (Object.entries(securityHubRaw.summary?.byType ?? {}) as [AIAssetType, number][])
      .filter(([, count]) => count > 0)
      .map(([type, count]) => ({
        type,
        count,
        icon: ASSET_TYPE_ICONS[type],
        label: ASSET_TYPE_LABELS[type],
        unregistered: unregisteredAssets.filter(a => a.type === type).length,
      }));
    return {
      ...securityHubRaw,
      assets,
      unregisteredAssets,
      byType,
      totalDiscovered: securityHubRaw.summary?.total ?? 0,
      unregisteredCount: securityHubRaw.summary?.unregisteredCount ?? 0,
      registeredCount: securityHubRaw.summary?.registeredCount ?? 0,
      criticalRiskCount: assets.filter(a => a.highestSeverity === 'CRITICAL').length,
      highRiskCount: assets.filter(a => a.highestSeverity === 'HIGH').length,
    };
  }, [securityHubRaw]);
  const [unregisteredDrawerOpen, setUnregisteredDrawerOpen] = useState(false);

  // THERE IS NO IMPORT ACT HERE, AND THIS SURFACE MUST NOT IMPLY ONE.
  //
  // Until 2026-11-12 this drawer carried asset checkboxes and an "Import N Assets to
  // Registry" button whose handler was:
  //
  //     // In a real implementation, this would call an API to create registry entries
  //     // For now, simulate success and show toast
  //     setImportToast({ message: `Successfully imported ${count} assets...`, type: 'success' })
  //
  // i.e. it rendered an EMERALD SUCCESS TOAST asserting a write that never happened, then
  // called securityHubInventory.refresh(), which returned the same unregistered assets --
  // so the UI contradicted its own success message on the very next render. A user who
  // clicked it would believe the registry had been populated and that the governance gap
  // was closed. That is the worst class of defect this module can ship: not a wrong
  // number, but a fabricated ACT.
  //
  // The selection state, the two selection handlers and the toast are all deleted rather
  // than disabled, because act-SHAPED affordances that lead nowhere are the thing being
  // removed. What remains is a read: the unregistered population is a real, measured
  // finding and is worth surfacing on its own.
  //
  // Registration is a real capability and it lives elsewhere -- POST /api/v1/agents, via
  // the "Deploy to Registry" button on /registry/agents (App.tsx route verified
  // 2026-11-12; the button is AgentsLanding.tsx:481). The drawer now POINTS there instead
  // of pretending to do it. Wiring Security Hub assets into that endpoint means mapping a
  // SecurityHubAIAsset onto an AgentCreate payload and deciding the approval path, which
  // is a feature, not a honesty fix, and is deliberately not done here.

  // Live CloudWatch AWS/Bedrock runtime metrics, joined to agents by their model.
  // agent.model is a keyword (opus/sonnet/haiku/nova/claude/bedrock); we match it
  // against canonical CloudWatch ModelIds by substring. This is MODEL-LEVEL data
  // (all agents on a model share its metrics) — honest, not per-agent telemetry.
  const { metrics: liveModelMetrics, metricsLive } = useGovernModels(30, 3);
  const modelMetricsByKeyword = useMemo(() => {
    const map = new Map<string, { invocations: number; latencyMs: number; errorPct: number }>();
    for (const m of liveModelMetrics?.by_model ?? []) {
      const id = m.model_id.toLowerCase();
      for (const kw of ['opus', 'sonnet', 'haiku', 'nova', 'claude']) {
        if (id.includes(kw)) {
          const prev = map.get(kw) ?? { invocations: 0, latencyMs: 0, errorPct: 0 };
          const totalInv = prev.invocations + m.invocations;
          map.set(kw, {
            invocations: totalInv,
            // Invocation-weight latency/error rate so multiple model ids matching
            // one keyword pool by traffic (Σ(metric·invocations)/Σinvocations)
            // rather than reporting the single worst model.
            latencyMs: totalInv > 0 ? (prev.latencyMs * prev.invocations + m.avg_latency_ms * m.invocations) / totalInv : 0,
            // An unmeasured error rate contributes NOTHING to the weighted mean rather
            // than contributing a zero. `(m.error_rate_pct ?? 0) * m.invocations` would
            // drag the fleet rate toward 0 in proportion to how much traffic was
            // unmeasured -- i.e. the more blind we are, the healthier it looks.
            errorPct: m.error_rate_pct === null || totalInv === 0
              ? prev.errorPct
              : (prev.errorPct * prev.invocations + m.error_rate_pct * m.invocations) / totalInv,
          });
        }
      }
    }
    // There is deliberately NO 'bedrock' entry.
    //
    // This used to be `map.set('bedrock', { invocations: total_invocations, ... })` — the
    // whole account's fleet total — described as a "whole-fleet fallback for agents with no
    // specific model". But every live discovered agent is mapped with `model: 'bedrock'`
    // (see discoveredAgentToAgent in useAgentRegistry.ts), so that fallback put the ENTIRE
    // account's invocation count into the per-agent Invocations column of every one of them.
    // With 36 discovered agents and only 3 emitting real AgentCore telemetry, 33 rows all
    // showed the same number, which reads as a per-agent measurement repeated 33 times.
    // The tooltip mislabelled it a second way, calling a cross-model fleet total
    // "invocations for the bedrock model".
    //
    // Agents with no per-agent metric now fall through to the "not measured" marker that
    // already exists in the invocations cell, which is the honest state: classic Bedrock
    // Agents do not publish to AWS/Bedrock-AgentCore at all. The per-keyword entries above
    // stay — they are a real model-level figure for an agent pinned to a specific model,
    // and the cell labels those `~<model>` rather than as the agent's own.
    return map;
  }, [liveModelMetrics]);

  // Real PER-AGENT runtime metrics (CloudWatch AWS/Bedrock-AgentCore), keyed by
  // runtime name. Only agents with actual traffic emit these — the rest fall back
  // to the model-level number below. This is genuine per-agent telemetry.
  //
  // Every field is `number | null` (see PerAgentMetric): the row is kept even when a field
  // is absent, because the three series are measured independently.
  const [agentMetrics, setAgentMetrics] = useState<Record<string, PerAgentMetric>>({});
  useEffect(() => {
    let cancelled = false;
    governAgentCoreApi.agentMetrics(30)
      .then(r => {
        if (cancelled || !r.live) return;
        // KEYED BY LOWERCASED RUNTIME NAME, and that is legitimate here in a way most of
        // this module's name joins are not: CloudWatch publishes AgentCore runtime metrics
        // with the runtime NAME as the dimension value, so the name is AWS's own key for
        // this series. There is no id to prefer.
        //
        // Two guards it lacked. An EMPTY name must never become a key: `m['']` would then
        // exist, and the lookup at the row mapper below reads
        // `agentMetrics[(a.name ?? '').toLowerCase()]`, so every nameless agent would be
        // handed that row's invocations, latency and error count as its own measured
        // telemetry. And a COLLISION must not silently overwrite: two runtimes whose names
        // differ only by case collapse to one key, and the last one written would win
        // while the other reported the first one's numbers. Measured against this account
        // on 2026-11-12: 38 agents, 38 distinct lowercased names, 0 empty — so neither
        // fires today, which makes them landmines rather than live faults.
        const m: Record<string, PerAgentMetric> = {};
        const collisions: string[] = [];
        for (const a of r.by_agent) {
          const key = (a.runtime_name ?? '').trim().toLowerCase();
          if (!key) continue;
          if (key in m) { collisions.push(key); continue; }
          m[key] = { invocations: a.invocations, latencyMs: a.avg_latency_ms, errors: a.errors };
        }
        if (collisions.length > 0) {
          // First writer wins and the rest are dropped rather than overwriting, because
          // attributing one runtime's telemetry to another is worse than attributing it to
          // neither. Logged so the ambiguity is discoverable instead of silent.
          console.warn(
            `[AgentRegistry] ${collisions.length} AgentCore runtime name(s) collide `
            + `case-insensitively (${collisions.join(', ')}). Per-agent telemetry for the `
            + `duplicates is dropped, not merged: CloudWatch keys these metrics by name, `
            + `so there is no id to disambiguate them with.`,
          );
        }
        setAgentMetrics(m);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // The authoritative ownership and incident measurements, which the discovery APIs
  // cannot produce. `countAttention`'s `ownerless` is still correct for the FILTER CHIPS
  // (it has to match the rows the table renders), but it is wrong as a KPI: the live
  // mapper stamps `owner: 'AWS Account'` on every discovered agent, so the chip test
  // never fires for a live row and the headline read 0 ownerless against a fleet the
  // server measures as 8. The server joins the use-case declarations; trust it.
  // Deliberately NOT gated on `awsConnected`: both fleet responses carry their own
  // `live` flag, so gating on an unrelated ListFoundationModels probe would only add a
  // render-order race in which the measured count briefly reads "unmeasured".
  //
  // MOVED ABOVE `awsAgents` (it used to sit below the KPI block): its
  // `openIncidentsByName` map is the only MEASURED per-agent incident source on this page,
  // and it is now an input to each row's risk composite rather than only a KPI sub-line.
  const govFacts = useFleetGovernanceFacts();

  // Normalized registry row. `provider` / `governanceStatus` are optional on
  // AgentRegistryEntry; we always resolve them here so every consumer sees one shape.
  // `isDemo` and `invocationsKnown` are the honesty flags the KPIs and table depend on.
  const awsAgents = useMemo<RegistryRow[]>(() => agentRegistry.agents.map(a => {
    const isDemo = !liveAgentIds.has(a.id);
    // The risk composite, replacing an inline derivation that scored EVERY live agent 8
    // (= Low) out of three invented inputs — see deriveRiskComposite for the full autopsy.
    // Keyed by NAME, matching the drawer's lookup below: the fleet service keys agents as
    // `bedrock-*`/`agentcore-*` while a registry row id is `live-<platform>-<id>`.
    // `.get()` returning `undefined` means UNMEASURED (that map holds only the names the
    // server actually answered for), so it is normalised to `null` — never to 0.
    const measuredOpenIncidents = govFacts.openIncidentsByName.get(a.name ?? '') ?? null;
    const risk = deriveRiskComposite(a, { isDemo, measuredOpenIncidents });

    const evidence = tagEvidenceFor(a.id, tagEvidenceByResourceId);
    // `a.name ? … : undefined`, not `agentMetrics[(a.name ?? '').toLowerCase()]`. The old
    // form looked up the EMPTY-STRING key for a nameless agent, which the sibling lookup
    // further down this same file already guarded against — the two call sites disagreed
    // about whether `''` is a valid key. The map no longer stores an empty key either, so
    // this is belt-and-braces rather than the only defence, but a lookup that can ask for
    // `''` is one refactor away from handing an arbitrary runtime's telemetry to every
    // unnamed agent.
    const perAgentMetric = a.name ? agentMetrics[a.name.trim().toLowerCase()] : undefined;
    // The invocation count is only usable when CloudWatch actually measured it. A row that
    // exists with `invocations: null` is NOT evidence of traffic and NOT evidence of idleness
    // — it is the absence of a datapoint, so it must not replace the mapper's placeholder or
    // flip `invocationsKnown`. A measured 0 is kept: that one genuinely means "ran nothing".
    const measuredInvocations = perAgentMetric && isMeasured(perAgentMetric.invocations)
      ? perAgentMetric.invocations
      : null;

    return {
      ...a,
      // The 6 AGENT_REGISTRY demo entries carry no `provider`, so this fallback is what
      // used to push them into the AWS bucket. They keep 'aws' for table display (they
      // model AWS-hosted agents) but `isDemo` keeps them out of every live rollup.
      provider: a.provider ?? ('aws' as AgentProvider),
      // `risk.openIncidents` is the measured count (or null) — the same value rule 2 of
      // deriveGovernanceStatus needs, so the two verdicts can never disagree about it.
      governanceStatus: deriveGovernanceStatus(a, evidence, risk.openIncidents),
      risk,
      isDemo,
      tagEvidence: evidence,
      // Real CloudWatch AgentCore telemetry wins over the mapper's placeholder zero.
      // Only invocations are substituted: the endpoint reports avg_latency_ms, which is
      // not a p95, so p95LatencyMs is deliberately left alone rather than mislabelled.
      metrics: measuredInvocations !== null && !isDemo
        ? { ...a.metrics, invocations30d: measuredInvocations }
        : a.metrics,
      // Honesty: every live mapper in useAgentRegistry hardcodes invocations30d: 0, so a
      // zero there means "not measured", not "idle". Only claim the count is known when
      // the entry is seeded demo data (where the number IS the data) or when CloudWatch
      // AgentCore returned a MEASURED per-agent count. The presence of a metrics row is not
      // enough — an existing row whose `invocations` is null measured nothing, and treating
      // it as known would put the placeholder 0 on screen as a confident "idle".
      invocationsKnown: isDemo || measuredInvocations !== null,
    };
    // `govFacts.openIncidentsByName` is in the dep list because the rows' risk composites
    // are built from it: without it the first paint's unmeasured scores would stick after
    // the incident join arrived.
  }), [agentRegistry.agents, liveAgentIds, tagEvidenceByResourceId, agentMetrics, govFacts.openIncidentsByName]);

  const allAgents = useMemo<RegistryRow[]>(
    () => [...awsAgents, ...EXTERNAL_AGENTS.map(normalizeDemoRow)],
    [awsAgents],
  );

  // Live-only headline list. `agentRegistry.source` can never be 'live' in practice (the
  // hook always appends demo agents when any live data exists), so gate on !== 'demo' and
  // disclose the real live/demo split rather than claiming a fully live fleet.
  const kpiIsLiveOnly = agentRegistry.source !== 'demo';
  const liveOnlyAgents = useMemo<RegistryRow[]>(
    () => awsAgents.filter(a => !a.isDemo),
    [awsAgents],
  );
  const kpiAgents = kpiIsLiveOnly ? liveOnlyAgents : allAgents;

  // Live MCP servers: AgentCore gateways (MCP protocol) joined with the Build MCP
  // catalog (already fetched by useAgentRegistry). Gate the MCP tab on real data.
  const [mcpGateways, setMcpGateways] = useState<AwsGateway[]>([]);
  const [mcpGatewaysLive, setMcpGatewaysLive] = useState(false);
  useEffect(() => {
    let cancelled = false;
    governAgentCoreApi.gateways()
      .then(r => {
        if (cancelled) return;
        setMcpGateways(r.gateways || []);
        setMcpGatewaysLive(!!r.live);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const buildMcpServers = agentRegistry.buildMcpServers;
  // Live when AgentCore reports live gateways or the Build catalog returned servers.
  const mcpLive = mcpGatewaysLive || buildMcpServers.length > 0;
  const mcpCards = useMemo<McpCard[]>(() => {
    if (!mcpLive) {
      return MCP_SERVER_REGISTRY.map((s): McpCard => ({
        id: s.id,
        name: s.name,
        endpoint: s.endpoint,
        status: normMcpStatus(s.status),
        toolCount: s.toolCount,
        authMethod: s.authMethod,
        owner: s.owner,
        checked: s.lastHealthCheck,
        uptime30d: s.uptime30d,
        avgLatencyMs: s.avgLatencyMs,
      }));
    }
    const fromGateways = mcpGateways.map((g): McpCard => ({
      id: g.gateway_id,
      name: g.name,
      endpoint: g.protocol_type ? `${g.protocol_type} gateway` : g.gateway_id,
      status: normMcpStatus(g.status),
      toolCount: null,
      authMethod: g.authorization_type ?? 'IAM',
      owner: 'AgentCore Gateway',
      checked: (g.updated_at ?? g.created_at ?? '').slice(0, 10),
      uptime30d: null,
      avgLatencyMs: null,
    }));
    const fromBuild = buildMcpServers.map((s): McpCard => ({
      id: `build-${s.server_id}`,
      name: s.name,
      endpoint: s.url ?? s.transport,
      status: normMcpStatus(s.status),
      toolCount: (s.capabilities ?? []).length,
      authMethod: s.transport,
      owner: 'Build Catalog',
      checked: (s.updated_at ?? s.created_at ?? '').slice(0, 10),
      uptime30d: null,
      avgLatencyMs: null,
    }));
    return [...fromGateways, ...fromBuild];
  }, [mcpLive, mcpGateways, buildMcpServers]);

  // Prefer real per-agent metrics (matched by name); else model-level fallback.
  //
  // The per-agent branch returns nullable figures on purpose: each CloudWatch series is
  // measured independently, so invocations / latency / error rate can each be absent while
  // the others are real. Callers must render an absent one as NOT_MEASURED.
  const liveMetricsFor = (a: { provider?: AgentProvider; model?: string; name?: string }): {
    invocations: number | null;
    latencyMs: number | null;
    errorPct: number | null;
    perAgent: boolean;
  } | undefined => {
    if (a.provider !== 'aws') return undefined;
    const pa = a.name ? agentMetrics[a.name.toLowerCase()] : undefined;
    if (pa) {
      // An error RATE needs both operands measured and a non-zero denominator. The old
      // `pa.invocations > 0 ? … : 0` reported "0% errors" whenever either side was missing,
      // which is the most reassuring number this cell could invent.
      const errorPct = isMeasured(pa.errors) && isMeasured(pa.invocations) && pa.invocations > 0
        ? +((pa.errors / pa.invocations) * 100).toFixed(2)
        : null;
      return { invocations: pa.invocations, latencyMs: pa.latencyMs, errorPct, perAgent: true };
    }
    // Model-level metrics (AwsModelRuntimeMetrics) are non-nullable on the wire, so this
    // branch has no unmeasured state — it is absent or it is measured.
    const ml = metricsLive ? modelMetricsByKeyword.get((a.model || '').toLowerCase()) : undefined;
    return ml ? { ...ml, perAgent: false } : undefined;
  };

  // Helper to determine if an agent needs attention
  const agentNeedsAttention = (a: RegistryRow) => {
    const isOwnerless = !a.owner || a.owner === 'Unknown' || a.owner === 'Unassigned' || a.owner === '';
    // Honesty: invocations30d is a hardcoded 0 for every live-mapped agent, so treating
    // that zero as "idle" would mark the whole discovered fleet inactive. Only assert
    // inactivity when the invocation count was actually measured.
    const isInactive = a.invocationsKnown && a.metrics.invocations30d === 0 && a.status === 'production';
    // THE OLD TEST: `(a.riskScore ?? 0) >= 75 || a.incidents.openCount > 0`.
    //
    // Both halves were unmeasurable. `riskScore` was the 8-for-everyone constant, so the
    // first half could not fire for any agent in the estate; `a.incidents.openCount` is
    // the live mapper's literal `0`, so neither could the second. The chip therefore read
    // "High Risk 0" on a fleet nothing had assessed — and the `?? 0` meant that even once
    // the score became nullable, an UNSCORED agent would have been silently classified
    // SAFE by falling to 0.
    //
    // Now: null is excluded from the verdict entirely (it is counted as
    // `riskNotDetermined` below instead, so "0 high risk" is never read as a clean bill),
    // and each half must be MEASURED to fire. A partial score is allowed to trip the
    // threshold because every contribution is non-negative — a partial score is a floor,
    // so `>= 75` on one is still a true statement about the agent.
    const isHighRisk =
      (a.risk.score !== null && a.risk.score >= 75)
      || (a.risk.openIncidents !== null && a.risk.openIncidents > 0);
    // Measured ABSENCE of a score. Deliberately NOT folded into `isHighRisk` (that would
    // invent ~38 critical findings) and deliberately not left implicit (that would let an
    // unassessed fleet render as an assessed-and-fine one). It is reported as its own
    // number, the way FleetSummary.riskNotDetermined is kept out of `risk.low`.
    const riskNotDetermined = a.risk.score === null;
    const needsReview = a.governanceStatus === 'review_needed' || a.governanceStatus === 'blocked';
    return { isOwnerless, isInactive, isHighRisk, riskNotDetermined, needsReview, needsAttention: isOwnerless || isInactive || isHighRisk || needsReview };
  };

  const filteredAgents = useMemo(() => allAgents.filter(a => {
    const statusOk = statusFilter === 'all' || a.status === statusFilter;
    const providerOk = providerFilter === 'all' || a.provider === providerFilter;
    const q = search.toLowerCase();
    const searchOk = !q || a.name.toLowerCase().includes(q) || a.owner.toLowerCase().includes(q) || a.businessPurpose.toLowerCase().includes(q);

    // Attention filter
    const attention = agentNeedsAttention(a);
    const attentionOk = attentionFilter === 'all' ||
      (attentionFilter === 'needs-attention' && attention.needsAttention) ||
      (attentionFilter === 'ownerless' && attention.isOwnerless) ||
      (attentionFilter === 'inactive' && attention.isInactive) ||
      (attentionFilter === 'high-risk' && attention.isHighRisk);

    return statusOk && providerOk && searchOk && attentionOk;
  }), [allAgents, search, statusFilter, providerFilter, attentionFilter]);

  // Attention counts, twice over — deliberately, because they answer two questions:
  //  • kpiAttention   — headline KPI card, live-only so demo rows can't inflate it
  //  • tableAttention — the filter chips, which must match the rows the table renders
  //                     (the table intentionally shows live + demo)
  const countAttention = (list: RegistryRow[]) => {
    // `riskNotDetermined` and `riskScored` are the denominator for `highRisk`. Without
    // them "High Risk 0" is indistinguishable from "nothing was scored", which is the
    // state this fleet is actually in — so both are counted and rendered.
    let ownerless = 0, inactive = 0, highRisk = 0, riskNotDetermined = 0, riskScored = 0, riskPartial = 0, total = 0;
    list.forEach(a => {
      const attn = agentNeedsAttention(a);
      if (attn.isOwnerless) ownerless++;
      if (attn.isInactive) inactive++;
      if (attn.isHighRisk) highRisk++;
      if (attn.riskNotDetermined) riskNotDetermined++; else riskScored++;
      if (a.risk.partial) riskPartial++;
      if (attn.needsAttention) total++;
    });
    return { ownerless, inactive, highRisk, riskNotDetermined, riskScored, riskPartial, total };
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const kpiAttention = useMemo(() => countAttention(kpiAgents), [kpiAgents]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tableAttention = useMemo(() => countAttention(allAgents), [allAgents]);

  // `govFacts` is declared ABOVE `awsAgents` — see the note there. Its measured
  // per-agent open-incident map is an input to every row's risk composite, so it can no
  // longer be fetched after the rows are built.

  // ── Headline KPIs — computed over the LIVE-ONLY list whenever live data exists, so the
  // 6 AGENT_REGISTRY + 11 EXTERNAL_AGENTS demo entries can no longer inflate them. The
  // agent table below still renders every row (live + demo, demo rows badged), and
  // `registryTotal` is what those table-scoped counters use.
  const registryTotal = allAgents.length;
  const registryExternalCount = EXTERNAL_AGENTS.length;
  const totalAgents = kpiAgents.length;
  // WHAT THE HEADLINE IS ACTUALLY COUNTING, split by the id prefixes the mappers assign.
  //
  // `awsAgentCount` / `externalAgentCount` are DELETED rather than left unused. They were
  // `kpiAgents.filter(a => a.provider === 'aws').length` and its complement, and no mapper
  // set `provider`, so `a.provider ?? 'aws'` made the first EQUAL to `totalAgents` and the
  // second a constant 0 — the tile printed the same number twice as if the second
  // corroborated the first. The provider pills below read `providerCounts`, which is
  // derived separately and keeps working. Deleting them is what stops the figure drifting
  // back into a card, which is the same reason the fabricated open-incident sum was
  // deleted rather than commented out a few blocks up.
  const kpiPopulation = useMemo(() => registryPopulation(kpiAgents), [kpiAgents]);
  // Number of seeded rows kept out of the KPIs above (real numbers from the hook).
  const kpiExcludedDemoCount = kpiIsLiveOnly ? agentRegistry.demoCount + registryExternalCount : 0;
  const inProduction = kpiAgents.filter(a => a.status === 'production').length;
  // The fleet-wide open-incident total used to be summed from `a.incidents.openCount`,
  // which the live mapper hardcodes to 0 — so on a live fleet it was always 0, by
  // construction rather than by measurement. It now comes from `govFacts`, which reads
  // the summary's real join. The derivation is deleted rather than left unused so the
  // fabricated figure cannot drift back into a card.
  const highScope = kpiAgents.filter(a => a.scopeLevel >= 3).length;
  // Agents whose invocation count was never measured — surfaced so an "0 inactive"
  // reading is not mistaken for "everything is busy".
  const invocationsUnmeasured = kpiAgents.filter(a => !a.invocationsKnown).length;
  // Cedar policy coverage from Secure (live when bound, demo fallback otherwise).
  const policyKnown = policies.loaded; // data available (live or demo)
  const policyIsLive = policies.source === 'live';
  const agentDataSource = agentRegistry.source;
  // Governance posture is real for any agent that joined a tagged AI-estate resource.
  const governanceEvidenceLive = tagsLive && kpiAgents.some(a => a.tagEvidence);

  // Provider breakdown — live-only for the headline number, plus the full-registry counts
  // so the provider filter chips stay usable for demo-only providers (annotated as demo).
  const emptyProviderCounts = (): Record<AgentProvider, number> =>
    ({ aws: 0, azure: 0, gcp: 0, servicenow: 0, salesforce: 0, copilot_studio: 0, custom: 0 });
  const providerCounts = useMemo(() => {
    const counts = emptyProviderCounts();
    kpiAgents.forEach(a => { counts[a.provider]++; });
    return counts;
  }, [kpiAgents]);
  const providerCountsAll = useMemo(() => {
    const counts = emptyProviderCounts();
    allAgents.forEach(a => { counts[a.provider]++; });
    return counts;
  }, [allAgents]);

  // Governance status breakdown (live-only when live data exists).
  const governanceBreakdown = useMemo(() => {
    const compliant = kpiAgents.filter(a => a.governanceStatus === 'compliant').length;
    const reviewNeeded = kpiAgents.filter(a => a.governanceStatus === 'review_needed').length;
    const blocked = kpiAgents.filter(a => a.governanceStatus === 'blocked').length;
    const unknown = kpiAgents.filter(a => a.governanceStatus === 'unknown').length;
    return { compliant, reviewNeeded, blocked, unknown };
  }, [kpiAgents]);

  return (
    <GovernPageLayout
      title="Agent Registry"
      // THE SUBTITLE STATES THE POPULATION, not the product. Measured by driving the page
      // on 2026-11-12: the first table row sat at y=1282px on a 1000px viewport, so an
      // operator scrolled a full screen of chrome before seeing an agent. Four stacked
      // context strips ran before the first number -- a six-item pill row, the collapsed
      // guide, the PROVIDERS strip and a scope caveat -- and the reconciliation an
      // operator actually needs ("how many are real?") was spread across three of them.
      // It is one sentence now, and the separate caveat strip below was deleted rather
      // than reworded because it said the same thing in more words.
      description={
        kpiIsLiveOnly
          ? `${registryTotal} in the registry: ${agentRegistry.liveCount} live-discovered from AWS and ${kpiExcludedDemoCount} seeded demo rows. Every KPI below covers the live-discovered agents only; demo rows stay in the table, marked.`
          : `${registryTotal} in the registry, none live-discovered — every number on this page is seeded demo data.`
      }
      badge={
        <>
          <CoreBadge module="agents" />
          {agentDataSource === 'live' ? <LiveDataBadge /> : agentDataSource === 'mixed' ? (
            <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-600 border border-sky-200">
              <span className="w-1 h-1 rounded-full bg-sky-400" />
              Hybrid
            </span>
          ) : <MockDataBadge integration="AWS Bedrock AgentCore" />}
        </>
      }
      actions={
        <>
          {/* The three count pills that used to live here -- "{registryTotal} agents",
              "{liveCount} live", "{external} external" -- are gone. They restated the
              subtitle's reconciliation in three separate chips, and splitting one
              population across three pills is what made the top unreadable: an operator
              had to add them up to find out whether the numbers agreed. The subtitle
              states it once, as a sentence. */}
          <Link to="/govern/fleet" className="text-xs text-purple-600 hover:text-purple-700 font-medium">
            Fleet controls →
          </Link>
          {/* Read-shaped label on purpose: this opens a list, it does not import.
              See the comment on unregisteredDrawerOpen. */}
          <button
            onClick={() => setUnregisteredDrawerOpen(true)}
            className="relative inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition-colors"
          >
            <Icon name="shield-check" className="w-4 h-4" />
            Unregistered AI assets
            {securityHubInventory.unregisteredCount > 0 && (
              <span className="absolute -top-1.5 -right-1.5 inline-flex items-center justify-center w-5 h-5 text-[10px] font-bold text-white bg-rose-500 rounded-full">
                {securityHubInventory.unregisteredCount}
              </span>
            )}
          </button>
        </>
      }
    >

        {/* How to Use + Go Live — only for tabs whose embedded component does NOT
            render its own guides (human-oversight, a2a, evaluations are
            standalone components that bring their own). */}
        {!['human-oversight', 'a2a', 'evaluations', 'fleet-scale'].includes(tab) && (
          <UnifiedGuide {...AGENT_REGISTRY_GUIDE} />
        )}

        {/* KPIs - hide when on tabs with their own metrics */}
        {!['human-oversight', 'a2a', 'evaluations', 'fleet-scale'].includes(tab) && (
          <>
            {/* MOVED on 2026-11-12 to sit with the table's other filter chips, further
                down. It is a FILTER, not a summary -- clicking a pill sets
                `providerFilter` -- and it was the second of four context strips stacked
                above the first number, which is why it read as a header. Grouping it with
                the search box and the attention chips puts every control that narrows the
                table in one place. The pill semantics are unchanged: the bold number is
                the LIVE count, seeded rows show separately as "+N demo" so a pill never
                passes demo agents off as discovered inventory, and demo-only providers
                still get a pill so the filter stays reachable. */}
            {/* The KPI scope disclosure that stood here is now the page subtitle -- same
                claim, same two arms (live-only vs all-seeded), one copy. It was a third
                of the pre-data vertical space and it explained the cards before the
                cards existed on screen. */}

            {/* TWO TIERS, FOUR CARDS ON TOP. The previous comment here read "Seven KPIs,
                so lg:grid-cols-6 left a single orphan card wrapping onto a second row.
                Seven columns keeps the hero on one line" -- and by 2026-11-12 there were
                EIGHT, so a seven-column grid orphaned one card again. The orphan was
                'Needs Attention': the only actionable card on the page, alone on row two.
                Measured by driving the build: at seven columns each card was ~133px wide,
                so every `sub` string wrapped to 5-6 lines and the attention caption
                ("8 ownerless · 0 inactive of 9 measured · 32 unmeasured · 0 high risk of
                39 scored · 2 risk not determined") was six lines in a 133px column.
                Chasing the column count was the wrong fix twice; the problem was eight
                equal-weight numbers competing, not their arrangement.
                Four primary cards at ~370px read without wrapping, and the remaining five
                become a compact strip below rather than being deleted -- each still
                carries its own provenance badge, which is where this page's honesty work
                lives. */}
            {(() => {
              const KPI_CARDS = ([
                {
                  // "Total Agents" is eight concatenated buckets — AWS runtimes, AVA
                  // deployments, and the Build registries for agents, MCP servers,
                  // skills, memory stores and harnesses. An MCP server is not an agent
                  // and neither is a memory store, and the badge named only the two AWS
                  // list calls. The sub-line now publishes the per-bucket split and the
                  // badge enumerates every contributing source.
                  //
                  // It also stops printing `awsAgentCount` beside `totalAgents`: no
                  // mapper set `provider`, so `a.provider ?? 'aws'` made those two EQUAL
                  // by construction and the tile showed the same number twice as if the
                  // second corroborated the first.
                  label: 'Registered Resources',
                  tier: 'primary',
                  value: totalAgents,
                  sub: kpiIsLiveOnly
                    ? `${registryPopulationSubLabel(kpiPopulation)} · ${kpiExcludedDemoCount} demo excluded`
                    : registryPopulationSubLabel(kpiPopulation),
                  badge: kpiIsLiveOnly
                    ? <LiveDataBadge source="Bedrock + AgentCore + Build" detail={REGISTRY_POPULATION_SOURCES} />
                    : <MockDataBadge integration="AWS Bedrock AgentCore" />,
                },
                {
                  // The number the label "Total Agents" was reaching for: rows that are
                  // a RUNNING runtime. Same `live-` predicate the per-row Live badge
                  // uses, so a row badged Live and a row counted here cannot disagree.
                  label: 'Running Agents',
                  tier: 'secondary',
                  value: kpiPopulation.runtimeAgents,
                  sub: `of ${kpiPopulation.total} registered resources`,
                  badge: kpiIsLiveOnly
                    ? <LiveDataBadge source="Bedrock + AgentCore" detail="bedrock-agent:ListAgents + bedrock-agentcore:ListAgentRuntimes, plus AVA deployments — the rows with a running runtime behind them. Build definitions, MCP servers, skills, memory stores and harnesses are excluded." />
                    : <MockDataBadge integration="AWS Bedrock AgentCore" />,
                },
                {
                  label: 'In Production',
                  tier: 'secondary',
                  value: inProduction,
                  sub: totalAgents > 0 ? `${Math.round((inProduction / totalAgents) * 100)}% of ${kpiIsLiveOnly ? 'live fleet' : 'fleet'}` : 'no agents',
                  badge: kpiIsLiveOnly
                    ? <LiveDataBadge source="Bedrock + AgentCore" detail="Derived from each agent's real AWS status (PREPARED / READY / ACTIVE)" />
                    : <MockDataBadge integration="AWS Bedrock AgentCore" />,
                },
                {
                  label: 'Compliant',
                  tier: 'primary',
                  value: governanceBreakdown.compliant,
                  sub: totalAgents > 0 ? `${Math.round((governanceBreakdown.compliant / totalAgents) * 100)}% governed · ${governanceBreakdown.unknown} unknown` : 'no agents',
                  color: 'emerald',
                  // Now REAL for any agent that joins a tagged AI-estate resource: compliant =
                  // ResourceGroupsTaggingAPI says the resource carries a governance tag AND an
                  // owner tag. Gate the badge on the resource-tags call's own `live` flag, and
                  // only claim Live when at least one agent actually joined evidence.
                  badge: governanceEvidenceLive
                    ? <LiveDataBadge source="Resource Groups Tagging" detail="Real governance-tag evidence (GetResources): governance tag + owner tag present on the agent's own AWS resource" />
                    : <MockDataBadge integration="AWS Resource Groups Tagging (GetResources)" />,
                },
                {
                  label: 'Review Needed',
                  tier: 'secondary',
                  value: governanceBreakdown.reviewNeeded,
                  sub: governanceBreakdown.reviewNeeded > 0 ? 'missing owner/scope tags or open incident' : 'all reviewed',
                  color: governanceBreakdown.reviewNeeded > 0 ? 'amber' : undefined,
                  badge: governanceEvidenceLive
                    ? <LiveDataBadge source="Resource Groups Tagging" detail="Agent is present in the tagged AI estate but its governance tags are incomplete, or it has an open incident" />
                    : <MockDataBadge integration="AWS Resource Groups Tagging (GetResources)" />,
                },
                {
                  label: 'High-Scope (L3+)',
                  tier: 'secondary',
                  value: highScope,
                  // The incident half is now measured — the fleet summary joins the
                  // Operations store — so it no longer reports the mapper's hardcoded
                  // zero. The SCOPE half is still a constant (`scopeLevel: 3`), which is
                  // why this card keeps a Mock badge: the headline number is the
                  // unmeasured part, and only the sub-line became real.
                  sub: govFacts.openIncidentsTotal !== null
                    ? `${govFacts.openIncidentsTotal} open incident${govFacts.openIncidentsTotal !== 1 ? 's' : ''} (measured)`
                    : 'open incidents unmeasured',
                  badge: <MockDataBadge integration="Autonomy scope is not exposed by any AWS API — live agents default to L3, so the headline count is not measured. The open-incident sub-line IS measured, from the fleet summary's join against the Operations store." />,
                },
                {
                  label: 'Blocked',
                  tier: 'secondary',
                  value: governanceBreakdown.blocked,
                  sub: governanceBreakdown.blocked > 0 ? 'governance violations' : 'no live source',
                  color: governanceBreakdown.blocked > 0 ? 'rose' : undefined,
                  // 'blocked' is the one governance state with NO real AWS source. Seeded demo
                  // agents are its only origin, so on a live-only fleet this is always 0 — say so
                  // rather than letting a zero read as "nothing is blocked" evidence.
                  badge: <MockDataBadge integration="No AWS API attests a blocked agent — demo agents are the only source" />,
                },
                {
                  label: 'Needs Attention',
                  tier: 'primary',
                  // A FLOOR, NOT A TOTAL, and the distinction was a live defect until
                  // 2026-11-12. `kpiAttention.total` is `needsAttention = isOwnerless ||
                  // isInactive || isHighRisk || needsReview` counted over ROWS -- and
                  // `isOwnerless` tests `!a.owner || 'Unknown' || 'Unassigned' || ''`
                  // while the live mapper stamps `owner: 'AWS Account'`, so it CANNOT
                  // fire for any live row. The server measures 8 ownerless agents by
                  // joining the use-case declarations, this card printed that 8 in its
                  // own sub-line and its own badge detail, and the headline above them
                  // excluded all 8. The card advertised a population it then left out.
                  //
                  // A UNION IS NOT COMPUTABLE HERE, which is why this is a floor rather
                  // than a sum. The two populations share no join key: a row id is
                  // `live-<platform>-<id>` while the server's ownership is keyed by
                  // use-case declaration, so an agent that is both ownerless AND inactive
                  // cannot be identified as one agent. Adding would double-count;
                  // ignoring understates. `max` is the tightest defensible lower bound on
                  // the union, and the detail string says "at least" so the number is not
                  // read as exact. Fixing this properly needs the identity spine, not a
                  // different arithmetic.
                  value: Math.max(kpiAttention.total, govFacts.ownerless ?? 0),
                  // "inactive" is a PARTIAL count: it can only be asserted for agents whose
                  // invocation count CloudWatch actually measured, so the denominator is
                  // spelled out rather than leaving "0 inactive" to imply a clean fleet.
                  // Ownership now comes from the server's join against the use-case
                  // declarations, not from the mapper's 'AWS Account' placeholder. Null
                  // means the declarations were unreadable, which is NOT zero - so it
                  // says "unmeasured" rather than printing a reassuring 0.
                  // `loading` is kept distinct from `null`: during the first paint the
                  // count is not yet known, which is not the same claim as "the server
                  // could not measure it".
                  // The risk half is disclosed the same way `inactive` already is: a
                  // high-risk count means nothing without the number of agents that could
                  // actually be scored. On this estate that is 0 of 38, and the card used
                  // to fold those 38 silently into "not high risk".
                  sub: `${govFacts.loading ? 'ownerless…' : govFacts.ownerless !== null ? `${govFacts.ownerless} ownerless` : 'ownerless unmeasured'} · ${kpiAttention.inactive} inactive${invocationsUnmeasured > 0 ? ` of ${totalAgents - invocationsUnmeasured} measured · ${invocationsUnmeasured} unmeasured` : ''} · ${kpiAttention.riskScored > 0 ? `${kpiAttention.highRisk} high risk of ${kpiAttention.riskScored} scored` : 'risk not scored'}${kpiAttention.riskNotDetermined > 0 ? ` · ${kpiAttention.riskNotDetermined} risk ${NOT_DETERMINED}` : ''}`,
                  color: Math.max(kpiAttention.total, govFacts.ownerless ?? 0) > 0 ? 'orange' : undefined,
                  // Still mixed derivation, so still not a blanket Live badge: the
                  // review-needed component is real (resource tags), 'inactive' is real
                  // only for the agents CloudWatch measured, and ownerless is now real
                  // from the declarations. The badge names which part is measured.
                  badge: govFacts.ownerlessLive
                    ? <LiveDataBadge source="Fleet summary" detail={`At least this many agents need attention — it is a FLOOR, not a total. Ownerless is measured: ${govFacts.ownerless} of ${govFacts.fleetTotal ?? '?'} agents have no named accountable owner in their use-case declaration (HKMA A.2). That population and the row-derived one (${kpiAttention.total}) share no join key, so an agent in both cannot be recognised as one agent and the two cannot be summed. 'Inactive' remains partial — it can only be asserted for agents CloudWatch measured.`} />
                    : govFacts.loading
                      ? <MockDataBadge integration="Reading the fleet summary…" />
                      : <MockDataBadge integration="The fleet summary did not answer, so the ownerless count is unmeasured — not zero" />,
                  onClick: () => setAttentionFilter(attentionFilter === 'needs-attention' ? 'all' : 'needs-attention'),
                },
                {
                  // PROMOTED TO A CARD on 2026-11-12. This was previously reachable only
                  // as a red count-bubble on a header button, which made the single
                  // largest finding on the page -- AI assets AWS can see that the registry
                  // does not know about -- the least prominent number on it. It is a
                  // governance gap, not a navigation detail.
                  label: 'Unregistered',
                  tier: 'primary',
                  value: securityHubInventory.unregisteredCount,
                  sub: `of ${securityHubInventory.totalDiscovered} AI assets Security Hub discovered`,
                  color: securityHubInventory.unregisteredCount > 0 ? 'rose' : undefined,
                  badge: securityHubInventory.isLive
                    ? <LiveDataBadge source="Security Hub" detail="AI assets discovered by Security Hub that have no corresponding registry record. Registration is a write and is not reachable from this card — see the drawer." />
                    : <MockDataBadge integration="Security Hub not connected — this discovery is seeded" />,
                  onClick: () => setUnregisteredDrawerOpen(true),
                },
              ] as Array<{
                label: string;
                // REQUIRED, not optional, and that is the point: a ninth KPI cannot
                // compile until someone decides whether it is one of the four an operator
                // reads first or part of the supporting strip. The page grew to eight
                // equal-weight cards in a seven-column grid precisely because nothing ever
                // forced that decision -- the eighth card, 'Needs Attention', was the only
                // actionable one and it wrapped onto a row of its own.
                tier: 'primary' | 'secondary';
                value: number;
                sub: string;
                color?: string;
                badge?: ReactNode;
                onClick?: () => void;
              }>);

              const colorClass = (c?: string) =>
                c === 'emerald' ? 'text-emerald-600' :
                c === 'amber' ? 'text-amber-600' :
                c === 'rose' ? 'text-rose-600' :
                c === 'orange' ? 'text-orange-600' :
                'text-slate-900';

              const primary = KPI_CARDS.filter(k => k.tier === 'primary');
              const secondary = KPI_CARDS.filter(k => k.tier === 'secondary');

              // An ACCOUNTING IDENTITY, not a cosmetic check. `tier` is a required field
              // so a new KPI cannot compile untiered, but a typo in the string would
              // silently drop a card off the page entirely -- a number vanishing is
              // exactly the failure this module keeps re-learning. Rendering the shortfall
              // is louder than a console warning nobody reads.
              const unplaced = KPI_CARDS.length - primary.length - secondary.length;

              return (
                <>
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 mb-2.5">
                    {primary.map(k => {
                      const isClickable = !!k.onClick;
                      const CardWrapper = isClickable ? 'button' : 'div';
                      return (
                        <CardWrapper
                          key={k.label}
                          onClick={k.onClick}
                          className={`bg-white/80 backdrop-blur-sm rounded-xl border shadow-sm p-3.5 border-slate-200/60 text-left flex flex-col ${
                            isClickable ? 'cursor-pointer hover:border-slate-300 hover:shadow-md transition-all' : ''
                          } ${
                            isClickable && attentionFilter === 'needs-attention' ? 'ring-2 ring-orange-400 border-orange-300' : ''
                          }`}
                        >
                          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                            {k.label}
                          </div>
                          <div className={`text-2xl font-semibold mt-1 ${colorClass(k.color)}`}>{k.value}</div>
                          <div className="text-[11px] text-slate-400 mt-0.5">{k.sub}</div>
                          {/* Provenance sits at the foot of the card. `mt-auto` pins it to
                              the bottom so the badges line up across the row even though
                              the `sub` strings wrap to different heights. */}
                          {k.badge && <div className="mt-auto pt-2">{k.badge}</div>}
                        </CardWrapper>
                      );
                    })}
                  </div>

                  {/* The supporting five. Same values, same provenance badges, less
                      visual weight -- a strip rather than cards, because they answer
                      "what is the fleet made of" and the four above answer "what needs a
                      decision". Nothing here was deleted in the 2026-11-12 restructure. */}
                  <div className="flex flex-wrap items-stretch gap-2 mb-6">
                    {secondary.map(k => {
                      const isClickable = !!k.onClick;
                      const Wrapper = isClickable ? 'button' : 'div';
                      return (
                        <Wrapper
                          key={k.label}
                          onClick={k.onClick}
                          title={k.sub}
                          className={`flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-200/60 bg-white/70 text-left ${
                            isClickable ? 'cursor-pointer hover:border-slate-300' : ''
                          }`}
                        >
                          <span className={`text-lg font-semibold ${colorClass(k.color)}`}>{k.value}</span>
                          <span className="flex flex-col">
                            <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wide">
                              {k.label}
                            </span>
                            {k.badge && <span className="mt-0.5">{k.badge}</span>}
                          </span>
                        </Wrapper>
                      );
                    })}
                  </div>

                  {unplaced !== 0 && (
                    <div className="mb-4 text-[11px] text-rose-600">
                      {unplaced} KPI{unplaced === 1 ? '' : 's'} could not be placed in a tier and
                      {unplaced === 1 ? ' is' : ' are'} not rendered above. This is a bug in this
                      component, not a fact about the fleet.
                    </div>
                  )}
                </>
              );
            })()}
          </>
        )}

        {/* Tab switcher */}
        <GovernTabs
          tabs={TABS}
          activeTab={tab}
          onTabChange={(tabId) => handleTabChange(tabId as TabId)}
          ariaLabel="Agent Registry sections"
        />

        {/* ─────────── Agents tab ─────────── */}
        {tab === 'agents' && (
          <>
            {/* `InventoryConnectorsCard` and `AgentCorePostureCard` used to render HERE,
                between the tab bar and the table, and together they were ~400px of the
                1282px an operator scrolled before reaching a row. Both are
                provider/connector diagnostics rather than anything about an individual
                agent, so they moved to the Providers tab -- the tab whose whole subject
                they are. Nothing was deleted and no number changed. */}

            {/* Everything that NARROWS the table, in one row: free text, the provider
                pills (moved down from the header), then the attention chips. */}
            <div className="flex flex-wrap items-center gap-3 mb-3">
              <span className="text-xs font-medium text-slate-500 uppercase">Providers:</span>
              {(Object.keys(providerCountsAll) as AgentProvider[])
                .filter(p => providerCountsAll[p] > 0)
                .map(provider => {
                  const config = AGENT_PROVIDER_CONFIG[provider];
                  const live = providerCounts[provider];
                  const demo = providerCountsAll[provider] - live;
                  return (
                    <button
                      key={provider}
                      onClick={() => setProviderFilter(providerFilter === provider ? 'all' : provider)}
                      title={`${live} live-discovered${demo > 0 ? ` · ${demo} demo` : ''} ${config.label} agent(s)`}
                      className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-xs font-medium transition-all ${
                        providerFilter === provider
                          ? 'ring-2 ring-offset-1'
                          : 'hover:opacity-80'
                      }`}
                      style={{
                        backgroundColor: `${config.color}15`,
                        color: config.color,
                        ...(providerFilter === provider ? { ringColor: config.color } : {}),
                      }}
                    >
                      <span className="w-2 h-2 rounded-full" style={{ backgroundColor: config.color }} />
                      {config.label}
                      <span className="font-bold">{live}</span>
                      {demo > 0 && (
                        <span className="text-[10px] font-medium text-amber-600 bg-amber-50 border border-dashed border-amber-300 rounded px-1">
                          +{demo} demo
                        </span>
                      )}
                    </button>
                  );
                })}
              {providerFilter !== 'all' && (
                <button
                  onClick={() => setProviderFilter('all')}
                  className="text-xs text-slate-500 hover:text-slate-700 underline"
                >
                  Clear filter
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 mb-4">
              <input
                type="text"
                aria-label="Search agents, owners, purpose"
                placeholder="Search agents, owners, purpose..."
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="flex-1 min-w-[240px] py-2 px-3 bg-white border border-slate-200 rounded-lg text-sm outline-none focus:border-slate-400"
              />
              {/* Attention filters — these counts are TABLE-scoped (live + demo) so a chip
                  count always equals the number of rows the chip will show. The headline
                  "Needs Attention" KPI above is live-only; the two are meant to differ. */}
              <div className="flex gap-1">
                {([
                  { id: 'all', label: 'All', count: null, color: undefined, title: 'Every row in the registry — live and seeded.' },
                  { id: 'needs-attention', label: 'Needs Attention', count: tableAttention.total, color: 'orange', title: 'Ownerless, inactive, high-risk or review-needed.' },
                  { id: 'ownerless', label: 'Ownerless', count: tableAttention.ownerless, color: 'rose', title: 'No owner recorded. A mapper placeholder is NOT counted here — it is unmeasured ownership, not an ownerless finding.' },
                  { id: 'inactive', label: 'Inactive', count: tableAttention.inactive, color: 'amber', title: 'In production with a MEASURED invocation count of zero. Agents whose count was never measured are excluded.' },
                  // The denominator is on the chip, because "High Risk 0" over an
                  // unassessed fleet is the exact misreading this whole fix exists to stop.
                  {
                    id: 'high-risk', label: 'High Risk', count: tableAttention.highRisk, color: 'red',
                    title: tableAttention.riskScored === 0
                      ? `No agent in this registry could be risk-scored: all ${tableAttention.riskNotDetermined} have unmeasured autonomy scope and unmeasured incident counts. This is 0 of 0 assessed, NOT a clean bill of health.`
                      : `${tableAttention.highRisk} of ${tableAttention.riskScored} scored agent${tableAttention.riskScored === 1 ? '' : 's'} score 75+ or carry a measured open incident. ${tableAttention.riskNotDetermined} agent${tableAttention.riskNotDetermined === 1 ? ' is' : 's are'} NOT DETERMINED and are excluded from both numbers${tableAttention.riskPartial > 0 ? `; ${tableAttention.riskPartial} scored agent${tableAttention.riskPartial === 1 ? ' has a partial score (a floor)' : 's have partial scores (floors)'}` : ''}.`,
                  },
                ] as const).map(f => (
                  <button
                    key={f.id}
                    title={f.title}
                    onClick={() => setAttentionFilter(f.id)}
                    className={`px-2 py-1.5 rounded-lg text-xs font-medium transition flex items-center gap-1 ${
                      attentionFilter === f.id
                        ? f.color === 'orange' ? 'bg-orange-600 text-white'
                          : f.color === 'rose' ? 'bg-rose-600 text-white'
                          : f.color === 'amber' ? 'bg-amber-600 text-white'
                          : f.color === 'red' ? 'bg-red-600 text-white'
                          : 'bg-slate-900 text-white'
                        : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    {f.label}
                    {f.count !== null && f.count > 0 && (
                      <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                        attentionFilter === f.id ? 'bg-white/20' : 'bg-slate-100'
                      }`}>
                        {f.count}
                      </span>
                    )}
                  </button>
                ))}
              </div>

              {/* The excluded population, ON SCREEN rather than only in the High Risk
                  chip's tooltip. The chip hides a zero count, so without this an
                  unassessed fleet and a clean fleet render as the same pixels. Neutral
                  slate and a dashed border: this is an open question, not a finding. */}
              {tableAttention.riskNotDetermined > 0 && (
                <span
                  className="inline-flex items-center gap-1 text-[11px] text-slate-500 px-2 py-1.5 rounded-lg bg-slate-50 border border-dashed border-slate-300 cursor-help"
                  title={`Risk could not be scored for ${tableAttention.riskNotDetermined} of ${tableAttention.riskNotDetermined + tableAttention.riskScored} agents: the composite needs autonomy scope, open incidents and a 90-day incident count, and no AWS API publishes any of the three for a discovered agent. Excluded from the High Risk chip rather than scored Low.`}
                >
                  <Icon name="exclamation-triangle" className="w-3 h-3 text-slate-400" />
                  {tableAttention.riskNotDetermined} risk {NOT_DETERMINED}
                </span>
              )}

              {/* Status filters */}
              <div className="flex gap-1">
                {(['all', 'production', 'pilot', 'development'] as const).map(s => (
                  <button
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition capitalize ${
                      statusFilter === s ? 'bg-slate-900 text-white' : 'bg-white text-slate-500 border border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    {s === 'all' ? 'All statuses' : s}
                  </button>
                ))}
              </div>
            </div>

            {metricsLive && (
              <div className="flex items-center gap-2 mb-2 text-[11px] text-slate-500">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Invocations marked <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 align-middle" /> are live model-level counts from CloudWatch AWS/Bedrock (shared by all agents on that model) — not yet per-agent telemetry.
              </div>
            )}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden mb-6">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                    <th scope="col" className="text-left py-2.5 px-4 font-medium">Agent</th>
                    <th scope="col" className="text-center py-2.5 px-2 font-medium">Provider</th>
                    <th scope="col" className="text-left py-2.5 px-2 font-medium">Owner</th>
                    <th scope="col" className="text-center py-2.5 px-2 font-medium">Scope</th>
                    <th scope="col" className="text-center py-2.5 px-2 font-medium">Governance</th>
                    {/* New column. The composite had no renderer at all, so a score that
                        was 8/Low for every agent drove `isHighRisk` and the filter chips
                        from off screen — unauditable by the operator it misinformed. */}
                    <th scope="col" className="text-center py-2.5 px-2 font-medium">Risk</th>
                    <th scope="col" className="text-right py-2.5 px-2 font-medium">Invocations</th>
                    <th scope="col" className="text-center py-2.5 px-2 font-medium">Incidents</th>
                    <th scope="col" className="text-left py-2.5 px-3 font-medium">Status</th>
                    <th scope="col" className="text-right py-2.5 px-3 font-medium whitespace-nowrap">Act</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAgents.map(a => {
                    // Honesty gate: only genuine running runtimes (real AVA deployments
                    // + AWS-discovered agents, id prefix 'live-') earn the pulsing "Live"
                    // badge. Frontier-catalog ('frontier-') and Build-definition ('build-')
                    // rows are non-runtime with zeroed metrics, so they must not claim Live.
                    const isLive = a.id.startsWith('live-');
                    const providerConfig = a.provider ? AGENT_PROVIDER_CONFIG[a.provider] : null;
                    const govStatus = a.governanceStatus || 'unknown';
                    return (
                    <tr key={a.id} {...rowButtonProps(() => setOpenAgent(a.id), `View ${a.name} details`)} className="border-t border-slate-100 hover:bg-slate-50/60 cursor-pointer transition-colors focus:outline-none focus:bg-blue-50/50">
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-slate-900">{a.name}</span>
                          {isLive && (
                            <span className="inline-flex items-center gap-0.5 text-[8px] px-1 py-0.5 rounded bg-emerald-50 text-emerald-600 border border-emerald-200">
                              <span className="w-1 h-1 rounded-full bg-emerald-500 animate-pulse" />
                              Live
                            </span>
                          )}
                          {a.externalId && (
                            <span className="text-[8px] px-1 py-0.5 rounded bg-purple-50 text-purple-600 border border-purple-200">
                              External
                            </span>
                          )}
                          {/* Per-row demo indicator. Previously the 6 seeded AGENT_REGISTRY
                              rows carried NO marker at all (no 'live-' prefix, no externalId),
                              so they were indistinguishable from discovered agents. */}
                          {a.isDemo && (
                            <span
                              className="text-[8px] px-1 py-0.5 rounded bg-amber-50 text-amber-600 border border-dashed border-amber-300 cursor-help"
                              title="Seeded demo agent — excluded from every headline KPI above"
                            >
                              Demo
                            </span>
                          )}
                        </div>
                        {/* Version only when AWS published one. The mapper used to write
                            'v1' for an agent with no version, which is indistinguishable
                            from a real first version. */}
                        <div className="text-[11px] text-slate-400">
                          {a.framework}
                          {isVersionUnmeasured(a.version)
                            ? <span title="AWS publishes no version for this agent. The registry does not invent one."> · version not recorded</span>
                            : ` · ${a.version}`}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-center">
                        {providerConfig && (
                          <span
                            className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full"
                            style={{ backgroundColor: `${providerConfig.color}15`, color: providerConfig.color }}
                          >
                            <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: providerConfig.color }} />
                            {providerConfig.label}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-xs">
                        {/* THREE states, checked in this order on purpose — see
                          * PLACEHOLDER_OWNERS. A mapper placeholder is UNMEASURED: it is
                          * neither an owner name nor an "Ownerless" finding, and this cell
                          * used to render it as the former for all 38 live rows while
                          * fleet/summary measured 8 of them ownerless. */}
                        {isOwnerUnmeasured(a.owner) ? (
                          <span
                            className="inline-flex items-center text-slate-400 border-b border-dashed border-slate-300 cursor-help"
                            title={`Ownership NOT measured. ListAgents / ListAgentRuntimes return no owner field, so the live mapper stamps "${a.owner}" as a placeholder. That is not a reading and it is not evidence this agent has an owner — it is also not evidence that it lacks one. The fleet summary measures ownership for real by joining the use-case declarations (HKMA Principle A.2); the measured ownerless count is on the "Needs Attention" card above.`}
                          >
                            {NOT_MEASURED}
                          </span>
                        ) : agentNeedsAttention(a).isOwnerless ? (
                          <span className="inline-flex items-center gap-1 text-rose-600">
                            <Icon name="exclamation-triangle" className="w-3.5 h-3.5" />
                            <span className="font-medium">Ownerless</span>
                          </span>
                        ) : (
                          <span className="text-slate-700">{a.owner}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-center"><ScopeBadge level={a.scopeLevel} /></td>
                      <td className="py-2.5 px-2 text-center">
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded capitalize ${
                            govStatus === 'compliant' ? 'bg-emerald-50 text-emerald-700' :
                            govStatus === 'review_needed' ? 'bg-amber-50 text-amber-700' :
                            govStatus === 'blocked' ? 'bg-rose-50 text-rose-700' :
                            'bg-slate-100 text-slate-500'
                          } ${a.tagEvidence || a.isDemo ? 'cursor-help' : ''}`}
                          title={
                            a.isDemo
                              ? 'Seeded demo agent — governance status is authored, not measured.'
                              : a.tagEvidence
                                ? `Derived from real AWS tags (ResourceGroupsTaggingAPI GetResources) on ${a.tagEvidence.service}/${a.tagEvidence.resource_type ?? 'resource'}: governance tag ${a.tagEvidence.governed ? 'present' : 'missing'}, owner tag ${a.tagEvidence.has_owner ? 'present' : 'missing'}, scope tag ${a.tagEvidence.has_scope ? 'present' : 'missing'}.`
                                : 'Not joinable to any tagged AI-estate resource — governance posture genuinely unknown.'
                          }
                        >
                          {govStatus === 'review_needed' ? 'Review' : govStatus}
                        </span>
                      </td>
                      {/* Risk — three arms, and NONE of them is a verdict by default.
                          1. no score            → neutral slate "not determined"
                          2. partial score       → the number in neutral slate with a "≥"
                                                   and "n of 3", because a floor is not a band
                          3. complete score      → the number in its band colour
                          A measured 0 reaches arm 3 and renders "0 · Low", which is the
                          correct reading of a fully-measured, genuinely low-risk agent. */}
                      <td className="py-2.5 px-2 text-center">
                        {/* `score === null || band === null` together, so there is no
                            unreachable final arm that would have to render *something*.
                            `riskTier` is null-in/null-out, so the two are equivalent — the
                            test is written as a disjunction rather than relying on it. */}
                        {a.risk.score === null || a.risk.band === null ? (
                          <span
                            className="text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 bg-slate-50 text-slate-400 ring-slate-200 cursor-help"
                            title={`Risk ${NOT_DETERMINED}. None of the composite's ${a.risk.totalInputs} inputs was measured for this agent, so it has no score — this is an absence of assessment, not a low score.\n\n${a.risk.basis.join('\n')}`}
                          >
                            {NOT_DETERMINED}
                          </span>
                        ) : a.risk.partial ? (
                          <span
                            className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 bg-slate-50 text-slate-500 ring-slate-200 cursor-help tabular-nums"
                            title={`PARTIAL score: ${a.risk.measuredInputs} of ${a.risk.totalInputs} inputs measured. Unmeasured inputs contribute nothing, so ${a.risk.score} is a FLOOR — the real score can only be higher. Not banded, because a floor is not a verdict.\n\n${a.risk.basis.join('\n')}`}
                          >
                            ≥{a.risk.score}
                            <span className="text-[8px] font-normal text-slate-400">
                              {a.risk.measuredInputs}/{a.risk.totalInputs}
                            </span>
                          </span>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 cursor-help tabular-nums ${riskBandMeta[a.risk.band].chip}`}
                            title={`${a.risk.score} / 100 — ${riskBandMeta[a.risk.band].label} (0-24 Low · 25-49 Medium · 50-74 High · 75+ Critical).${a.risk.source === 'declared' ? ' Declared by the seeded registry entry.' : ''}\n\n${a.risk.basis.join('\n')}`}
                          >
                            {a.risk.score}
                            <span className="text-[8px] font-normal opacity-70">{riskBandMeta[a.risk.band].label}</span>
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right text-slate-700 tabular-nums text-xs">
                        {(() => {
                          const lm = liveMetricsFor(a);
                          // `isMeasured` before `> 0`: a null invocation count must never
                          // reach a threshold comparison (`null > 0` is false, so it would
                          // quietly fall through as if the runtime were idle rather than
                          // unmeasured) — and a null latency would round to a fake "0ms".
                          if (lm && isMeasured(lm.invocations) && lm.invocations > 0) {
                            const invocations = lm.invocations;
                            const lat = isMeasured(lm.latencyMs)
                              ? (lm.latencyMs >= 1000 ? (lm.latencyMs / 1000).toFixed(1) + 's' : Math.round(lm.latencyMs) + 'ms')
                              : `${NOT_MEASURED} (no latency datapoints)`;
                            const errs = isMeasured(lm.errorPct)
                              ? `${lm.errorPct}% errors`
                              : `${NOT_MEASURED} errors (the error series returned no datapoints — not zero errors)`;
                            const title = lm.perAgent
                              ? `Live per-agent (CloudWatch AgentCore): ${invocations.toLocaleString()} invocations, ${lat} avg latency, ${errs} — this agent specifically.`
                              : `NOT this agent's own figure. This is the model-level total for ${a.model} from CloudWatch: ${invocations.toLocaleString()} invocations, ${lat} avg latency, ${errs}, summed across every caller of that model. Every agent pinned to ${a.model} shows the same number — no AWS metric attributes model invocations to an individual agent.`;
                            return (
                              <span className="inline-flex items-center gap-1" title={title}>
                                <span className={`w-1 h-1 rounded-full ${lm.perAgent ? 'bg-emerald-500' : 'bg-emerald-400'}`} />
                                {invocations.toLocaleString()}
                                <span className="text-[8px] text-slate-400">{lm.perAgent ? 'per-agent' : `~${a.model}`}</span>
                              </span>
                            );
                          }
                          // No measurement for this agent. A bare "0" would read as
                          // "idle"; it actually means "never measured", so say that.
                          // Two distinct ways to land here, both unmeasured: no CloudWatch
                          // AgentCore row for the runtime at all, or a row whose invocation
                          // series returned no datapoints (`invocations: null`).
                          if (!a.invocationsKnown) {
                            return (
                              <span
                                className="text-slate-300 cursor-help"
                                title="No measured CloudWatch AgentCore invocation count for this agent — either the runtime publishes no metric (classic Bedrock Agents do not publish to AWS/Bedrock-AgentCore at all) or the invocation series returned no datapoints. Not measured, not necessarily idle."
                              >
                                {NOT_MEASURED}
                              </span>
                            );
                          }
                          return a.metrics.invocations30d.toLocaleString();
                        })()}
                      </td>
                      {/* THE OLD CELL: `a.incidents.openCount > 0 ? '<n> open' : '<count90d> / 90d'`.
                          Both operands are the live mapper's literals — every discovered
                          agent is written `incidents: { count90d: 0, openCount: 0 }` — so
                          every live row fell to the else arm and printed a confident
                          "0 / 90d". That is the same pixels as a measured clean record for
                          an agent whose incident history nothing had read.
                          `a.risk.openIncidents` is the MEASURED count (the fleet service's
                          join against the Operations store) or null; a measured 0 renders
                          "0 open" rather than vanishing. */}
                      <td className="py-2.5 px-2 text-center">
                        {a.risk.openIncidents === null ? (
                          <span
                            className="text-[10px] text-slate-300 cursor-help"
                            title="Open incidents NOT MEASURED for this agent. No agent-discovery API returns an incident count, and the fleet service's incident join did not report this agent — so this is unread, not a clean record."
                          >
                            {NOT_MEASURED}
                          </span>
                        ) : a.risk.openIncidents > 0 ? (
                          <span
                            className="text-[10px] font-semibold px-2 py-0.5 rounded bg-rose-100 text-rose-700"
                            title={a.isDemo ? 'Authored by the seeded registry entry.' : 'Measured by the fleet service’s join against the Operations incident store.'}
                          >
                            {a.risk.openIncidents} open
                          </span>
                        ) : (
                          <span
                            className="text-[10px] text-slate-500 tabular-nums"
                            title={a.isDemo
                              ? `Authored by the seeded registry entry: 0 open, ${a.incidents.count90d} in the last 90 days.`
                              : 'MEASURED zero: the fleet service reported this agent with no open incidents. The 90-day count has no live source and is not shown.'}
                          >
                            0 open{a.isDemo ? ` · ${a.incidents.count90d} / 90d` : ''}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border capitalize ${statusBg[a.status]}`}>{a.status}</span>
                      </td>
                      {/* THE ACT COLUMN. Until 2026-11-12 this registry had no act
                          affordance of any kind: 4 reads, 0 writes, and the one
                          act-SHAPED control on the page was a fake "Import to Registry"
                          button that showed a success toast and wrote nothing.
                          `ActOnAgentLink` is the bridge that was already built, already
                          gated, and rendered in exactly ONE place in the whole
                          application (`components/agents/AgentContextPanel.tsx:310`, on
                          the non-Govern `/registry/agents` route, behind a row expand) —
                          so neither Govern core surface reached it. Reusing it is
                          deliberate: a second act path to the same kill switch would be
                          a second thing to keep correct, and its rule ("a URL may
                          PRESELECT, a URL may never ACT") is the property that makes a
                          link safe to put on 58 rows. */}
                      {/* `whitespace-nowrap` is load-bearing, not tidying: this table has
                          ten columns, so without it the browser hands this cell ~40px and
                          the link's own label wraps to three lines on every row —
                          measured by driving the page on the first attempt at this
                          column. The link is an `inline-flex`, so it cannot shrink
                          gracefully; the cell has to refuse to wrap. */}
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        {(() => {
                          const target = fleetActTargetFor(a);
                          return (
                            <ActOnAgentLink
                              killSwitchId={target.killSwitchId}
                              agentLabel={a.name}
                              disabledReason={target.disabledReason}
                              compact
                            />
                          );
                        })()}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Results summary */}
            <div className="text-xs text-slate-500 mb-6">
              Showing {filteredAgents.length} of {registryTotal} agents
              {providerFilter !== 'all' && ` (filtered by ${AGENT_PROVIDER_CONFIG[providerFilter].label})`}
              {statusFilter !== 'all' && ` · ${statusFilter} only`}
            </div>
          </>
        )}

        {/* ─────────── Registry at Scale tab ─────────── */}
        {tab === 'fleet-scale' && (
          <div className="space-y-4">
            <div className="flex items-center gap-4 text-xs">
              <label className="flex items-center gap-2 text-slate-600">
                <input
                  type="checkbox"
                  checked={useRealFleetData}
                  onChange={e => setUseRealFleetData(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                Use real registry data
              </label>
              {registryTotal > 50 && !useRealFleetData && (
                <span className="text-amber-600">
                  Your registry has {registryTotal} agents — consider enabling real data mode
                </span>
              )}
            </div>
            <FleetScaleView variant="registry" useRealData={useRealFleetData} />
          </div>
        )}

        {/* ─────────── Attack Surface tab ─────────── */}
        {tab === 'attack-surface' && <AttackSurfaceView agents={allAgents} />}

        {/* ─────────── Tools tab ─────────── */}
        {tab === 'tools' && (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden mb-6">
            {/* THIS TAB HAD NO BADGE OF ANY KIND and every column of it is fixture data:
                `TOOL_REGISTRY` supplies the risk level, the authorized-agent count, the
                human-approval flag and the data domains. An unbadged table of risk ratings
                is the most credible-looking thing on the page, and `GoLiveGuide.tsx:31`
                already told the reader this registry is mock — the tab just never said so
                where the numbers are. For a reference implementation that is the worst
                case: a customer reads eight columns of governance posture, finds no
                disclaimer, and carries the shape forward believing it was measured.
                The badge names the REAL source so the swap is actionable rather than just
                disclosed. */}
            <div className="flex flex-wrap items-center gap-2 px-5 py-2.5 border-b border-slate-100">
              <span className="text-sm font-semibold text-slate-900">Tool inventory</span>
              <MockDataBadge integration="AgentCore Gateway target listings — every column here (risk, authorized agents, human approval, data domains) comes from the TOOL_REGISTRY fixture, not from AWS" />
              <span className="text-[10px] text-slate-500">
                {TOOL_REGISTRY.length} seeded tools · nothing on this tab is read from your account
              </span>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                  <th scope="col" className="text-left py-2.5 px-5 font-medium">Tool</th>
                  <th scope="col" className="text-center py-2.5 px-3 font-medium">Access</th>
                  <th scope="col" className="text-center py-2.5 px-3 font-medium">Risk</th>
                  <th scope="col" className="text-left py-2.5 px-3 font-medium">Owner</th>
                  <th scope="col" className="text-left py-2.5 px-3 font-medium">MCP Server</th>
                  <th scope="col" className="text-center py-2.5 px-3 font-medium">Authorized Agents</th>
                  <th scope="col" className="text-center py-2.5 px-3 font-medium">Human Approval</th>
                  <th scope="col" className="text-left py-2.5 px-5 font-medium">Data Domains</th>
                </tr>
              </thead>
              <tbody>
                {TOOL_REGISTRY.map(t => {
                  const server = MCP_SERVER_REGISTRY.find(s => s.id === t.mcpServer);
                  return (
                    <tr key={t.id} className="border-t border-slate-100 hover:bg-slate-50/60 transition-colors">
                      <td className="py-2.5 px-5">
                        <div className="font-semibold text-slate-900">{t.name}</div>
                        <div className="text-[11px] text-slate-400">{t.description}</div>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded capitalize ${
                          t.type === 'write' ? 'bg-amber-50 text-amber-700' : t.type === 'execute' ? 'bg-rose-50 text-rose-700' : 'bg-blue-50 text-blue-700'
                        }`}>{t.type}</span>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded capitalize ${riskBg[t.riskLevel]}`}>{t.riskLevel}</span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">{t.owner}</td>
                      <td className="py-2.5 px-3 text-slate-600">{server?.name ?? t.mcpServer}</td>
                      <td className="py-2.5 px-3 text-center text-slate-700 tabular-nums">{t.authorizedAgents}</td>
                      <td className="py-2.5 px-3 text-center">
                        {t.requiresHumanApproval
                          ? <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-700">Required</span>
                          : <span className="text-[10px] text-slate-400">—</span>}
                      </td>
                      <td className="py-2.5 px-5">
                        <div className="flex flex-wrap gap-1">
                          {t.dataDomains.map(d => (
                            <span key={d} className="text-[9px] px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded">{d}</span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* ─────────── MCP Servers tab ─────────── */}
        {tab === 'mcp' && (
          <div className="mb-6">
            <div className="flex items-center gap-2 mb-3">
              <span className="text-sm font-semibold text-slate-900">MCP Servers</span>
              {mcpLive
                ? <LiveDataBadge source={mcpGatewaysLive ? 'AgentCore Gateways' : 'Build Catalog'} detail="Live MCP servers from AgentCore gateways + Build registry" />
                : <MockDataBadge integration="MCP server registry" />}
            </div>
            {mcpCards.length === 0 ? (
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8 text-center text-sm text-slate-400">
                No MCP servers registered.
              </div>
            ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {mcpCards.map(s => (
                <div key={s.id} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full ${
                          s.status === 'operational' ? 'bg-emerald-500' : s.status === 'degraded' ? 'bg-amber-500' : s.status === 'maintenance' ? 'bg-blue-500' : 'bg-rose-500'
                        }`} />
                        <span className="text-sm font-semibold text-slate-900">{s.name}</span>
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono mt-1">{s.endpoint}</div>
                    </div>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border capitalize ${
                      s.status === 'operational' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' :
                      s.status === 'degraded' ? 'bg-amber-50 text-amber-700 border-amber-200' :
                      s.status === 'maintenance' ? 'bg-blue-50 text-blue-700 border-blue-200' : 'bg-rose-50 text-rose-700 border-rose-200'
                    }`}>{s.status}</span>
                  </div>
                  <div className="grid grid-cols-4 gap-3 mt-4">
                    <div>
                      <div className="text-[9px] text-slate-400 uppercase tracking-wide">Tools</div>
                      <div className="text-lg font-semibold text-slate-900">{s.toolCount ?? '—'}</div>
                    </div>
                    <div>
                      <div className="text-[9px] text-slate-400 uppercase tracking-wide">Uptime 30d</div>
                      <div className={`text-lg font-semibold ${s.uptime30d == null ? 'text-slate-400' : s.uptime30d >= 99.9 ? 'text-emerald-600' : s.uptime30d >= 99 ? 'text-amber-600' : 'text-rose-600'}`}>{s.uptime30d == null ? '—' : `${s.uptime30d}%`}</div>
                    </div>
                    <div>
                      <div className="text-[9px] text-slate-400 uppercase tracking-wide">Latency</div>
                      <div className="text-lg font-semibold text-slate-900">{s.avgLatencyMs == null ? '—' : <>{s.avgLatencyMs}<span className="text-[10px] text-slate-400">ms</span></>}</div>
                    </div>
                    <div>
                      <div className="text-[9px] text-slate-400 uppercase tracking-wide">Auth</div>
                      <div className="text-[11px] font-medium text-slate-700 mt-1">{s.authMethod}</div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between mt-4 pt-3 border-t border-slate-100">
                    <span className="text-[11px] text-slate-500">Owner: <span className="text-slate-700 font-medium">{s.owner}</span></span>
                    <span className="text-[10px] text-slate-400">{s.checked ? `Checked ${s.checked}` : ''}</span>
                  </div>
                </div>
              ))}
            </div>
            )}
          </div>
        )}

        {/* ─────────── Permissions tab ─────────── */}
        {tab === 'permissions' && (
          <PermissionsMatrix
            agents={allAgents}
            policyMap={policies.byResourceId}
            policyKnown={policyKnown}
            policyIsLive={policyIsLive}
            agentDataSource={agentDataSource}
          />
        )}

        {/* ─────────── Human Oversight tab ─────────── */}
        {tab === 'human-oversight' && <HumanOversight />}

        {/* ─────────── A2A Governance tab ─────────── */}
        {tab === 'a2a' && <A2AGovernance />}

        {tab === 'evaluations' && <AgentCoreEvaluations />}

        {/* ─────────── Providers tab ─────────── */}
        {tab === 'providers' && (
          <>
            {/* Both cards moved here from above the agent table on 2026-11-12. They are
                connector and control-plane diagnostics -- which providers are wired, and
                what the AWS AgentCore control plane reports -- so this is the tab they
                describe. On the Agents tab they pushed the first table row to y=1282px. */}
            <InventoryConnectorsCard agents={allAgents} awsLive={awsConnected || agentRegistry.source !== 'demo'} />
            <AgentCorePostureCard />
            <ProvidersTab
              agents={allAgents}
              providerCounts={providerCounts}
              providerCountsAll={providerCountsAll}
              kpiIsLiveOnly={kpiIsLiveOnly}
              excludedDemoCount={kpiExcludedDemoCount}
              awsCost={awsCost}
              governanceEvidenceLive={governanceEvidenceLive}
            />
          </>
        )}

      {/* Resolve the row here and hand it over. The drawer used to re-look-up by id via
          getAgentById, which searches the seeded AGENT_REGISTRY only — so every live row,
          whose id is `live-`/`frontier-` prefixed, resolved to undefined and the drawer
          silently refused to open. `allAgents` is the same list the table renders, so
          anything clickable resolves, and the honesty flags (isDemo, invocationsKnown) come
          along with it. */}
      {/* `openIncidents` is joined by NAME, not id: the fleet service keys agents as
          `bedrock-*`/`agentcore-*` while a registry row id is `live-<platform>-<id>`.
          `undefined` is passed deliberately when the name is absent from the server's
          map - that means unmeasured, and the drawer must not render it as zero. */}
      <AgentDrawer
        agentId={openAgent}
        agent={openAgent ? allAgents.find(a => a.id === openAgent) ?? null : null}
        onClose={() => setOpenAgent(null)}
        policy={openAgent ? policies.byResourceId[openAgent] : undefined}
        policyLive={policyKnown}
        openIncidents={
          openAgent
            ? govFacts.openIncidentsByName.get(
                allAgents.find(a => a.id === openAgent)?.name ?? '',
              )
            : undefined
        }
      />

      {/* Unregistered AI assets drawer — a READ. No act is reachable from here. */}
      <Drawer
        open={unregisteredDrawerOpen}
        onClose={() => setUnregisteredDrawerOpen(false)}
        title="Unregistered AI assets"
        subtitle={`${securityHubInventory.unregisteredCount} AI assets discovered that are not yet registered`}
        width="lg"
      >
        <div className="space-y-4">
          {/* Summary stats */}
          <div className="grid grid-cols-3 gap-3">
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">Discovered</div>
              <div className="text-xl font-semibold text-slate-900">{securityHubInventory.totalDiscovered}</div>
            </div>
            <div className="bg-amber-50 rounded-lg p-3 border border-amber-100">
              <div className="text-[10px] text-amber-600 uppercase tracking-wide">Unregistered</div>
              <div className="text-xl font-semibold text-amber-700">{securityHubInventory.unregisteredCount}</div>
            </div>
            <div className="bg-rose-50 rounded-lg p-3 border border-rose-100">
              <div className="text-[10px] text-rose-600 uppercase tracking-wide">High/Critical Risk</div>
              <div className="text-xl font-semibold text-rose-700">{securityHubInventory.criticalRiskCount + securityHubInventory.highRiskCount}</div>
            </div>
          </div>

          {/* Data source indicator */}
          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            <span className={`w-1.5 h-1.5 rounded-full ${securityHubInventory.isLive ? 'bg-emerald-500' : 'bg-amber-400'}`} />
            {securityHubInventory.isLive ? 'Live from AWS Security Hub' : 'Demo data (connect Security Hub for live discovery)'}
            {securityHubInventory.loading && <span className="text-slate-400">(refreshing...)</span>}
          </div>

          {/* Type breakdown */}
          {securityHubInventory.byType.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {securityHubInventory.byType.map(typeInfo => (
                <div
                  key={typeInfo.type}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-slate-100 text-xs text-slate-700"
                >
                  <Icon name={typeInfo.icon} className="w-3.5 h-3.5" />
                  {typeInfo.label}
                  <span className="font-semibold">{typeInfo.unregistered}</span>
                </div>
              ))}
            </div>
          )}

          {/* Assets list */}
          <div className="space-y-2 max-h-[400px] overflow-y-auto">
            {securityHubInventory.unregisteredAssets.length === 0 ? (
              <div className="text-center py-8 text-slate-500 text-sm">
                <Icon name="check-circle" className="w-8 h-8 mx-auto mb-2 text-emerald-500" />
                All discovered AI assets are registered
              </div>
            ) : (
              securityHubInventory.unregisteredAssets.map(asset => (
                <AssetImportRow key={asset.id} asset={asset} />
              ))
            )}
          </div>

          {/* Where registration actually happens. This replaced a button that claimed to
              do it here and wrote nothing. */}
          {securityHubInventory.unregisteredAssets.length > 0 && (
            <div className="pt-4 border-t border-slate-200 space-y-2">
              <p className="text-xs text-slate-600">
                This list is a read. Registering an agent is a write and it is not reachable
                from this drawer: it goes through <code className="text-[11px] bg-slate-100 px-1 py-0.5 rounded">POST /api/v1/agents</code>,
                which creates an AWS Agent Registry record in <span className="font-medium">DRAFT</span> and
                submits it for approval.
              </p>
              <Link
                to="/registry/agents"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-purple-600 hover:text-purple-700"
              >
                Register an agent on the Agents page
                <Icon name="arrow-right" className="w-3.5 h-3.5" />
              </Link>
            </div>
          )}
        </div>
      </Drawer>

      {/* No toast here. The only thing that ever raised one was the fabricated import
          success described above; this surface issues no writes, so it has no outcome to
          report. Do not reintroduce a toast without a write behind it. */}

      {/* Data Source Info Panel */}
      <DataSourceInfo
        pageId="agent-registry"
        pageTitle="Agent Registry"
        sources={getPageDataSources('agent-registry')}
      />
    </GovernPageLayout>
  );
}

// ═══════════════════════════ Asset Import Row ═══════════════════════════

interface AssetImportRowProps {
  asset: SecurityHubAIAsset;
}

const ASSET_TYPE_ICONS: Record<AIAssetType, IconName> = {
  'bedrock-model': 'cube',
  'bedrock-agent': 'cpu-chip',
  'bedrock-guardrail': 'shield-check',
  'bedrock-knowledge-base': 'book-open',
  'sagemaker-endpoint': 'server-stack',
  'sagemaker-model': 'circle-stack',
};

const ASSET_TYPE_LABELS: Record<AIAssetType, string> = {
  'bedrock-model': 'Bedrock Model',
  'bedrock-agent': 'Bedrock Agent',
  'bedrock-guardrail': 'Guardrail',
  'bedrock-knowledge-base': 'Knowledge Base',
  'sagemaker-endpoint': 'SageMaker Endpoint',
  'sagemaker-model': 'SageMaker Model',
};

function AssetImportRow({ asset }: AssetImportRowProps) {
  const riskColors = {
    low: 'bg-emerald-50 text-emerald-700',
    medium: 'bg-amber-50 text-amber-700',
    high: 'bg-orange-50 text-orange-700',
    critical: 'bg-rose-50 text-rose-700',
  };

  // SecurityHubAIAsset exposes highestSeverity (CRITICAL/HIGH/MEDIUM/LOW/INFORMATIONAL),
  // not a pre-bucketed riskLevel — normalize to the 4 risk buckets, defaulting to low.
  const severityToRisk: Record<string, keyof typeof riskColors> = {
    CRITICAL: 'critical', HIGH: 'high', MEDIUM: 'medium', LOW: 'low', INFORMATIONAL: 'low',
  };
  const risk = asset.highestSeverity ? (severityToRisk[asset.highestSeverity] ?? 'low') : 'low';

  const lastSeenDate = new Date(asset.lastSeen);
  const lastSeenStr = lastSeenDate.toLocaleDateString() + ' ' + lastSeenDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    // Not clickable and not selectable: the row had a checkbox only to feed the
    // fabricated import. The only interactive element left is the console link.
    <div className="flex items-start gap-3 p-3 rounded-lg border bg-white border-slate-200">
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <Icon name={ASSET_TYPE_ICONS[asset.type]} className="w-4 h-4 text-slate-500" />
          <span className="font-medium text-slate-900 truncate">{asset.name}</span>
          <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded capitalize ${riskColors[risk]}`}>
            {risk}
          </span>
        </div>
        <div className="text-[11px] text-slate-500 mt-0.5">
          <span className="font-mono">{asset.arn.length > 60 ? asset.arn.slice(0, 60) + '...' : asset.arn}</span>
        </div>
        <div className="flex items-center gap-3 mt-1 text-[10px] text-slate-400">
          <span>{ASSET_TYPE_LABELS[asset.type]}</span>
          <span>|</span>
          <span>{asset.region}</span>
          <span>|</span>
          <span>Account: {asset.account}</span>
          <span>|</span>
          <span>Last seen: {lastSeenStr}</span>
        </div>
        {asset.findingsCount > 0 && (
          <div className="flex items-center gap-1 mt-1 text-[10px] text-rose-600">
            <Icon name="exclamation-triangle" className="w-3 h-3" />
            {asset.findingsCount} Security Hub finding{asset.findingsCount !== 1 ? 's' : ''}
          </div>
        )}
      </div>
      {/* SecurityHubAIAsset has no consoleUrl field — deep-link to the region's AWS console home. */}
      <a
        href={`https://${asset.region}.console.aws.amazon.com/`}
        target="_blank"
        rel="noopener noreferrer"
        onClick={e => e.stopPropagation()}
        className="text-slate-400 hover:text-slate-600 transition-colors"
        title="Open in AWS Console"
      >
        <Icon name="arrow-top-right-on-square" className="w-4 h-4" />
      </a>
    </div>
  );
}

// ═══════════════════════════ Providers Tab ═══════════════════════════

interface ProvidersTabProps {
  agents: RegistryRow[];
  /** Live-only provider counts (falls back to the full registry when there is no live data). */
  providerCounts: Record<AgentProvider, number>;
  /** Full-registry provider counts (live + seeded) — drives the demo annotations. */
  providerCountsAll: Record<AgentProvider, number>;
  kpiIsLiveOnly: boolean;
  excludedDemoCount: number;
  awsCost: { monthly: number; live: boolean; windowDays: number; periodStart: string; periodEnd: string } | null;
  governanceEvidenceLive: boolean;
}

function ProvidersTab({
  agents,
  providerCounts,
  providerCountsAll,
  kpiIsLiveOnly,
  excludedDemoCount,
  awsCost,
  governanceEvidenceLive,
}: ProvidersTabProps) {
  const awsCostLive = !!awsCost?.live;
  const awsCostDetail = awsCost
    ? `Cost Explorer GetCostAndUsageWithResources, ${awsCost.periodStart} to ${awsCost.periodEnd} (${awsCost.windowDays}d) normalized to 30 days`
    : undefined;

  // Calculate provider stats
  const providerStats = useMemo(() => {
    type ProviderStat = {
      count: number;
      demo: number;
      compliant: number;
      reviewNeeded: number;
      blocked: number;
      totalCost: number;
      costLive: boolean;
      production: number;
      pilot: number;
      development: number;
      // MEASURED-ONLY COUNTERS, added 2026-11-12, and the reason is a live honesty
      // violation. `compliant / count` was rendered as this provider's compliance rate
      // beside a LiveDataBadge("Resource Groups Tagging") whenever
      // `governanceEvidenceLive` -- but both sides of that fraction ran over `allAgents`,
      // which includes the seeded `AGENT_REGISTRY` rows, and those rows are stamped
      // `provider: 'aws'` with an AUTHORED `governanceStatus` (the table's own tooltip
      // says "Seeded demo agent — governance status is authored, not measured"). So a
      // Live badge sat on a rate whose numerator and denominator were both part fiction.
      // The card already rendered "(N demo)" next to the count, i.e. the contamination
      // was disclosed one line above the number it invalidated.
      //
      // The cost path got this right and is the model copied here: `stats.aws.totalCost`
      // is REPLACED wholesale when Cost Explorer is live (`= awsCost.monthly`), never
      // `+=`, precisely so seeded per-agent estimates cannot contribute. Governance now
      // has the same separation, as a parallel pair rather than a replacement, because
      // the blended rate is still wanted for the demo arm.
      measured: number;
      measuredCompliant: number;
    };
    const blank = (): ProviderStat => ({
      count: 0, demo: 0, compliant: 0, reviewNeeded: 0, blocked: 0, totalCost: 0,
      costLive: false, production: 0, pilot: 0, development: 0,
      measured: 0, measuredCompliant: 0,
    });
    const stats: Record<AgentProvider, ProviderStat> = {
      aws: blank(), azure: blank(), gcp: blank(), servicenow: blank(),
      salesforce: blank(), copilot_studio: blank(), custom: blank(),
    };

    agents.forEach(agent => {
      const provider = agent.provider || 'aws';
      stats[provider].count++;
      if (agent.isDemo) stats[provider].demo++;
      else stats[provider].measured++;
      stats[provider].totalCost += agent.metrics.avgCostPerDay * 30; // Monthly cost

      // Governance status
      if (agent.governanceStatus === 'compliant') stats[provider].compliant++;
      else if (agent.governanceStatus === 'review_needed') stats[provider].reviewNeeded++;
      else if (agent.governanceStatus === 'blocked') stats[provider].blocked++;
      if (!agent.isDemo && agent.governanceStatus === 'compliant') stats[provider].measuredCompliant++;

      // Deployment status
      if (agent.status === 'production') stats[provider].production++;
      else if (agent.status === 'pilot') stats[provider].pilot++;
      else if (agent.status === 'development') stats[provider].development++;
    });

    // Real AWS spend replaces the summed per-agent estimate. Every live AWS agent
    // carries avgCostPerDay: 0 (no AWS API attributes Bedrock or AgentCore spend to an
    // individual agent id), so the sum above was funded ENTIRELY by the seeded demo
    // rows. Substitute the one figure we can actually measure: Cost Explorer
    // GetCostAndUsageWithResources over the AI estate, normalized to 30 days. This is
    // provider-level only, by design — no per-agent number is invented from it.
    if (awsCost?.live) {
      stats.aws.totalCost = awsCost.monthly;
      stats.aws.costLive = true;
    }

    return stats;
  }, [agents, awsCost]);

  // Prepare chart data
  const pieChartData = useMemo(() => {
    return Object.entries(providerCounts)
      .filter(([, count]) => count > 0)
      .map(([provider, count]) => ({
        name: AGENT_PROVIDER_CONFIG[provider as AgentProvider].label,
        value: count,
        color: AGENT_PROVIDER_CONFIG[provider as AgentProvider].color,
      }));
  }, [providerCounts]);

  const costChartData = useMemo(() => {
    return Object.entries(providerStats)
      .filter(([, stats]) => stats.count > 0)
      .map(([provider, stats]) => ({
        name: AGENT_PROVIDER_CONFIG[provider as AgentProvider].label,
        cost: Math.round(stats.totalCost),
        color: AGENT_PROVIDER_CONFIG[provider as AgentProvider].color,
        live: stats.costLive,
      }))
      .sort((a, b) => b.cost - a.cost);
  }, [providerStats]);

  const governanceChartData = useMemo(() => {
    return Object.entries(providerStats)
      .filter(([, stats]) => stats.count > 0)
      .map(([provider, stats]) => ({
        name: AGENT_PROVIDER_CONFIG[provider as AgentProvider].label,
        compliant: stats.compliant,
        reviewNeeded: stats.reviewNeeded,
        blocked: stats.blocked,
        color: AGENT_PROVIDER_CONFIG[provider as AgentProvider].color,
      }));
  }, [providerStats]);

  // Total stats
  const totalAgents = agents.length;
  const totalDemo = Object.values(providerStats).reduce((sum, s) => sum + s.demo, 0);
  // Split the cost total so the one measured figure is never blended into a seeded one
  // under a single label.
  const measuredCost = Object.values(providerStats).reduce((sum, s) => sum + (s.costLive ? s.totalCost : 0), 0);
  const seededCost = Object.values(providerStats).reduce((sum, s) => sum + (s.costLive ? 0 : s.totalCost), 0);
  const seededCostProviders = Object.values(providerStats).filter(s => !s.costLive && s.totalCost > 0).length;
  const totalCost = measuredCost + seededCost;
  const totalCompliant = Object.values(providerStats).reduce((sum, s) => sum + s.compliant, 0);
  const totalReviewNeeded = Object.values(providerStats).reduce((sum, s) => sum + s.reviewNeeded, 0);
  // Agents whose governanceStatus is 'unknown' are counted in none of the three
  // chart series, so a short/absent bar must not be read as "not compliant".
  const totalUnassessed = totalAgents
    - totalCompliant
    - totalReviewNeeded
    - Object.values(providerStats).reduce((sum, s) => sum + s.blocked, 0);
  const overallComplianceRate = totalAgents > 0 ? Math.round((totalCompliant / totalAgents) * 100) : 0;
  const registryProviderCount = Object.values(providerCountsAll).filter(c => c > 0).length;

  return (
    <div className="space-y-6 mb-6">
      {/* Summary KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Active Providers</div>
          <div className="text-2xl font-semibold text-slate-900 mt-1">{pieChartData.length}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {kpiIsLiveOnly && registryProviderCount > pieChartData.length
              ? `live-discovered · ${registryProviderCount} of 7 present in the registry`
              : 'of 7 supported'}
          </div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">Total Agents</div>
          <div className="text-2xl font-semibold text-slate-900 mt-1">{totalAgents}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {totalDemo > 0
              ? `across all providers · ${totalAgents - totalDemo} live-discovered, ${totalDemo} seeded`
              : 'across all providers'}
          </div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 flex flex-col">
          {/* Honesty gate: only the AWS figure is measured (Cost Explorer). The other
              providers have no cost connector, so their spend stays seeded and is shown
              separately instead of being blended into one "total" under a live badge.
              The badge sits at the foot of the card - inline it pushed "AWS Monthly Cost"
              onto two lines. */}
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
            {awsCostLive ? 'AWS Monthly Cost' : 'Monthly Cost'}
          </div>
          <div className="text-2xl font-semibold text-slate-900 mt-1">
            ${Math.round(awsCostLive ? measuredCost : totalCost).toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {awsCostLive
              ? seededCost > 0
                ? `measured AI-estate spend · +$${Math.round(seededCost).toLocaleString()} seeded across ${seededCostProviders} demo provider${seededCostProviders === 1 ? '' : 's'}`
                : 'measured AI-estate spend'
              : 'estimated total'}
          </div>
          <div className="mt-auto pt-2">
            {awsCostLive
              ? <LiveDataBadge source="Cost Explorer" detail={awsCostDetail} />
              : <MockDataBadge integration="AWS Cost Explorer (GetCostAndUsageWithResources)" />}
          </div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 flex flex-col">
          {/* Honesty gate: this rate is MIXED. The AWS slice is derived from real resource
              tags (ResourceGroupsTaggingAPI GetResources), but no connector exists for the
              non-AWS providers, so their posture is seeded. A blended rate therefore stays
              badged as demo rather than claiming a live cross-provider posture. */}
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
            Compliance Rate
          </div>
          <div className={`text-2xl font-semibold mt-1 ${overallComplianceRate >= 90 ? 'text-emerald-600' : overallComplianceRate >= 70 ? 'text-amber-600' : 'text-rose-600'}`}>
            {overallComplianceRate}%
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {totalReviewNeeded} need review{totalUnassessed > 0 ? ` · ${totalUnassessed} unassessed` : ''}
          </div>
          <div className="mt-auto pt-2">
            <MockDataBadge integration="Non-AWS provider posture (the AWS slice is derived from real resource tags)" />
          </div>
        </div>
      </div>

      {/* Provider Summary Cards */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="text-sm font-semibold text-slate-900 mb-4">Provider Summary</div>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          {Object.entries(AGENT_PROVIDER_CONFIG).map(([provider, config]) => {
            const stats = providerStats[provider as AgentProvider];
            if (stats.count === 0) return null;
            // The rate must run over the SAME population the badge beside it claims.
            // When this provider's governance is measured (AWS + live tag evidence) the
            // rate is over measured rows only, so a seeded row can neither inflate nor
            // dilute a Live-badged number. `null` when the measured population is empty:
            // "0% compliant" and "nothing was measured" must not render identically, and
            // on this metric 0 is the alarming direction, so a fabricated 0 would read as
            // a critical finding rather than as missing data.
            const governanceMeasuredHere = provider === 'aws' && governanceEvidenceLive;
            const rateDenominator = governanceMeasuredHere ? stats.measured : stats.count;
            const rateNumerator = governanceMeasuredHere ? stats.measuredCompliant : stats.compliant;
            const complianceRate = rateDenominator > 0
              ? Math.round((rateNumerator / rateDenominator) * 100)
              : null;
            return (
              <div
                key={provider}
                className="bg-slate-50 rounded-lg p-4 border border-slate-100 hover:border-slate-300 transition-colors"
              >
                <div className="flex items-center gap-2 mb-3">
                  <div
                    className="w-3 h-3 rounded-full"
                    style={{ backgroundColor: config.color }}
                  />
                  <span className="text-sm font-semibold text-slate-800">{config.label}</span>
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] text-slate-500">Agents</span>
                    <span className="text-sm font-bold text-slate-900">
                      {stats.count}
                      {stats.demo > 0 && (
                        <span
                          className="ml-1 text-[9px] font-medium text-amber-600 cursor-help"
                          title={`${stats.demo} of these ${stats.count} rows are seeded demo agents`}
                        >
                          ({stats.demo} demo)
                        </span>
                      )}
                    </span>
                  </div>
                  {/* Honesty gate: the AWS slice of `compliant` is now derived from real
                      resource tags (ResourceGroupsTaggingAPI GetResources); the other
                      providers have no connector, so their posture is seeded. Badge each
                      provider for what it actually is. */}
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[10px] text-slate-500 flex items-center gap-1">
                      Compliant
                      {governanceMeasuredHere
                        ? <LiveDataBadge source="Resource Groups Tagging" detail={`Derived from real AWS tags (governance + owner) on each discovered agent's resource. Rate is over the ${stats.measured} measured agent${stats.measured === 1 ? '' : 's'} only; ${stats.demo} seeded demo row${stats.demo === 1 ? '' : 's'} carry an authored status and are excluded from both sides.`} />
                        : <MockDataBadge integration="No governance connector for this provider" />}
                    </span>
                    {complianceRate === null ? (
                      <span
                        className="text-xs font-semibold text-slate-400"
                        title={`${stats.count} agent${stats.count === 1 ? '' : 's'} on this provider, none with a measured governance status. A rate would be over an empty population.`}
                      >
                        not measured
                      </span>
                    ) : (
                      <span className={`text-xs font-semibold ${complianceRate >= 90 ? 'text-emerald-600' : complianceRate >= 70 ? 'text-amber-600' : 'text-rose-600'}`}>
                        {complianceRate}%
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[10px] text-slate-500 flex items-center gap-1">
                      Monthly Cost
                      {stats.costLive
                        ? <LiveDataBadge source="Cost Explorer" detail={awsCostDetail} />
                        : <MockDataBadge integration="No cost connector for this provider" />}
                    </span>
                    <span className="text-xs font-medium text-slate-700">${Math.round(stats.totalCost).toLocaleString()}</span>
                  </div>
                  <div className="flex gap-1 mt-2">
                    {stats.production > 0 && (
                      <span className="text-[8px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">{stats.production} prod</span>
                    )}
                    {stats.pilot > 0 && (
                      <span className="text-[8px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">{stats.pilot} pilot</span>
                    )}
                    {stats.development > 0 && (
                      <span className="text-[8px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700">{stats.development} dev</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Provider Distribution Chart */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-slate-900">Agent Distribution by Provider</span>
            {kpiIsLiveOnly
              ? <LiveDataBadge source="Bedrock + AgentCore" detail="Counts come from live AWS discovery only" />
              : <MockDataBadge integration="AWS Bedrock AgentCore" />}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 mb-4">
            {kpiIsLiveOnly && excludedDemoCount > 0
              ? `Live-discovered agents only — ${excludedDemoCount} seeded demo rows (including every non-AWS provider) are excluded from this split but still appear in the tables below.`
              : 'Share of the registry held by each provider.'}
          </div>
          <ResponsiveContainer width="100%" height={250}>
            <PieChart>
              <Pie
                data={pieChartData}
                cx="50%"
                cy="50%"
                innerRadius={60}
                outerRadius={90}
                paddingAngle={2}
                dataKey="value"
                label={({ name, percent }) => `${name} ${((percent ?? 0) * 100).toFixed(0)}%`}
                labelLine={{ stroke: '#94a3b8', strokeWidth: 1 }}
              >
                {pieChartData.map((entry, index) => (
                  <Cell key={`cell-${index}`} fill={entry.color} />
                ))}
              </Pie>
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={((value: number) => [`${value} agents`, 'Count']) as Formatter<ValueType, NameType>}
              />
            </PieChart>
          </ResponsiveContainer>
        </div>

        {/* Cost by Provider Chart */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
          <div className="text-sm font-semibold text-slate-900">Monthly Cost by Provider</div>
          <div className="text-[11px] text-slate-500 mt-0.5 mb-3">
            {awsCostLive
              ? 'The AWS bar is real measured spend for the whole AI estate; it is not the sum of per-agent costs, because no AWS API attributes Bedrock or AgentCore spend to an individual agent.'
              : 'Cost Explorer is unavailable, so every bar below is seeded.'}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-3">
            {costChartData.map(d => (
              <span key={d.name} className="inline-flex items-center gap-1 text-[10px] text-slate-500">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: d.color }} />
                {d.name}
                {d.live
                  ? <LiveDataBadge source="Cost Explorer" detail={awsCostDetail} />
                  : <MockDataBadge integration="No cost connector for this provider" />}
              </span>
            ))}
          </div>
          <ResponsiveContainer width="100%" height={250}>
            <BarChart data={costChartData} layout="vertical" margin={{ left: 10, right: 30 }}>
              <CartesianGrid horizontal={false} strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis type="number" tick={{ fill: '#94a3b8', fontSize: 10 }} tickFormatter={(value) => `$${value}`} />
              <YAxis type="category" dataKey="name" tick={{ fill: '#475569', fontSize: 11 }} width={90} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={((value: number) => [`$${value.toLocaleString()}`, 'Monthly Cost']) as Formatter<ValueType, NameType>}
              />
              <Bar dataKey="cost" radius={[0, 6, 6, 0]}>
                {costChartData.map((entry, index) => (
                  <Cell key={`cell-${index}`} fill={entry.color} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Governance Status by Provider */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-semibold text-slate-900">Governance Status by Provider</span>
          {governanceEvidenceLive
            ? <MockDataBadge integration="Non-AWS provider posture (the AWS bars are derived from real resource tags)" />
            : <MockDataBadge integration="AWS Resource Groups Tagging (GetResources)" />}
        </div>
        <div className="text-[11px] text-slate-500 mt-0.5 mb-4">
          {totalUnassessed > 0
            ? `${totalUnassessed} of ${totalAgents} agents have no derived governance evidence yet (status "unknown") and appear in none of the series below — a short bar is not the same as non-compliant.`
            : 'Series cover agents with an explicit compliant / review-needed / blocked status.'}
        </div>
        <ResponsiveContainer width="100%" height={200}>
          <BarChart data={governanceChartData} margin={{ top: 10, right: 30, left: 10, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis dataKey="name" tick={{ fill: '#475569', fontSize: 11 }} />
            <YAxis tick={{ fill: '#94a3b8', fontSize: 10 }} />
            <Tooltip contentStyle={tooltipStyle} />
            <Legend wrapperStyle={{ fontSize: '11px' }} />
            <Bar dataKey="compliant" name="Compliant" fill="#10b981" stackId="stack" radius={[0, 0, 0, 0]} />
            <Bar dataKey="reviewNeeded" name="Review Needed" fill="#f59e0b" stackId="stack" radius={[0, 0, 0, 0]} />
            <Bar dataKey="blocked" name="Blocked" fill="#ef4444" stackId="stack" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>

      {/* Provider Details Table */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100">
          <div className="text-sm font-semibold text-slate-900">Provider Details</div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Detailed breakdown of agents, governance, and costs per provider. Covers the full
            registry ({totalAgents} rows{totalDemo > 0 ? `, ${totalDemo} of them seeded` : ''}), so
            counts here are intentionally larger than the live-only distribution above.
          </div>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
              <th scope="col" className="text-left py-2.5 px-5 font-medium">Provider</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Agents</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Production</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">
                <span className="inline-flex items-center gap-1">
                  Compliant
                  {governanceEvidenceLive
                    ? <MockDataBadge integration="Non-AWS provider posture (the AWS row is derived from real resource tags)" />
                    : <MockDataBadge integration="AWS Resource Groups Tagging (GetResources)" />}
                </span>
              </th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Review</th>
              <th scope="col" className="text-center py-2.5 px-3 font-medium">Blocked</th>
              <th scope="col" className="text-right py-2.5 px-5 font-medium">
                <span className="inline-flex items-center gap-1">
                  Monthly Cost
                  {awsCostLive
                    ? <LiveDataBadge source="Cost Explorer" detail={`${awsCostDetail} — AWS row only; other providers are seeded`} />
                    : <MockDataBadge integration="AWS Cost Explorer (GetCostAndUsageWithResources)" />}
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(providerStats)
              .filter(([, stats]) => stats.count > 0)
              .sort((a, b) => b[1].count - a[1].count)
              .map(([provider, stats]) => {
                const config = AGENT_PROVIDER_CONFIG[provider as AgentProvider];
                return (
                  <tr key={provider} className="border-t border-slate-100 hover:bg-slate-50/60 transition-colors">
                    <td className="py-3 px-5">
                      <div className="flex items-center gap-2">
                        <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: config.color }} />
                        <span className="font-semibold text-slate-900">{config.label}</span>
                        <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 capitalize">{config.category}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-center font-semibold text-slate-800">
                      {stats.count}
                      {stats.demo > 0 && (
                        <span
                          className="ml-1 text-[9px] font-medium text-amber-600 cursor-help"
                          title={`${stats.demo} seeded demo row${stats.demo === 1 ? '' : 's'} included`}
                        >
                          ({stats.demo} demo)
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-center">
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-50 text-emerald-700">
                        {stats.production}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-center">
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-50 text-emerald-700">
                        {stats.compliant}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-center">
                      {stats.reviewNeeded > 0 ? (
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-50 text-amber-700">
                          {stats.reviewNeeded}
                        </span>
                      ) : (
                        <span className="text-slate-300">-</span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-center">
                      {stats.blocked > 0 ? (
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-rose-50 text-rose-700">
                          {stats.blocked}
                        </span>
                      ) : (
                        <span className="text-slate-300">-</span>
                      )}
                    </td>
                    <td className="py-3 px-5 text-right font-semibold text-slate-700 tabular-nums">
                      <span className="inline-flex items-center gap-1 justify-end">
                        ${Math.round(stats.totalCost).toLocaleString()}
                        {stats.costLive
                          ? <LiveDataBadge source="Cost Explorer" detail={awsCostDetail} />
                          : <MockDataBadge integration="No cost connector for this provider" />}
                      </span>
                    </td>
                  </tr>
                );
              })}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-200 bg-slate-50/50">
              <td className="py-3 px-5 font-semibold text-slate-900">Total</td>
              <td className="py-3 px-3 text-center font-bold text-slate-900">{totalAgents}</td>
              <td className="py-3 px-3 text-center font-semibold text-emerald-700">
                {Object.values(providerStats).reduce((sum, s) => sum + s.production, 0)}
              </td>
              <td className="py-3 px-3 text-center font-semibold text-emerald-700">{totalCompliant}</td>
              <td className="py-3 px-3 text-center font-semibold text-amber-700">{totalReviewNeeded}</td>
              <td className="py-3 px-3 text-center font-semibold text-rose-700">
                {Object.values(providerStats).reduce((sum, s) => sum + s.blocked, 0)}
              </td>
              <td
                className="py-3 px-5 text-right font-bold text-slate-900 tabular-nums cursor-help"
                title={awsCostLive
                  ? `$${Math.round(measuredCost).toLocaleString()} measured (AWS, Cost Explorer) + $${Math.round(seededCost).toLocaleString()} seeded (other providers)`
                  : 'Every figure in this column is seeded'}
              >
                ${Math.round(totalCost).toLocaleString()}
              </td>
            </tr>
          </tfoot>
        </table>
        {awsCostLive && (
          <div className="px-5 py-3 border-t border-slate-100 text-[11px] text-slate-500">
            AWS monthly cost is measured spend for the whole AI estate (Cost Explorer
            GetCostAndUsageWithResources over {awsCost?.windowDays} days, normalized to 30). Per-agent
            attribution is not available from any AWS API today, so no agent-level cost is derived
            from it. All other provider costs are seeded.
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════ Permissions Matrix (Area 6) ═══════════════════════════

interface PermissionsMatrixProps {
  agents: AgentRegistryEntry[];
  policyMap: Record<string, AgentPolicySummary>;
  policyKnown: boolean;
  policyIsLive: boolean;
  agentDataSource: 'live' | 'demo' | 'mixed';
}

function PermissionsMatrix({ agents, policyMap, policyKnown, policyIsLive, agentDataSource }: PermissionsMatrixProps) {
  const tools = TOOL_REGISTRY;
  const enforcedCount = agents.filter(a => policyMap[a.id]?.status === 'active').length;

  return (
    <div className="space-y-6 mb-6">
      <div className="bg-blue-50/60 border border-blue-200/60 rounded-xl p-4 text-xs text-slate-600">
        <span className="font-semibold text-blue-700">Why this matters:</span> Agents must only invoke tools and other agents they are explicitly authorized for, and tool calls must respect both the agent's identity <em>and</em> the invoking user's access rights. The grids below make those authorization boundaries auditable.
      </div>

      {/* THE TOOL AXIS OF EVERY GRID BELOW IS A FIXTURE, and this surface had no badge
          saying so. The sentence immediately above promises the grids "make those
          authorization boundaries auditable" — which is exactly the claim a seeded tool
          axis cannot support, so the disclosure belongs next to the promise rather than
          buried in a legend. Note the policy/agent provenance IS already disclosed below
          (the enforcement banner states live vs demo for both); it was only the TOOLS
          whose origin went unstated, which made the pair read as "two of three axes
          measured" when the third is the one the grid is indexed by. */}
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
        <span className="font-medium text-slate-700">Tool axis:</span>
        <MockDataBadge integration="AgentCore Gateway target listings — the TOOL_REGISTRY fixture supplies every tool in the grids below, so an authorization boundary drawn against it is illustrative, not auditable" />
        <span className="text-[11px] text-slate-500">
          {tools.length} seeded tools. Agent and policy provenance is stated separately below.
        </span>
      </div>

      {/* Policy enforcement banner — ties the matrices to the Cedar policies authored in Secure */}
      <div className="flex items-center justify-between bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-4 py-3">
        <div className="flex items-center gap-2 text-xs">
          {!policyKnown ? (
            <span className="text-slate-400">Loading policy enforcement…</span>
          ) : (
            <>
              <span className={`w-2 h-2 rounded-full ${policyIsLive ? 'bg-emerald-500' : 'bg-amber-400 border border-dashed border-amber-500'}`} />
              <span className="text-slate-700">
                <span className="font-semibold">{enforcedCount}/{agents.length}</span> agents have an active Cedar policy enforcing these boundaries
                <span className="text-slate-400"> · Policies: {policyIsLive ? 'live' : 'demo'} · Agents: {agentDataSource}</span>
              </span>
            </>
          )}
        </div>
        <Link to="/secure/policy" className="text-xs text-blue-600 hover:text-blue-700 font-medium">Manage policies in Secure →</Link>
      </div>

      {/* Agent → Tool authorization grid */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="text-sm font-semibold text-slate-900 mb-1">Agent → Tool Authorization</div>
        <div className="text-[11px] text-slate-500 mb-4">Which tools each agent is permitted to invoke. Authorized cells show the tool's risk level (L/M/H/C); blank = not authorized.</div>
        <div className="overflow-x-auto">
          <table className="text-xs border-collapse">
            <thead>
              <tr>
                <th scope="col" className="text-left py-2 px-3 font-medium text-slate-500 sticky left-0 bg-white">Agent</th>
                {tools.map(t => (
                  <th scope="col" key={t.id} className="px-2 py-2 font-medium text-slate-500 align-bottom">
                    <div className="h-24 flex items-end justify-center">
                      <span className="whitespace-nowrap" style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)' }} title={t.description}>{t.name}</span>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {agents.map(a => (
                <tr key={a.id} className="border-t border-slate-100">
                  <td className="py-2 px-3 font-medium text-slate-800 sticky left-0 bg-white whitespace-nowrap">
                    <span className="flex items-center gap-1.5">
                      {policyKnown && (
                        <span
                          className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${policyMap[a.id]?.status === 'active' ? 'bg-emerald-500' : 'bg-rose-400'}`}
                          title={policyMap[a.id]?.status === 'active' ? 'Cedar policy enforced' : 'No active policy'}
                        />
                      )}
                      {a.name}
                    </span>
                  </td>
                  {tools.map(t => {
                    const authorized = a.tools.includes(t.id);
                    const riskInitial = t.riskLevel === 'critical' ? 'C' : t.riskLevel === 'high' ? 'H' : t.riskLevel === 'medium' ? 'M' : 'L';
                    return (
                      <td key={t.id} className="text-center px-2 py-2">
                        {authorized ? (
                          <span
                            className="inline-flex items-center justify-center w-4 h-4 rounded-full text-[8px] font-bold text-white"
                            style={{ backgroundColor: t.riskLevel === 'critical' ? '#ef4444' : t.riskLevel === 'high' ? '#f97316' : t.riskLevel === 'medium' ? '#f59e0b' : '#10b981' }}
                            title={`${a.name} → ${t.name} (${t.riskLevel} risk)`}
                            aria-label={`${a.name} authorized for ${t.name}, ${t.riskLevel} risk`}
                          >{riskInitial}</span>
                        ) : (
                          <span className="text-slate-200" aria-label={`${a.name} not authorized for ${t.name}`}>·</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex items-center gap-3 mt-3 text-[10px] text-slate-500">
          <span className="flex items-center gap-1"><span className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full bg-emerald-500 text-white text-[7px] font-bold">L</span> low</span>
          <span className="flex items-center gap-1"><span className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full bg-amber-500 text-white text-[7px] font-bold">M</span> medium</span>
          <span className="flex items-center gap-1"><span className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full bg-orange-500 text-white text-[7px] font-bold">H</span> high</span>
          <span className="flex items-center gap-1"><span className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full bg-rose-500 text-white text-[7px] font-bold">C</span> critical</span>
        </div>
      </div>

      {/* Agent → Agent (A2A) grid */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="text-sm font-semibold text-slate-900 mb-1">Agent → Agent (A2A) Authorization</div>
        <div className="text-[11px] text-slate-500 mb-4">In multi-agent systems, an agent may only invoke other agents it is explicitly authorized to call. Rows are callers, columns are callees.</div>
        <div className="overflow-x-auto">
          <table className="text-xs border-collapse">
            <thead>
              <tr>
                <th scope="col" className="text-left py-2 px-3 font-medium text-slate-500">Caller \ Callee</th>
                {agents.map(a => (
                  <th scope="col" key={a.id} className="px-2 py-2 font-medium text-slate-500 text-center whitespace-nowrap">{a.name.replace(' Agent', '').replace(' Assistant', '')}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {agents.map(caller => (
                <tr key={caller.id} className="border-t border-slate-100">
                  <td className="py-2 px-3 font-medium text-slate-800 whitespace-nowrap">{caller.name.replace(' Agent', '').replace(' Assistant', '')}</td>
                  {agents.map(callee => {
                    if (caller.id === callee.id) {
                      return <td key={callee.id} className="text-center px-2 py-2 bg-slate-50 text-slate-300">—</td>;
                    }
                    const authorized = caller.invokesAgents.includes(callee.id);
                    return (
                      <td key={callee.id} className="text-center px-2 py-2">
                        {authorized ? (
                          <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-violet-100 text-violet-700 text-[10px] font-bold" title={`${caller.name} may invoke ${callee.name}`}><Icon name="check" className="w-3 h-3" strokeWidth={2.5} /></span>
                        ) : (
                          <span className="text-slate-200">·</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* User-rights propagation */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="text-sm font-semibold text-slate-900 mb-1">User-Rights Propagation</div>
        <div className="text-[11px] text-slate-500 mb-4">When a user invokes an agent, tool calls are constrained by the intersection of the agent's identity and the user's own access rights — preventing agents from being used as a proxy to over-reach.</div>
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-indigo-50 border border-indigo-200">
            <span className="text-[10px] font-semibold text-indigo-700 uppercase">User</span>
            <span className="text-xs text-slate-700">Effective permissions</span>
          </div>
          <span className="text-slate-300">∩</span>
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-violet-50 border border-violet-200">
            <span className="text-[10px] font-semibold text-violet-700 uppercase">Agent</span>
            <span className="text-xs text-slate-700">Identity scope</span>
          </div>
          <span className="text-slate-300">→</span>
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200">
            <span className="text-[10px] font-semibold text-emerald-700 uppercase">Allowed</span>
            <span className="text-xs text-slate-700">Tool invocation</span>
          </div>
          <div className="ml-auto text-[11px] text-slate-500">
            Enforced via <span className="font-medium text-slate-700">Bedrock AgentCore Identity</span> + <span className="font-medium text-slate-700">Cedar</span>
          </div>
        </div>
      </div>
    </div>
  );
}
