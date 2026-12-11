/**
 * fleetRiskHeatmap — the Fleet Risk Overview's per-agent scoring, and its DENOMINATORS.
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * `computeRiskHeatmapFromAgents` lived module-private inside `FleetOverview.tsx`, which
 * is a 3k-line component. Nothing could assert a VALUE from it without rendering the
 * whole page, and `tsc` cannot catch either of the defects below — a slice that hides its
 * denominator and a string comparison that can never match are both type-correct.
 *
 * DEFECT 1 — TWO UNDISCLOSED SLICE DENOMINATORS OVER A 38-AGENT FLEET
 * -------------------------------------------------------------------
 * The heatmap was `agents.slice(0, 12)` and the ranking `.slice(0, 10)`, and the KPI strip
 * then rendered `{totalUseCases} cases` and `{goCount} GO` off the TWELVE and
 * `{avgRiskScore} avg` off the TOP TEN BY SCORE — all three beside a badge whose text
 * explicitly claims "Live agent inventory from AWS Bedrock + AgentCore". The caption under
 * the grid affirmatively printed "Showing top 8 of 12 use cases" on an estate of 38.
 *
 * An average over the top ten BY SCORE is not an average; it is the mean of the worst
 * decile presented as the fleet's. So this module returns the fleet-wide mean AND the
 * sliced one, each with its own `*Of` denominator, and the caller prints both.
 *
 * DEFECT 2 — A BRANCH THAT CANNOT MATCH
 * -------------------------------------
 * `agent.platform === 'agentcore'` — the backend emits `'agentcore-runtime'`
 * (`services/govern_agentcore_service.py:1841`, and `client.ts:12966` documents the two
 * legal values as `bedrock-agent | agentcore-runtime`). So every AgentCore runtime fell
 * through to the `: 50` UNKNOWN-PLATFORM baseline. That is load-bearing, not cosmetic:
 * correcting the one string moves the rendered figures measurably (the baseline drops
 * 50 -> 40 for 31 of 38 agents), which is why the comparison is now against an exported
 * constant that the gate asserts against the value `client.ts` documents. A branch that
 * cannot match is the same defect class as a gate that cannot fail.
 *
 * WHAT THIS MODULE IS NOT
 * -----------------------
 * The scores are a HEURISTIC over the agent's platform, status and NAME HASH. They are
 * not a risk measurement and nothing here pretends otherwise — the caller renders a
 * `MockDataBadge integration="Per-category risk scoring"` beside the Live inventory
 * badge for exactly this reason. The name hash reuses the fabricated-evidence shape the
 * AGENTSEC05 assessment flagged, so `SCORING_IS_ILLUSTRATIVE` is exported for any
 * surface that needs to say so in words.
 */

/** The five columns, in the order `computeAgentRiskScores` returns them. */
export const RISK_CATEGORIES = [
  'Regulatory',
  'Data Privacy',
  'Ethical/Bias',
  'Model Reliability',
  'Autonomous Decision',
] as const;

/**
 * The two platform literals the backend actually emits.
 *
 * Named constants, not inline strings, because the inline `'agentcore'` was wrong for as
 * long as it existed and no type or test could see it. `client.ts` documents these as the
 * only two legal values of `AwsDiscoveredAgent.platform`.
 */
export const PLATFORM_AGENTCORE = 'agentcore-runtime';
export const PLATFORM_BEDROCK_AGENT = 'bedrock-agent';

/** Baselines by platform. The third arm is the honest "platform not recognised" case. */
export const PLATFORM_BASE_RISK = {
  [PLATFORM_BEDROCK_AGENT]: 30,
  [PLATFORM_AGENTCORE]: 40,
  unknown: 50,
} as const;

export const SCORING_IS_ILLUSTRATIVE =
  'Per-category scores are a heuristic over the agent\'s platform, deployment status and '
  + 'a hash of its name. No AWS API publishes a per-agent, per-category risk score, so '
  + 'these are illustrative and the GO / CONDITIONAL GO / NO GO chips derived from them '
  + 'are not governance decisions. The agent INVENTORY (names, count, status) is live.';

export interface RiskAgent {
  id: string;
  name: string;
  status: string;
  platform: string;
}

export function platformBaseRisk(platform: string): number {
  if (platform === PLATFORM_BEDROCK_AGENT) return PLATFORM_BASE_RISK[PLATFORM_BEDROCK_AGENT];
  if (platform === PLATFORM_AGENTCORE) return PLATFORM_BASE_RISK[PLATFORM_AGENTCORE];
  return PLATFORM_BASE_RISK.unknown;
}

function statusModifier(status: string): number {
  if (status === 'CREATING' || status === 'UPDATING') return 20;
  if (status === 'FAILED' || status === 'DELETING') return 40;
  if (status === 'PREPARED' || status === 'NOT_PREPARED') return 15;
  return 0;
}

export function computeAgentRiskScores(agent: RiskAgent): number[] {
  const baseRisk = platformBaseRisk(agent.platform);
  const mod = statusModifier(agent.status);
  const nameHash = agent.name.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
  const variance = (category: number) => ((nameHash * (category + 1)) % 30) - 15;
  const clamp = (n: number) => Math.max(0, Math.min(100, n));
  return [
    clamp(baseRisk + mod + variance(0)),
    clamp(baseRisk + mod + variance(1) + 10),
    clamp(baseRisk + mod + variance(2) - 5),
    clamp(baseRisk + mod + variance(3)),
    clamp(baseRisk + mod + variance(4) + 5),
  ];
}

export function computeGoNoGo(scores: number[]): string {
  const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
  if (avg >= 70) return 'NO GO';
  if (avg >= 50) return 'CONDITIONAL GO';
  return 'GO';
}

export interface HeatmapRow {
  useCaseId: string;
  name: string;
  scores: number[];
  goNoGo: string;
}

export interface RankingRow {
  useCaseId: string;
  name: string;
  riskScore: number;
  status: string;
}

export interface FleetRiskModel {
  /** The heatmap rows actually rendered — capped. */
  heatmap: HeatmapRow[];
  /** The ranking rows actually rendered — capped, and sorted by score DESCENDING. */
  topRisky: RankingRow[];
  /** Agents the model was built over. THE denominator for every count below. */
  fleetTotal: number;
  /**
   * Mean score over the WHOLE fleet. The KPI strip used to render the mean of `topRisky`,
   * i.e. the mean of the worst ten, and label it `avg` beside a live-inventory badge.
   * null only when the fleet is empty.
   */
  avgRiskScoreFleet: number | null;
  /** Mean over the rendered ranking slice. Kept, but never again labelled "avg" alone. */
  avgRiskScoreRanked: number | null;
  /** GO / CONDITIONAL GO / NO GO over the WHOLE fleet, not over the heatmap slice. */
  goCountFleet: number;
  conditionalCountFleet: number;
  noGoCountFleet: number;
  /**
   * The four risk bands over the WHOLE fleet. They partition it:
   * `critical + (high - critical) + medium + low === fleetTotal`, asserted by the gate.
   *
   * `highRiskCountFleet` is CUMULATIVE (>= 50, so it includes critical) because the KPI
   * strip's "critical" chip and the Risk Distribution card's "High (50-74)" row are
   * derived from it by subtraction — exactly as the card already did. The other three are
   * disjoint. Keeping the cumulative one named differently is deliberate: the card used
   * to mix `criticalCount`/`highRiskCount` (fleet-wide once fixed) with a Medium and Low
   * filtered out of the TOP-TEN slice, which is why the four bars could never sum.
   */
  highRiskCountFleet: number;
  criticalCountFleet: number;
  mediumRiskCountFleet: number;
  lowRiskCountFleet: number;
  /** How many agents fell through to the unknown-platform baseline. See defect 2. */
  unknownPlatformCount: number;
}

export const HEATMAP_CAP = 12;
export const RANKING_CAP = 10;

/**
 * Build the Fleet Risk Overview's model, with every denominator alongside its numerator.
 *
 * `heatmap` and `topRisky` stay capped — rendering 10k rows is exactly what this module's
 * host page exists to avoid — but no COUNT is computed off a cap any more. Every KPI is
 * over `fleetTotal`, and the caps are returned so the caption can say "top 12 of 38"
 * instead of printing 12 as the estate.
 */
export function computeRiskHeatmapFromAgents(agents: readonly RiskAgent[]): FleetRiskModel {
  if (agents.length === 0) {
    return {
      heatmap: [],
      topRisky: [],
      fleetTotal: 0,
      avgRiskScoreFleet: null,
      avgRiskScoreRanked: null,
      goCountFleet: 0,
      conditionalCountFleet: 0,
      noGoCountFleet: 0,
      highRiskCountFleet: 0,
      criticalCountFleet: 0,
      mediumRiskCountFleet: 0,
      lowRiskCountFleet: 0,
      unknownPlatformCount: 0,
    };
  }

  // Scored ONCE per agent. The previous version called `computeAgentRiskScores` twice per
  // agent (once for the heatmap slice, once for the ranking) which is how the two slices
  // came to be computed over different populations without anyone noticing.
  const scored = agents.map(a => {
    const scores = computeAgentRiskScores(a);
    return {
      agent: a,
      scores,
      avg: Math.round(scores.reduce((x, y) => x + y, 0) / scores.length),
      goNoGo: computeGoNoGo(scores),
    };
  });

  const ranked = [...scored].sort((a, b) => b.avg - a.avg);

  const fleetTotal = scored.length;
  const sum = scored.reduce((acc, s) => acc + s.avg, 0);
  const rankedSlice = ranked.slice(0, RANKING_CAP);

  return {
    heatmap: scored.slice(0, HEATMAP_CAP).map(s => ({
      useCaseId: s.agent.id,
      name: s.agent.name,
      scores: s.scores,
      goNoGo: s.goNoGo,
    })),
    topRisky: rankedSlice.map(s => ({
      useCaseId: s.agent.id,
      name: s.agent.name,
      riskScore: s.avg,
      status: s.agent.status,
    })),
    fleetTotal,
    avgRiskScoreFleet: Math.round(sum / fleetTotal),
    avgRiskScoreRanked: rankedSlice.length
      ? Math.round(rankedSlice.reduce((acc, s) => acc + s.avg, 0) / rankedSlice.length)
      : null,
    goCountFleet: scored.filter(s => s.goNoGo === 'GO').length,
    conditionalCountFleet: scored.filter(s => s.goNoGo === 'CONDITIONAL GO').length,
    noGoCountFleet: scored.filter(s => s.goNoGo === 'NO GO').length,
    highRiskCountFleet: scored.filter(s => s.avg >= 50).length,
    criticalCountFleet: scored.filter(s => s.avg >= 75).length,
    mediumRiskCountFleet: scored.filter(s => s.avg >= 25 && s.avg < 50).length,
    lowRiskCountFleet: scored.filter(s => s.avg < 25).length,
    unknownPlatformCount: scored.filter(
      s => platformBaseRisk(s.agent.platform) === PLATFORM_BASE_RISK.unknown,
    ).length,
  };
}

/**
 * The caption under the heatmap grid. EXPORTED AND PURE because the string it replaces
 * ("Showing top 8 of {effectiveHeatmap.length} use cases") printed the SLICE as the
 * estate — 12 on a fleet of 38 — and nothing could assert on it.
 */
export function heatmapCaption(
  rendered: number,
  sliceSize: number,
  fleetTotal: number | null,
): string | null {
  if (fleetTotal === null) {
    // No fleet denominator available (the use-case or demo arms). Say only what is known.
    return sliceSize > rendered ? `Showing top ${rendered} of ${sliceSize}` : null;
  }
  if (fleetTotal <= rendered) return null;
  return `Showing top ${rendered} of ${fleetTotal} agents`
    + (sliceSize < fleetTotal ? ` · the grid holds at most ${sliceSize}` : '');
}
