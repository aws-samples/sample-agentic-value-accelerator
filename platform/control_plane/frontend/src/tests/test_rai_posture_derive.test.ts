/**
 * The RAI rubric's pure derivations must not let a context signal grade anything,
 * and must never render an unread value as a zero.
 *
 * vitest here runs with no jsdom, so this is the layer the rules are verifiable at — the
 * established pattern in this module (`policyDriftDerive`, `governanceSourceLiveness`,
 * `governProgram`). The rendering rules these back are stated in `AISafety.tsx`'s header.
 *
 * What is pinned:
 *   - `tallyRaiGrades` partitions the eight dimensions: strong + partial + gap equals the
 *     measured count, and the remainder is its OWN bucket, never folded into a grade. A
 *     tally that silently dropped a dimension would make the donut disagree with the hero.
 *   - An unrecognised `grade` string counts as NOT measured rather than being coerced into
 *     a band — the `ScorecardStrip.tsx` fall-through defect, in its new location.
 *   - `splitRaiSignals` reads `grading` off the payload instead of re-deciding per signal
 *     id. The backend (`core/rai_dimension_verdicts`) owns that rule; a second copy here
 *     is exactly the drift it exists to prevent.
 *   - `formatRaiRatio` renders `—` for an unread value and never `0`. "0 of 7 protected"
 *     and "nobody could read it" support opposite conclusions.
 */
import { describe, expect, it } from 'vitest';

import {
  formatRaiRatio,
  splitRaiSignals,
  tallyRaiGrades,
  type RaiDimensionAssessment,
  type RaiDimensionId,
  type RaiSignal,
} from '../components/govern/safety/safetyData';

function signal(over: Partial<RaiSignal> & { id: string }): RaiSignal {
  return {
    label: 'Signal',
    api: 'bedrock:GetGuardrail',
    grading: true,
    measured: true,
    numerator: 0,
    denominator: 7,
    share_pct: 0,
    unmeasured_count: 0,
    detail: 'detail',
    unmeasured_reason: null,
    ...over,
  };
}

function dim(
  id: RaiDimensionId,
  over: Partial<RaiDimensionAssessment> = {},
): RaiDimensionAssessment {
  return {
    id,
    name: id,
    measured: true,
    coverage_pct: 0,
    grade: 'gap',
    signals: [],
    grading_measured: 1,
    grading_total: 1,
    context_measured: 0,
    context_total: 0,
    verdict: 'dimension-no-measured-coverage',
    outcome: 'fail',
    confidence: 0.85,
    evidence: 'evidence',
    unmeasured_reason: null,
    ...over,
  };
}

describe('tallyRaiGrades', () => {
  it('keeps "not measured" as its own bucket rather than folding it into a grade', () => {
    const t = tallyRaiGrades([
      dim('safety', { grade: 'gap' }),
      dim('governance', { grade: 'partial', coverage_pct: 65.6 }),
      dim('transparency', { grade: 'strong', coverage_pct: 100 }),
      dim('fairness', { measured: false, grade: null, coverage_pct: null }),
    ]);
    expect(t).toEqual({ strong: 1, partial: 1, gap: 1, notMeasured: 1 });
    // The partition the donut and the hero both depend on.
    expect(t.strong + t.partial + t.gap + t.notMeasured).toBe(4);
  });

  it('counts an unrecognised grade as NOT measured, never as a band', () => {
    // A renderer that coerced this into a band would be the ScorecardStrip fall-through:
    // swapping one false assertion for its opposite.
    const t = tallyRaiGrades([
      dim('safety', { grade: 'excellent' }),
      dim('fairness', { grade: null }),
      dim('governance', { grade: undefined }),
    ]);
    expect(t).toEqual({ strong: 0, partial: 0, gap: 0, notMeasured: 3 });
  });

  it('counts an unmeasured dimension as unmeasured even when a grade is present', () => {
    // `measured: false` wins. A stale grade beside it must not resurrect a verdict.
    const t = tallyRaiGrades([dim('safety', { measured: false, grade: 'strong' })]);
    expect(t.strong).toBe(0);
    expect(t.notMeasured).toBe(1);
  });

  it('returns an all-zero tally for an empty payload', () => {
    expect(tallyRaiGrades([])).toEqual({ strong: 0, partial: 0, gap: 0, notMeasured: 0 });
  });
});

describe('splitRaiSignals', () => {
  it('separates the signals that moved the grade from the ones that could not', () => {
    const d = dim('safety', {
      signals: [
        signal({ id: 'agent-guardrail-attachment', grading: true, numerator: 0, denominator: 7 }),
        signal({ id: 'guardrail-harmful-content-filters', grading: false, numerator: 7, denominator: 7, share_pct: 100 }),
        signal({ id: 'bedrock-eval-safety-metrics', grading: false, numerator: 18, denominator: 18, share_pct: 100 }),
      ],
    });
    const { grading, context } = splitRaiSignals(d);
    expect(grading.map(s => s.id)).toEqual(['agent-guardrail-attachment']);
    expect(context.map(s => s.id)).toEqual([
      'guardrail-harmful-content-filters',
      'bedrock-eval-safety-metrics',
    ]);
    // The reference-account shape: two context signals at 100% beside a grading signal at
    // 0%, and the dimension is a gap. If the split ever let those into the grade, Safety
    // would read "partial" on an estate where nothing filters anything.
    expect(context.every(s => s.share_pct === 100)).toBe(true);
    expect(d.coverage_pct).toBe(0);
    expect(d.grade).toBe('gap');
  });

  it('partitions every signal exactly once', () => {
    const d = dim('governance', {
      signals: [
        signal({ id: 'a', grading: true }),
        signal({ id: 'b', grading: false }),
        signal({ id: 'c', grading: true }),
      ],
    });
    const { grading, context } = splitRaiSignals(d);
    expect(grading.length + context.length).toBe(d.signals.length);
    expect(new Set([...grading, ...context].map(s => s.id)).size).toBe(3);
  });
});

describe('formatRaiRatio', () => {
  it('renders a measured zero as 0 / 7, which is a finding', () => {
    expect(formatRaiRatio(signal({ id: 'x', numerator: 0, denominator: 7 }))).toBe('0 / 7');
  });

  it('renders an unread value as an em dash, never as 0', () => {
    const unread = signal({
      id: 'x', measured: false, numerator: null, denominator: null, share_pct: null,
      unmeasured_reason: 'AccessDenied',
    });
    expect(formatRaiRatio(unread)).toBe('—');
    expect(formatRaiRatio(unread)).not.toContain('0');
  });

  it('renders an em dash when the payload claims measured but omits a side', () => {
    // Defensive: a partially-populated row must not become "0 / 7" or "7 / NaN".
    expect(formatRaiRatio(signal({ id: 'x', measured: true, numerator: 7, denominator: null })))
      .toBe('—');
    expect(formatRaiRatio(signal({ id: 'x', measured: true, numerator: null, denominator: 7 })))
      .toBe('—');
  });

  it('renders an empty population as an em dash, not 0 / 0', () => {
    // `0/0` is undefined. An account with no SageMaker endpoint has no bias share, and the
    // backend sends `measured: false` for exactly this case.
    expect(formatRaiRatio(signal({
      id: 'x', measured: false, numerator: 0, denominator: 0, share_pct: null,
    }))).toBe('—');
  });
});
