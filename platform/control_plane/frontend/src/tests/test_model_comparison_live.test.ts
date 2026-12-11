/**
 * GATE: the live AWS wiring on `ModelComparison.tsx` and `ModelDrawer.tsx`.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT WAS MEASURED, and the measurement is the reason every assertion below exists
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * By curl against the running backend on 2026-11-10, not from memory and not from a doc:
 *
 *   GET /api/v1/govern/models/catalog           live: true, source bedrock-list-foundation-models
 *     total 126 | active 118 | providers 18 | lifecycle_unreported 0
 *     lifecycle over the 126: ACTIVE 118, LEGACY 8
 *
 *   GET /api/v1/govern/models/runtime-metrics?days=7
 *                                               live: true, source cloudwatch-aws-bedrock
 *     by_model 9 | total_invocations 7716 | window_days 7
 *     fleet_error_rate_pct   NULL
 *     error_rate_pct         NULL on ALL NINE rows
 *     note "us-east-1: Error rate NOT MEASURED: 0 of 20 InvocationClientErrors/
 *           InvocationServerErrors reads returned a datapoint..."
 *     FIVE of the nine rows: invocations 0, avg_latency_ms 0.0, active_regions []
 *
 *   GET /api/v1/govern/sagemaker/models         live: true, total 1
 *   GET /api/v1/govern/sagemaker/endpoints      live: true, total 1, in_service 1,
 *                                               creating 0, updating 0, failed 0
 *
 * ── THE DEFECT THIS SUITE WAS WRITTEN FOR ───────────────────────────────────────────
 * `avg_latency_ms` is NOT nullable on the wire. `govern_models_service.py` publishes
 *     lat = round(b["_lat_weighted"] / lat_inv, 1) if lat_inv > 0 else 0.0
 * so 0.0 is a SENTINEL reached on two paths: no invocations at all, and Invocations
 * answered while InvocationLatency did not. The same function made `error_rate_pct`
 * nullable for exactly this reason ("a rate over a zero denominator is undefined, not
 * zero") and left latency behind as a bare float.
 *
 * Consequence, verified against today's response rather than reasoned about: five of nine
 * rows rendered **0.00s / 0ms** under a green Live badge, and one of those five is
 * `anthropic.claude-sonnet-4-5-20250929-v1:0` - a model BOTH surfaces can display, because
 * `sonnet-4-5` is also a seeded id in `mockData.ts`. On the radar the same 0 scored
 * `latencyMsToScore(0)` = 100, the BEST value on the axis. That is the identical shape as
 * the `?? 0` cost defect already documented at length inside `ModelComparison.tsx`: a
 * measurement failure rendered as the winning answer.
 *
 * ── WHY THE ASSERTIONS ARE SHAPED THE WAY THEY ARE ──────────────────────────────────
 * Two traps this repo has paid for repeatedly, both avoided deliberately here:
 *
 *   1. A `toContain` over RAW source is satisfied by the comment that DESCRIBES the line.
 *      Every source assertion below reads `codeOnly(...)`, and asserts a WHOLE construct
 *      (a complete opening tag, a complete template literal) rather than a fragment.
 *
 *   2. `not.toBe`, `not.toBeNull` and `not.toEqual` ALL PASS against `undefined` in
 *      vitest 4.1.2, so a DELETED field satisfies a gate whose only check is one of them.
 *      Every negative below is paired with a positive on the SAME value in the SAME
 *      `it()`, and the preferred positive is an exact `toBe` on the real string rather
 *      than "a string came back".
 *
 * Preference order, applied throughout: a VALUE assertion over an imported pure function
 * beats a source assertion. The four nullability guards
 * (`measuredLatencyMs`, `formatErrorRatePct`, `provenanceDetail`, `catalogScopeLabel`) are
 * exported from `ModelComparison.tsx` and shared with `ModelDrawer.tsx` precisely so that
 * the risky part - the null handling - is checkable here by value, and so that it exists in
 * ONE place rather than two that drift.
 *
 * ── MUTATION TALLY (see .scratch_dash/mutate_model_comparison_live.py) ───────────────
 * Every mutation listed in that script turns this file RED. The four mandated ones and
 * where they die are named in the script's own docstring.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import { codeOnly, openingTags } from './sourceText';
import {
  catalogScopeLabel,
  formatErrorRatePct,
  lifecycleChip,
  measuredLatencyMs,
  provenanceDetail,
  runtimeGapTitle,
  runtimeMatchLabel,
} from '../components/govern/ModelComparison';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => readFileSync(join(GOVERN, ...p), 'utf8');

const COMPARISON = codeOnly(read('ModelComparison.tsx'));
const DRAWER = codeOnly(read('ModelDrawer.tsx'));
const INDICATOR = codeOnly(read('DataSourceIndicator.tsx'));

// A gate over an empty slice is unfailable. Pin that the three reads really read.
describe('the sources this suite asserts over are non-empty', () => {
  it('all three files were read and stripped to something substantial', () => {
    expect(COMPARISON.length).toBeGreaterThan(5000);
    expect(DRAWER.length).toBeGreaterThan(5000);
    expect(INDICATOR.length).toBeGreaterThan(5000);
    // And `codeOnly` has not started returning everything, which would restore the
    // comment-satisfies-assertion trap for every assertion below.
    expect(COMPARISON).not.toContain('THE MEASURED AVERAGE LATENCY');
    expect(COMPARISON).toContain('export function measuredLatencyMs');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 1. measuredLatencyMs — the sentinel. Fixtures are today's REAL rows, verbatim.
// ═══════════════════════════════════════════════════════════════════════════════════════

/** The four rows CloudWatch actually measured, copied from today's response. */
const MEASURED_ROWS = [
  { model_id: 'amazon.nova-pro-v1:0', invocations: 6839, avg_latency_ms: 809.1 },
  { model_id: 'anthropic.claude-fable-5-2', invocations: 597, avg_latency_ms: 15432.8 },
  { model_id: 'amazon.titan-embed-text-v2:0', invocations: 140, avg_latency_ms: 148.9 },
  { model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0', invocations: 140, avg_latency_ms: 1263.3 },
];

/**
 * The five rows that are the whole reason this guard exists. Verbatim from today's
 * response: `invocations: 0`, `avg_latency_ms: 0.0`, `active_regions: []`.
 * `claude-sonnet-4-5` is in this list AND is a seeded id, so it really does reach both
 * surfaces - the fixture crosses the branch rather than sitting safely on one side of it.
 */
const SENTINEL_ROWS = [
  { model_id: 'anthropic.claude-haiku-5-5', invocations: 0, avg_latency_ms: 0.0 },
  { model_id: 'anthropic.claude-opus-4-8', invocations: 0, avg_latency_ms: 0.0 },
  { model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', invocations: 0, avg_latency_ms: 0.0 },
  { model_id: 'anthropic.claude-sonnet-5', invocations: 0, avg_latency_ms: 0.0 },
  { model_id: 'anthropic.claude-sonnet-5-5', invocations: 0, avg_latency_ms: 0.0 },
];

describe('measuredLatencyMs — a 0.0 latency is a sentinel, never a measurement', () => {
  it('returns the measured mean for every row that actually recorded traffic', () => {
    expect(MEASURED_ROWS.map(measuredLatencyMs)).toEqual([809.1, 15432.8, 148.9, 1263.3]);
    // Paired positive on the same values: the guard must not be so eager that it eats a
    // real reading. A guard that returns null for everything would pass the next block
    // alone, which is how a "fix" silently deletes the live data it was meant to protect.
    for (const row of MEASURED_ROWS) {
      const v = measuredLatencyMs(row);
      expect(typeof v).toBe('number');
      expect(v as number).toBeGreaterThan(0);
    }
  });

  it('returns null for all five zero-invocation rows in today real response', () => {
    expect(SENTINEL_ROWS.map(measuredLatencyMs)).toEqual([null, null, null, null, null]);
    // The one that matters most, named: sonnet-4-5 is a seeded id, so it is reachable.
    const sonnet = SENTINEL_ROWS.find(r => r.model_id.startsWith('anthropic.claude-sonnet-4-5'));
    expect(sonnet).toBeTruthy();
    expect(measuredLatencyMs(sonnet)).toBeNull();
    // Paired POSITIVE, because `not.toBeNull()` passes against undefined and `toBeNull`
    // alone would pass for a function that had been deleted down to `=> null`: the raw
    // field is really 0, so this is the number that WAS being rendered.
    expect(sonnet?.avg_latency_ms).toBe(0);
    expect(sonnet?.invocations).toBe(0);
  });

  it('a 0.0 latency on a row WITH invocations is also the sentinel, not 0ms', () => {
    // The second backend path to 0.0: Invocations answered, InvocationLatency did not,
    // so `lat_inv` is 0 while `invocations` is not. 0.0ms is not a reachable mean for a
    // model call, so this arm is a sentinel too.
    //
    // Built through `row()` rather than as inline literals: `measuredLatencyMs` takes a
    // structural `{ invocations; avg_latency_ms }`, and a FRESH object literal carrying
    // `model_id` trips TypeScript's excess-property check at the call site while the
    // `MEASURED_ROWS`/`SENTINEL_ROWS` arrays above do not (they are not fresh at the point
    // they are passed). Caught by `npx tsc --noEmit`, which vitest does not run.
    const row = (invocations: number, avg_latency_ms: number) => ({ invocations, avg_latency_ms });
    expect(measuredLatencyMs(row(500, 0.0))).toBeNull();
    // And the boundary is crossed in the other direction in the same `it()`, so a guard
    // mutated to `>= 0` or to a bare `return null` cannot pass this test.
    expect(measuredLatencyMs(row(500, 0.1))).toBe(0.1);
    expect(measuredLatencyMs(row(1, 1263.3))).toBe(1263.3);
  });

  it('an absent row is null, and null is not 0', () => {
    expect(measuredLatencyMs(null)).toBeNull();
    expect(measuredLatencyMs(undefined)).toBeNull();
    // The arithmetic that made the old behaviour dangerous, pinned as a value so nobody
    // "simplifies" the guard away as cosmetic. This is ModelComparison's own radar scale.
    const latencyMsToScore = (ms: number) => Math.max(0, Math.min(100, Math.round(100 - ms / 50)));
    expect(latencyMsToScore(0)).toBe(100);        // the fabrication: BEST possible score
    expect(latencyMsToScore(809.1)).toBe(84);     // a real reading, for contrast
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 2. formatErrorRatePct — null is not 0%. The mandated "null coerced to 0" mutation.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('formatErrorRatePct — NULL IS NOT ZERO PERCENT', () => {
  it('null returns null so the surface can say "Not measured"', () => {
    expect(formatErrorRatePct(null)).toBeNull();
    expect(formatErrorRatePct(undefined)).toBeNull();
    // Paired positive on the SAME concept: whatever it returns for null must not be the
    // reassuring string. `not.toBe` alone is blind to undefined, so both are asserted.
    expect(formatErrorRatePct(null)).not.toBe('0.00%');
    expect(formatErrorRatePct(undefined)).not.toBe('0.00%');
  });

  it('a MEASURED zero still prints 0.00%, because a real zero is a finding', () => {
    // The discriminator has to survive in both directions: a coercion that turns null into
    // 0 is a lie, and a guard that turns a measured 0 into "not measured" throws away a
    // real result. `== null` is the test, never falsiness.
    expect(formatErrorRatePct(0)).toBe('0.00%');
    expect(formatErrorRatePct(0.5)).toBe('0.50%');
    expect(formatErrorRatePct(12.345)).toBe('12.35%');
  });

  it('every error_rate_pct in today real response is null, so every cell says not measured', () => {
    // All nine rows carried null: AWS/Bedrock answered 0 of 20 error-series reads.
    const liveErrorRates: Array<number | null> = [null, null, null, null, null, null, null, null, null];
    expect(liveErrorRates).toHaveLength(9);
    expect(liveErrorRates.map(formatErrorRatePct).filter(v => v !== null)).toEqual([]);
    // The fleet figure too. `?? 0` on this field would publish "no errors" over an estate
    // nobody could measure.
    const fleet: number | null = null;
    expect(formatErrorRatePct(fleet)).toBeNull();
    expect(fleet ?? 0).toBe(0); // the mechanism, pinned so the guard reads as necessary
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 3. The gap tooltip — three states, never collapsed onto one dash.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('runtimeGapTitle — "no row" and "no series" are different statements', () => {
  it('the two arms differ, and neither claims a zero', () => {
    const noRow = runtimeGapTitle(false, 'Error rate');
    const noSeries = runtimeGapTitle(true, 'Error rate');
    expect(noRow).not.toBe(noSeries);
    // Paired positives, because `not.toBe` is blind to a deleted arm returning undefined.
    expect(noRow).toContain('no row for this model');
    expect(noSeries).toContain('no datapoint for this series');
    expect(noRow).toContain('not measured');
    expect(noSeries).toContain('not measured');
    // Neither may read as a measured zero, which is the whole point of the distinction.
    expect(noRow).not.toContain('0%');
    expect(noSeries).toContain('not a measured zero');
  });

  it('the metric name is carried through, so one tooltip cannot serve three cells', () => {
    expect(runtimeGapTitle(true, 'Average latency')).toContain('Average latency');
    expect(runtimeGapTitle(true, 'Invocations')).toContain('Invocations');
    expect(runtimeGapTitle(true, 'Average latency')).not.toContain('Invocations');
  });

  it('no em dash reaches a rendered string from this helper', () => {
    for (const s of [runtimeGapTitle(true, 'X'), runtimeGapTitle(false, 'X')]) {
      expect(s).not.toContain('—');
      expect(s.length).toBeGreaterThan(20);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 4. provenanceDetail — the response's OWN note reaches the badge tooltip.
// ═══════════════════════════════════════════════════════════════════════════════════════

/** Verbatim from today's runtime-metrics response. */
const RUNTIME_NOTE =
  'us-east-1: Error rate NOT MEASURED: 0 of 20 InvocationClientErrors/InvocationServerErrors ' +
  'reads returned a datapoint, so AWS/Bedrock publishes no error series for these models. ' +
  'Reported as null, NOT as 0% - a 0% error rate is the most flattering value this field can ' +
  'take. · Cached 12s ago';

describe('provenanceDetail — the backend honesty note is carried, not restated', () => {
  it('source and note are both carried for the real runtime response', () => {
    const detail = provenanceDetail({
      source: 'cloudwatch-aws-bedrock (1 region(s))',
      note: RUNTIME_NOTE,
    });
    expect(detail).toContain('cloudwatch-aws-bedrock (1 region(s))');
    expect(detail).toContain('0 of 20 InvocationClientErrors');
    expect(detail).toContain('Reported as null, NOT as 0%');
    // The joiner must not be an em dash: banned in rendered strings here.
    expect(detail).not.toContain('—');
  });

  it('a response with no note degrades to its source alone, not to a fabricated sentence', () => {
    expect(provenanceDetail({ source: 'sagemaker-list-endpoints', note: null }))
      .toBe('sagemaker-list-endpoints');
    expect(provenanceDetail({ source: 'sagemaker-list-models' }))
      .toBe('sagemaker-list-models');
  });

  it('an absent response yields undefined, so LiveDataBadge falls back to its own text', () => {
    expect(provenanceDetail(null)).toBeUndefined();
    expect(provenanceDetail(undefined)).toBeUndefined();
    // Paired positive: the helper is not simply returning undefined for everything.
    expect(provenanceDetail({ source: 'x', note: 'y' })).toBe('x. y');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 5. Denominators. The mandated "count rendered without its denominator" mutation.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('catalogScopeLabel — the selector states how much of the catalog it shows', () => {
  it('both numbers and the provider count are present for the real catalog', () => {
    const label = catalogScopeLabel(30, { total: 126, providers: new Array(18).fill('p') }, true);
    expect(label).toBe('Showing 30 of 126 models, 18 providers');
    // Asserted as the exact string, not as "contains 126": a label that dropped the
    // numerator, the denominator or the ` of ` joiner all have to fail here.
    expect(label).toContain(' of ');
    expect(label).toContain('30');
    expect(label).toContain('126');
  });

  it('null while the read is unanswered or not live, because 0 of 0 is a measurement', () => {
    expect(catalogScopeLabel(5, null, false)).toBeNull();
    expect(catalogScopeLabel(5, undefined, true)).toBeNull();
    expect(catalogScopeLabel(5, { total: 126, providers: [] }, false)).toBeNull();
    // Paired positive on the same inputs with the only differing argument flipped, so a
    // helper mutated to `return null` cannot pass this test.
    expect(catalogScopeLabel(5, { total: 126, providers: [] }, true))
      .toBe('Showing 5 of 126 models, 0 providers');
  });
});

describe('runtimeMatchLabel — how much of the table the live read reached', () => {
  it('carries numerator and denominator, and the two are distinguishable', () => {
    expect(runtimeMatchLabel(2, 3)).toBe('2 of 3 matched in CloudWatch');
    expect(runtimeMatchLabel(0, 3)).toBe('0 of 3 matched in CloudWatch');
    expect(runtimeMatchLabel(3, 3)).toBe('3 of 3 matched in CloudWatch');
    // A label that printed only the numerator would make 0 of 3 and 0 of 30 identical.
    expect(runtimeMatchLabel(0, 3)).not.toBe(runtimeMatchLabel(0, 30));
    expect(runtimeMatchLabel(0, 30)).toContain('30');
  });
});

describe('the SageMaker inventory tiles render their denominator', () => {
  /**
   * `in_service`, `creating` and `failed` PARTITION `total`, so printing them bare left a
   * reader unable to tell "1 InService out of 1" from "1 out of 40". Measured today:
   * total 1, in_service 1, creating 0, failed 0 - the exact estate where a bare "1" and a
   * bare "0" are least informative.
   *
   * COUNTED, not `toContain`. One `toContain` is satisfied by any single copy, so deleting
   * two of the three denominators would pass it; this fails the moment any one goes.
   */
  it('all three status tiles carry `of ${smEndpoints.total}`, and they are three distinct fields', () => {
    const matches = DRAWER.match(
      /\$\{smEndpoints\.(in_service|creating|failed)\} of \$\{smEndpoints\.total\}/g,
    );
    expect(matches).toHaveLength(3);
    expect(new Set(matches).size).toBe(3);
  });

  it('no status field is rendered bare, outside the denominator template', () => {
    for (const field of ['in_service', 'creating', 'failed'] as const) {
      const all = DRAWER.match(new RegExp(`smEndpoints\\.${field}\\b`, 'g')) ?? [];
      const withDenominator = DRAWER.match(
        new RegExp(`\\$\\{smEndpoints\\.${field}\\} of \\$\\{smEndpoints\\.total\\}`, 'g'),
      ) ?? [];
      // Positive first: the field IS rendered, exactly once, and with its denominator.
      expect(withDenominator).toHaveLength(1);
      expect(all).toHaveLength(1);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 6. AWS lifecycle — a live catalog field, and null is not ACTIVE.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('lifecycleChip — AWS lifecycleStatus, with null as its own state', () => {
  it('the two states AWS actually publishes today are distinguished', () => {
    // 118 ACTIVE / 8 LEGACY over 126, measured 2026-11-10.
    expect(lifecycleChip('ACTIVE').label).toBe('Active');
    expect(lifecycleChip('LEGACY').label).toBe('Legacy');
    expect(lifecycleChip('ACTIVE').cls).toContain('emerald');
    expect(lifecycleChip('LEGACY').cls).toContain('amber');
    expect(lifecycleChip('LEGACY').title).toContain('retirement path');
  });

  it('null is NEUTRAL, not the reassuring band', () => {
    const unknown = lifecycleChip(null);
    expect(unknown.label).toBe('Lifecycle unknown');
    expect(unknown.cls).toContain('slate');
    // Both halves asserted, because `not.toBe` alone would pass for a deleted branch.
    expect(unknown.cls).not.toContain('emerald');
    expect(unknown.label).not.toBe('Active');
    expect(unknown.title).toContain('not the same as Active');
  });

  it('an unrecognised AWS value is rendered VERBATIM, not flattened into a known band', () => {
    // A new lifecycleStatus must show up as itself. Mapping it to ACTIVE would be the
    // reassuring fall-through this module has already been bitten by twice
    // (getRiskTierColors(null) returns the Low palette; `RISK_TIER_CONFIG[3]`).
    const future = lifecycleChip('SUNSET');
    expect(future.label).toBe('SUNSET');
    expect(future.cls).not.toContain('emerald');
    expect(future.title).toContain('SUNSET');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 7. Badge wiring. The mandated `live={true}` and "SageMaker mock badge deleted" mutations.
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * ProvenanceBadge is the three-arm badge, and this suite leans on it rendering a real
 * `MockDataBadge` on the not-live arm. That is asserted against `DataSourceIndicator.tsx`
 * rather than assumed: without this block, "I replaced a MockDataBadge with ProvenanceBadge"
 * would be an unverified claim about a file this change does not own.
 */
describe('ProvenanceBadge still degrades to a real Demo badge', () => {
  it('the not-live arm renders MockDataBadge and the in-flight arm renders PendingDataBadge', () => {
    expect(INDICATOR).toContain('if (loading) return <PendingDataBadge api={source} />;');
    // `scope` was added to this call on 2026-11-12 so two sibling badges that both degrade
    // to "Demo" can name what each covers (FleetPostureSection renders one for the headline
    // score and one for the illustrative pillars, and the pair was previously two identical
    // amber chips). The needle is updated rather than loosened: this assertion's job is to
    // prove the not-live arm returns a REAL MockDataBadge, so it must keep matching the
    // whole call. Shortening it to `toContain('MockDataBadge')` would pass against an
    // import line or a comment and stop pinning anything.
    expect(INDICATOR).toContain('return <MockDataBadge integration={integration ?? source} scope={scope} />;');
    // And LiveDataBadge itself still refuses to claim Live over live={false}.
    expect(INDICATOR).toContain('if (live === false) {');
    expect(INDICATOR).toContain('return <MockDataBadge integration={source} />;');
  });
});

/** Every `<ProvenanceBadge ...>` opening tag in a file, brace-depth aware. */
const badgeTags = (src: string) => openingTags(src, 'ProvenanceBadge');

describe('every provenance badge is driven by a real payload flag', () => {
  it('both files route ALL provenance through ProvenanceBadge, with no two-arm ternary left', () => {
    expect(badgeTags(COMPARISON)).toHaveLength(3);
    expect(badgeTags(DRAWER)).toHaveLength(2);
    // The two-arm shape is what collapsed in-flight onto "not connected". It must not
    // come back, and the positive above is what makes this negative meaningful.
    expect(COMPARISON).not.toContain('<MockDataBadge');
    expect(DRAWER).not.toContain('<MockDataBadge');
    expect(COMPARISON).not.toContain('<LiveDataBadge');
    expect(DRAWER).not.toContain('<LiveDataBadge');
  });

  it('NO badge hardcodes its own liveness', () => {
    const tags = [...badgeTags(COMPARISON), ...badgeTags(DRAWER)];
    expect(tags).toHaveLength(5);
    for (const tag of tags) {
      // Positive: `live=` is an identifier expression, not a literal. The negative
      // lookahead is what makes this fail on `live={true}` - a bare /live=\{[A-Za-z]/
      // would MATCH the `t` of `true`, which is how this gate would have been unfailable.
      expect(tag).toMatch(/live=\{(?!true\}|false\})[A-Za-z_$]/);
      // Belt and braces, in both directions.
      expect(tag).not.toMatch(/live=\{(true|false)\}/);
      // And the in-flight arm must be wired, or the three-arm badge is a two-arm one.
      expect(tag).toMatch(/loading=\{[A-Za-z_$]/);
      expect(tag).not.toMatch(/loading=\{(true|false)\}/);
      // Both the live-arm tooltip source and the not-live arm's setup guidance.
      expect(tag).toContain('source="');
      expect(tag).toContain('integration="');
    }
  });

  it('`loading` is the guarded form, never bare, so a poll cannot retract a verdict', () => {
    // `loading` alone re-enters true on every 60s poll, flickering Live back to Pending.
    expect(COMPARISON).toContain('const catalogPending = loading && !catalog;');
    expect(COMPARISON).toContain('const metricsPending = loading && !metrics;');
    expect(DRAWER).toContain('const inventoryPending = reading && !smModels && !smEndpoints;');
    expect(DRAWER).toContain('const metricsPending = reading && !metrics;');
  });

  it('each badge detail comes from the response own source/note, not a hand-typed sentence', () => {
    const tags = [...badgeTags(COMPARISON), ...badgeTags(DRAWER)];
    const withDetail = tags.filter(t => t.includes('detail={provenanceDetail('));
    expect(withDetail).toHaveLength(5);
  });
});

describe('THE SAGEMAKER BADGE IS NOT REPLACED BY A BEDROCK READ', () => {
  /**
   * The one badge in these two files that could NOT be re-pointed, and must not be.
   * SageMaker-hosted models are a different estate from Bedrock foundation models; the
   * runtime-metrics read next to it is AWS/Bedrock and swapping it in would be a wrong
   * number, not a wiring fix.
   *
   * What DID change is the arm count: the not-live arm still renders the identical
   * MockDataBadge (asserted above, in DataSourceIndicator), and an in-flight arm was added
   * because `/sagemaker/models` and `/sagemaker/endpoints` BOTH answer `live: true` on this
   * account today - so the old two-arm ternary spent every drawer-open telling the reader an
   * already-live integration was missing.
   */
  it('the SageMaker integration string survives, exactly once, on its own badge', () => {
    const sm = badgeTags(DRAWER).filter(t => t.includes('SageMaker ListModels / ListEndpoints'));
    expect(sm).toHaveLength(1);
    const tag = sm[0] as string;
    expect(tag).toContain('integration="SageMaker ListModels / ListEndpoints"');
    expect(tag).toContain('source="SageMaker ListModels / ListEndpoints"');
    expect(tag).toContain('live={inventoryLive}');
  });

  it('the SageMaker badge reads SageMaker responses and nothing else', () => {
    const sm = badgeTags(DRAWER).find(t => t.includes('SageMaker ListModels / ListEndpoints'));
    expect(sm).toBeTruthy();
    // `inventoryLive` must be derived from the two SageMaker payloads only. If a Bedrock
    // payload were substituted, this exact line would have to change.
    expect(DRAWER).toContain('const inventoryLive = !!smModels?.live || !!smEndpoints?.live;');
    // And the Bedrock runtime read must stay on its own, separately badged block.
    expect(DRAWER).toContain('const metricsLive = !!metrics?.live;');
    expect(sm).not.toContain('metrics');
  });

  it('the per-model runtime badge is CloudWatch, and the two badges are not the same one', () => {
    const cw = badgeTags(DRAWER).filter(t => t.includes('integration="CloudWatch per-model runtime"'));
    expect(cw).toHaveLength(1);
    expect(cw[0] as string).toContain('live={metricsLive}');
    // `live={liveRuntime ...}` was the old conflation: a successful read with no matching
    // row was badged as a missing integration. Whether a row matched is a separate claim,
    // and it is rendered separately.
    expect(cw[0] as string).not.toContain('liveRuntime');
    expect(DRAWER).toContain('no row for this model');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 8. The guards actually reach the render sites. A pure function nobody calls is not a gate.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('the nullability guards are CALLED at every live render site', () => {
  it('ModelComparison derives its latency through the guard, not off the raw field', () => {
    expect(COMPARISON).toContain('liveLatencyMs: measuredLatencyMs(liveRow),');
    // The raw field must not be read anywhere in this file outside the guard itself.
    const raw = COMPARISON.match(/liveRow[?.]*\.avg_latency_ms/g) ?? [];
    expect(raw).toHaveLength(0);
    // Paired positive: the field IS still read, inside the guard, from its parameter.
    expect(COMPARISON).toContain('return row.avg_latency_ms > 0 ? row.avg_latency_ms : null;');
  });

  it('ModelDrawer renders latency through the guard, never liveRuntime.avg_latency_ms', () => {
    const guarded = DRAWER.match(/measuredLatencyMs\(liveRuntime\)/g) ?? [];
    expect(guarded.length).toBeGreaterThanOrEqual(2);
    expect(DRAWER).not.toContain('liveRuntime.avg_latency_ms');
    expect(DRAWER).not.toContain('liveRuntime?.avg_latency_ms');
  });

  it('both files render the error rate through formatErrorRatePct', () => {
    expect((COMPARISON.match(/formatErrorRatePct\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((DRAWER.match(/formatErrorRatePct\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
    // And neither file does the arithmetic itself, which is how the guard gets bypassed.
    expect(COMPARISON).not.toContain('error_rate_pct.toFixed');
    expect(DRAWER).not.toContain('error_rate_pct.toFixed');
  });

  it('no live measured quantity is coerced with ?? 0 or || 0 in either file', () => {
    // The module's standing rule, enforced over the live field names specifically so the
    // assertion cannot be satisfied by an unrelated `?? 0` elsewhere.
    for (const src of [COMPARISON, DRAWER]) {
      for (const field of [
        'error_rate_pct', 'avg_latency_ms', 'invocations', 'client_errors', 'server_errors',
        'fleet_error_rate_pct', 'in_service', 'creating', 'failed',
      ]) {
        expect(src).not.toContain(`${field} ?? 0`);
        expect(src).not.toContain(`${field} || 0`);
      }
    }
    // Paired POSITIVE so this block cannot pass vacuously over an empty string: the
    // nullable derive it defends is really present.
    expect(COMPARISON).toContain('liveErrorRate: liveRow?.error_rate_pct ?? null,');
    expect(COMPARISON).toContain('liveInvocations: liveRow ? liveRow.invocations : null,');
  });

  it('a live AWS lifecycle really reaches the unified model and the table', () => {
    expect(COMPARISON).toContain('lifecycle: liveModel.lifecycle,');
    // The seeded fallback gets null, NOT a borrowed ACTIVE.
    expect(COMPARISON).toContain("lifecycle: null as string | null, isLive: false");
    // And it is rendered: a field on the derive that no row reads is terminal.
    expect(COMPARISON).toContain("{ label: 'AWS Lifecycle', key: 'lifecycle'");
    expect(COMPARISON).toContain("'lifecycle', 'liveLatency'");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 9. Rendered-string hygiene for the strings this change introduces.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('the strings this change renders obey the house rules', () => {
  it('the banned vocabulary appears in neither file rendered output', () => {
    const banned = [
      'population', 'spine', 'cadence', 'rung', 'rungs', 'inversion', 'inversions',
      'ladder', 'tombstone', 'tombstones',
    ];
    for (const [name, src] of [['ModelComparison', COMPARISON], ['ModelDrawer', DRAWER]] as const) {
      // Only quoted/JSX-visible text matters; the files are comment-stripped already, so a
      // match here is a real rendered string or an identifier. Assert on the banned words
      // as whole words so `populationReconcile`-style identifiers are not false failures.
      for (const word of banned) {
        const hits = src.match(new RegExp(`(?<![A-Za-z])${word}(?![A-Za-z])`, 'gi')) ?? [];
        expect(hits, `${name} renders the banned word "${word}"`).toHaveLength(0);
      }
    }
  });

  it('the helper-produced strings carry no em dash', () => {
    const rendered = [
      runtimeGapTitle(true, 'Error rate'),
      runtimeGapTitle(false, 'Error rate'),
      catalogScopeLabel(30, { total: 126, providers: [] }, true) as string,
      runtimeMatchLabel(2, 3),
      lifecycleChip(null).title,
      lifecycleChip('ACTIVE').title,
      lifecycleChip('LEGACY').title,
      provenanceDetail({ source: 's', note: 'n' }) as string,
    ];
    expect(rendered).toHaveLength(8);
    for (const s of rendered) {
      expect(typeof s).toBe('string');
      expect(s).not.toContain('—');
    }
  });

  /**
   * CARDINALITY PIN, and it replaced a `toBeGreaterThanOrEqual` that a mutation SURVIVED.
   *
   * The original form was `>= 6` over ModelDrawer, which really has SEVEN: four inventory
   * tiles plus three runtime cells. Replacing one with a bare `'-'` left six, which still
   * satisfied the floor, so mutation 8c came back GREEN - the only survivor of 36, and
   * found only by mutation. A floor with slack in it is not a gate; CLAUDE.md's device for
   * a judgement-call set with no independent source is an exact membership assertion, so
   * shrinking it shows up as a diff rather than as silence.
   *
   * The second assertion is the sharper one: it pins the three runtime cells SPECIFICALLY,
   * by requiring the italic Not-measured span to carry a `runtimeGapTitle(...)` tooltip.
   * That is the pairing that makes the state honest - an absent number plus the reason it
   * is absent - and it cannot be satisfied by one of the SageMaker tiles, which have a
   * different (and correct) tooltip.
   */
  it('a failed live read renders "Not measured" in italics, never a dash', () => {
    expect(COMPARISON.match(/italic[^>]*>Not measured</g)).toHaveLength(4);
    expect(DRAWER.match(/italic[^>]*>Not measured</g)).toHaveLength(7);
  });

  it('every live runtime cell pairs its absent number with the REASON it is absent', () => {
    const paired = (src: string) =>
      src.match(/italic[^>]*title=\{runtimeGapTitle\([^)]*\)\}>Not measured</g);
    // Three cells each: latency, error rate, invocations.
    expect(paired(COMPARISON)).toHaveLength(3);
    expect(paired(DRAWER)).toHaveLength(3);
    // Paired positive, so the regex above cannot be the only thing holding this up: the
    // helper is called at least once per cell in each file.
    expect((COMPARISON.match(/runtimeGapTitle\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((DRAWER.match(/runtimeGapTitle\(/g) ?? []).length).toBe(3);
  });
});
