/**
 * A PENDING READ IS NOT A VERDICT, AND A NON-LIVE DETECTOR IS NOT AN ALL-CLEAR.
 *
 * Three defects, one family: a surface stating a conclusion that no read had established.
 *
 *   1. FinOps's Cost Explorer hero had two arms. `live` is `false` before any response
 *      exists, so the whole in-flight window announced "AWS ACCOUNT NOT CONNECTED" — a
 *      claim about the customer's AWS account, made over a payload that was cached and
 *      0.98s away. A third arm fixed that; a FOURTH was still missing, because a read
 *      that REJECTED also leaves `live` false, and a timeout licenses nobody to say the
 *      account is disconnected either.
 *
 *   2. The Shadow AI panel's all-clear was gated on `issueCount === 0`, which a block
 *      that answered with `live: false` satisfies. The detector's own flag was read only
 *      for COLOUR: the headline still said "No Shadow AI Detected" and the sub-line still
 *      said all observed usage was approved, in slate instead of emerald.
 *
 *   3. The developer-AI overview cards defaulted four totals to `0`, so a rejected read
 *      printed "0 tokens / $0.00 / 0 users / 0 sessions".
 *
 * ── MEASURED CONTEXT (live backend, 2026-10-23) ───────────────────────────────────────
 * `GET /govern/developer-ai/shadow-ai` → `live: false`, `source: "cloudwatch-no-telemetry"`,
 * `total_count: 0`, note: "No claude_code/session.count metric streams exist, so no tool
 * and no user could be examined. ... Zero findings is absence of telemetry, NOT absence of
 * shadow AI." The metric stream that detector needs is provisioned by no IaC here.
 *
 * `GET /govern/cost/dashboard-summary` → `live: true`, `source:
 * "cost-explorer+budgets+agentcore"`, `ai_mtd: 1572.94`, `ai_last_month: 2520.68`.
 * `GET /govern/developer-ai/usage?days=30` answered in 69.2s — PAST the axios client's
 * 60s timeout — so the rejection path below is the normal cold-cache outcome.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies cannot
 * be rendered. The derivations are extracted into pure functions precisely so these rules
 * are verifiable — the established pattern in this module.
 */

import { describe, it, expect } from 'vitest';
import type { ShadowAiDetection } from '../api/client';
import {
  costReadState,
  costHeroCopy,
  aiSpendTile,
  measuredActualCount,
  onTrackCount,
  suppressUnmeasuredActuals,
  type AiSpendSummary,
  type CostRead,
  type ScorecardRow,
} from '../components/govern/finopsHonestyDerive';
import {
  deriveShadowPanel,
  shadowChipCount,
  hasPublishableFindings,
  shadowFindingCount,
} from '../components/govern/shadowAiRenderDerive';

// ─────────────────────────── Fixtures ───────────────────────────

/** The measured dashboard-summary payload, verbatim from the live backend. */
const LIVE_SUMMARY: AiSpendSummary = { ai_mtd: 1572.94, ai_last_month: 2520.68 };

function shadowBlock(over: Partial<ShadowAiDetection> = {}): ShadowAiDetection {
  return {
    unapproved_users: [],
    unknown_tools: [],
    unapproved_models: [],
    total_shadow_events: 0,
    shadow_cost_estimate: 0,
    live: true,
    source: 'cloudtrail+bedrock-invocation-logs',
    note: null,
    ...over,
  };
}

// ─────────── 1. A pending read does not render not-connected ───────────

describe('a pending cost read claims nothing', () => {
  it('is pending — NOT not-connected — while the first request is in flight', () => {
    const state = costReadState({ loading: true, data: null, live: false });
    expect(state).toBe('pending');

    const hero = costHeroCopy(state);
    // The whole defect in one assertion: the in-flight hero must not say this.
    expect(hero.label).not.toMatch(/not connected/i);
    expect(hero.label).toMatch(/reading/i);
    // And it must not borrow the OTHER verdict either. A loading state is neither.
    expect(hero.live).toBe(false);
    expect(hero.pending).toBe(true);
  });

  it('gates on `loading && !data`, so a background refresh does not retract a verdict', () => {
    // A payload has landed and a later request is in flight. Bare `loading` would flip
    // this back to pending and — under StrictMode's double-invoked effect, where only one
    // of two duplicate requests may ever settle — pin it there forever with the measured
    // total sitting on screen.
    const refreshing: CostRead<AiSpendSummary> = { loading: true, data: LIVE_SUMMARY, live: true };
    expect(costReadState(refreshing)).toBe('measured');
    expect(costHeroCopy(costReadState(refreshing)).pending).toBe(false);
    expect(aiSpendTile(refreshing).mtd).toBe(1572.94);
  });

  it('separates a REJECTED read from a not-connected account', () => {
    // Settled, nothing to show. The hooks `.catch(() => setData(null))`, so this is a
    // failed request — not an account without Cost Explorer.
    const rejected = costReadState({ loading: false, data: null, live: false });
    expect(rejected).toBe('unmeasured');
    expect(costHeroCopy(rejected).label).not.toMatch(/not connected/i);
    expect(costHeroCopy(rejected).label).toMatch(/did not answer/i);

    // Whereas a payload that ANSWERED and reported itself not-live may say so.
    const answeredNotLive = costReadState({ loading: false, data: LIVE_SUMMARY, live: false });
    expect(answeredNotLive).toBe('seeded');
    expect(costHeroCopy(answeredNotLive).label).toMatch(/not connected/i);
  });

  it('never marks a non-measured arm live, on any of the four states', () => {
    for (const state of ['pending', 'seeded', 'unmeasured'] as const) {
      expect(costHeroCopy(state).live).toBe(false);
    }
    expect(costHeroCopy('measured').live).toBe(true);
    // Exactly one arm is pending, so no two arms can both be claiming at once.
    const pendings = (['pending', 'measured', 'seeded', 'unmeasured'] as const)
      .filter(s => costHeroCopy(s).pending);
    expect(pendings).toEqual(['pending']);
  });
});

// ─────────── 2. A rejected read yields no number, never 0 ───────────

describe('a rejected read yields no number rather than 0', () => {
  it('returns null for every non-measured state', () => {
    const pending = aiSpendTile({ loading: true, data: null, live: false });
    expect(pending.state).toBe('pending');
    expect(pending.mtd).toBeNull();
    expect(pending.lastMonth).toBeNull();

    const rejected = aiSpendTile({ loading: false, data: null, live: false });
    expect(rejected.state).toBe('unmeasured');
    // The assertion that matters: not 0, and not a falsy number that formats as "$0".
    expect(rejected.mtd).toBeNull();
    expect(rejected.mtd).not.toBe(0);

    // A payload that answered but reported itself not live is also not a measurement.
    const notLive = aiSpendTile({ loading: false, data: LIVE_SUMMARY, live: false });
    expect(notLive.state).toBe('seeded');
    expect(notLive.mtd).toBeNull();
  });

  it('prints a MEASURED figure, including a measured zero', () => {
    const measured = aiSpendTile({ loading: false, data: LIVE_SUMMARY, live: true });
    expect(measured.state).toBe('measured');
    expect(measured.mtd).toBe(1572.94);
    expect(measured.lastMonth).toBe(2520.68);

    // An account that genuinely spent nothing reports 0, and 0 must survive as 0 — the
    // suppression is for UNMEASURED values, not for small ones.
    const zero = aiSpendTile({ loading: false, data: { ai_mtd: 0, ai_last_month: 0 }, live: true });
    expect(zero.mtd).toBe(0);
    expect(zero.lastMonth).toBe(0);
  });

  it('rejects NaN and a missing field as measurements', () => {
    const nan = aiSpendTile({ loading: false, data: { ai_mtd: NaN }, live: true });
    expect(nan.mtd).toBeNull();
    const absent = aiSpendTile({ loading: false, data: {}, live: true });
    expect(absent.mtd).toBeNull();
    expect(absent.lastMonth).toBeNull();
  });
});

// ─────────── 3. A live:false shadow payload cannot reach the all-clear ───────────

describe('the shadow-AI all-clear is unreachable from a non-live detector', () => {
  it('routes a live:false / zero-finding block to not-measured, never all-clear', () => {
    // The live payload shape, verbatim: live false, source cloudwatch-no-telemetry,
    // zero findings, and the note explaining that zero is absence of telemetry.
    const state = deriveShadowPanel({
      loading: false,
      failed: false,
      shadow: shadowBlock({
        live: false,
        source: 'cloudwatch-no-telemetry',
        total_shadow_events: 0,
        note: 'Zero findings is absence of telemetry, NOT absence of shadow AI',
      }),
    });

    expect(state.kind).toBe('not-measured');
    expect(state.kind).not.toBe('all-clear');
    // The reason travels with the state, so the surface can say WHY rather than just
    // declining to answer.
    expect(state.kind === 'not-measured' && state.note).toMatch(/absence of telemetry/i);
    expect(state.kind === 'not-measured' && state.source).toBe('cloudwatch-no-telemetry');
  });

  it('does not treat total_shadow_events: 0 as a measured zero', () => {
    const notMeasured = deriveShadowPanel({
      loading: false,
      failed: false,
      shadow: shadowBlock({ live: false, total_shadow_events: 0 }),
    });
    // null, not 0. A "0 issues" chip beside "Shadow AI Detection" is an affirmative
    // security claim; on this arm nobody computed it.
    expect(shadowChipCount(notMeasured)).toBeNull();
    expect(shadowChipCount(notMeasured)).not.toBe(0);
    expect(hasPublishableFindings(notMeasured)).toBe(false);
  });

  it('still reports a LIVE detector\'s zero as the measured zero it is', () => {
    const allClear = deriveShadowPanel({
      loading: false,
      failed: false,
      shadow: shadowBlock({ live: true, total_shadow_events: 0 }),
    });
    expect(allClear.kind).toBe('all-clear');
    // 0, not null — lying in the other direction is just as bad.
    expect(shadowChipCount(allClear)).toBe(0);
  });

  it('treats an omitted `live` as a claim of nothing', () => {
    // `!== true`, not falsiness: a response without the flag is not a response saying it
    // measured something.
    const noFlag = shadowBlock({ total_shadow_events: 0 });
    delete (noFlag as Partial<ShadowAiDetection>).live;
    expect(deriveShadowPanel({ loading: false, failed: false, shadow: noFlag }).kind)
      .toBe('not-measured');
  });

  it('keeps findings visible even when the token source degraded', () => {
    // live:false here means the Bedrock invocation-log token join failed, so tokens and
    // cost are unmeasured. The CloudTrail FINDINGS are still real and must still render.
    const state = deriveShadowPanel({
      loading: false,
      failed: false,
      shadow: shadowBlock({
        live: false,
        source: 'cloudtrail',
        unapproved_users: [{
          email: 'someone', first_seen: '2026-10-09T11:49:20+00:00', tokens: null,
          source: 'cloudtrail (Boto3)', recommended_action: 'Review user',
        }],
      }),
    });
    expect(state.kind).toBe('findings');
    expect(shadowChipCount(state)).toBe(1);
  });

  it('counts findings from the row arrays, not from total_shadow_events', () => {
    // Measured live: 1300 CloudTrail events against 28 findings. Publishing the event
    // count as a findings count would overstate by ~46x.
    const shadow = shadowBlock({
      total_shadow_events: 1300,
      unapproved_users: Array.from({ length: 20 }, (_, i) => ({
        email: `u${i}`, first_seen: '2026-10-09T00:00:00+00:00', tokens: 1,
        source: 'cloudtrail', recommended_action: 'Review',
      })),
      unknown_tools: Array.from({ length: 3 }, (_, i) => ({
        tool_name: `t${i}`, first_seen: '2026-10-09T00:00:00+00:00', users: 1,
        requests: 1, evidence: 'e', recommended_action: 'Review',
      })),
      unapproved_models: Array.from({ length: 5 }, (_, i) => ({
        model_id: `m${i}`, users: 1, requests: 1, cost: 0,
        evidence: 'e', recommended_action: 'Review',
      })),
    });
    expect(shadowFindingCount(shadow)).toBe(28);
    expect(shadowChipCount(deriveShadowPanel({ loading: false, failed: false, shadow }))).toBe(28);
  });
});

describe('the shadow-AI panel claims nothing while in flight or after a failure', () => {
  it('is scanning while the usage read is outstanding', () => {
    const state = deriveShadowPanel({ loading: true, failed: false, shadow: null });
    expect(state.kind).toBe('scanning');
    expect(shadowChipCount(state)).toBeNull();
  });

  it('is unavailable — not all-clear — when the read rejected', () => {
    // This is the 69.2s-vs-60s-timeout case measured against the live backend.
    const state = deriveShadowPanel({ loading: false, failed: true, shadow: null });
    expect(state.kind).toBe('unavailable');
    expect(state.kind === 'unavailable' && state.failed).toBe(true);
    expect(shadowChipCount(state)).toBeNull();
  });

  it('is unavailable when the response carried no shadow_ai block', () => {
    const state = deriveShadowPanel({ loading: false, failed: false, shadow: null });
    expect(state.kind).toBe('unavailable');
    expect(state.kind === 'unavailable' && state.failed).toBe(false);
  });

  it('has no arm that can reach a reassuring verdict without a live detector', () => {
    // Exhaustive over the reachable inputs: only one combination may produce all-clear.
    const reassuring: string[] = [];
    for (const loading of [true, false]) {
      for (const failed of [true, false]) {
        for (const shadow of [null, shadowBlock({ live: false }), shadowBlock({ live: true })]) {
          const state = deriveShadowPanel({ loading, failed, shadow });
          if (state.kind === 'all-clear') {
            reassuring.push(`loading=${loading} failed=${failed} live=${shadow?.live}`);
          }
        }
      }
    }
    expect(reassuring).toEqual([
      'loading=false failed=true live=true',
      'loading=false failed=false live=true',
    ]);
  });
});

// ─────────── 4. The FinOps scorecard publishes no invented actual ───────────

describe('the FinOps scorecard suppresses every unmeasured actual', () => {
  const fabricated: ScorecardRow[] = [
    { actual: 0.18, variance: -0.1, variancePct: -0.357, rag: 'red', actualMeasured: false },
    { actual: 0.04, variance: -0.035, variancePct: -0.467, rag: 'red', actualMeasured: false },
  ];

  it('nulls the actual and everything derived from it', () => {
    const [row] = suppressUnmeasuredActuals(fabricated);
    expect(row.actual).toBeNull();
    expect(row.variance).toBeNull();
    expect(row.variancePct).toBeNull();
    // 'na' renders as the slate "No Data" chip, never as an On Track / Off Track verdict.
    expect(row.rag).toBe('na');
  });

  it('reports no on-track count at all when nothing is measured', () => {
    // null, not 0. "0 on track" reads as a verdict somebody computed.
    expect(measuredActualCount(fabricated)).toBe(0);
    expect(onTrackCount(suppressUnmeasuredActuals(fabricated))).toBeNull();
    expect(onTrackCount(suppressUnmeasuredActuals(fabricated))).not.toBe(0);
  });

  it('counts on-track only among measured rows once one is wired', () => {
    const mixed: ScorecardRow[] = [
      ...fabricated,
      { actual: 0.3, variance: 0.02, variancePct: 0.07, rag: 'green', actualMeasured: true },
      { actual: 0.1, variance: -0.2, variancePct: -0.6, rag: 'red', actualMeasured: true },
    ];
    const shown = suppressUnmeasuredActuals(mixed);
    expect(measuredActualCount(mixed)).toBe(2);
    // The two fabricated reds band 'na' and are excluded, not counted as off-track.
    expect(onTrackCount(shown)).toBe(1);
    expect(shown.filter(r => r.rag === 'na')).toHaveLength(2);
  });

  it('leaves a measured row untouched', () => {
    const measured: ScorecardRow = {
      actual: 0, variance: -0.28, variancePct: -1, rag: 'red', actualMeasured: true,
    };
    const [row] = suppressUnmeasuredActuals([measured]);
    // A measured 0 is a real 0 and survives.
    expect(row.actual).toBe(0);
    expect(row.rag).toBe('red');
  });
});
