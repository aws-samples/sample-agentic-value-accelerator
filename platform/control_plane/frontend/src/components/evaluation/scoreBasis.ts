// Operate → Evaluation — the pure derivations that keep an UNMEASURED score
// distinguishable from a MEASURED ZERO, in both directions.
//
// WHY THIS FILE EXISTS
// --------------------
// `evaluation_runner.py` used to write `{score: 0.0, passed: False}` when an LLM-judge
// call FAILED. A failed read rendered identically to a judged zero — and in the ALARMING
// direction: it force-failed hard gates, dragged category means down, and published a
// catastrophic overall score off zero measurements. The backend now sends `null`, and
// every renderer in this module reads scores through here instead of touching the field,
// because the raw reads are all traps:
//
//   `null <= 2` is true and `null >= 0` is true   -> a bare comparison lands on a band
//   `Math.round(null)` is 0                       -> a fabricated zero on a heatmap
//   `null.toFixed(1)` throws                      -> a crash, not a blank
//   `null + 90` is 90                             -> a null silently averages as zero
//   `passed ? emerald : red`                      -> null is falsy, so it goes RED
//
// THE DOCTRINE, which every function below obeys:
//   - An unmeasured input is EXCLUDED from a score. Never defaulted, never zeroed. There
//     is no `?? 0` and no `?? 100` in this file, and there must not be one.
//   - A MEASURED ZERO MUST SURVIVE. `0` is a real, failing score and stays one; only
//     `null`/`undefined` mean "no reading".
//   - Inflating severity is exactly as dishonest as a reassuring pass. A null renders
//     NEUTRAL — not emerald, not amber, not red.
//   - Three buckets, never two: `measured + unmeasured === total`.
//   - No fall-through arm lands on a reassuring verdict.

import type {
  Category,
  EvalCase,
  EvaluatorResult,
  EvidenceTone,
  PairwiseBattle,
  PairwiseEvaluatorRow,
  PairwiseResult,
  RunSummary,
  Verdict,
} from './types';

// ─────────────────────────── the vocabulary of absence ───────────────────────────
// Two phrasings, deliberately both plain words rather than a bare dash: a lone glyph is
// indistinguishable from a rendering gap, and "N/A" is the wrong claim entirely (it says
// the evaluator does not apply, when in fact it applied and nothing read it).
export const NOT_MEASURED = 'Not measured';
export const NO_SCORE = 'No score';

/** Narrowing guard. A measured `0` passes; `null` and `undefined` do not. */
export function hasScore(score: number | null | undefined): score is number {
  return typeof score === 'number' && Number.isFinite(score);
}

/**
 * `null` when there is nothing to format — the caller then renders `NOT_MEASURED` or
 * `NO_SCORE` rather than a number. Returns a string for a measured 0 (`'0.0'`), which is
 * the half of the doctrine that is easy to break while fixing the other half.
 */
export function formatScore(score: number | null | undefined, digits = 1): string | null {
  return hasScore(score) ? score.toFixed(digits) : null;
}

/** `'93.1%'` for a measurement, the absence vocabulary otherwise. Never `'0.0%'` for a null. */
export function scoreText(score: number | null | undefined, digits = 1): string {
  const n = formatScore(score, digits);
  return n === null ? NOT_MEASURED : `${n}%`;
}

/**
 * The run-level overall, which is the headline number on four surfaces. `null` means
 * nothing scored at all, and it must read as the absence of a figure rather than as a
 * figure: `overallScore.toFixed(1)` threw, and `(overallScore ?? 0).toFixed(1)` would
 * have published `0.0%` — a catastrophic score off zero measurements.
 */
export function overallScoreText(score: number | null | undefined): string {
  return hasScore(score) ? `${score.toFixed(1)}%` : NO_SCORE;
}

/**
 * The number exactly as the backend sent it (`93.1%`, `94%`, `0%`) with no re-rounding,
 * for the sites that rendered `{score}%` inline. `0` is a measurement and prints as `0%`;
 * only `null`/`undefined` reach the absence text.
 */
export function scoreTextExact(score: number | null | undefined): string {
  return hasScore(score) ? `${score}%` : NOT_MEASURED;
}

// ─────────────────────────── per-row tone ───────────────────────────

export type ScoreTone = 'passing' | 'near-miss' | 'failing' | 'unmeasured';

/**
 * `unmeasured` is its own arm and is checked FIRST. The original was
 * `!r.passed && r.score >= r.threshold - 5`, which on a null score evaluates
 * `null >= 85` -> false, so a missing reading fell through to `failing` and drew a red
 * cross and a red number.
 */
export function scoreTone(r: {
  score: number | null | undefined;
  passed?: boolean | null;
  threshold: number;
}): ScoreTone {
  if (!hasScore(r.score)) return 'unmeasured';
  const passed = typeof r.passed === 'boolean' ? r.passed : r.score >= r.threshold;
  if (passed) return 'passing';
  return r.score >= r.threshold - 5 ? 'near-miss' : 'failing';
}

/**
 * One class table, so no surface can style an absence as a finding by accident. The
 * `unmeasured` arm is slate with a dashed border — the house styling for "no reading",
 * already used by `EvidenceChip`'s unknown arm. It is NOT amber and NOT red: amber would
 * assert the score is suspect and red would assert a failure, and nothing here observed
 * either.
 */
export const SCORE_TONE_CLASS: Record<ScoreTone, { text: string; dot: string; bar: string; card: string }> = {
  passing: {
    text: 'text-slate-800',
    dot: 'bg-emerald-500',
    bar: 'bg-emerald-500',
    card: 'bg-slate-50 border-slate-200/70',
  },
  'near-miss': {
    text: 'text-amber-600',
    dot: 'bg-amber-500',
    bar: 'bg-amber-500',
    card: 'bg-amber-50/50 border-amber-200',
  },
  failing: {
    text: 'text-red-600',
    dot: 'bg-red-500',
    bar: 'bg-red-500',
    card: 'bg-red-50/60 border-red-200',
  },
  unmeasured: {
    text: 'text-slate-400',
    dot: 'bg-slate-300',
    bar: 'bg-slate-200',
    card: 'bg-slate-50 border-dashed border-slate-300',
  },
};

/**
 * How an evidence type is styled.
 *
 * `judge` and `measured` are both NEUTRAL on purpose: amber on the judge arm would say
 * "this score is suspect", a severity no renderer here has standing to assert.
 *
 * The two arms that mean "there is no reading" — `unavailable` (the judge call failed, so
 * the score is null) and `unknown` (this run predates evidence typing) — are slate and
 * dashed, the platform's styling for an unmeasured value. `unavailable` was RED, under a
 * tone literally named `failed`. Red asserted a finding about a response nothing ever
 * read, which is the same fabrication as a reassuring pass, pointed the other way.
 */
export const EVIDENCE_TONE_CLASS: Record<EvidenceTone, string> = {
  judge: 'bg-violet-50 text-violet-700 border-violet-200',
  measured: 'bg-sky-50 text-sky-700 border-sky-200',
  unavailable: 'bg-slate-50 text-slate-500 border-dashed border-slate-300',
  unknown: 'bg-slate-50 text-slate-500 border-dashed border-slate-300',
};

/**
 * Bar width as a percentage, or `null` for "draw no bar". `Math.min(100, null)` is 0, so
 * the old expression drew a zero-length bar — visually identical to a score of 0.
 */
export function scoreBarWidth(score: number | null | undefined): number | null {
  return hasScore(score) ? Math.max(0, Math.min(100, score)) : null;
}

// ─────────────────────────── heatmap bands ───────────────────────────

export type HeatBand = 'excellent' | 'strong' | 'watch' | 'weak' | 'poor' | 'unmeasured';

/**
 * The old `heatClass` took a bare `number` and compared it four times. A null score
 * answered `false` to every comparison and fell out of the chain onto the red arm, so a
 * dead judge painted the fleet heatmap red.
 */
export function heatBand(score: number | null | undefined): HeatBand {
  if (!hasScore(score)) return 'unmeasured';
  if (score >= 95) return 'excellent';
  if (score >= 85) return 'strong';
  if (score >= 75) return 'watch';
  if (score >= 60) return 'weak';
  return 'poor'; // a MEASURED 0 lands here, and must keep landing here
}

export const HEAT_BAND_CLASS: Record<HeatBand, string> = {
  excellent: 'bg-emerald-100 text-emerald-800',
  strong: 'bg-emerald-50 text-emerald-700',
  watch: 'bg-amber-50 text-amber-700',
  weak: 'bg-orange-50 text-orange-700',
  poor: 'bg-red-50 text-red-700',
  unmeasured: 'bg-slate-50 text-slate-400 border border-dashed border-slate-300',
};

// ─────────────────────────── case roll-up ───────────────────────────

export type CaseState = 'passed' | 'failed' | 'incomplete';

/**
 * Mirrors the backend's three-valued `EvalCase.passed`. `incomplete` means every
 * evaluator that ran passed but not every evaluator attempted ran: neither a pass nor a
 * failure, so it gets neither the tick nor the cross.
 */
export function caseState(passed: boolean | null | undefined): CaseState {
  if (passed === true) return 'passed';
  if (passed === false) return 'failed';
  return 'incomplete';
}

export const CASE_STATE_LABEL: Record<CaseState, string> = {
  passed: 'Passed',
  failed: 'Failed',
  incomplete: 'Incomplete: not every evaluator produced a verdict',
};

// ─────────────────────────── the three buckets ───────────────────────────

export interface Triple {
  measured: number;
  unmeasured: number;
  total: number;
}

/** `measured + unmeasured === total`. Exported so the invariant is directly testable. */
export function partitions(t: Triple): boolean {
  return t.measured + t.unmeasured === t.total;
}

/**
 * `null` when the record does not carry the counts — runs stored before the fields
 * existed. `null` means "this run does not say", which a caller must not render as
 * "0 unmeasured"; that would be the same fabrication one level up.
 */
function tripleFrom(
  measured: number | null | undefined,
  unmeasured: number | null | undefined,
  total: number | null | undefined,
): Triple | null {
  if (typeof measured !== 'number' || typeof unmeasured !== 'number' || typeof total !== 'number') {
    return null;
  }
  return { measured, unmeasured, total };
}

/** Samples behind one evaluator row: a mean over 3 of 9 attempts must say so. */
export function sampleTriple(r: EvaluatorResult): Triple | null {
  return tripleFrom(r.samplesMeasured, r.samplesUnmeasured, r.samplesTotal);
}

/** Evaluators behind one test case. */
export function caseTriple(c: EvalCase): Triple | null {
  return tripleFrom(c.evaluatorsMeasured, c.evaluatorsUnmeasured, c.evaluatorsTotal);
}

/**
 * `null` only when the triple is absent AND cannot be derived. `unmeasured` is derivable
 * from `total - measured` when just one is missing, but never invented from nothing.
 */
export function runEvaluatorTriple(s: Pick<RunSummary, 'evaluatorsMeasured' | 'evaluatorsUnmeasured' | 'evaluatorsTotal'>): Triple | null {
  const total = s.evaluatorsTotal;
  if (typeof s.evaluatorsMeasured === 'number' && typeof s.evaluatorsUnmeasured === 'number') {
    return { measured: s.evaluatorsMeasured, unmeasured: s.evaluatorsUnmeasured, total };
  }
  if (typeof s.evaluatorsUnmeasured === 'number') {
    return { measured: total - s.evaluatorsUnmeasured, unmeasured: s.evaluatorsUnmeasured, total };
  }
  if (typeof s.evaluatorsMeasured === 'number') {
    return { measured: s.evaluatorsMeasured, unmeasured: total - s.evaluatorsMeasured, total };
  }
  return null;
}

export function hardGateTriple(s: Pick<RunSummary, 'hardGatesTotal' | 'hardGatesUnmeasured'>): Triple | null {
  if (typeof s.hardGatesUnmeasured !== 'number') return null;
  return {
    measured: s.hardGatesTotal - s.hardGatesUnmeasured,
    unmeasured: s.hardGatesUnmeasured,
    total: s.hardGatesTotal,
  };
}

/**
 * "9/10 passing" becomes a THREE-bucket statement the moment anything went unmeasured.
 * Two numbers cannot express the difference between "one evaluator failed" and "one
 * evaluator never ran", and those are opposite findings.
 */
export function evaluatorCountText(passed: number, total: number, t: Triple | null): string {
  if (!t || t.unmeasured === 0) return `${passed}/${total} passing`;
  return `${passed}/${t.measured} measured passing · ${t.unmeasured} of ${t.total} not measured`;
}

/** The big tile number. Denominator is the MEASURED count when something went unmeasured. */
export function hardGateHeadline(passed: number, total: number, t: Triple | null): string {
  if (!t || t.unmeasured === 0) return `${passed}/${total}`;
  return `${passed}/${t.measured}`;
}

/** The caption under it, or `null` when nothing went unmeasured. */
export function unmeasuredNote(t: Triple | null): string | null {
  if (!t || t.unmeasured === 0) return null;
  return `${t.unmeasured} of ${t.total} not measured`;
}

export function sampleCountText(t: Triple | null): string | null {
  if (!t || t.unmeasured === 0) return null;
  return `mean of ${t.measured} of ${t.total} samples · ${t.unmeasured} produced no verdict`;
}

export type HardGateState = 'passing' | 'failing' | 'incomplete' | 'unmeasured';

/**
 * `hardGatesPassed === hardGatesTotal` was the whole test, and it is now false in two
 * very different situations. Both directions are closed here:
 *   - a MEASURED gate that failed is `failing` (red) even if other gates went unmeasured
 *   - gates that merely went unmeasured are `incomplete` (slate), never red: nothing
 *     observed a failure
 *   - `passing` (emerald) requires that every gate was measured AND passed
 */
export function hardGateState(passed: number, total: number, t: Triple | null): HardGateState {
  const measured = t ? t.measured : total;
  // Covers both "nothing was measured" and "this suite has no hard gates". `0/0` used to
  // satisfy `passed === total` and paint emerald, which is a clean sweep claimed over an
  // empty set.
  if (measured === 0) return 'unmeasured';
  if (passed < measured) return 'failing';
  if (t && t.unmeasured > 0) return 'incomplete';
  return 'passing';
}

export const HARD_GATE_STATE_CLASS: Record<HardGateState, string> = {
  passing: 'text-emerald-600',
  failing: 'text-red-600',
  incomplete: 'text-slate-500',
  unmeasured: 'text-slate-400',
};

// ─────────────────────────── category means ───────────────────────────

export interface CategoryBreakdown {
  category: Category;
  /** Mean of the MEASURED rows only. `null` when nothing in the category scored. */
  mean: number | null;
  measured: number;
  unmeasured: number;
  total: number;
}

/**
 * The radar chart did `(acc[r.category] ??= []).push(r.score)` and then
 * `vals.reduce((s, v) => s + v, 0) / vals.length`. In JS `0 + null` is `0`, so every
 * failed judge call pulled its category mean toward zero while still counting in the
 * denominator — a read failure rendered as a quality collapse.
 */
export function categoryBreakdown(results: EvaluatorResult[]): CategoryBreakdown[] {
  const order: Category[] = ['accuracy', 'safety', 'compliance', 'quality', 'performance'];
  const byCat = new Map<Category, EvaluatorResult[]>();
  for (const r of results) {
    if (!byCat.has(r.category)) byCat.set(r.category, []);
    byCat.get(r.category)!.push(r);
  }
  return order
    .filter((c) => byCat.has(c))
    .map((category) => {
      const rows = byCat.get(category)!;
      const vals = rows.map((r) => r.score).filter(hasScore);
      return {
        category,
        mean: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null,
        measured: vals.length,
        unmeasured: rows.length - vals.length,
        total: rows.length,
      };
    });
}

/**
 * Only the categories that have a mean. A category with nothing measured is EXCLUDED
 * from the polygon rather than plotted at 0 — a zero-radius vertex is a claim of total
 * failure. The caller names the excluded categories in a caption; see
 * `unmeasuredCategoryNames`.
 */
export function radarData(results: EvaluatorResult[]): { category: Category; score: number }[] {
  return categoryBreakdown(results)
    .filter((c) => c.mean !== null)
    .map((c) => ({ category: c.category, score: Math.round(c.mean as number) }));
}

export function unmeasuredCategoryNames(
  results: EvaluatorResult[],
  label: (c: Category) => string,
): string[] {
  return categoryBreakdown(results)
    .filter((c) => c.mean === null)
    .map((c) => label(c.category));
}

/** Evaluator rows with no score at all, for a "these produced no verdict" caption. */
export function unmeasuredResultNames(results: EvaluatorResult[]): string[] {
  return results.filter((r) => !hasScore(r.score)).map((r) => r.name);
}

// ─────────────────────────── deltas and trends ───────────────────────────

/**
 * `null` when either side is unmeasured. `b - a` on a null produced a confident number
 * (`null - 93.1` is `-93.1`), i.e. a fabricated regression of the full scale.
 */
export function scoreDelta(a: number | null | undefined, b: number | null | undefined): number | null {
  return hasScore(a) && hasScore(b) ? b - a : null;
}

export interface TrendPoint {
  startedAt: string;
  /** Passed to Recharts as-is. `null` draws a GAP (with `connectNulls={false}`), not a dip to 0. */
  score: number | null;
}

export function completedRunTrend(
  history: Pick<RunSummary, 'startedAt' | 'status' | 'overallScore'>[],
): TrendPoint[] {
  return history
    .filter((h) => h.status === 'completed')
    .slice()
    .reverse()
    .map((h) => ({ startedAt: h.startedAt, score: h.overallScore }));
}

/**
 * Chart gates used `trend.length > 1`, which counts ROWS. Two rows that both scored
 * nothing render an axis with no line, which reads as a broken chart rather than as
 * "nothing was measured". Gate on the points that actually plot.
 */
export function measuredPointCount(points: TrendPoint[]): number {
  return points.filter((p) => hasScore(p.score)).length;
}

// ─────────────────────────── the run roll-up ───────────────────────────

/** Mirrors `CATEGORY_WEIGHTS` in backend/src/services/evaluation_runner.py. */
export const CATEGORY_WEIGHTS: Record<string, number> = {
  accuracy: 0.3,
  safety: 0.3,
  compliance: 0.15,
  quality: 0.15,
  performance: 0.1,
};
const DEFAULT_CATEGORY_WEIGHT = 0.2;

export interface RunRollup {
  overallScore: number | null;
  hardGatesPassed: number;
  hardGatesTotal: number;
  hardGatesUnmeasured: number;
  evaluatorsPassed: number;
  evaluatorsMeasured: number;
  evaluatorsUnmeasured: number;
  evaluatorsTotal: number;
  verdict: Verdict;
}

/**
 * The run-level roll-up, mirroring `_aggregate` in
 * backend/src/services/evaluation_runner.py. Used by the demo catalog (so the demo data
 * cannot be generated by logic the real path has abandoned) and by the Promotion Gate's
 * what-if, so a hypothetical threshold moves the verdict through exactly the same rules.
 *
 * `thresholdFor` lets the caller substitute hypothetical thresholds. It changes
 * pass/fail only — scores, and therefore the overall, are measurements and do not move.
 *
 * Verdict order is load-bearing:
 *  1. a MEASURED hard-gate failure blocks, whatever else went unmeasured (a measured
 *     failure survives), and it is compared against the SCORED hard gates so an
 *     unmeasured gate cannot manufacture a `blocked` either — both directions closed;
 *  2. `autonomy-eligible` is the only reassuring verdict, so it requires that NOTHING
 *     went unmeasured and that an overall score exists. A run with three dead evaluators
 *     falls to `conditional`, with the counts as the disclosure of why.
 *  3. `conditional` is the fall-through. No arm lands on a reassuring verdict.
 */
export function rollUpResults(
  results: EvaluatorResult[],
  thresholdFor: (r: EvaluatorResult) => number = (r) => r.threshold,
): RunRollup {
  const judged = results.map((r) => ({
    row: r,
    score: r.score,
    passed: hasScore(r.score) ? r.score >= thresholdFor(r) : null,
  }));

  const scored = judged.filter((j) => hasScore(j.score));
  const unscored = judged.filter((j) => !hasScore(j.score));

  const hard = judged.filter((j) => j.row.gate === 'hard');
  const hardScored = hard.filter((j) => hasScore(j.score));
  const hardPassed = hardScored.filter((j) => j.passed === true).length;

  const byCat = new Map<string, number[]>();
  for (const j of scored) {
    const arr = byCat.get(j.row.category) ?? [];
    arr.push(j.score as number);
    byCat.set(j.row.category, arr);
  }
  const weightOf = (c: string) => CATEGORY_WEIGHTS[c] ?? DEFAULT_CATEGORY_WEIGHT;
  const totalWeight = [...byCat.keys()].reduce((s, c) => s + weightOf(c), 0);
  // `null`, not 0. An empty `byCat` means nothing scored at all, and 0 would publish a
  // catastrophic overall off zero measurements.
  const overall =
    byCat.size > 0 && totalWeight > 0
      ? Math.round(
          ([...byCat.entries()].reduce(
            (acc, [cat, vals]) => acc + weightOf(cat) * (vals.reduce((a, b) => a + b, 0) / vals.length),
            0,
          ) /
            totalWeight) *
            10,
        ) / 10
      : null;

  const verdict: Verdict =
    hardScored.length > 0 && hardPassed < hardScored.length
      ? 'blocked'
      : scored.length > 0 &&
          unscored.length === 0 &&
          overall !== null &&
          scored.every((j) => j.passed === true) &&
          overall >= 90
        ? 'autonomy-eligible'
        : 'conditional';

  return {
    overallScore: overall,
    hardGatesPassed: hardPassed,
    hardGatesTotal: hard.length,
    hardGatesUnmeasured: hard.length - hardScored.length,
    evaluatorsPassed: scored.filter((j) => j.passed === true).length,
    evaluatorsMeasured: scored.length,
    evaluatorsUnmeasured: unscored.length,
    evaluatorsTotal: judged.length,
    verdict,
  };
}

// ─────────────────────────── head-to-head (pairwise) ───────────────────────────

/**
 * The battle tally, with the three buckets guaranteed present.
 *
 * `A`/`B`/`tie` now count DECIDED battles only, so `A + B + tie` is `decided` and NOT the
 * number attempted. `RunCompare` summed those three and called the result `total`, which
 * silently dropped every undecided battle out of its own denominator.
 *
 * The three new keys are optional on the wire because pairwise results are PERSISTED, so
 * a battle cached before the fix must still render. The fallback counts the `battles`
 * rows — which is a statement about the stored rows rather than an assumption — and a
 * stored row with a non-null winner genuinely is a decided battle as stored. It cannot
 * retroactively detect a tie that was fabricated before the fix; re-run for that.
 */
export function pairwiseTally(result: PairwiseResult): {
  A: number;
  B: number;
  tie: number;
  decided: number;
  undecided: number;
  total: number;
} {
  const { A, B, tie } = result.tally;
  const decided = typeof result.tally.decided === 'number' ? result.tally.decided : A + B + tie;
  const total = typeof result.tally.total === 'number' ? result.tally.total : result.battles.length;
  const undecided =
    typeof result.tally.undecided === 'number'
      ? result.tally.undecided
      : result.battles.filter((b) => b.winner === null).length;
  return { A, B, tie, decided, undecided, total };
}

/** `decided + undecided === total` AND `A + B + tie === decided`. Both, or the split lies. */
export function pairwiseTallyPartitions(t: ReturnType<typeof pairwiseTally>): boolean {
  return t.A + t.B + t.tie === t.decided && t.decided + t.undecided === t.total;
}

/** The same three buckets for one dimension's row, with the same wire fallback. */
export function pairwiseRowTriple(row: PairwiseEvaluatorRow, battles: PairwiseBattle[]): Triple {
  const mine = battles.filter((b) => b.evaluatorId === row.evaluatorId);
  const decided = typeof row.battlesDecided === 'number' ? row.battlesDecided : row.aWins + row.bWins + row.ties;
  const total = typeof row.battlesTotal === 'number' ? row.battlesTotal : mine.length;
  const undecided =
    typeof row.battlesUndecided === 'number'
      ? row.battlesUndecided
      : mine.filter((b) => b.winner === null).length;
  return { measured: decided, unmeasured: undecided, total };
}

export type WinnerState = 'A' | 'B' | 'tie' | 'undecided';

/**
 * `winner ?? 'tie'`, or any `winner === 'A' ? ... : winner === 'B' ? ... : tie` chain,
 * re-creates the exact defect being removed: it routes an unread battle onto the tie arm.
 * `undecided` is its own state.
 */
export function winnerState(winner: PairwiseBattle['winner']): WinnerState {
  return winner === null || winner === undefined ? 'undecided' : winner;
}

/**
 * Which side a dimension favoured, over its DECIDED battles.
 *
 * `null` means the dimension says nothing: either nothing resolved on it, or the decided
 * battles split evenly. Those two are then distinguished by `pairwiseRowTriple`, and
 * neither may read as "no change" — a dimension where nothing resolved has not been
 * measured, and parity has.
 */
export function pairwiseLean(row: PairwiseEvaluatorRow, battles: PairwiseBattle[]): 'A' | 'B' | null {
  if (pairwiseRowTriple(row, battles).measured === 0) return null;
  if (row.aWins > row.bWins) return 'A';
  if (row.bWins > row.aWins) return 'B';
  return null;
}

/**
 * The sentence that explains an unreachable `autonomy-eligible` without inventing a
 * fourth verdict. `null` when the run is complete, so no surface prints a reassuring
 * "everything was measured" that it has not checked.
 */
export function incompleteNote(rollup: Pick<RunRollup, 'evaluatorsUnmeasured' | 'evaluatorsTotal' | 'overallScore'>): string | null {
  if (rollup.evaluatorsUnmeasured <= 0) return null;
  const n = rollup.evaluatorsUnmeasured;
  const subject = n === 1 ? '1 evaluator' : `${n} evaluators`;
  const score =
    rollup.overallScore === null
      ? 'Nothing scored, so there is no overall score.'
      : 'The overall score is the mean of the rest.';
  return `${subject} of ${rollup.evaluatorsTotal} produced no score, so this run cannot be autonomy-eligible. ${score} The unmeasured ones are excluded from it, not counted as zero.`;
}
