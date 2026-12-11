/**
 * CONCENTRATION RISK: the share that measured the wrong thing by 77 points.
 *
 * `ConcentrationRiskCard` published Amazon at 17.1% as third-party concentration. That is
 * Amazon's slice of the Bedrock foundation-model CATALOG — what AWS offers in the region —
 * not what this estate depends on. Verified against the running backend 2026-10-23:
 *
 *   GET /api/v1/govern/models/catalog
 *   -> live: true, 123 models, 18 providers; Amazon 21 = 17.1%, Anthropic 15 = 12.2%
 *
 *   GET /api/v1/govern/models/invocations?hours=168
 *   -> live: true, total_invocations 2334,
 *      us.amazon.nova-pro-v1:0                                     2054
 *      arn:...:inference-profile/us.anthropic.claude-haiku-4-5-...   140
 *      arn:...::foundation-model/amazon.titan-embed-text-v2:0        140
 *      => Amazon 2194 / 2334 = 94.0%
 *
 * 17.1% -> 94.0%, a 76.9 percentage-point understatement in the reassuring direction, and
 * under the card's own thresholds (>=70 critical, >=50 high, >=30 medium) the full
 * distance from the bottom tier to the top.
 *
 * The id normalisations that bridge the gap are pinned on the BACKEND, where the grouping
 * lives (`tests/test_govern_usage_concentration.py`). This file pins the render contract:
 * that a failed read produces no percentage rather than 0%, that the denominator is
 * carried alongside every share, that a floor is disclosed as a floor, and — the rule a
 * prior fix on this surface had to add explicitly — that an unmeasured tier is NEVER
 * styled green.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies cannot
 * be rendered. The derivations live in `concentrationDerive` precisely so these rules are
 * verifiable — the established pattern in this module (see `policyDriftDerive`).
 */

import { describe, it, expect } from 'vitest';
import {
  deriveUsageConcentration,
  getConcentrationLevel,
  tierStyle,
  isReassuringTier,
  formatPct,
  shareGapPp,
  TIER_STYLES,
  NOT_ASSESSED_STYLE,
  CRITICAL_THRESHOLD,
  HIGH_THRESHOLD,
  MEDIUM_THRESHOLD,
  type InvocationAggregatesWithUsage,
} from '../components/govern/risk/concentrationDerive';

/** The live 168h payload, as the backend returns it. */
const LIVE: InvocationAggregatesWithUsage = {
  window_hours: 168,
  queries_measured: 4,
  queries_attempted: 4,
  source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
  usage_concentration: {
    providers: [
      {
        provider: 'Amazon',
        namespace: 'amazon',
        label_mapped: true,
        invocations: 2194,
        share_pct: 94.0,
        tier: 'critical',
        model_ids: ['amazon.nova-pro-v1:0', 'amazon.titan-embed-text-v2:0'],
      },
      {
        provider: 'Anthropic',
        namespace: 'anthropic',
        label_mapped: true,
        invocations: 140,
        share_pct: 6.0,
        tier: 'low',
        model_ids: ['anthropic.claude-haiku-4-5-20251001-v1:0'],
      },
    ],
    attributed_invocations: 2334,
    total_invocations: 2334,
    unattributable_invocations: 0,
    unattributable_model_ids: [],
    top_provider: 'Amazon',
    top_share_pct: 94.0,
    tier: 'critical',
    window_hours: 168,
    window_is_floor: true,
    models_truncated: false,
    rollup_query_measured: true,
    min_invocations_for_tier: 10,
    agent_attribution:
      'Provider-level only. No invocation record in /aws/bedrock/model-invocations carries ' +
      'an agent-id field in either schema shape, so these shares are NOT per-agent ' +
      'dependency. Agent attribution is possible but partial: the execution role in ' +
      'identity.arn names the agent for CDK-created runtimes, and 15 of 16,158 invocations ' +
      'measured over 30 days were fleet-origin at all - the other 99.9% were an application ' +
      'Lambda, the Bedrock console, an evaluation job, KB retrieval or a human. Scope any ' +
      'per-agent figure to the fleet-origin count, never to the invocation total.',
    live: true,
    source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    note: 'Amazon served 94.0% of 2334 attributed invocation(s) over 168h across 2 vendor(s).',
  },
};

describe('the understated figure', () => {
  it('derives 94.0% Amazon from the live window, not 17.1%', () => {
    const v = deriveUsageConcentration(LIVE);
    expect(v.measured).toBe(true);
    expect(v.live).toBe(true);
    expect(v.topProvider).toBe('Amazon');
    expect(v.topSharePct).toBe(94.0);
    expect(v.tier).toBe('critical');
  });

  it('tiers the catalog share low and the usage share critical on identical thresholds', () => {
    // The thresholds did not change. The input did — one was availability, one dependency.
    expect(getConcentrationLevel(17.1)).toBe('low');
    expect(getConcentrationLevel(94.0)).toBe('critical');
  });

  it('reports the gap between the two axes without blending them', () => {
    expect(shareGapPp(17.1, 94.0)).toBe(76.9);
    // The gap is never computed off a default: either side unmeasured yields null.
    expect(shareGapPp(null, 94.0)).toBeNull();
    expect(shareGapPp(17.1, null)).toBeNull();
  });

  it('keeps the threshold constants in lockstep with the backend', () => {
    expect([CRITICAL_THRESHOLD, HIGH_THRESHOLD, MEDIUM_THRESHOLD]).toEqual([70, 50, 30]);
    // Boundaries are inclusive on both sides of the wire.
    expect(getConcentrationLevel(70)).toBe('critical');
    expect(getConcentrationLevel(69.9)).toBe('high');
    expect(getConcentrationLevel(50)).toBe('high');
    expect(getConcentrationLevel(49.9)).toBe('medium');
    expect(getConcentrationLevel(30)).toBe('medium');
    expect(getConcentrationLevel(29.9)).toBe('low');
  });
});

describe('a failed read yields no percentage, never 0%', () => {
  it('derives UNMEASURED from a null payload', () => {
    const v = deriveUsageConcentration(null);
    expect(v.measured).toBe(false);
    expect(v.live).toBe(false);
    expect(v.topSharePct).toBeNull();
    expect(v.denominator).toBeNull();
    expect(v.totalInvocations).toBeNull();
    expect(v.unattributable).toBeNull();
    expect(v.providers).toEqual([]);
    // Specifically NOT zero — a measured zero is a different finding.
    expect(v.topSharePct).not.toBe(0);
    expect(v.denominator).not.toBe(0);
  });

  it('derives UNMEASURED when the rollup query did not complete', () => {
    const v = deriveUsageConcentration({
      window_hours: 168,
      usage_concentration: {
        rollup_query_measured: false,
        live: false,
        attributed_invocations: null,
        top_share_pct: null,
        tier: null,
        note: 'The per-model query did not complete...',
      },
    });
    expect(v.measured).toBe(false);
    expect(v.topSharePct).toBeNull();
    expect(v.tier).toBeNull();
  });

  it('renders a null share as an em dash rather than 0%', () => {
    expect(formatPct(null)).toBe('—');
    expect(formatPct(undefined)).toBe('—');
    expect(formatPct(NaN)).toBe('—');
    // A genuine measured zero still prints as a number — the two must differ.
    expect(formatPct(0)).toBe('0%');
    expect(formatPct(94)).toBe('94%');
    expect(formatPct(94.04)).toBe('94%');
    expect(formatPct(6.0)).toBe('6%');
    // A non-zero share never collapses to a flat 0%.
    expect(formatPct(0.4)).toBe('<1%');
  });

  it('never badges an unmeasured or empty read as live', () => {
    expect(deriveUsageConcentration(null).badge).toBe('demo');
    // In flight is `pending`, so a skeleton is not labelled demo data.
    expect(deriveUsageConcentration(null, false).badge).toBe('pending');
    expect(deriveUsageConcentration(LIVE).badge).toBe('live');
  });

  it('distinguishes a measured empty window from a read that failed', () => {
    const measuredEmpty = deriveUsageConcentration({
      window_hours: 168,
      usage_concentration: {
        rollup_query_measured: true,
        live: false,
        attributed_invocations: 0,
        total_invocations: 0,
        providers: [],
        tier: null,
      },
    });
    expect(measuredEmpty.measured).toBe(true);
    expect(measuredEmpty.denominator).toBe(0);
    expect(measuredEmpty.live).toBe(false);
    // Whereas a failed read measured nothing at all.
    expect(deriveUsageConcentration(null).measured).toBe(false);
    expect(deriveUsageConcentration(null).denominator).toBeNull();
  });
});

describe('the denominator is published', () => {
  it('carries the denominator beside the share', () => {
    const v = deriveUsageConcentration(LIVE);
    expect(v.denominator).toBe(2334);
    expect(v.totalInvocations).toBe(2334);
    expect(v.windowHours).toBe(168);
  });

  it('keeps every row consistent with the published denominator', () => {
    const v = deriveUsageConcentration(LIVE);
    const summed = v.providers.reduce((acc, p) => acc + p.invocations, 0);
    expect(summed).toBe(v.denominator);
    v.providers.forEach(p => {
      expect(p.sharePct).toBeCloseTo((p.invocations / (v.denominator as number)) * 100, 1);
    });
  });

  it('surfaces excluded invocations rather than hiding them in a vendor', () => {
    const v = deriveUsageConcentration({
      ...LIVE,
      usage_concentration: {
        ...LIVE.usage_concentration!,
        total_invocations: 2934,
        attributed_invocations: 2334,
        unattributable_invocations: 600,
        unattributable_model_ids: ['abc123xyz', 'my-tuned-model'],
      },
    });
    expect(v.totalInvocations).toBe(2934);
    expect(v.denominator).toBe(2334);
    expect(v.unattributable).toBe(600);
    expect(v.unattributableModelIds).toEqual(['abc123xyz', 'my-tuned-model']);
    // The excluded 600 did not dilute the measured share.
    expect(v.topSharePct).toBe(94.0);
  });
});

describe('an unmeasured tier is not green', () => {
  it('resolves a null tier to an explicit NOT ASSESSED style, never emerald', () => {
    const style = tierStyle(null);
    expect(style).toBe(NOT_ASSESSED_STYLE);
    expect(style.label).toBe('NOT ASSESSED');
    expect(style.bg).toContain('slate');
    expect(style.bg).not.toContain('emerald');
    expect(style.text).not.toContain('emerald');
  });

  it('has no fall-through arm that lands on the reassuring verdict', () => {
    // Every shape an absent/garbled tier can arrive in must reach NOT ASSESSED, not 'low'.
    for (const bad of [null, undefined, '', 'unknown', 'none', 'LOW', 'n/a', 'not scored']) {
      const style = tierStyle(bad as string | null | undefined);
      expect(style.label).toBe('NOT ASSESSED');
      expect(style.bg).not.toContain('emerald');
      expect(isReassuringTier(bad as string | null | undefined)).toBe(false);
    }
  });

  it('still styles a genuinely measured low tier green', () => {
    // The guard must not make a real clean result unreportable.
    expect(tierStyle('low')).toBe(TIER_STYLES.low);
    expect(tierStyle('low').bg).toContain('emerald');
    expect(isReassuringTier('low')).toBe(true);
  });

  it('styles the measured critical tier as alarm, not neutral', () => {
    const v = deriveUsageConcentration(LIVE);
    expect(tierStyle(v.tier).bg).toContain('rose');
  });

  it('gives a failed read no tier at all', () => {
    const v = deriveUsageConcentration(null);
    expect(v.tier).toBeNull();
    expect(tierStyle(v.tier).label).toBe('NOT ASSESSED');
  });
});

describe('floors are disclosed as floors', () => {
  it('reports the 168h ceiling as a floor against 120-day retention', () => {
    const v = deriveUsageConcentration(LIVE);
    expect(v.floorReasons.length).toBe(1);
    expect(v.floorReasons[0]).toContain('FLOOR');
    expect(v.floorReasons[0]).toContain('120 days');
    expect(v.floorReasons[0]).toContain('168h');
  });

  it('does not invent a floor for a short window', () => {
    const v = deriveUsageConcentration({
      ...LIVE,
      usage_concentration: { ...LIVE.usage_concentration!, window_is_floor: false, window_hours: 24 },
    });
    expect(v.floorReasons).toEqual([]);
  });

  it('discloses a truncated grouping as a floor', () => {
    const v = deriveUsageConcentration({
      ...LIVE,
      usage_concentration: {
        ...LIVE.usage_concentration!,
        window_is_floor: false,
        models_truncated: true,
      },
    });
    expect(v.floorReasons.some(r => r.includes('row cap'))).toBe(true);
  });

  it('discloses a partial query batch with its measured/attempted count', () => {
    const v = deriveUsageConcentration({
      ...LIVE,
      queries_measured: 1,
      queries_attempted: 4,
      usage_concentration: { ...LIVE.usage_concentration!, window_is_floor: false },
    });
    expect(v.partialQueries).toEqual({ measured: 1, attempted: 4 });
    expect(v.floorReasons.some(r => r.includes('1 of 4'))).toBe(true);
  });

  it('does not claim partiality when every query answered', () => {
    expect(deriveUsageConcentration(LIVE).partialQueries).toBeNull();
  });
});

describe('scope: provider concentration, not per-agent', () => {
  it('carries the reason these are provider shares and not per-agent shares', () => {
    // CORRECTED. This used to pin '0 invocations are attributable to a named fleet
    // agent'. That sentence did not follow from its own premise - the absence of an
    // agent-id FIELD is not the absence of attribution - and it is measurably false:
    // the CDK execution role in identity.arn names the agent. What survives is the
    // DENOMINATOR point, which was always the true one.
    const v = deriveUsageConcentration(LIVE);
    expect(v.agentAttribution).toContain('NOT per-agent dependency');
    expect(v.agentAttribution).not.toContain('0 invocations are attributable');
    expect(v.agentAttribution).toContain('fleet-origin');
    expect(v.agentAttribution).toContain('never to the invocation total');
  });

  it('flags a vendor label that is an unconfirmed raw namespace', () => {
    const v = deriveUsageConcentration({
      ...LIVE,
      usage_concentration: {
        ...LIVE.usage_concentration!,
        providers: [
          { provider: 'acme', namespace: 'acme', label_mapped: false, invocations: 2334, share_pct: 100, tier: 'critical' },
        ],
      },
    });
    expect(v.providers[0].labelMapped).toBe(false);
    // An unmapped label is still attributed — never collapsed into "Unknown".
    expect(v.providers[0].provider).toBe('acme');
    expect(v.providers[0].invocations).toBe(2334);
  });
});
