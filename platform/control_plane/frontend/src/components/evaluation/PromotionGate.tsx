// Promotion Gate panel — overall score, hard-gate tally, verdict, and an
// expandable per-evaluator breakdown of the most recent run.

import { useState } from 'react';
import { ChevronDown, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import type { EvaluatorResult, Verdict } from './types';
import { GateChip, VerdictBadge } from './ScoreCard';
import {
  HARD_GATE_STATE_CLASS,
  NOT_MEASURED,
  SCORE_TONE_CLASS,
  hardGateHeadline,
  hardGateState,
  hasScore,
  incompleteNote,
  overallScoreText,
  rollUpResults,
  scoreTextExact,
  scoreTone,
  unmeasuredNote,
} from './scoreBasis';

interface Props {
  /** `null` when nothing scored. See the nullability comment in types.ts. */
  overallScore: number | null;
  hardGatesPassed: number;
  hardGatesTotal: number;
  hardGatesUnmeasured?: number | null;
  verdict: Verdict;
  results: EvaluatorResult[];
}

export default function PromotionGate({ overallScore, hardGatesPassed, hardGatesTotal, hardGatesUnmeasured, verdict, results }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [whatIf, setWhatIf] = useState(false);
  // Hypothetical hard-gate thresholds — client-side only; makes "thresholds
  // are a risk-appetite choice" tangible without touching stored results.
  const [hypo, setHypo] = useState<Record<string, number>>({});

  const hardTriple =
    typeof hardGatesUnmeasured === 'number'
      ? { measured: hardGatesTotal - hardGatesUnmeasured, unmeasured: hardGatesUnmeasured, total: hardGatesTotal }
      : null;
  // `hardGatesPassed === hardGatesTotal` was the whole test, and it is now false in two
  // very different situations: a gate that FAILED, and a gate that never ran. Emerald
  // requires everything measured and passing; red requires a measured failure; an
  // absence is slate.
  const hardState = hardGateState(hardGatesPassed, hardGatesTotal, hardTriple);

  const hardResults = results.filter((r) => r.gate === 'hard');
  const th = (r: EvaluatorResult) => hypo[r.id] ?? r.threshold;
  // The whole hypothetical goes through the same roll-up the backend uses, with the
  // hypothetical thresholds substituted. The old expression `r.score >= th(r)` counted an
  // unmeasured gate as failing (`null >= 50` is `false`), so a dead judge manufactured a
  // `blocked` verdict out of a read failure — and `softAllPass` did the same to
  // `autonomy-eligible` from the other side, because `null` is falsy.
  const hypoVerdict: Verdict = rollUpResults(results, th).verdict;
  const dirty = Object.keys(hypo).length > 0;

  // Of those MEASURED, plus the bucket that was not. `results.filter(r => r.passed)` is
  // still the right numerator — `null` is correctly excluded from it — but `results.length`
  // as the denominator turned "8 measured, 7 passed, 2 never ran" into "7/10".
  const measuredResults = results.filter((r) => hasScore(r.score));
  const evaluatorTriple = {
    measured: measuredResults.length,
    unmeasured: results.length - measuredResults.length,
    total: results.length,
  };
  const incomplete = incompleteNote({
    evaluatorsUnmeasured: evaluatorTriple.unmeasured,
    evaluatorsTotal: evaluatorTriple.total,
    overallScore,
  });

  return (
    <div className="bg-white/90 backdrop-blur-sm rounded-2xl border border-slate-200/70 p-5">
      <div className="flex items-center gap-3 mb-1">
        <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 flex items-center justify-center shadow-md">
          <ShieldCheck className="w-5 h-5 text-white" />
        </div>
        <div className="flex-1">
          <h2 className="text-base font-bold text-slate-900">Promotion Gate</h2>
          <p className="text-xs text-slate-500">
            Hard gates must pass for an agent to act autonomously; soft gates inform the promotion decision.
          </p>
        </div>
        <VerdictBadge verdict={verdict} />
      </div>

      <div className="grid grid-cols-3 gap-3 mt-4">
        <div className="bg-slate-50 rounded-xl border border-slate-200/70 px-4 py-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Overall score</div>
          <div
            className={
              overallScore === null
                ? 'text-sm font-semibold text-slate-400 mt-1.5'
                : 'text-2xl font-bold text-slate-900 tabular-nums'
            }
          >
            {overallScoreText(overallScore)}
          </div>
          {overallScore === null && (
            <div className="text-[10px] text-slate-400 mt-0.5">nothing scored on this run</div>
          )}
        </div>
        <div className="bg-slate-50 rounded-xl border border-slate-200/70 px-4 py-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Hard gates</div>
          <div className={`text-2xl font-bold tabular-nums ${HARD_GATE_STATE_CLASS[hardState]}`}>
            {hardGateHeadline(hardGatesPassed, hardGatesTotal, hardTriple)}
          </div>
          {unmeasuredNote(hardTriple) && (
            <div className="text-[10px] text-slate-400">{unmeasuredNote(hardTriple)}</div>
          )}
        </div>
        <div className="bg-slate-50 rounded-xl border border-slate-200/70 px-4 py-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Evaluators passing</div>
          <div className="text-2xl font-bold text-slate-900 tabular-nums">
            {results.filter((r) => r.passed).length}/{evaluatorTriple.measured}
          </div>
          <div className="text-[10px] text-slate-400">
            {evaluatorTriple.unmeasured > 0
              ? `of ${evaluatorTriple.measured} measured · ${evaluatorTriple.unmeasured} of ${evaluatorTriple.total} not measured`
              : `of ${evaluatorTriple.total} evaluators`}
          </div>
        </div>
      </div>

      {/* The counts are how incompleteness is disclosed: there is deliberately no fourth
          verdict literal, and `autonomy-eligible` is unreachable when this note exists. */}
      {incomplete && (
        <p className="mt-3 text-xs text-slate-500 bg-slate-50 border border-dashed border-slate-300 rounded-lg px-3 py-2">
          {incomplete}
        </p>
      )}

      <button
        onClick={() => setExpanded(!expanded)}
        className="mt-4 flex items-center gap-1.5 text-sm font-semibold text-indigo-700 hover:text-indigo-800 transition-colors"
      >
        <ChevronDown className={`w-4 h-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        {expanded ? 'Hide' : 'Show'} per-evaluator results for the most recent run
      </button>

      {expanded && (
        <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-1.5">
          {results.map((r) => {
            // `r.passed ? emerald : red` sent a null straight to red, because `null` is
            // falsy. A third arm is the fix; re-colouring the two is not.
            const tone = scoreTone(r);
            return (
              <div
                key={r.id}
                className={`flex items-center gap-2 rounded-lg px-3 py-1.5 border ${tone === 'unmeasured' ? 'bg-slate-50 border-dashed border-slate-300' : 'bg-slate-50 border-slate-200/70'}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${SCORE_TONE_CLASS[tone].dot}`} />
                <span className="text-xs text-slate-700 font-medium flex-1 truncate">{r.name}</span>
                <GateChip gate={r.gate} />
                {tone === 'unmeasured' ? (
                  <span className="text-[10px] font-semibold text-slate-400">{NOT_MEASURED}</span>
                ) : (
                  <>
                    <span className="text-xs font-bold tabular-nums text-slate-800">{scoreTextExact(r.score)}</span>
                    <span className="text-[10px] text-slate-400 tabular-nums">/ {r.threshold}</span>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {hardResults.length > 0 && (
        <>
          <button
            onClick={() => setWhatIf(!whatIf)}
            className="mt-3 flex items-center gap-1.5 text-sm font-semibold text-indigo-700 hover:text-indigo-800 transition-colors"
          >
            <SlidersHorizontal className="w-4 h-4" />
            What-if thresholds
          </button>
          {whatIf && (
            <div className="mt-3 bg-slate-50 rounded-xl border border-slate-200/70 p-4">
              <div className="flex items-center justify-between gap-3 mb-3">
                <p className="text-xs text-slate-500">
                  Thresholds are a risk-appetite choice. Drag a hard gate to see how the verdict would move —
                  hypothetical only, stored results are unchanged.
                  {hardResults.some((r) => !hasScore(r.score)) && (
                    <span className="block mt-1 text-slate-400">
                      A gate with no score is excluded from the hypothetical in both directions: no threshold
                      can make an unread gate pass, and none can make it fail.
                    </span>
                  )}
                </p>
                <VerdictBadge verdict={hypoVerdict} />
              </div>
              {hardResults.map((r) => {
                // Unmeasured gates keep their slider — the threshold is still a real
                // choice — but the verdict colour has to be neutral: `null >= 50` is
                // `false`, so this read red and implied the gate had been breached.
                const meets = hasScore(r.score) ? r.score >= th(r) : null;
                return (
                  <div key={r.id} className="flex items-center gap-3 py-1.5">
                    <span className="text-xs text-slate-700 w-40 truncate">{r.name}</span>
                    <input
                      type="range"
                      min={50}
                      max={100}
                      value={th(r)}
                      onChange={(e) => setHypo({ ...hypo, [r.id]: Number(e.target.value) })}
                      className="flex-1 accent-indigo-600"
                    />
                    <span
                      className={`text-xs font-bold tabular-nums w-10 text-right ${meets === null ? 'text-slate-400' : meets ? 'text-emerald-600' : 'text-red-600'}`}
                    >
                      ≥{th(r)}
                    </span>
                    <span className="text-[10px] text-slate-400 tabular-nums w-16 text-right">
                      {hasScore(r.score) ? `score ${r.score}%` : 'no score'}
                    </span>
                  </div>
                );
              })}
              {dirty && (
                <button
                  onClick={() => setHypo({})}
                  className="mt-2 text-xs font-semibold text-slate-500 hover:text-slate-700 transition-colors"
                >
                  Reset to suite thresholds
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
