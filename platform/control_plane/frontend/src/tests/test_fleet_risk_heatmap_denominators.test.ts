/**
 * Fleet Risk Overview: no count may be computed off a display cap, and no branch may be
 * unreachable.
 *
 * DEFECT 1 — TWO UNDISCLOSED SLICE DENOMINATORS
 * ---------------------------------------------
 * `computeRiskHeatmapFromAgents` capped the heatmap at `agents.slice(0, 12)` and the
 * ranking at `.slice(0, 10)`, and the KPI strip then rendered `{totalUseCases} cases` and
 * `{goCount} GO` off the TWELVE and `{avgRiskScore} avg` off the TOP TEN BY SCORE — all
 * three beside a badge reading "Live agent inventory from AWS Bedrock + AgentCore". The
 * grid caption affirmatively printed "Showing top 8 of 12 use cases" on a 38-agent fleet.
 *
 * A mean over the ten highest-scoring agents is not a mean. The fixtures below are
 * therefore built so the two differ by a wide margin: 20 low-scoring agents plus 10
 * high-scoring ones, so a slice-based average lands ~30 points above the fleet mean. A
 * fixture of 10 agents or fewer could not fail these tests at all, because then
 * `slice(0,12)`, `slice(0,10)` and the whole fleet are the same list — that is the exact
 * shape of the unfailable gates this repo has already paid for.
 *
 * DEFECT 2 — A BRANCH THAT CANNOT MATCH
 * -------------------------------------
 * `agent.platform === 'agentcore'` against an emitted `'agentcore-runtime'`. Every
 * AgentCore runtime therefore took the `: 50` unknown-platform baseline instead of 40.
 * Load-bearing: the baseline is 10 points of every one of the five category scores for 31
 * of 38 agents. Asserted against the literal `client.ts` documents and against the
 * backend's own emitted string, and the dead literal is asserted to be dead.
 */
import { describe, it, expect } from 'vitest';
import {
  computeAgentRiskScores,
  computeGoNoGo,
  computeRiskHeatmapFromAgents,
  heatmapCaption,
  platformBaseRisk,
  HEATMAP_CAP,
  RANKING_CAP,
  PLATFORM_AGENTCORE,
  PLATFORM_BEDROCK_AGENT,
  PLATFORM_BASE_RISK,
  SCORING_IS_ILLUSTRATIVE,
  type RiskAgent,
} from '../components/govern/fleetRiskHeatmap';

const agent = (i: number, over: Partial<RiskAgent> = {}): RiskAgent => ({
  id: `agentcore-${i}`,
  name: `runtime_${i}`,
  status: 'READY',
  platform: PLATFORM_AGENTCORE,
  ...over,
});

/**
 * 30 agents: 20 that score low and 10 that score high, so the fleet mean and the
 * top-10 mean are far apart and a swapped denominator cannot hide.
 *
 * The score is driven by platform + status + a name hash, so FAILED (+40) is used to
 * build the high decile and a bedrock-agent READY (+30 base) the low one.
 */
const SPREAD_FLEET: RiskAgent[] = [
  ...Array.from({ length: 20 }, (_, i) =>
    agent(i, { platform: PLATFORM_BEDROCK_AGENT, status: 'READY', name: `aa${i}` })),
  ...Array.from({ length: 10 }, (_, i) =>
    agent(100 + i, { platform: PLATFORM_AGENTCORE, status: 'FAILED', name: `zz${i}` })),
];

describe('platformBaseRisk — the agentcore branch is reachable', () => {
  it('matches the literal the backend actually emits', () => {
    // `services/govern_agentcore_service.py:1841` emits exactly this, and
    // `client.ts:12966` documents the two legal values.
    expect(PLATFORM_AGENTCORE).toBe('agentcore-runtime');
    expect(platformBaseRisk('agentcore-runtime')).toBe(40);
  });

  it('does NOT treat an AgentCore runtime as an unknown platform', () => {
    // THE DEFECT: 50, the unknown-platform baseline, for all 31 runtimes.
    expect(platformBaseRisk(PLATFORM_AGENTCORE)).not.toBe(PLATFORM_BASE_RISK.unknown);
  });

  it('still scores a classic Bedrock agent at 30 and an unrecognised platform at 50', () => {
    expect(platformBaseRisk(PLATFORM_BEDROCK_AGENT)).toBe(30);
    expect(platformBaseRisk('sagemaker-endpoint')).toBe(50);
    expect(platformBaseRisk('')).toBe(50);
  });

  it('proves the dead literal is dead — "agentcore" is not a platform value', () => {
    // If someone re-adds `=== 'agentcore'` this stays green, which is why the test above
    // asserts the reachable value too. This one documents that the old string is bogus.
    expect(platformBaseRisk('agentcore')).toBe(PLATFORM_BASE_RISK.unknown);
  });

  it('counts how many agents fell through to the unknown baseline', () => {
    const m = computeRiskHeatmapFromAgents([
      agent(1, { platform: PLATFORM_AGENTCORE }),
      agent(2, { platform: PLATFORM_BEDROCK_AGENT }),
      agent(3, { platform: 'agentcore' }),
    ]);
    expect(m.unknownPlatformCount).toBe(1);
  });

  it('moves every category score when the platform is recognised', () => {
    const a = agent(1, { name: 'soctriage', platform: PLATFORM_AGENTCORE });
    const asUnknown = computeAgentRiskScores({ ...a, platform: 'agentcore' });
    const asKnown = computeAgentRiskScores(a);
    expect(asKnown).toHaveLength(5);
    asKnown.forEach((s, i) => expect(s).toBe(asUnknown[i] - 10));
  });
});

describe('computeRiskHeatmapFromAgents — every count is over the FLEET', () => {
  const m = computeRiskHeatmapFromAgents(SPREAD_FLEET);

  it('publishes the fleet total, not the heatmap slice, as the denominator', () => {
    expect(m.fleetTotal).toBe(30);
    expect(m.heatmap.length).toBe(HEATMAP_CAP);
    expect(m.fleetTotal).toBeGreaterThan(m.heatmap.length);
  });

  it('still caps the rendered slices — this view never renders 10k rows', () => {
    expect(m.heatmap.length).toBeLessThanOrEqual(HEATMAP_CAP);
    expect(m.topRisky.length).toBeLessThanOrEqual(RANKING_CAP);
  });

  it('averages over all 30 agents, NOT over the top ten by score', () => {
    expect(m.avgRiskScoreFleet).not.toBeNull();
    expect(m.avgRiskScoreRanked).not.toBeNull();
    // The whole point of the spread fixture: the two denominators give different answers,
    // and the ranked one is substantially higher because it is the worst decile.
    expect(m.avgRiskScoreRanked!).toBeGreaterThan(m.avgRiskScoreFleet! + 10);
  });

  it('counts GO / CONDITIONAL / NO GO over all 30, so they sum to the fleet', () => {
    expect(m.goCountFleet + m.conditionalCountFleet + m.noGoCountFleet).toBe(m.fleetTotal);
  });

  it('does not derive a GO count from the 12-row display slice', () => {
    const sliceGo = m.heatmap.filter(r => r.goNoGo === 'GO').length;
    expect(m.goCountFleet).not.toBe(sliceGo);
  });

  it('partitions the four risk bands over the fleet', () => {
    const high = m.highRiskCountFleet - m.criticalCountFleet;
    expect(m.criticalCountFleet + high + m.mediumRiskCountFleet + m.lowRiskCountFleet)
      .toBe(m.fleetTotal);
  });

  it('keeps highRiskCountFleet cumulative, as the card derives High by subtraction', () => {
    expect(m.highRiskCountFleet).toBeGreaterThanOrEqual(m.criticalCountFleet);
  });

  it('sorts the ranking by score descending', () => {
    const scores = m.topRisky.map(r => r.riskScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('nulls the averages on an empty fleet rather than reporting 0', () => {
    // 0 lands in the emerald band and reads as a fleet with no risk at all.
    const empty = computeRiskHeatmapFromAgents([]);
    expect(empty.avgRiskScoreFleet).toBeNull();
    expect(empty.avgRiskScoreRanked).toBeNull();
    expect(empty.fleetTotal).toBe(0);
  });

  it('scores a single agent identically whichever list it is in', () => {
    const one = computeRiskHeatmapFromAgents([agent(1, { name: 'soctriage' })]);
    expect(one.heatmap[0].scores).toEqual(one.topRisky.length ? computeAgentRiskScores(agent(1, { name: 'soctriage' })) : []);
    expect(one.avgRiskScoreFleet).toBe(one.avgRiskScoreRanked);
  });
});

describe('heatmapCaption — the caption prints the fleet, not the cap', () => {
  it('names the fleet denominator when there is one', () => {
    expect(heatmapCaption(8, 12, 38))
      .toBe('Showing top 8 of 38 agents · the grid holds at most 12');
  });

  it('does NOT print the slice size as the estate', () => {
    // "Showing top 8 of 12 use cases" was the shipped string on a 38-agent fleet.
    expect(heatmapCaption(8, 12, 38)).not.toBe('Showing top 8 of 12 use cases');
    expect(heatmapCaption(8, 12, 38)).toContain('of 38');
  });

  it('says nothing when everything is shown', () => {
    expect(heatmapCaption(6, 6, 6)).toBeNull();
    expect(heatmapCaption(6, 6, null)).toBeNull();
  });

  it('falls back to the slice size only when no fleet denominator exists', () => {
    // The use-case and demo arms carry no agent inventory, so there is no fleet count to
    // claim — it says only what it knows rather than inventing one.
    expect(heatmapCaption(8, 12, null)).toBe('Showing top 8 of 12');
  });
});

describe('the scoring discloses itself as a heuristic', () => {
  it('names the name hash and refuses the word measurement', () => {
    expect(SCORING_IS_ILLUSTRATIVE).toMatch(/hash of its name/i);
    expect(SCORING_IS_ILLUSTRATIVE).toMatch(/illustrative/i);
    expect(SCORING_IS_ILLUSTRATIVE).toMatch(/not governance decisions/i);
  });

  it('bands GO / CONDITIONAL GO / NO GO on the documented thresholds', () => {
    expect(computeGoNoGo([70, 70, 70, 70, 70])).toBe('NO GO');
    expect(computeGoNoGo([69, 69, 69, 69, 69])).toBe('CONDITIONAL GO');
    expect(computeGoNoGo([50, 50, 50, 50, 50])).toBe('CONDITIONAL GO');
    expect(computeGoNoGo([49, 49, 49, 49, 49])).toBe('GO');
  });

  it('clamps every category score into 0..100', () => {
    const scores = computeAgentRiskScores(agent(1, { status: 'FAILED', name: 'zzzzzzzz' }));
    scores.forEach(s => {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(100);
    });
  });
});
