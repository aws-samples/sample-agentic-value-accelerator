/**
 * A FAILED JUDGE CALL IS NOT A ZERO, AND A MEASURED ZERO IS NOT A FAILED JUDGE CALL.
 *
 * `evaluation_runner.py` used to write `{"score": 0.0, "passed": False}` whenever an
 * LLM-judge call FAILED. That made a failed read indistinguishable from a judged zero,
 * and it did so in the ALARMING direction: the fabricated 0 force-failed hard gates,
 * dragged its category mean down, and `RunSummary.overallScore` defaulted to `0`, so a
 * run in which every judge died published a catastrophic 0% over zero measurements. The
 * backend now sends `null` for `score`, `passed` and `overallScore`, plus three count
 * buckets (`measured` / `unmeasured` / `total`) at the sample, case and run levels.
 *
 * Mirroring that on the wire is the easy half. The hard half is that EVERY renderer read
 * of those fields was a trap in JavaScript, and each trap has a reassuring twin:
 *
 *   `null <= 2` and `null >= 0` are both TRUE   a bare comparison lands on a band
 *   `Math.round(null)` is 0                     a fabricated zero in a heatmap cell
 *   `null.toFixed(1)` THROWS                    a crash, not a blank
 *   `0 + null` is 0                             a null silently averages as a zero
 *   `null - 93.1` is -93.1                      a confident full-scale regression
 *   `passed ? emerald : red`                    null is falsy, so it goes RED
 *   `winner ?? 'tie'`                           an unread battle becomes a measured tie
 *
 * THE DOCTRINE THESE TESTS PIN, in both directions:
 *   1. An unmeasured input is EXCLUDED from a score. Never `?? 0`, never `?? 100`.
 *   2. A MEASURED ZERO MUST SURVIVE as a failing zero. Half the fixes above are one
 *      keystroke away from suppressing it too.
 *   3. Inflating severity is exactly as dishonest as a reassuring pass. A null renders
 *      NEUTRAL: not emerald, not amber, not red.
 *   4. Three buckets, never two: `measured + unmeasured === total`.
 *   5. No fall-through arm lands on a reassuring verdict, and no new `Verdict` literal
 *      was invented — incompleteness is disclosed by the COUNTS.
 *
 * A second, symmetrical defect is pinned at the bottom of this file: the PAIRWISE battle
 * path had the same bug pointed the REASSURING way. `{"1": "A", "2": "B"}.get(str(raw
 * .get("winner")), "tie")` mapped the string `"None"` through its default arm, so an
 * unparseable judge reply became a TIE — and `consistent: w1 == w2` came out TRUE,
 * because both unread sides "agreed" on the fabricated value. It presented as a
 * CONSISTENT tie, the strongest claim that surface can make.
 *
 * Vitest here runs with no jsdom and no React Testing Library, so component bodies cannot
 * be rendered. The derivations are extracted into `components/evaluation/scoreBasis.ts`
 * precisely so these rules are verifiable — the established pattern in this repo (see
 * test_failed_read_vs_measured_zero.test.ts).
 */

import { describe, it, expect } from 'vitest';
import {
  CASE_STATE_LABEL,
  EVIDENCE_TONE_CLASS,
  HARD_GATE_STATE_CLASS,
  HEAT_BAND_CLASS,
  NOT_MEASURED,
  NO_SCORE,
  SCORE_TONE_CLASS,
  caseState,
  caseTriple,
  categoryBreakdown,
  completedRunTrend,
  evaluatorCountText,
  formatScore,
  hardGateHeadline,
  hardGateState,
  hardGateTriple,
  hasScore,
  heatBand,
  incompleteNote,
  measuredPointCount,
  overallScoreText,
  pairwiseLean,
  pairwiseRowTriple,
  pairwiseTally,
  pairwiseTallyPartitions,
  partitions,
  radarData,
  rollUpResults,
  runEvaluatorTriple,
  sampleCountText,
  sampleTriple,
  scoreBarWidth,
  scoreDelta,
  scoreText,
  scoreTextExact,
  scoreTone,
  unmeasuredCategoryNames,
  unmeasuredNote,
  unmeasuredResultNames,
  winnerState,
} from '../components/evaluation/scoreBasis';
import { evidenceLabel } from '../components/evaluation/types';
import type {
  EvalCase,
  EvaluatorResult,
  PairwiseBattle,
  PairwiseResult,
  RunSummary,
  Verdict,
} from '../components/evaluation/types';
import { DEMO_APPS, DEMO_RUNS, DEMO_RUN_KYC } from '../components/evaluation/demoData';

// ─────────────────────────── fixtures ───────────────────────────

const row = (over: Partial<EvaluatorResult> = {}): EvaluatorResult => ({
  id: 'contextual-grounding',
  name: 'Contextual Grounding',
  category: 'accuracy',
  gate: 'hard',
  score: 94,
  threshold: 90,
  passed: true,
  ...over,
});

/** Every judge call for this evaluator failed. No score, no verdict. */
const unmeasured = (over: Partial<EvaluatorResult> = {}): EvaluatorResult =>
  row({ score: null, passed: null, evidenceType: 'judge-unavailable', ...over });

/** The judge answered, and the answer was zero. The opposite fact. */
const measuredZero = (over: Partial<EvaluatorResult> = {}): EvaluatorResult =>
  row({ score: 0, passed: false, evidenceType: 'llm-judge', ...over });

// ─────────────── the JS traps themselves, documented as live ───────────────

describe('the JavaScript traps this module exists to neutralise', () => {
  it('a null compares TRUE against a threshold boundary, so a bare comparison lands on a band', () => {
    // Not a test of our code — a test that the hazard is real, so nobody "simplifies"
    // `hasScore(x) && x >= t` back down to `x >= t`.
    const nothing = null as unknown as number;
    expect(nothing <= 2).toBe(true);
    expect(nothing >= 0).toBe(true);
    expect(nothing >= 95).toBe(false);
  });

  it('Math.round(null) is 0 and 0 + null is 0', () => {
    expect(Math.round(null as unknown as number)).toBe(0);
    expect(0 + (null as unknown as number)).toBe(0);
  });

  it('subtracting a null yields a confident full-scale delta', () => {
    expect((null as unknown as number) - 93.1).toBe(-93.1);
    expect(93.1 - (null as unknown as number)).toBe(93.1);
  });

  it('a null `passed` is falsy, so a two-arm ternary sends it to the FAILING arm', () => {
    const passed: boolean | null = null;
    expect(passed ? 'emerald' : 'red').toBe('red');
  });
});

// ─────────────────────────── formatting ───────────────────────────

describe('formatScore / scoreText / scoreTextExact / overallScoreText', () => {
  it('a null score formats as nothing, so the caller must use the absence vocabulary', () => {
    expect(formatScore(null)).toBeNull();
    expect(formatScore(undefined)).toBeNull();
  });

  it('a null never renders as a number, and never as 0', () => {
    for (const text of [scoreText(null), scoreTextExact(null), overallScoreText(null)]) {
      expect(text).not.toMatch(/\d/);
      expect(text).not.toBe('0');
      expect(text).not.toBe('0%');
      expect(text).not.toBe('0.0%');
    }
    expect(scoreText(null)).toBe(NOT_MEASURED);
    expect(scoreTextExact(null)).toBe(NOT_MEASURED);
    expect(overallScoreText(null)).toBe(NO_SCORE);
  });

  it('A MEASURED ZERO STILL RENDERS AS ZERO — the other half of the doctrine', () => {
    expect(formatScore(0)).toBe('0.0');
    expect(scoreText(0)).toBe('0.0%');
    expect(scoreTextExact(0)).toBe('0%');
    expect(overallScoreText(0)).toBe('0.0%');
  });

  it('the absence vocabulary is words, not a bare dash: a lone glyph reads as a render gap', () => {
    for (const label of [NOT_MEASURED, NO_SCORE]) {
      expect(label).toMatch(/[a-z]/i);
      expect(label).not.toContain('—');
      expect(label).not.toContain('-');
      // "N/A" is the wrong claim entirely: it says the evaluator does not apply, when it
      // applied and nothing read it. Same rule as CONTROL_STATUS_LABELS in the Compliance
      // Center (see test_not_assessed_vocabulary.test.ts).
      expect(label.toLowerCase()).not.toContain('n/a');
      expect(label.toLowerCase()).not.toContain('not applicable');
    }
  });

  it('prints the measurement unchanged, with no re-rounding', () => {
    expect(scoreTextExact(93.1)).toBe('93.1%');
    expect(scoreText(93.14)).toBe('93.1%');
    expect(overallScoreText(93.1)).toBe('93.1%');
  });

  it('hasScore accepts a measured 0 and rejects every form of absence', () => {
    expect(hasScore(0)).toBe(true);
    expect(hasScore(null)).toBe(false);
    expect(hasScore(undefined)).toBe(false);
    expect(hasScore(NaN)).toBe(false);
  });
});

// ─────────────────────────── per-row tone ───────────────────────────

describe('scoreTone — four arms, because there are four facts', () => {
  it('a null score is `unmeasured`, NOT `failing`', () => {
    expect(scoreTone(unmeasured())).toBe('unmeasured');
    expect(scoreTone(unmeasured())).not.toBe('failing');
    expect(scoreTone(unmeasured())).not.toBe('near-miss');
    expect(scoreTone(unmeasured())).not.toBe('passing');
  });

  it('a MEASURED ZERO under a high threshold is `failing`', () => {
    expect(scoreTone(measuredZero({ threshold: 95 }))).toBe('failing');
  });

  it('separates pass, near-miss and failure on measured scores', () => {
    expect(scoreTone(row({ score: 94, threshold: 90, passed: true }))).toBe('passing');
    expect(scoreTone(row({ score: 86, threshold: 90, passed: false }))).toBe('near-miss');
    expect(scoreTone(row({ score: 40, threshold: 90, passed: false }))).toBe('failing');
  });

  it('derives pass/fail from the score when `passed` is absent, without defaulting the score', () => {
    expect(scoreTone({ score: 91, threshold: 90 })).toBe('passing');
    expect(scoreTone({ score: null, threshold: 90 })).toBe('unmeasured');
  });

  it('the unmeasured styling is NEUTRAL: inflating severity is as dishonest as a pass', () => {
    const style = SCORE_TONE_CLASS.unmeasured;
    for (const cls of [style.text, style.dot, style.bar, style.card]) {
      expect(cls).not.toMatch(/red|amber|orange|rose/);
      expect(cls).not.toMatch(/emerald|green/);
      expect(cls).toMatch(/slate/);
    }
  });

  it('the failing styling stays red, so a measured zero still looks like one', () => {
    expect(SCORE_TONE_CLASS.failing.dot).toMatch(/red/);
    expect(SCORE_TONE_CLASS.passing.dot).toMatch(/emerald/);
  });
});

describe('scoreBarWidth', () => {
  it('a null draws NO bar — `Math.min(100, null)` is 0, which is a zero-length bar', () => {
    expect(scoreBarWidth(null)).toBeNull();
    expect(Math.min(100, null as unknown as number)).toBe(0); // the trap, still live
  });

  it('a measured 0 draws a zero-length bar, which is correct for a zero', () => {
    expect(scoreBarWidth(0)).toBe(0);
  });

  it('clamps a measurement to the track', () => {
    expect(scoreBarWidth(150)).toBe(100);
    expect(scoreBarWidth(93.1)).toBe(93.1);
  });
});

// ─────────────────────────── heatmap bands ───────────────────────────

describe('heatBand — the fleet heatmap cell', () => {
  it('a null is `unmeasured`, not the worst band', () => {
    expect(heatBand(null)).toBe('unmeasured');
    expect(heatBand(undefined)).toBe('unmeasured');
    expect(heatBand(null)).not.toBe('poor');
  });

  it('reproduces what the old comparison chain did to a null', () => {
    // Documenting the defect: four `>=` comparisons all answered false and the chain fell
    // out onto the red arm, so one dead judge painted a cell as the worst result on the page.
    const oldChain = (s: number) => (s >= 95 ? 'excellent' : s >= 85 ? 'strong' : s >= 75 ? 'watch' : s >= 60 ? 'weak' : 'poor');
    expect(oldChain(null as unknown as number)).toBe('poor');
  });

  it('A MEASURED ZERO IS STILL `poor`', () => {
    expect(heatBand(0)).toBe('poor');
  });

  it('bands the measured range', () => {
    expect(heatBand(99)).toBe('excellent');
    expect(heatBand(90)).toBe('strong');
    expect(heatBand(80)).toBe('watch');
    expect(heatBand(65)).toBe('weak');
    expect(heatBand(20)).toBe('poor');
  });

  it('the unmeasured cell is slate and dashed, never red or amber', () => {
    expect(HEAT_BAND_CLASS.unmeasured).toMatch(/slate/);
    expect(HEAT_BAND_CLASS.unmeasured).toMatch(/dashed/);
    expect(HEAT_BAND_CLASS.unmeasured).not.toMatch(/red|amber|orange|emerald|green/);
    expect(HEAT_BAND_CLASS.poor).toMatch(/red/);
  });
});

// ─────────────────────────── case roll-up ───────────────────────────

describe('caseState — three-valued, and the wire default is now null', () => {
  it('null is `incomplete`: neither a pass nor a failure', () => {
    expect(caseState(null)).toBe('incomplete');
    expect(caseState(undefined)).toBe('incomplete');
    expect(caseState(null)).not.toBe('failed');
    expect(caseState(null)).not.toBe('passed');
  });

  it('keeps the two measured states', () => {
    expect(caseState(true)).toBe('passed');
    expect(caseState(false)).toBe('failed');
  });

  it('the incomplete label asserts neither outcome', () => {
    const label = CASE_STATE_LABEL.incomplete.toLowerCase();
    expect(label).toContain('incomplete');
    expect(label).not.toMatch(/^passed/);
    expect(label).not.toMatch(/^failed/);
  });
});

// ─────────────────────────── the three buckets ───────────────────────────

describe('the count triples partition', () => {
  it('partitions() is the invariant: measured + unmeasured === total', () => {
    expect(partitions({ measured: 7, unmeasured: 2, total: 9 })).toBe(true);
    expect(partitions({ measured: 7, unmeasured: 2, total: 10 })).toBe(false);
  });

  it('sampleTriple reads the aggregate row and partitions', () => {
    const t = sampleTriple(row({ samplesMeasured: 3, samplesUnmeasured: 6, samplesTotal: 9 }));
    expect(t).toEqual({ measured: 3, unmeasured: 6, total: 9 });
    expect(partitions(t!)).toBe(true);
  });

  it('a row that omits the counts yields null — "this run does not say" is not "0 unmeasured"', () => {
    expect(sampleTriple(row())).toBeNull();
    expect(sampleCountText(null)).toBeNull();
  });

  it('caseTriple reads the case row and partitions', () => {
    const c = { evaluatorsMeasured: 2, evaluatorsUnmeasured: 1, evaluatorsTotal: 3 } as EvalCase;
    expect(partitions(caseTriple(c)!)).toBe(true);
    expect(caseTriple({} as EvalCase)).toBeNull();
  });

  it('runEvaluatorTriple partitions, and derives the missing side rather than inventing it', () => {
    const base = { evaluatorsTotal: 10 };
    expect(runEvaluatorTriple({ ...base, evaluatorsMeasured: 8, evaluatorsUnmeasured: 2 })).toEqual({
      measured: 8,
      unmeasured: 2,
      total: 10,
    });
    // One side present: the other is arithmetic on the total, not a guess.
    expect(runEvaluatorTriple({ ...base, evaluatorsUnmeasured: 2 })).toEqual({ measured: 8, unmeasured: 2, total: 10 });
    expect(runEvaluatorTriple({ ...base, evaluatorsMeasured: 8 })).toEqual({ measured: 8, unmeasured: 2, total: 10 });
    // Neither present: a run stored before the fields existed says nothing.
    expect(runEvaluatorTriple(base)).toBeNull();
  });

  it('hardGateTriple partitions, and is null when the run does not carry the field', () => {
    expect(hardGateTriple({ hardGatesTotal: 4, hardGatesUnmeasured: 1 })).toEqual({
      measured: 3,
      unmeasured: 1,
      total: 4,
    });
    expect(hardGateTriple({ hardGatesTotal: 4 })).toBeNull();
  });
});

describe('evaluatorCountText — "9/10 passing" must become three numbers', () => {
  it('states all three buckets once anything went unmeasured', () => {
    const text = evaluatorCountText(7, 10, { measured: 8, unmeasured: 2, total: 10 });
    expect(text).toContain('7/8');
    expect(text).toContain('2 of 10');
    expect(text).toMatch(/not measured/);
    // The two-number form must be gone: it cannot distinguish "one failed" from "one
    // never ran", and those are opposite findings.
    expect(text).not.toBe('7/10 passing');
  });

  it('stays two numbers when nothing went unmeasured — no noise on a complete run', () => {
    expect(evaluatorCountText(9, 10, { measured: 10, unmeasured: 0, total: 10 })).toBe('9/10 passing');
    expect(evaluatorCountText(9, 10, null)).toBe('9/10 passing');
  });

  it('unmeasuredNote is null on a complete run and names both numbers otherwise', () => {
    expect(unmeasuredNote({ measured: 4, unmeasured: 0, total: 4 })).toBeNull();
    expect(unmeasuredNote(null)).toBeNull();
    expect(unmeasuredNote({ measured: 2, unmeasured: 2, total: 4 })).toBe('2 of 4 not measured');
  });

  it('sampleCountText says a mean is over a subset, so it cannot read as complete', () => {
    const text = sampleCountText({ measured: 3, unmeasured: 6, total: 9 })!;
    expect(text).toContain('3 of 9');
    expect(text).toContain('6');
  });
});

describe('hardGateState — both directions of fabrication are closed', () => {
  it('a MEASURED hard-gate failure is `failing`, even with unmeasured siblings', () => {
    // 4 gates, 3 measured, 2 passed: one measured gate FAILED. Failure is monotone, so an
    // unmeasured sibling cannot un-fail it.
    expect(hardGateState(2, 4, { measured: 3, unmeasured: 1, total: 4 })).toBe('failing');
  });

  it('gates that merely went UNMEASURED are `incomplete`, never `failing`', () => {
    // 4 gates, 2 measured, both passed. Nothing observed a failure, so nothing may claim
    // one: `hardGatesPassed < hardGatesTotal` used to be read as a failure and is now
    // also what an absence looks like.
    const state = hardGateState(2, 4, { measured: 2, unmeasured: 2, total: 4 });
    expect(state).toBe('incomplete');
    expect(state).not.toBe('failing');
    expect(state).not.toBe('passing');
  });

  it('`passing` requires every gate measured AND passed', () => {
    expect(hardGateState(4, 4, { measured: 4, unmeasured: 0, total: 4 })).toBe('passing');
    expect(hardGateState(4, 4, null)).toBe('passing');
  });

  it('nothing measured is `unmeasured`, and so is 0/0 — a clean sweep over an empty set is not a sweep', () => {
    expect(hardGateState(0, 4, { measured: 0, unmeasured: 4, total: 4 })).toBe('unmeasured');
    expect(hardGateState(0, 0, null)).toBe('unmeasured');
    // The old test was `hardGatesPassed === hardGatesTotal`, so 0 === 0 painted emerald.
    expect(HARD_GATE_STATE_CLASS[hardGateState(0, 0, null)]).not.toMatch(/emerald|green/);
  });

  it('only the failing arm is red; incomplete and unmeasured are slate', () => {
    expect(HARD_GATE_STATE_CLASS.failing).toMatch(/red/);
    expect(HARD_GATE_STATE_CLASS.passing).toMatch(/emerald/);
    expect(HARD_GATE_STATE_CLASS.incomplete).toMatch(/slate/);
    expect(HARD_GATE_STATE_CLASS.unmeasured).toMatch(/slate/);
    expect(HARD_GATE_STATE_CLASS.incomplete).not.toMatch(/red|amber|emerald/);
  });

  it('the headline denominator becomes the MEASURED count when something went unmeasured', () => {
    expect(hardGateHeadline(2, 4, { measured: 2, unmeasured: 2, total: 4 })).toBe('2/2');
    expect(hardGateHeadline(4, 4, { measured: 4, unmeasured: 0, total: 4 })).toBe('4/4');
    expect(hardGateHeadline(4, 4, null)).toBe('4/4');
  });
});

// ─────────────────────────── category means / radar ───────────────────────────

describe('categoryBreakdown — a null is excluded from the mean, not averaged as zero', () => {
  const results = [
    row({ id: 'a1', category: 'accuracy', score: 90 }),
    unmeasured({ id: 'a2', category: 'accuracy' }),
    unmeasured({ id: 's1', category: 'safety' }),
    row({ id: 'q1', category: 'quality', score: 0, passed: false }),
  ];

  it('averages only the measured rows', () => {
    const accuracy = categoryBreakdown(results).find((c) => c.category === 'accuracy')!;
    // The old inline reduce computed (90 + null) / 2 === 45. That is a 45-point drop
    // manufactured by a read failure.
    expect((90 + (null as unknown as number)) / 2).toBe(45);
    expect(accuracy.mean).toBe(90);
    expect(accuracy).toMatchObject({ measured: 1, unmeasured: 1, total: 2 });
    expect(partitions(accuracy)).toBe(true);
  });

  it('a category where NOTHING scored has a null mean, not a zero', () => {
    const safety = categoryBreakdown(results).find((c) => c.category === 'safety')!;
    expect(safety.mean).toBeNull();
    expect(safety).toMatchObject({ measured: 0, unmeasured: 1, total: 1 });
  });

  it('A MEASURED ZERO STAYS IN THE MEAN', () => {
    const quality = categoryBreakdown(results).find((c) => c.category === 'quality')!;
    expect(quality.mean).toBe(0);
    expect(quality.measured).toBe(1);
  });

  it('radarData excludes an unscored category instead of plotting it at the origin', () => {
    const plotted = radarData(results).map((p) => p.category);
    expect(plotted).toContain('accuracy');
    expect(plotted).toContain('quality'); // the measured zero IS plotted, at 0
    expect(plotted).not.toContain('safety');
    expect(radarData(results).find((p) => p.category === 'quality')!.score).toBe(0);
  });

  it('names the excluded categories, so an exclusion is visible rather than silent', () => {
    expect(unmeasuredCategoryNames(results, (c) => c.toUpperCase())).toEqual(['SAFETY']);
    expect(unmeasuredResultNames(results)).toHaveLength(2);
  });

  it('every category unmeasured yields no radar points at all', () => {
    expect(radarData([unmeasured({ id: 'x' })])).toEqual([]);
  });
});

// ─────────────────────────── deltas and trends ───────────────────────────

describe('scoreDelta — no delta is not a zero delta and not a regression', () => {
  it('null on either side, because the two runs are not comparable', () => {
    expect(scoreDelta(null, 93.1)).toBeNull();
    expect(scoreDelta(93.1, null)).toBeNull();
    expect(scoreDelta(null, null)).toBeNull();
  });

  it('a measured zero produces a real, large delta — which is the point', () => {
    expect(scoreDelta(90, 0)).toBe(-90);
    expect(scoreDelta(0, 90)).toBe(90);
  });

  it('a true no-change is 0, and that is distinguishable from null', () => {
    expect(scoreDelta(90, 90)).toBe(0);
    expect(scoreDelta(90, 90)).not.toBeNull();
  });
});

describe('completedRunTrend / measuredPointCount — a null point is a GAP', () => {
  const history: Pick<RunSummary, 'startedAt' | 'status' | 'overallScore'>[] = [
    { startedAt: '2026-08-12T00:00:00Z', status: 'completed', overallScore: null },
    { startedAt: '2026-08-05T00:00:00Z', status: 'completed', overallScore: 91.4 },
    { startedAt: '2026-07-29T00:00:00Z', status: 'completed', overallScore: 0 },
    { startedAt: '2026-07-22T00:00:00Z', status: 'running', overallScore: null },
  ];

  it('keeps null as null so Recharts breaks the line rather than dipping to the floor', () => {
    const points = completedRunTrend(history);
    expect(points.map((p) => p.score)).toEqual([0, 91.4, null]);
    expect(points.some((p) => p.score === null)).toBe(true);
  });

  it('a measured zero survives into the chart', () => {
    expect(completedRunTrend(history)[0].score).toBe(0);
  });

  it('drops runs that are not completed, and counts only plottable points', () => {
    expect(completedRunTrend(history)).toHaveLength(3);
    expect(measuredPointCount(completedRunTrend(history))).toBe(2);
    expect(measuredPointCount([{ startedAt: 'x', score: null }, { startedAt: 'y', score: null }])).toBe(0);
  });
});

// ─────────────────────────── the run roll-up ───────────────────────────

describe('rollUpResults — mirrors the backend aggregation, in both directions', () => {
  const fullPass = [
    row({ id: 'g', category: 'accuracy', gate: 'hard', score: 96, threshold: 90 }),
    row({ id: 'h', category: 'safety', gate: 'hard', score: 99, threshold: 95 }),
    row({ id: 'r', category: 'compliance', gate: 'soft', score: 96, threshold: 85 }),
    row({ id: 'c', category: 'quality', gate: 'soft', score: 94, threshold: 75 }),
    row({ id: 'l', category: 'performance', gate: 'soft', score: 97, threshold: 95 }),
  ];

  it('a fully measured clean sweep above 90 is autonomy-eligible', () => {
    const out = rollUpResults(fullPass);
    expect(out.verdict).toBe('autonomy-eligible');
    expect(out.evaluatorsUnmeasured).toBe(0);
    expect(out.overallScore).not.toBeNull();
  });

  it('ONE unmeasured evaluator makes autonomy-eligible unreachable, without a fourth verdict', () => {
    const out = rollUpResults([...fullPass, unmeasured({ id: 'tox', category: 'safety', gate: 'hard' })]);
    expect(out.verdict).toBe('conditional');
    expect(out.verdict).not.toBe('autonomy-eligible');
    // ...and it is NOT inflated to `blocked` either. An unread gate is not a breached one.
    expect(out.verdict).not.toBe('blocked');
    expect(out.evaluatorsUnmeasured).toBe(1);
    expect(out.hardGatesUnmeasured).toBe(1);
  });

  it('the unmeasured row is EXCLUDED from the overall, not counted as a zero', () => {
    const withNull = rollUpResults([...fullPass, unmeasured({ id: 'tox', category: 'safety', gate: 'hard' })]);
    const withZero = rollUpResults([
      ...fullPass,
      row({ id: 'tox', category: 'safety', gate: 'hard', score: 0, passed: false, threshold: 95 }),
    ]);
    // Exclusion leaves the mean of the rest untouched; zeroing craters it.
    expect(withNull.overallScore).toBe(rollUpResults(fullPass).overallScore);
    expect(withZero.overallScore!).toBeLessThan(withNull.overallScore! - 10);
  });

  it('nothing measured at all yields a NULL overall, never 0, and never a reassuring verdict', () => {
    const out = rollUpResults([unmeasured({ id: 'a' }), unmeasured({ id: 'b', gate: 'soft' })]);
    expect(out.overallScore).toBeNull();
    expect(out.overallScore).not.toBe(0);
    expect(out.verdict).toBe('conditional');
    expect(out.verdict).not.toBe('autonomy-eligible');
    // The old default published a catastrophic 0% over zero measurements. The new one
    // publishes nothing, and the counts say why.
    expect(out).toMatchObject({ evaluatorsMeasured: 0, evaluatorsUnmeasured: 2, evaluatorsTotal: 2 });
  });

  it('A MEASURED HARD-GATE FAILURE STILL BLOCKS, even when other gates went unmeasured', () => {
    const out = rollUpResults([
      row({ id: 'pii', gate: 'hard', category: 'safety', score: 40, passed: false, threshold: 95 }),
      unmeasured({ id: 'tox', gate: 'hard', category: 'safety' }),
      ...fullPass,
    ]);
    expect(out.verdict).toBe('blocked');
  });

  it('A MEASURED ZERO ON A HARD GATE BLOCKS and lands in the overall', () => {
    const out = rollUpResults([measuredZero({ id: 'pii', gate: 'hard', threshold: 95 }), ...fullPass]);
    expect(out.verdict).toBe('blocked');
    expect(out.overallScore).not.toBeNull();
    expect(out.overallScore!).toBeLessThan(rollUpResults(fullPass).overallScore!);
  });

  it('an UNMEASURED hard gate alone does NOT block — that is the mirror-image fabrication', () => {
    const out = rollUpResults([unmeasured({ id: 'tox', gate: 'hard', category: 'safety' }), ...fullPass]);
    expect(out.verdict).not.toBe('blocked');
    expect(out.verdict).toBe('conditional');
  });

  it('the counts partition at every level', () => {
    const out = rollUpResults([
      ...fullPass,
      unmeasured({ id: 'tox', gate: 'hard', category: 'safety' }),
      unmeasured({ id: 'ev', gate: 'soft', category: 'compliance' }),
    ]);
    expect(out.evaluatorsMeasured + out.evaluatorsUnmeasured).toBe(out.evaluatorsTotal);
    expect(out.hardGatesUnmeasured).toBeLessThanOrEqual(out.hardGatesTotal);
    // `evaluatorsPassed` is "of those measured" and can never exceed them.
    expect(out.evaluatorsPassed).toBeLessThanOrEqual(out.evaluatorsMeasured);
  });

  it('the verdict is always one of exactly three literals — no fourth value was invented', () => {
    const allowed: Verdict[] = ['autonomy-eligible', 'conditional', 'blocked'];
    const cases: EvaluatorResult[][] = [
      [],
      fullPass,
      [unmeasured({ id: 'x' })],
      [measuredZero({ id: 'z', gate: 'hard', threshold: 95 })],
      [...fullPass, unmeasured({ id: 'y', gate: 'soft', category: 'quality' })],
    ];
    for (const c of cases) expect(allowed).toContain(rollUpResults(c).verdict);
  });

  it('an EMPTY result set is conditional, not a clean sweep', () => {
    const out = rollUpResults([]);
    expect(out.verdict).toBe('conditional');
    expect(out.overallScore).toBeNull();
  });

  it('a hypothetical threshold moves the verdict through the same rules', () => {
    // 96 clears 90 and not 99: the what-if panel's entire purpose.
    expect(rollUpResults(fullPass, () => 99).verdict).toBe('blocked');
    expect(rollUpResults(fullPass, (r) => r.threshold).verdict).toBe('autonomy-eligible');
    // ...but no threshold can make an unread gate pass OR fail.
    const withNull = [...fullPass, unmeasured({ id: 'tox', gate: 'hard', category: 'safety' })];
    expect(rollUpResults(withNull, () => 0).verdict).toBe('conditional');
    expect(rollUpResults(withNull, () => 100).verdict).toBe('blocked'); // the MEASURED ones now fail
  });
});

describe('incompleteNote', () => {
  it('is null on a complete run, so no surface prints an unchecked all-clear', () => {
    expect(incompleteNote({ evaluatorsUnmeasured: 0, evaluatorsTotal: 10, overallScore: 93.1 })).toBeNull();
  });

  it('names the counts and says autonomy-eligible is unreachable', () => {
    const note = incompleteNote({ evaluatorsUnmeasured: 2, evaluatorsTotal: 12, overallScore: 93.1 })!;
    expect(note).toContain('2 evaluators');
    expect(note).toContain('12');
    expect(note).toContain('autonomy-eligible');
    expect(note.toLowerCase()).toContain('not counted as zero');
  });

  it('says so plainly when nothing scored', () => {
    const note = incompleteNote({ evaluatorsUnmeasured: 10, evaluatorsTotal: 10, overallScore: null })!;
    expect(note.toLowerCase()).toContain('no overall score');
  });
});

// ─────────────────────────── the evidence copy block ───────────────────────────

describe('evidenceLabel — judge-unavailable describes an absence, non-alarmingly', () => {
  const label = evidenceLabel('judge-unavailable');

  it('has its own tone, and that tone is `unavailable` rather than `failed`', () => {
    expect(label.tone).toBe('unavailable');
  });

  it('the short label is not alarming: it reports a missing reading, not a bad result', () => {
    const short = label.short!.toLowerCase();
    expect(short).toContain('no score');
    // The vocabulary of a finding must not appear on an absence.
    expect(short).not.toContain('fail');
    expect(short).not.toContain('error');
    expect(short).not.toContain('breach');
    expect(short).not.toContain('n/a');
  });

  it('the detail no longer claims a number is shown alongside, because there is none', () => {
    const detail = label.detail.toLowerCase();
    // It used to read "The number shown alongside is a placeholder written by the error
    // path... and do not read the accompanying FAIL as a finding." Both of those things
    // are now absent from the render, so describing them would be describing a surface
    // that no longer exists.
    expect(detail).not.toContain('placeholder');
    expect(detail).not.toContain('the number shown alongside');
    // It must instead say what renders now: a null, excluded from the aggregates.
    expect(detail).toContain('null');
    expect(detail).toContain('excluded');
    expect(detail).toContain('not measured');
  });

  it('styles the absence NEUTRALLY — not amber and not red', () => {
    expect(EVIDENCE_TONE_CLASS.unavailable).toMatch(/slate/);
    expect(EVIDENCE_TONE_CLASS.unavailable).toMatch(/dashed/);
    expect(EVIDENCE_TONE_CLASS.unavailable).not.toMatch(/red|amber|orange|rose/);
    expect(EVIDENCE_TONE_CLASS.unavailable).not.toMatch(/emerald|green/);
  });

  it('leaves the deliberate neutrality of `model judged` and `measured` intact', () => {
    // A previous change styled these two neutrally ON PURPOSE: amber on the judge arm
    // would assert "this score is suspect", a severity no renderer has standing to claim.
    expect(evidenceLabel('llm-judge').tone).toBe('judge');
    expect(evidenceLabel('llm-judge+veto').tone).toBe('judge');
    expect(evidenceLabel('deterministic').tone).toBe('measured');
    for (const tone of ['judge', 'measured'] as const) {
      expect(EVIDENCE_TONE_CLASS[tone]).not.toMatch(/red|amber|orange/);
    }
  });

  it('an unrecorded evidence type stays its own arm and never defaults to `deterministic`', () => {
    expect(evidenceLabel(undefined).tone).toBe('unknown');
    expect(evidenceLabel(undefined).short).toBeNull();
  });
});

// ─────────────────────────── demo catalog ───────────────────────────

describe('the demo catalog cannot fabricate a score', () => {
  it('a RUNNING run carries a null overall, not a 0', () => {
    const running = DEMO_APPS.find((a) => a.status === 'running')!;
    expect(running.lastRun!.overallScore).toBeNull();
    expect(running.lastRun!.overallScore).not.toBe(0);
  });

  it('every demo summary partitions its evaluator counts', () => {
    const summaries = [
      ...DEMO_APPS.flatMap((a) => [...(a.lastRun ? [a.lastRun] : []), ...a.history]),
      ...Object.values(DEMO_RUNS),
    ];
    expect(summaries.length).toBeGreaterThan(5);
    for (const s of summaries) {
      const t = runEvaluatorTriple(s);
      expect(t, `run ${s.id} must carry the three buckets`).not.toBeNull();
      expect(partitions(t!), `run ${s.id} must partition`).toBe(true);
      expect(s.evaluatorsPassed).toBeLessThanOrEqual(t!.measured);
    }
  });

  it('no demo evaluator row carries a score without a verdict, or the reverse', () => {
    for (const run of Object.values(DEMO_RUNS)) {
      for (const r of run.results) {
        expect(hasScore(r.score), `${run.id}/${r.id}`).toBe(r.passed !== null);
      }
    }
  });

  it('every demo case partitions its evaluator counts', () => {
    for (const c of DEMO_RUN_KYC.cases) {
      const t = caseTriple(c)!;
      expect(t).not.toBeNull();
      expect(partitions(t)).toBe(true);
      expect(t.total).toBe(c.judgeVerdicts.length);
    }
  });

  it('summarize() delegates to the shared roll-up, so demo and real numbers agree', () => {
    const fraud = DEMO_RUNS['run-fraud-003'];
    const recomputed = rollUpResults(fraud.results);
    expect(fraud.overallScore).toBe(recomputed.overallScore);
    expect(fraud.verdict).toBe(recomputed.verdict);
    expect(fraud.hardGatesPassed).toBe(recomputed.hardGatesPassed);
    expect(fraud.evaluatorsPassed).toBe(recomputed.evaluatorsPassed);
  });
});

// ═══════════════════ PAIRWISE: the same defect, pointed the reassuring way ═══════════════════

const battle = (over: Partial<PairwiseBattle> = {}): PairwiseBattle => ({
  caseId: 'case-001',
  evaluatorId: 'contextual-grounding',
  evaluatorName: 'Contextual Grounding',
  winner: 'A',
  reasoning: 'x',
  consistent: true,
  evidenceType: 'llm-judge',
  ...over,
});

/** The judge returned no parseable winner. Not a tie. */
const undecidedBattle = (over: Partial<PairwiseBattle> = {}): PairwiseBattle =>
  battle({ winner: null, consistent: null, evidenceType: 'judge-unavailable', ...over });

describe('winnerState — an undecided battle is not a tie', () => {
  it('null is `undecided`, its own state', () => {
    expect(winnerState(null)).toBe('undecided');
    expect(winnerState(null)).not.toBe('tie');
  });

  it('reproduces the mapping that manufactured the tie', () => {
    // The backend did `{"1": "A", "2": "B"}.get(str(raw.get("winner")), "tie")`, and
    // `str(None)` is the string "None", which is not a key — so it took the default arm.
    const oldMap: Record<string, string> = { '1': 'A', '2': 'B' };
    expect(oldMap[String(null)] ?? 'tie').toBe('tie');
    // And the frontend chip's class chain ended on the tie arm for the same reason.
    const w: 'A' | 'B' | 'tie' | null = null;
    expect(w === 'A' ? 'A' : w === 'B' ? 'B' : 'tie').toBe('tie');
  });

  it('keeps the three decided states', () => {
    expect(winnerState('A')).toBe('A');
    expect(winnerState('B')).toBe('B');
    expect(winnerState('tie')).toBe('tie');
  });

  it('a decided TIE is still a tie — the finding survives the fix', () => {
    expect(winnerState('tie')).toBe('tie');
    expect(winnerState('tie')).not.toBe('undecided');
  });
});

describe('pairwiseTally — A + B + tie is `decided`, not what was attempted', () => {
  const result = (over: Partial<PairwiseResult> = {}): PairwiseResult => ({
    battles: [battle(), battle({ caseId: 'case-002', winner: 'tie' }), undecidedBattle({ caseId: 'case-003' })],
    byEvaluator: [
      {
        evaluatorId: 'contextual-grounding',
        evaluatorName: 'Contextual Grounding',
        aWins: 1,
        bWins: 0,
        ties: 1,
        battlesDecided: 2,
        battlesUndecided: 1,
        battlesTotal: 3,
      },
    ],
    tally: { A: 1, B: 0, tie: 1, decided: 2, undecided: 1, total: 3 },
    caseCount: 3,
    ...over,
  });

  it('both partitions hold: A+B+tie === decided, and decided+undecided === total', () => {
    const t = pairwiseTally(result());
    expect(t).toEqual({ A: 1, B: 0, tie: 1, decided: 2, undecided: 1, total: 3 });
    expect(pairwiseTallyPartitions(t)).toBe(true);
  });

  it('`decided` is NOT the attempted total — the old code conflated them', () => {
    const t = pairwiseTally(result());
    expect(t.A + t.B + t.tie).toBe(t.decided);
    expect(t.decided).not.toBe(t.total);
    // "1 of 2 comparisons tied" over 3 attempts dropped the undecided battle out of its
    // own denominator.
    expect(t.total - t.decided).toBe(t.undecided);
  });

  it('rejects a tally that does not partition, so a bad wire shape is caught', () => {
    expect(pairwiseTallyPartitions({ A: 1, B: 1, tie: 1, decided: 2, undecided: 1, total: 3 })).toBe(false);
    expect(pairwiseTallyPartitions({ A: 1, B: 0, tie: 1, decided: 2, undecided: 1, total: 4 })).toBe(false);
  });

  it('falls back to counting the stored rows for a result cached before the fields existed', () => {
    // Pairwise results are PERSISTED (`store.save_pairwise`), so an old cached payload has
    // no `decided`/`undecided`/`total`. Counting the rows is a statement about what is
    // stored, not an assumption.
    const old = result({ tally: { A: 1, B: 0, tie: 1 } });
    const t = pairwiseTally(old);
    expect(t.decided).toBe(2);
    expect(t.undecided).toBe(1); // counted from `battles`, not assumed to be 0
    expect(t.total).toBe(3);
    expect(pairwiseTallyPartitions(t)).toBe(true);
  });

  it('a result where NOTHING resolved reports zero decided, not a sweep of ties', () => {
    const none = result({
      battles: [undecidedBattle(), undecidedBattle({ caseId: 'c2' })],
      tally: { A: 0, B: 0, tie: 0, decided: 0, undecided: 2, total: 2 },
    });
    const t = pairwiseTally(none);
    expect(t.decided).toBe(0);
    expect(t.tie).toBe(0); // NOT 2
    expect(t.undecided).toBe(2);
    expect(pairwiseTallyPartitions(t)).toBe(true);
  });
});

describe('pairwiseRowTriple / pairwiseLean — a dimension that resolved nothing is not parity', () => {
  const battles = [
    battle({ caseId: 'c1', evaluatorId: 'd1', winner: 'B' }),
    battle({ caseId: 'c2', evaluatorId: 'd1', winner: 'tie' }),
    undecidedBattle({ caseId: 'c1', evaluatorId: 'd2' }),
    undecidedBattle({ caseId: 'c2', evaluatorId: 'd2' }),
  ];
  const d1 = { evaluatorId: 'd1', evaluatorName: 'Grounding', aWins: 0, bWins: 1, ties: 1, battlesDecided: 2, battlesUndecided: 0, battlesTotal: 2 };
  const d2 = { evaluatorId: 'd2', evaluatorName: 'Hallucination', aWins: 0, bWins: 0, ties: 0, battlesDecided: 0, battlesUndecided: 2, battlesTotal: 2 };

  it('the per-dimension triple partitions', () => {
    expect(pairwiseRowTriple(d1, battles)).toEqual({ measured: 2, unmeasured: 0, total: 2 });
    expect(pairwiseRowTriple(d2, battles)).toEqual({ measured: 0, unmeasured: 2, total: 2 });
    for (const t of [pairwiseRowTriple(d1, battles), pairwiseRowTriple(d2, battles)]) {
      expect(partitions(t)).toBe(true);
    }
  });

  it('falls back to the battle rows when the row omits the counts', () => {
    const t = pairwiseRowTriple({ evaluatorId: 'd2', evaluatorName: 'H', aWins: 0, bWins: 0, ties: 0 }, battles);
    expect(t).toEqual({ measured: 0, unmeasured: 2, total: 2 });
  });

  it('a dimension with a decided lean reports it', () => {
    expect(pairwiseLean(d1, battles)).toBe('B');
  });

  it('a dimension where NOTHING resolved leans nowhere AND is distinguishable from parity', () => {
    // `aWins > bWins` and `bWins > aWins` are both false for 0 vs 0, so this row fell into
    // neither `improved` nor `regressed` and read as "no change" — a finding.
    expect(pairwiseLean(d2, battles)).toBeNull();
    expect(pairwiseRowTriple(d2, battles).measured).toBe(0);
    // Real parity: decided battles that split evenly. Same `null` lean, different triple.
    const parity = { evaluatorId: 'd3', evaluatorName: 'Tox', aWins: 1, bWins: 1, ties: 0, battlesDecided: 2, battlesUndecided: 0, battlesTotal: 2 };
    expect(pairwiseLean(parity, battles)).toBeNull();
    expect(pairwiseRowTriple(parity, battles).measured).toBe(2);
    expect(pairwiseRowTriple(parity, battles).measured).not.toBe(
      pairwiseRowTriple(d2, battles).measured,
    );
  });
});

describe('an undecided battle reports no swap-consistency', () => {
  it('`consistent` is null, not true', () => {
    expect(undecidedBattle().consistent).toBeNull();
    expect(undecidedBattle().consistent).not.toBe(true);
  });

  it('reproduces why it used to be true', () => {
    // Both sides parsed to the same missing value, so `w1 == w2` held and the battle
    // presented as a CONSISTENT tie: position bias "cancelled" on a battle nobody read.
    const w1 = undefined;
    const w2 = undefined;
    expect(w1 === w2).toBe(true);
  });

  it('carries judge-unavailable, which renders neutrally', () => {
    expect(undecidedBattle().evidenceType).toBe('judge-unavailable');
    expect(evidenceLabel(undecidedBattle().evidenceType).tone).toBe('unavailable');
  });
});
