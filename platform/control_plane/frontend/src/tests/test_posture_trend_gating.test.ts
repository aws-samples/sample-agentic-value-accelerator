/**
 * Tests for `resolveTrendChip` in `components/govern/GovernPostureScore.tsx` — the gate that
 * decides whether the Governance Posture Score card's trend chip is allowed to name a
 * direction.
 *
 * THE DEFECT UNDER TEST
 * ---------------------
 * The backend needs at least two previously recorded posture calculations to compare the
 * current score against, and below that `_calculate_trend` returned `(STABLE, 0.0)` — with
 * `PostureScore.trend` defaulting to `STABLE` in the schema as well. This chip rendered
 * `TREND_CONFIG[scoreData.trend]` unconditionally, so an empty history store produced a flat
 * grey arrow reading **"Stable"**: a measurement claim, under the card's badge, about a store
 * that had recorded nothing.
 *
 * The sparkline immediately below the chip had ALREADY been fixed to render "Not measured"
 * for the very same empty store (see test_posture_history_gating.test.ts). One card asserted
 * both at once, and that contradiction is how this survived — the chart was the thing under
 * audit, and the chip is the thing a reader quotes.
 *
 * It is the normal state after a restart, not an edge case: the backend history store is
 * in-process and only a score calculation appends to it.
 *
 * WHY THESE ARE STRUCTURAL ASSERTIONS
 * -----------------------------------
 * The bug class is "a direction nobody measured rendered as a measurement". So the tests
 * assert the CONTRACT — a trend that is not a known direction yields `measured: false`, no
 * label borrowed from the measured vocabulary, and NO delta — rather than pinning copy. A
 * test that asserted "renders Stable on a cold process" would have passed against the defect.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { resolveTrendChip } from '../components/govern/GovernPostureScore';
import type { PostureScoreResponse, PostureTrend } from '../api/client';

const DIRECTIONS: PostureTrend[] = ['improving', 'stable', 'degrading'];

/** The slice of the score payload the chip reads. */
function payload(
  trend: PostureTrend | null,
  trend_delta: number | null,
  trend_basis?: number,
): Pick<PostureScoreResponse, 'trend' | 'trend_delta' | 'trend_basis'> {
  return { trend, trend_delta, trend_basis };
}

describe('resolveTrendChip — the unmeasured gate', () => {
  it('reports no trend when the backend sent null, instead of "Stable"', () => {
    const state = resolveTrendChip(payload(null, null, 0));
    expect(state.measured).toBe(false);
    // The exact regression: the chip must not say "stable", in any casing.
    expect(state.label.toLowerCase()).not.toContain('stable');
    expect(state.label).toBe('No trend recorded');
  });

  it('publishes no delta when the trend is unmeasured', () => {
    const state = resolveTrendChip(payload(null, null, 0));
    expect(state.delta).toBeNull();
    expect(state.deltaDirection).toBeNull();
  });

  it('publishes no delta even when the backend sends one alongside a null trend', () => {
    // The old render condition was `trend_delta !== 0`, which suppressed the delta on an
    // unmeasured trend only by the accident that the unmeasured default happened to be 0.0.
    // A half-finished change, or a cache holding an older payload shape, breaks that luck.
    for (const orphan of [-12.5, -0.1, 0.1, 9.9]) {
      const state = resolveTrendChip(payload(null, orphan, 0));
      expect(state.measured).toBe(false);
      expect(state.delta).toBeNull();
    }
  });

  it('never attaches a delta to an unmeasured trend, for any delta at all', () => {
    fc.assert(
      fc.property(
        fc.float({ min: -100, max: 100, noNaN: true }),
        fc.integer({ min: 0, max: 1 }),
        (delta, basis) => {
          const state = resolveTrendChip(payload(null, delta, basis));
          expect(state.measured).toBe(false);
          expect(state.delta).toBeNull();
          expect(state.deltaDirection).toBeNull();
        },
      ),
    );
  });

  it('does not use a flat arrow for "no trend"', () => {
    // A horizontal arrow is the symbol for "measured, and it did not move". Reusing it for
    // "not measured" would reintroduce the claim in pictures after removing it in words.
    const state = resolveTrendChip(payload(null, null, 0));
    expect(state.icon).toBe('minus-circle');
    expect(state.icon).not.toBe('arrow-right');
  });

  it('reports no trend when the payload is absent entirely', () => {
    for (const absent of [null, undefined]) {
      const state = resolveTrendChip(absent);
      expect(state.measured).toBe(false);
      expect(state.delta).toBeNull();
    }
  });

  it('treats an unrecognised trend value as unmeasured rather than crashing', () => {
    // A backend that grows a tri-state, or a fixture carrying a stray string, used to index
    // TREND_CONFIG to `undefined` and then throw on `.icon` at render time.
    for (const bogus of ['unknown', 'STABLE', 'flat', '', 0, false, {}]) {
      const state = resolveTrendChip({
        trend: bogus,
        trend_delta: 3,
        trend_basis: 9,
      } as unknown as PostureScoreResponse);
      expect(state.measured).toBe(false);
      expect(state.delta).toBeNull();
    }
  });

  it('states the recorded-sample count so "no trend" is never mute about why', () => {
    expect(resolveTrendChip(payload(null, null, 0)).basis).toContain('0 are recorded');
    expect(resolveTrendChip(payload(null, null, 1)).basis).toContain('1 is recorded');
  });

  it('says the store is in-process, so a reader does not read this as a fault', () => {
    const basis = resolveTrendChip(payload(null, null, 0)).basis;
    expect(basis).toMatch(/in-process/i);
    expect(basis).toMatch(/restart/i);
    expect(basis).toMatch(/at least 2/i);
    // And it must explicitly deny the claim it replaced.
    expect(basis).toMatch(/not being reported as stable/i);
  });

  it('degrades gracefully when trend_basis is missing or unusable', () => {
    for (const bad of [undefined, null, NaN, 'four']) {
      const state = resolveTrendChip({
        trend: null,
        trend_delta: null,
        trend_basis: bad,
      } as unknown as PostureScoreResponse);
      expect(state.measured).toBe(false);
      // No invented count — it says the count is unknown instead.
      expect(state.basis).toMatch(/did not report how many/i);
    }
  });
});

describe('resolveTrendChip — a measured trend', () => {
  it('renders each real direction with its own label', () => {
    expect(resolveTrendChip(payload('improving', 6, 4)).label).toBe('Improving');
    expect(resolveTrendChip(payload('stable', 1, 4)).label).toBe('Stable');
    expect(resolveTrendChip(payload('degrading', -8, 4)).label).toBe('Degrading');
  });

  it('keeps "Stable" reachable — it just has to have been measured', () => {
    // The gate must not be a blanket refusal. `stable` keeps its meaning, and that meaning
    // is only worth reading because it is now unreachable without a comparison.
    const state = resolveTrendChip(payload('stable', 0, 2));
    expect(state.measured).toBe(true);
    expect(state.label).toBe('Stable');
  });

  it('formats a signed delta', () => {
    expect(resolveTrendChip(payload('improving', 6.25, 4)).delta).toBe('+6.3');
    expect(resolveTrendChip(payload('degrading', -6.25, 4)).delta).toBe('-6.3');
  });

  it('marks the delta direction for colouring', () => {
    expect(resolveTrendChip(payload('improving', 2, 4)).deltaDirection).toBe('up');
    expect(resolveTrendChip(payload('degrading', -2, 4)).deltaDirection).toBe('down');
  });

  it('shows no delta for an exactly flat measured trend', () => {
    // "(+0.0)" adds nothing and reads as precision. The chip's own label already says it.
    const state = resolveTrendChip(payload('stable', 0, 4));
    expect(state.measured).toBe(true);
    expect(state.delta).toBeNull();
  });

  it('shows no delta when the backend omits one, rather than printing 0', () => {
    // Should not happen — the backend nulls the two together — but a direction with a
    // missing delta must not acquire a fabricated 0.0 on the way to the screen.
    const state = resolveTrendChip(payload('improving', null, 4));
    expect(state.measured).toBe(true);
    expect(state.delta).toBeNull();
  });

  it('ignores a non-finite delta rather than rendering NaN', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const state = resolveTrendChip(payload('improving', bad, 4));
      expect(state.measured).toBe(true);
      expect(state.delta).toBeNull();
    }
  });

  it('names the comparison population so the chip is traceable', () => {
    expect(resolveTrendChip(payload('improving', 6, 5)).basis)
      .toContain('5 recorded posture calculations');
    // Still says the span is process uptime, because a measured trend over an in-process
    // store is exactly where a "30-day trend" claim would creep back in.
    expect(resolveTrendChip(payload('improving', 6, 5)).basis).toMatch(/uptime/i);
  });

  it('is measured for every real direction, whatever the delta', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DIRECTIONS),
        fc.float({ min: -100, max: 100, noNaN: true }),
        fc.integer({ min: 2, max: 500 }),
        (trend, delta, basis) => {
          const state = resolveTrendChip(payload(trend, delta, basis));
          expect(state.measured).toBe(true);
          // A delta is shown iff it is non-zero, and its sign always matches.
          if (delta === 0) {
            expect(state.delta).toBeNull();
          } else {
            expect(state.deltaDirection).toBe(delta > 0 ? 'up' : 'down');
          }
        },
      ),
    );
  });

  it('never reports measured without a label and an icon', () => {
    fc.assert(
      fc.property(
        fc.option(fc.constantFrom(...DIRECTIONS), { nil: null }),
        fc.option(fc.float({ min: -100, max: 100, noNaN: true }), { nil: null }),
        fc.option(fc.integer({ min: 0, max: 99 }), { nil: undefined }),
        (trend, delta, basis) => {
          const state = resolveTrendChip(payload(trend, delta, basis));
          expect(state.label.length).toBeGreaterThan(0);
          expect(state.icon.length).toBeGreaterThan(0);
          expect(state.basis.length).toBeGreaterThan(0);
          // The invariant that matters: a delta implies a measured trend.
          if (state.delta !== null) expect(state.measured).toBe(true);
          // And "measured" is true only for a direction the config knows.
          expect(state.measured).toBe(trend !== null);
        },
      ),
    );
  });
});
