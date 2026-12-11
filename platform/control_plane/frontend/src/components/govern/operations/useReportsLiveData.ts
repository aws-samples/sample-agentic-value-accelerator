/**
 * useReportsLiveData - Aggregates live data from all platform sources for Reports
 *
 * Combines data from:
 * - governAgentCoreApi: Discovered agents (Bedrock + AgentCore)
 * - governFleetApi: Fleet summary
 * - governGuardrailsApi: Guardrail intervention telemetry
 * - complianceApi: Compliance posture across frameworks
 * - governSecurityApi: Security findings posture
 * - governRiskPostureApi: Risk posture from Security Hub
 * - deploymentsApi: Live AVA deployments
 *
 * Provides:
 * - useAgentResourceData(): Full agent resource inventory with controls
 * - useFrameworkCompliance(): Live compliance data per framework
 * - useReportsDataSummary(): Aggregate stats for reports dashboard
 */

import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  governAgentCoreApi,
  governFleetApi,
  governGuardrailsApi,
  complianceApi,
  governSecurityApi,
  governRiskPostureApi,
  deploymentsApi,
  type AwsDiscoveredAgent,
  type AwsGuardrailSummary,
  type CompliancePosture,
  type FleetSummaryResponse,
  type AwsSecurityPostureResponse,
  type AwsRiskPostureResponse,
} from '../../../api/client';
import type { Deployment } from '../../../types';

// ============================================================================
// Types
// ============================================================================

export type DataSourceStatus = 'live' | 'partial' | 'mock' | 'error';

export interface DataSourceInfo {
  name: string;
  status: DataSourceStatus;
  lastFetched: string | null;
  /**
   * `number | null`. NULL WHEN THE PAYLOAD THAT WOULD HAVE SUPPLIED IT IS NOT LIVE.
   *
   * It was `number`, produced as `securityPosture?.sources_total || 0` and two siblings of
   * the same shape, directly beside a `status` field that DID read the payload's own
   * `live`. So a row could say `status: 'mock', recordCount: 0` and nothing distinguished
   * that from `status: 'live', recordCount: 0` — a source that genuinely holds no records.
   * Nothing renders this field today, which is exactly why it was worth fixing now: the
   * first consumer to render it would have inherited a measured-looking zero with no way
   * to know, and the `|| 0` also discarded a real measured 0.
   */
  recordCount: number | null;
  error?: string;
}

/**
 * Did the compliance POSTURE read actually succeed?
 *
 * SEPARATE FROM `useFrameworkCompliance().isLive`, WHICH IS A ROW COUNT. That flag is
 * `frameworks.some(f => pass + in_progress + fail > 0)` — "does anything carry an
 * attestation" — and it is the right test for badging the framework TABLE. It is the wrong
 * test for publishing a figure, because the two states it conflates are the whole problem:
 * `/govern/compliance/posture` fails open into an empty in-memory attestation store, so a
 * total outage and a genuinely un-attested estate both produce zeros across every count.
 * The server tells them apart on the wire (`live` / `source` / `note`, from
 * `_attestation_read_triple()`), and this hook never read it.
 *
 * `live !== false`, not `live === true`: the field is optional on `CompliancePosture`
 * because the bare shape is reused by non-posture callers, so `undefined` means "no claim
 * was made" and must not be treated as a denial.
 *
 * Exported as a pure predicate so a gate drives the logic rather than scanning JSX.
 */
export function compliancePostureWasRead(
  p: { live?: boolean } | null | undefined,
): boolean {
  return p != null && p.live !== false;
}

/**
 * Which of the four compliance arms the Reports header strip may render.
 *
 * FOUR, AND THE OLD CODE HAD THREE WITH THE WRONG ONE AS ITS FALLBACK. The consumer's
 * else-arm printed "— compliance (0 of {totalControls} controls assessed)", which READS as
 * a careful withheld-figure arm: the dash withholds the pass rate. It then publishes the
 * denominator and a numerator of 0 as a measured statement about the estate — and because
 * a store-unreachable posture read produces exactly those zeros, that arm was where a
 * failed read landed.
 *
 *   'not-read'          the posture read did not answer. No figure, no denominator.
 *   'rate'              a pass rate over a non-zero assessed count. Publishable.
 *   'rate-unmeasured'   controls ARE assessed but the pass rate did not arrive. The
 *                       denominator is real and is published; the rate is withheld.
 *   'none-assessed'     the read succeeded and nothing is attested. A MEASURED ZERO, and
 *                       it must keep rendering — suppressing a real measurement is the
 *                       opposite error.
 *
 * Returned as a discriminant rather than as booleans so the arms are exhaustive and a new
 * one cannot be added without the consumer handling it. Exported so a gate drives the
 * branch logic instead of scanning JSX.
 */
export type ComplianceStripArm = 'not-read' | 'rate' | 'rate-unmeasured' | 'none-assessed';

export function complianceStripArm(s: {
  assessedControls: number | null;
  totalControls: number | null;
  avgCompliancePct: number | null;
}): ComplianceStripArm {
  // BOTH nulls checked, not just one. They come from different expressions over the same
  // payload, and publishing either half of a withheld percentage reasserts the finding the
  // other half withheld.
  if (s.assessedControls === null || s.totalControls === null) return 'not-read';
  if (s.assessedControls > 0) {
    return s.avgCompliancePct === null ? 'rate-unmeasured' : 'rate';
  }
  return 'none-assessed';
}

export interface AgentResourceSummary {
  agentId: string;
  agentName: string;
  agentArn?: string;
  status: 'active' | 'inactive' | 'creating' | 'failed';
  riskTier: 'critical' | 'high' | 'medium' | 'low' | 'unassessed';
  provider: 'AWS' | 'Azure' | 'GCP' | 'Custom';
  /** undefined when the region could not be determined for this agent (see the mapper). */
  region?: string;
  framework: string;
  businessUnit?: string;
  owner?: string;
  createdAt?: string;
  lastInvoked?: string;
  isLive: boolean;

  // Resource counts. All optional: undefined means "not retrieved", which must not render as
  // a measured 0. `guardrailCount` became optional because deployment-sourced rows carry no
  // guardrail data at all - the deployment record has no such field - so the 0 they used to
  // report was an assertion that the agent has none, not a count.
  guardrailCount?: number;
  policyCount?: number;
  knowledgeBaseCount?: number;
  actionGroupCount?: number;

  // Metrics. All optional: none of these is measured per agent by the discovery APIs.
  // undefined means "no source", which must not render as a measured zero.
  invocations24h?: number;
  errorRate?: number;
  interventionRate?: number;
  latencyP99?: number;

  // Linked resources
  guardrailIds: string[];
  knowledgeBaseIds: string[];
  actionGroupIds: string[];
}

export interface GuardrailSummary {
  guardrailId: string;
  name: string;
  version: string;
  status: string;
  invocations: number;
  interventions: number;
  interventionRate: number;
  hasMetrics: boolean;
  isLive: boolean;
  linkedAgentCount: number;
}

export interface FrameworkComplianceSummary {
  frameworkId: string;
  frameworkName: string;
  totalControls: number;
  passCount: number;
  inProgressCount: number;
  failCount: number;
  notStartedCount: number;
  coveragePct: number;
  isLive: boolean;
  lastUpdated?: string;
}

export interface ReportsDataSummary {
  totalAgents: number;
  /**
   * Agents whose OWN source response reported `live: true`.
   *
   * This was previously a tautology: every mapper hardcoded `isLive: true`, so
   * `liveAgents === totalAgents` by construction and "36 of 36 live" only ever meant
   * "36 rows arrived". Each mapper now carries the flag from the response that produced the
   * row (discovery for Bedrock agents, the deployments table for deployment rows), so the
   * comparison against `totalAgents` finally carries information.
   *
   * Two things follow. It can now be legitimately less than `totalAgents` - a mixed fleet is
   * an honest state, not a bug to normalize away. And it is still a count of ROWS FROM LIVE
   * SOURCES, not of agents verified individually: provenance is a property of the response,
   * so a live response with a stale or mis-joined row still counts here. That is the same
   * provenance-versus-identity distinction as the wrong-region reads this branch fixed.
   */
  liveAgents: number;
  totalGuardrails: number;
  /** Guardrails from a telemetry response that reported `live: true`. See `liveAgents`. */
  liveGuardrails: number;
  totalFrameworks: number;
  /**
   * Pass rate over ASSESSED controls, not the estate. Meaningless without
   * assessedControls / totalControls, so render all three together.
   *
   * `number | null`, and the null is the point: this comes from the compliance POSTURE
   * read, and `assessedControls` comes from the framework list, so the two can disagree
   * about whether anything was measured. It used to fall back to `0`, which rendered
   * "0% of 24 assessed controls pass" — a total-failure verdict — whenever the posture
   * endpoint was the thing that failed. A real 0% still arrives as 0.
   */
  avgCompliancePct: number | null;
  /**
   * Denominator of avgCompliancePct: controls carrying an attestation.
   *
   * `number | null` SINCE 2026-11-20, and the null is the whole point. It was `number`,
   * summed unconditionally over the framework list, so a store-unreachable posture read
   * produced `0` and the consumer rendered "0 of 826 controls assessed" — a measured
   * finding that the estate has never been assessed, made when nothing was read. A real
   * "nothing is attested yet" still arrives as 0, measured. Gate on
   * `compliancePostureWasRead`, never on the posture object being present.
   */
  assessedControls: number | null;
  /**
   * Distinct controls across all frameworks. `number | null` for the same reason as
   * `assessedControls` — it is the OTHER half of that percentage, and publishing the
   * denominator of a withheld figure reasserts the finding the numerator just withheld.
   */
  totalControls: number | null;
  /**
   * How many of assessedControls were set by auto-detection rather than a human.
   * `number | null`: from the same posture read as `avgCompliancePct`, and `?? 0` here
   * claimed "none of these attestations were automated" on a dead read — which is the
   * reassuring direction, since auto-detected attestations are the weaker evidence.
   */
  autoDetectedControls: number | null;
  /**
   * Security Hub findings PLUS risk-register entries.
   *
   * `number | null`, and the null is the point. These are TWO INDEPENDENT sources, so
   * `(securityPosture?.total_findings || 0) + (riskPosture?.total || 0)` silently dropped
   * whichever one failed and presented the remainder as the total — immediately beside a
   * badge truthfully reading "5/7 live sources". The badge and the number disagreed, and
   * the badge was the honest one.
   *
   * Null when NEITHER source answered. When one answered this is a FLOOR: render it with
   * `findingSourcesMeasured`/`findingSourcesTotal` so it cannot be read as a total. A
   * genuinely empty Security Hub plus an empty risk register still reports 0, measured.
   */
  totalFindings: number | null;
  /** Critical subset of `totalFindings`. Same two sources, same floor semantics. */
  criticalFindings: number | null;
  /** How many of the two finding sources (Security Posture, Risk Posture) answered. */
  findingSourcesMeasured: number;
  /** How many were attempted. Shipped so the ratio above is self-describing. */
  findingSourcesTotal: number;
  /**
   * Did at least one source contributing to `totalAgents` ANSWER?
   *
   * ADDED 2026-11-20 because the consumer's only gate on these inventory counts was
   * `liveSourceCount > 0` — an OR across all seven sources, so `0 agents` could render on
   * the strength of the compliance posture read. `totalAgents` is non-nullable (one
   * consumer renders it as a plain count), so the honest statement has to travel beside it
   * rather than inside it.
   *
   * True means the count is a FLOOR, not a total: it sums the sources that answered out of
   * discovery, deployments and the fleet summary. False means no contributing source
   * answered and the `0` is the absence of a read.
   */
  agentInventoryMeasured: boolean;
  /** The same statement for `totalGuardrails`, from the guardrail telemetry read alone. */
  guardrailInventoryMeasured: boolean;
  dataSources: DataSourceInfo[];
  isFullyLive: boolean;
}

export interface UseAgentResourceDataResult {
  loading: boolean;
  error: string | null;
  agents: AgentResourceSummary[];
  guardrails: GuardrailSummary[];
  totalLive: number;
  totalMock: number;
  /**
   * Did each read ANSWER, as opposed to report live data? Kept separate from the
   * `isLive` flags on the rows for the reason the per-source comment in
   * `useAgentResourceData` gives: a payload with `live: false` still returns rows, so
   * "answered" and "live" are different facts and a count needs the first one. Both are
   * false while the fetch is in flight — read `loading` to tell that apart.
   */
  agentsAnswered: boolean;
  guardrailsAnswered: boolean;
  deploymentsAnswered: boolean;
  dataSources: DataSourceInfo[];
  refresh: () => void;
}

export interface UseFrameworkComplianceResult {
  loading: boolean;
  error: string | null;
  frameworks: FrameworkComplianceSummary[];
  posture: CompliancePosture | null;
  isLive: boolean;
  refresh: () => void;
}

/** One independent findings source's contribution. */
export interface FindingSourceContribution {
  /** The source ANSWERED. A genuinely empty Security Hub is `measured: true, total: 0`. */
  measured: boolean;
  total?: number;
  critical?: number;
}

/**
 * Sum findings over the sources that ANSWERED, and report how many did.
 *
 * Exported so the contract is pinned by a test rather than by inspection.
 *
 * `(securityPosture?.total_findings || 0) + (riskPosture?.total || 0)` silently dropped
 * whichever source failed and presented the remainder as a total — immediately beside a
 * badge truthfully reading "5/7 live sources", so the badge and the number disagreed and
 * the badge was the honest one. `|| 0` was doubly wrong here: it also discarded a genuine
 * 0, making a Security Hub that answered "no findings" indistinguishable from one that
 * did not answer.
 *
 * `total`/`critical` are `null` — never 0 — when NOTHING answered, and are a FLOOR
 * whenever `measured < attempted`. `measured + unmeasured == attempted`.
 */
export function sumFindingsOverMeasured(
  sources: FindingSourceContribution[],
): { total: number | null; critical: number | null; measured: number; attempted: number } {
  const measured = sources.filter(s => s.measured);
  const sum = (pick: (s: FindingSourceContribution) => number | undefined) =>
    measured.length === 0 ? null : measured.reduce((n, s) => n + (pick(s) ?? 0), 0);
  return {
    total: sum(s => s.total),
    critical: sum(s => s.critical),
    measured: measured.length,
    attempted: sources.length,
  };
}

export interface UseReportsDataSummaryResult {
  loading: boolean;
  error: string | null;
  summary: ReportsDataSummary;
  refresh: () => void;
}

// ============================================================================
// Helper Functions
// ============================================================================

// inferRiskTier() was removed here. It classified an agent's governance risk tier by
// substring-matching its name ('trading' -> critical, 'customer' -> high, 'internal' ->
// medium, anything else -> low). A tier guessed from a name is not an assessment, and the
// fall-through handed the most permissive tier to every agent whose name matched nothing.
/**
 * Region from an ARN's 4th colon-separated field (arn:partition:service:REGION:acct:...).
 * Returns undefined for a missing or malformed ARN rather than guessing a default.
 */
function regionFromArn(arn?: string | null): string | undefined {
  const parts = (arn || '').split(':');
  return parts.length > 3 && parts[3] ? parts[3] : undefined;
}

function extractBusinessUnit(agent: AwsDiscoveredAgent): string {
  const name = (agent.name || '').toLowerCase();
  if (name.includes('underwriting') || name.includes('claims')) return 'Insurance';
  if (name.includes('customer') || name.includes('support')) return 'Customer Experience';
  if (name.includes('internal') || name.includes('hr')) return 'Corporate Services';
  if (name.includes('trading') || name.includes('risk')) return 'Trading';
  return 'General';
}

function mapDiscoveredAgentToSummary(
  agent: AwsDiscoveredAgent,
  guardrailTelemetry: AwsGuardrailSummary[],
  sourceLive: boolean,
): AgentResourceSummary {
  // THERE IS NO KEY THAT JOINS A BEDROCK GUARDRAIL TO AN AGENT, so this mapper no longer
  // pretends there is. What stood here was:
  //
  //     guardrailTelemetry.filter(g =>
  //       g.name.toLowerCase().includes((agent.name || '').toLowerCase().slice(0, 10)))
  //
  // — a case-insensitive substring match of the agent's first TEN CHARACTERS against the
  // guardrail's name, feeding four published fields: `guardrailCount`, `guardrailIds`,
  // `invocations24h` and `interventionRate`. The last two are the serious ones: a false
  // link does not merely miscount, it attributes ANOTHER agent's guardrail invocations and
  // intervention rate to this one, per agent, under a live badge.
  //
  // MEASURED AGAINST THIS ACCOUNT, 2026-11-12 — and the measurement is why this is a
  // deletion rather than a tightening:
  //   * 7 guardrails (`FSI-Best-Practice-Guardrail`, `DDQ-Agent-Financial-Services-
  //     Guardrail`, `SampleGuardRail`, …) and 38 agents (`agenticdetectiveprobe_*`,
  //     `regulatory_*`, …). The predicate produces **0 links**. Not "few" — zero. So every
  //     agent already reported `guardrailCount: 0`, which read as "this agent has no
  //     guardrail" when the truth was "this join never fires".
  //   * An exact-name join also produces 0, so the substring was not papering over a
  //     near-miss; the two namespaces are simply unrelated.
  //   * The collision substrate is real even so: **two 10-char prefixes are shared by two
  //     agents each** — `agenticdet` (`agenticdetectiveprobe_telemetryprobe` and
  //     `…probe311`) and `regulatory` (`regulatory_intelligence` and `regulatory_qa`). Name
  //     one guardrail `agenticdetective-guard` and both agents claim its interventions.
  //   * And `''.slice(0, 10)` is `''` while `'anything'.includes('')` is `true` in JS, so a
  //     single nameless agent would link to ALL 7 guardrails. There are 0 empty names
  //     today, which makes it a landmine rather than a live fault.
  //
  // All four fields now take their already-correct `undefined` arms, which this file's
  // sibling mapper at `deploymentToSummary` has always used for exactly this reason —
  // see the note on `guardrailCount?: number`: "a 0 here would state the agent has none".
  // Restoring a real linkage needs a join key (an agent's guardrail configuration is
  // readable per-agent via `GetAgent.guardrailConfiguration` for CLASSIC agents only),
  // which is a backend change, not a predicate tweak.
  const linkedGuardrails: typeof guardrailTelemetry = [];
  const measuredGuardrails: typeof guardrailTelemetry = [];

  const status = (agent.status || '').toLowerCase();

  return {
    agentId: agent.id,
    agentName: agent.name || `Agent ${agent.id}`,
    // The discovered-agent summary carries no ARN; leave undefined.
    agentArn: undefined,
    status: status === 'prepared' ? 'active' :
            status === 'creating' ? 'creating' :
            status === 'failed' ? 'failed' : 'inactive',
    // Not guessed. See the note on RiskTier in AgentResourceInventory.tsx: this used to call
    // inferRiskTier(), which substring-matched the agent's name and defaulted to 'low'.
    riskTier: 'unassessed',
    provider: 'AWS',
    // Parsed from the agent's own ARN rather than assumed. This used to be a hardcoded
    // 'us-east-1' for every agent, which is wrong on any account whose agents live
    // elsewhere - and this platform's control plane and governed resources are in
    // different regions. AgentCore runtimes carry agentRuntimeArn (account id masked
    // server-side, region intact); classic Bedrock Agent summaries carry no ARN, so those
    // stay undefined and render as unknown rather than as the home region.
    region: regionFromArn(agent.arn),
    framework: 'Bedrock AgentCore',
    businessUnit: extractBusinessUnit(agent),
    owner: undefined,
    // No created_at on the summary; updated_at is the only timestamp available.
    createdAt: agent.updated_at || undefined,
    lastInvoked: agent.updated_at || undefined,
    // Carried from the discovery response's own `live` flag, not hardcoded. This used to be
    // a literal `true`, which made `liveAgents === totalAgents` structurally true and turned
    // "36 of 36 live" into a restatement of the row count. It happened to be honest only
    // because this endpoint returns zero rows when it is not live - a property of that
    // endpoint, not of this mapper.
    isLive: sourceLive,

    // `undefined`, NOT `linkedGuardrails.length`. With the join removed that expression
    // would be a literal 0, and this field's own declaration says why that is the wrong
    // value: "a 0 here would state the agent has none". Unmeasured is the honest reading —
    // AVA cannot currently tell which guardrails apply to a given agent.
    guardrailCount: undefined,
    // `policyCount: 1` asserted a "default AgentCore policy" that nothing verified. No
    // discovery call reports policy engines per agent, so this is not retrieved.
    policyCount: undefined,
    // knowledge_bases / action_groups are not exposed on the discovered-agent summary.
    // undefined, not 0: 0 would state the agent has none.
    knowledgeBaseCount: undefined,
    actionGroupCount: undefined,

    // These are GUARDRAIL figures, and only for guardrails linked to this agent. With no
    // linked guardrail there is nothing to report, and the previous 0 read as measured
    // silence (zero traffic, zero interventions) rather than as no source.
    //
    // Narrowed to the guardrails that actually HAVE metrics. The discriminator is
    // `has_metrics`, not nullishness: `invocations` and `intervention_rate_pct` are both
    // required `number` on `AwsGuardrailSummary`, so the previous `|| 0` was a no-op in
    // both type and value and hid nothing — but the backend reports 0 for a guardrail
    // CloudWatch published no datapoints for, and `has_metrics: false` is how it says so
    // (the response even carries a `guardrails_with_metrics` count).
    //
    // For `interventionRate` that mattered twice over, because it is a MEAN: an unmeasured
    // guardrail contributed 0 to the numerator and its full weight to the denominator, so
    // each one dragged the agent's intervention rate toward zero by exactly the amount
    // nobody measured. An agent with one intervening guardrail and three unmeasured ones
    // reported a quarter of its real rate.
    //
    // A guardrail that genuinely intervened zero times still has `has_metrics: true` and
    // still contributes its measured 0.
    invocations24h: measuredGuardrails.length > 0
      ? measuredGuardrails.reduce((acc, g) => acc + g.invocations, 0)
      : undefined,
    errorRate: undefined,
    interventionRate: measuredGuardrails.length > 0
      ? measuredGuardrails.reduce((acc, g) => acc + g.intervention_rate_pct, 0) / measuredGuardrails.length
      : undefined,
    latencyP99: undefined,

    guardrailIds: linkedGuardrails.map(g => g.guardrail_id),
    knowledgeBaseIds: [],
    actionGroupIds: [],
  };
}

function mapDeploymentToSummary(deployment: Deployment, sourceLive: boolean): AgentResourceSummary {
  return {
    agentId: `deploy-${deployment.deployment_id}`,
    agentName: deployment.deployment_name || `Deployment ${deployment.deployment_id}`,
    agentArn: undefined,
    status: deployment.status === 'deployed' ? 'active' :
            deployment.status === 'deploying' ? 'creating' :
            deployment.status === 'failed' ? 'failed' : 'inactive',
    // A deployment record carries no risk assessment either; 'medium' was a placeholder.
    riskTier: 'unassessed',
    provider: 'AWS',
    // undefined, not 'us-east-1', when the record carries no region. A hardcoded default is
    // the exact defect this branch exists to remove: this platform's control plane and its
    // governed fleet are in different regions, so a guessed region is wrong roughly as often
    // as it is right, and it renders identically to a measured one. The sibling mapper above
    // takes the same position for agents with no ARN.
    region: deployment.aws_region || undefined,
    framework: deployment.template_id?.includes('strands') ? 'Strands' :
               deployment.template_id?.includes('langgraph') ? 'LangGraph' : 'Bedrock AgentCore',
    businessUnit: 'AVA Deployments',
    owner: deployment.created_by,
    createdAt: deployment.created_at,
    lastInvoked: deployment.updated_at,
    isLive: sourceLive,

    // undefined, not 0, for every count and rate below. A deployment record describes what was
    // deployed; it carries no guardrail binding, no policy engine, and no telemetry. Reporting
    // 0 asserts a measurement that was never taken - and 0 errors / 0 latency reads as a
    // perfectly healthy agent rather than as an unmonitored one, which is the more dangerous
    // direction to be wrong in. The sibling mapper above already takes this position.
    guardrailCount: undefined,
    policyCount: undefined,
    knowledgeBaseCount: undefined,
    actionGroupCount: undefined,

    invocations24h: undefined,
    errorRate: undefined,
    interventionRate: undefined,
    latencyP99: undefined,

    guardrailIds: [],
    knowledgeBaseIds: [],
    actionGroupIds: [],
  };
}

// ============================================================================
// Hooks
// ============================================================================

/**
 * Fetches and aggregates agent resource data from all live sources
 */
export function useAgentResourceData(): UseAgentResourceDataResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [discoveredAgents, setDiscoveredAgents] = useState<AwsDiscoveredAgent[]>([]);
  const [guardrailTelemetry, setGuardrailTelemetry] = useState<AwsGuardrailSummary[]>([]);
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [dataSources, setDataSources] = useState<DataSourceInfo[]>([]);
  // Each source's own provenance, kept per-source rather than collapsed into one flag: a row
  // is live if and only if the endpoint that produced THAT row said so. Collapsing them is how
  // a seeded row inherits a sibling endpoint's Live badge.
  const [agentsLive, setAgentsLive] = useState(false);
  const [guardrailsLive, setGuardrailsLive] = useState(false);
  const [deploymentsLive, setDeploymentsLive] = useState(false);
  // ANSWERED is a different question from LIVE and needs its own three flags. A response
  // with `live: false` still carries rows, so a row COUNT is measured whenever the read
  // answered at all; only a thrown read makes the count an absence. Collapsing these into
  // the `*Live` flags above would withhold a real seeded inventory count, and collapsing
  // them into ONE flag would let a working guardrail read vouch for a dead agent read.
  const [agentsAnswered, setAgentsAnswered] = useState(false);
  const [guardrailsAnswered, setGuardrailsAnswered] = useState(false);
  const [deploymentsAnswered, setDeploymentsAnswered] = useState(false);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    const sources: DataSourceInfo[] = [];

    try {
      // Fetch discovered agents from AgentCore
      let agentData: AwsDiscoveredAgent[] = [];
      let agentsAreLive = false;
      // Set to true only on the success path; a throw leaves it false. Declared beside
      // `agentsAreLive` so the two cannot drift.
      let agentsDidAnswer = false;
      try {
        const response = await governAgentCoreApi.agents();
        agentData = response.agents || [];
        agentsAreLive = !!response.live;
        agentsDidAnswer = true;
        sources.push({
          name: 'Bedrock Agents',
          status: response.live ? 'live' : 'mock',
          lastFetched: new Date().toISOString(),
          recordCount: agentData.length,
        });
      } catch (e) {
        agentsAreLive = false;
        sources.push({
          name: 'Bedrock Agents',
          status: 'error',
          lastFetched: null,
          // `null`, not 0: the read threw, so no record count exists. A 0 on an `error`
          // row is a count nobody took, and it is identical to the 0 a reachable-but-empty
          // source legitimately reports.
          recordCount: null,
          error: e instanceof Error ? e.message : 'Unknown error',
        });
      }

      // Fetch guardrail telemetry
      let guardrailData: AwsGuardrailSummary[] = [];
      let guardrailsAreLive = false;
      let guardrailsDidAnswer = false;
      try {
        const response = await governGuardrailsApi.telemetry(30);
        guardrailData = response.guardrails || [];
        guardrailsAreLive = !!response.live;
        guardrailsDidAnswer = true;
        sources.push({
          name: 'Bedrock Guardrails',
          status: response.live ? 'live' : 'mock',
          lastFetched: new Date().toISOString(),
          recordCount: guardrailData.length,
        });
      } catch (e) {
        guardrailsAreLive = false;
        sources.push({
          name: 'Bedrock Guardrails',
          status: 'error',
          lastFetched: null,
          recordCount: null, // see the Bedrock Agents error arm above
          error: e instanceof Error ? e.message : 'Unknown error',
        });
      }

      // Fetch AVA deployments
      let deploymentData: Deployment[] = [];
      let deploymentsAreLive = false;
      try {
        const response = await deploymentsApi.list();
        deploymentData = response || [];
        // A successful read of the deployments table is live data even when it returns nothing.
        // This used to be `deploymentData.length > 0 ? 'live' : 'mock'`, which reported an
        // empty-but-reachable store as seeded - the opposite of the truth, and it labelled a
        // real "you have no deployments yet" as demo content. Failures throw and land in the
        // catch below as 'error', so reaching this line at all means the store answered.
        deploymentsAreLive = true;
        sources.push({
          name: 'AVA Deployments',
          status: 'live',
          lastFetched: new Date().toISOString(),
          recordCount: deploymentData.length,
        });
      } catch (e) {
        deploymentsAreLive = false;
        sources.push({
          name: 'AVA Deployments',
          status: 'error',
          lastFetched: null,
          recordCount: null, // see the Bedrock Agents error arm above
          error: e instanceof Error ? e.message : 'Unknown error',
        });
      }

      setDiscoveredAgents(agentData);
      setGuardrailTelemetry(guardrailData);
      setDeployments(deploymentData);
      setDataSources(sources);
      setAgentsLive(agentsAreLive);
      setGuardrailsLive(guardrailsAreLive);
      setDeploymentsLive(deploymentsAreLive);
      setAgentsAnswered(agentsDidAnswer);
      setGuardrailsAnswered(guardrailsDidAnswer);
      // The deployments read has no `live` flag of its own, so answering IS its liveness
      // (see the comment on the success path above). The two flags are deliberately not
      // merged: `deploymentsAreLive` is a claim about the data, this one about the call.
      setDeploymentsAnswered(deploymentsAreLive);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to fetch data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const agents = useMemo(() => {
    const agentSummaries: AgentResourceSummary[] = [];

    // Map discovered agents
    discoveredAgents.forEach(agent => {
      agentSummaries.push(mapDiscoveredAgentToSummary(agent, guardrailTelemetry, agentsLive));
    });

    // Map deployments (filter out duplicates by name)
    const existingNames = new Set(agentSummaries.map(a => a.agentName.toLowerCase()));
    deployments.forEach(deployment => {
      const name = (deployment.deployment_name || '').toLowerCase();
      if (!existingNames.has(name)) {
        agentSummaries.push(mapDeploymentToSummary(deployment, deploymentsLive));
        existingNames.add(name);
      }
    });

    return agentSummaries;
  }, [discoveredAgents, guardrailTelemetry, deployments, agentsLive, deploymentsLive]);

  const guardrails = useMemo((): GuardrailSummary[] => {
    return guardrailTelemetry.map(g => ({
      guardrailId: g.guardrail_id,
      name: g.name,
      version: g.version,
      status: g.status,
      invocations: g.invocations,
      interventions: g.interventions,
      interventionRate: g.intervention_rate_pct,
      hasMetrics: g.has_metrics,
      // The telemetry response's own flag, not a literal. See mapDiscoveredAgentToSummary.
      isLive: guardrailsLive,
      linkedAgentCount: agents.filter(a => a.guardrailIds.includes(g.guardrail_id)).length,
    }));
  }, [guardrailTelemetry, agents, guardrailsLive]);

  const totalLive = agents.filter(a => a.isLive).length;
  const totalMock = agents.length - totalLive;

  return {
    loading,
    error,
    agents,
    guardrails,
    totalLive,
    totalMock,
    agentsAnswered,
    guardrailsAnswered,
    deploymentsAnswered,
    dataSources,
    refresh: fetchData,
  };
}

/**
 * Fetches live compliance data across all frameworks
 */
export function useFrameworkCompliance(): UseFrameworkComplianceResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [posture, setPosture] = useState<CompliancePosture | null>(null);
  const [isLive, setIsLive] = useState(false);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const response = await complianceApi.getPosture();
      setPosture(response);
      // TWO INDEPENDENT CONDITIONS, AND ONLY THE SECOND WAS CHECKED.
      //
      // Honesty gate 1 (new): did the attestation store answer at all? The route fails
      // open into an empty in-memory dict, so every count below can be 0 because nothing
      // was read. `compliancePostureWasRead` asks the payload's own `live`.
      //
      // Honesty gate 2 (original): posture alone (every control not_started) is not live
      // compliance data. Only mark live when at least one control carries a real
      // attestation (pass/in-progress/fail).
      //
      // Gate 2 alone happened to hold the badge honest, because a dead read produces no
      // attestations either — but only by coincidence of the degrade shape, and it is NOT
      // the test the derived figures in `useReportsDataSummary` need. Those read `posture`
      // directly and never saw either gate.
      const hasAttestedData = response.frameworks.some(
        f => f.pass_count + f.in_progress_count + f.fail_count > 0
      );
      setIsLive(compliancePostureWasRead(response) && hasAttestedData);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to fetch compliance data');
      setIsLive(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const frameworks = useMemo((): FrameworkComplianceSummary[] => {
    if (!posture?.frameworks) return [];

    // Deduplicate by framework NAME.
    //
    // The posture endpoint iterates every key of the backend's FRAMEWORK_META, and that dict
    // registers alias ids for three frameworks it already holds - measured against the live
    // endpoint 2026-10-22: 'osfi-e-23' + 'osfi-e23' (both "OSFI E-23", 26 controls each),
    // 'naic-model-bulletin' + 'naic-ai' (both "NAIC", 74), and 'colorado-sb-205' +
    // 'colorado-ai-act' (both "Colorado AI", 6). Mapping 1:1 made every consumer count those
    // three twice, so the Live-badged cards reported 18 frameworks / 932 controls against a
    // real distinct estate of 15 / 826.
    //
    // Name is the dedup key rather than id precisely because the ids are what diverge. The
    // first occurrence wins, and its id is kept as canonical so existing deep links and the
    // attestation endpoints keep resolving.
    //
    // This makes the backend's two `name` strings for an alias pair a load-bearing invariant,
    // not a cosmetic detail: if 'naic-model-bulletin' and 'naic-ai' are ever given DIFFERENT
    // display names, they stop colliding here and the double-count silently returns. That
    // invariant used to rest on a comment asking future editors to rename both spellings
    // together. It is now STRUCTURAL: each alias entry in FRAMEWORK_META is a copy of its
    // canonical entry (built from FRAMEWORK_ALIAS_TO_CANONICAL), so the two cannot be given
    // different names, and backend/tests/test_govern_compliance_catalog.py asserts it.
    //
    // The per-framework counts above are also no longer hand-written on the backend: they
    // are derived from COMPLIANCE_CENTER_FRAMEWORKS via
    // backend/src/data/compliance_catalog.json, so `total_controls` here and the checklist
    // the Compliance Center renders are one number (826). They disagreed until 2026-10-22,
    // when this side read 826 and the API said 301.
    const seen = new Map<string, FrameworkComplianceSummary>();
    for (const f of posture.frameworks) {
      const key = (f.framework_name || f.framework_id).trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.set(key, {
        frameworkId: f.framework_id,
        frameworkName: f.framework_name,
        totalControls: f.total_controls,
        passCount: f.pass_count,
        inProgressCount: f.in_progress_count,
        failCount: f.fail_count,
        notStartedCount: f.not_started_count,
        coveragePct: f.coverage_pct,
        isLive,
        lastUpdated: f.last_updated,
      });
    }
    return [...seen.values()];
  }, [posture, isLive]);

  return {
    loading,
    error,
    frameworks,
    posture,
    isLive,
    refresh: fetchData,
  };
}

/**
 * Aggregates all data sources into a summary for the reports dashboard
 */
export function useReportsDataSummary(): UseReportsDataSummaryResult {
  const agentData = useAgentResourceData();
  const complianceData = useFrameworkCompliance();

  const [securityPosture, setSecurityPosture] = useState<AwsSecurityPostureResponse | null>(null);
  const [riskPosture, setRiskPosture] = useState<AwsRiskPostureResponse | null>(null);
  const [fleetSummary, setFleetSummary] = useState<FleetSummaryResponse | null>(null);

  const fetchAdditionalData = useCallback(async () => {
    try {
      const [security, risk, fleet] = await Promise.all([
        governSecurityApi.posture().catch(() => null),
        governRiskPostureApi.securityHub().catch(() => null),
        governFleetApi.summary().catch(() => null),
      ]);

      setSecurityPosture(security);
      setRiskPosture(risk);
      setFleetSummary(fleet);
    } catch (e) {
      // Silently fail - these are supplementary data sources
    }
  }, []);

  useEffect(() => {
    fetchAdditionalData();
  }, [fetchAdditionalData]);

  const summary = useMemo((): ReportsDataSummary => {
    const allDataSources: DataSourceInfo[] = [
      ...agentData.dataSources,
      {
        name: 'Compliance Frameworks',
        status: complianceData.isLive ? 'live' : 'mock',
        lastFetched: new Date().toISOString(),
        recordCount: complianceData.frameworks.length,
      },
      // THE THREE `|| 0` COUNTS BELOW ARE `null` ON A NON-LIVE PAYLOAD. Each sat directly
      // beside a `status` that DID read the payload's own `live`, so the row made two
      // statements about the same read and only one of them was honest. `|| 0` also
      // discards a genuine measured 0 (an account with no findings), which is the second
      // half of the doctrine on this operator.
      {
        name: 'Security Posture',
        status: securityPosture?.live ? 'live' : 'mock',
        lastFetched: securityPosture ? new Date().toISOString() : null,
        recordCount: securityPosture?.live ? securityPosture.sources_total : null,
      },
      {
        name: 'Risk Posture',
        status: riskPosture?.live ? 'live' : 'mock',
        lastFetched: riskPosture ? new Date().toISOString() : null,
        recordCount: riskPosture?.live ? riskPosture.total : null,
      },
      {
        name: 'Fleet Summary',
        status: fleetSummary?.live ? 'live' : 'mock',
        lastFetched: fleetSummary ? new Date().toISOString() : null,
        recordCount: fleetSummary?.live ? fleetSummary.summary.total : null,
      },
    ];

    const liveSourceCount = allDataSources.filter(s => s.status === 'live').length;
    const isFullyLive = liveSourceCount === allDataSources.length;

    // ── THE COMPLIANCE FIGURES, ALL FOUR GATED ON ONE PREDICATE ──
    //
    // WHAT WAS WRONG. `avgCompliancePct` was gated on `complianceData.posture` being
    // PRESENT, and `totalControls` / `assessedControls` on nothing at all. The posture
    // route fails open: with the attestation table unreachable it serves an empty
    // in-memory store, so `overall_coverage_pct` and every per-framework attestation count
    // are 0 while `total_controls` keeps coming from the static framework metadata. The
    // consumer's "nothing measured" arm therefore rendered
    // "— compliance (0 of 826 controls assessed)" — and that parenthetical is a MEASURED
    // CLAIM that the estate has never been assessed, published off a failed read, under a
    // Live badge borrowed from six unrelated sources.
    //
    // `null` for all four, so the consumer cannot print a denominator either. The server's
    // own note on that degrade ends "Do not render any percentage derived from these
    // counts"; the denominator is the other half of the same percentage.
    const postureRead = compliancePostureWasRead(complianceData.posture);

    const avgCompliancePct = postureRead && complianceData.posture
      ? Math.round(complianceData.posture.overall_coverage_pct)
      : null;

    // Derive the denominator from the deduplicated framework list rather than
    // posture.total_controls, so the figure stays correct whether or not the server has
    // already excluded the alias framework ids. "Assessed" matches the server's own
    // definition exactly: pass + in-progress + fail (i.e. everything not not-started).
    const totalControls = postureRead
      ? complianceData.frameworks.reduce((n, f) => n + f.totalControls, 0)
      : null;
    const assessedControls = postureRead
      ? complianceData.frameworks.reduce(
          (n, f) => n + f.passCount + f.inProgressCount + f.failCount,
          0,
        )
      : null;

    // The invariant behind the paragraph above, now checked instead of assumed.
    //
    // Two independent definitions of "assessed" have to agree: the server's `total_assessed`
    // and the sum recomputed here. They can only diverge if the server starts counting a
    // status this sum does not (or stops registering an alias id, changing what dedup drops).
    // Silent divergence is the failure mode that matters, because the number keeps rendering
    // and simply becomes wrong - so the mismatch is surfaced rather than reconciled. The
    // deduplicated local value is kept deliberately: it is correct whether or not the server
    // has excluded the alias framework ids, and this hook is the only consumer that dedups.
    // `assessedControls !== null` is part of the condition now: on an unread posture the
    // derived value is deliberately absent, and comparing `undefined !== null` would have
    // fired this warning on every degrade — a reconciliation alarm about two numbers that
    // do not exist.
    const serverAssessed = complianceData.posture?.total_assessed;
    if (assessedControls !== null && serverAssessed !== undefined && serverAssessed !== assessedControls) {
      console.warn(
        `[useReportsDataSummary] assessed-control count disagrees with the server: ` +
        `derived ${assessedControls} vs total_assessed ${serverAssessed}. ` +
        `Rendering the derived value (it excludes alias framework ids). ` +
        `One of the two definitions of "assessed" has changed - reconcile before trusting ` +
        `avgCompliancePct, which uses this as its denominator.`
      );
    }

    // ── Findings: summed over the sources that ANSWERED, with the count ──
    //
    // Three buckets, not two. Each source is measured (it answered — possibly with a real
    // zero) or unmeasured (it did not, and contributes NOTHING rather than 0).
    // `measured + unmeasured == 2`, and the totals are null only when both are unmeasured.
    //
    // `|| 0` was the dangerous form here for the extra reason named in the doctrine: on a
    // nullable numeric it also discards a genuine 0. A Security Hub that answered "no
    // findings" was treated identically to a Security Hub that did not answer at all.
    //
    // `measured` NOW READS EACH PAYLOAD'S OWN `live`, NOT ITS PRESENCE. It was
    // `!!securityPosture` / `!!riskPosture`, which is request fulfilment — and both
    // responses carry a real `live` that the data-source rows above read three lines
    // earlier. `/govern/security/posture` publishes `sources_live` / `sources_total` and
    // sets `live` from them, so `live: false` means NO security source answered and
    // `total_findings: 0` is a quantity nobody measured. Under the old test that 0 was
    // counted as a measured contribution AND `findingSourcesMeasured` reported 2 of 2, so
    // the consumer printed a flat "0 security & risk findings" with no floor marker — the
    // one state where the `≥` prefix exists precisely to say the number is incomplete.
    // The three-bucket shape was already right; it was pointed at the wrong fact.
    const findings = sumFindingsOverMeasured([
      { measured: !!securityPosture?.live, total: securityPosture?.total_findings, critical: securityPosture?.critical },
      { measured: !!riskPosture?.live, total: riskPosture?.total, critical: riskPosture?.critical },
    ]);

    return {
      // `??`-style guards, not `||`: `agentData.agents.length || fleetSummary...` treated a
      // measured-empty agent list as a failed read and walked on to a second source, then
      // to 0. An account with genuinely no agents now reports 0 from the first source that
      // answered, and only falls through when the list is actually absent.
      //
      // THE FALLBACK NOW READS THE FALLBACK SOURCE'S OWN `live`. It was
      // `fleetSummary?.summary.total ?? 0`, which took the count out of a payload whose
      // `live` the row above checks three lines earlier and this expression ignored — a
      // degraded `/fleet/summary` returns `summary.total: 0`, so the fleet fallback
      // published the same 0 the `?? 0` tail would have, with no way for the consumer to
      // tell a read failure from an empty fleet. `?? 0` is kept as the terminal arm
      // because this field is non-nullable and ~1 consumer renders it as a plain inventory
      // count; the consumer gates it on the source census instead.
      totalAgents: agentData.agents.length > 0
        ? agentData.agents.length
        : (fleetSummary?.live ? fleetSummary.summary.total : null) ?? 0,
      liveAgents: agentData.totalLive,
      totalGuardrails: agentData.guardrails.length,
      liveGuardrails: agentData.guardrails.filter(g => g.isLive).length,
      totalFrameworks: complianceData.frameworks.length,
      avgCompliancePct,
      assessedControls,
      totalControls,
      // `postureRead`, not `complianceData.posture` — presence of the object was never
      // evidence the store answered. This figure is the WEAKER-evidence disclosure (how
      // many attestations a probe set rather than a human), so a fabricated 0 reads as
      // "none of these were automated", which is the reassuring direction.
      autoDetectedControls: postureRead && complianceData.posture
        ? complianceData.posture.auto_detected_count ?? 0
        : null,
      totalFindings: findings.total,
      criticalFindings: findings.critical,
      findingSourcesMeasured: findings.measured,
      findingSourcesTotal: findings.attempted,
      // Each flag names ONLY the sources that feed its own count. `totalAgents` draws on
      // discovery, the deployments table and the fleet summary, so any one of the three
      // answering makes the number a floor rather than an absence; `totalGuardrails` comes
      // from the telemetry read alone and must not borrow the others' liveness.
      agentInventoryMeasured:
        agentData.agentsAnswered || agentData.deploymentsAnswered || !!fleetSummary?.live,
      guardrailInventoryMeasured: agentData.guardrailsAnswered,
      dataSources: allDataSources,
      isFullyLive,
    };
  }, [agentData, complianceData, securityPosture, riskPosture, fleetSummary]);

  const refresh = useCallback(() => {
    agentData.refresh();
    complianceData.refresh();
    fetchAdditionalData();
  }, [agentData, complianceData, fetchAdditionalData]);

  return {
    loading: agentData.loading || complianceData.loading,
    error: agentData.error || complianceData.error,
    summary,
    refresh,
  };
}
