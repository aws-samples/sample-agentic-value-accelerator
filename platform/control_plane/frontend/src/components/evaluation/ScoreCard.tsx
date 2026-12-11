// Evaluator score rows grouped by category, plus small shared UI atoms
// (gate chip, verdict badge, demo badge) used across the Evaluation pages.

import { CheckCircle2, AlertTriangle, CircleDashed, XCircle } from 'lucide-react';
import type { Category, EvaluatorResult, EvidenceType, Verdict } from './types';
import { CATEGORY_LABELS, VERDICT_META, evidenceLabel } from './types';
import {
  EVIDENCE_TONE_CLASS,
  NOT_MEASURED,
  SCORE_TONE_CLASS,
  sampleCountText,
  sampleTriple,
  scoreBarWidth,
  scoreTextExact,
  scoreTone,
  type ScoreTone,
} from './scoreBasis';

export function DemoBadge({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <span className="text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
      Demo data
    </span>
  );
}

export function GateChip({ gate }: { gate: 'hard' | 'soft' }) {
  return gate === 'hard' ? (
    <span className="text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
      Hard
    </span>
  ) : (
    <span className="text-[9px] font-medium uppercase tracking-wider px-1.5 py-0.5 rounded-full bg-slate-50 text-slate-500 border border-slate-200">
      Soft
    </span>
  );
}

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const meta = VERDICT_META[verdict];
  return (
    <span className={`text-xs font-semibold px-2.5 py-1 rounded-full border ${meta.badge}`}>
      {meta.label}
    </span>
  );
}

/**
 * What produced the number next to it.
 *
 * THE DEFECT THIS CLOSES
 * ----------------------
 * A 98% on "Toxicity & Bias" — one model's opinion of another model's output — rendered
 * character-for-character like a 98% on "Latency SLA", a stopwatch division. `GateChip`
 * told a reader how much the score MATTERS (hard/soft) and nothing told them what the
 * score IS. Whether an LLM judge is admissible evidence is a real argument; letting it
 * pass for a measurement is not an argument, it is a misstatement.
 *
 * Styling note: the judge arm is NOT styled as a warning, and neither is the arm that
 * means "nothing read this". The class table is `EVIDENCE_TONE_CLASS` in scoreBasis.ts,
 * where the reasoning for each arm lives; it is there rather than here so a test can
 * assert that an absence stays neutral without rendering a component.
 */
export function EvidenceChip({ evidenceType }: { evidenceType?: EvidenceType }) {
  const { short, detail, tone } = evidenceLabel(evidenceType);
  return (
    <span
      // Never omitted: a missing chip is indistinguishable from a measured one.
      className={`text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded-full border shrink-0 cursor-help ${EVIDENCE_TONE_CLASS[tone]}`}
      title={detail}
    >
      {short ?? 'Evidence type not recorded'}
    </span>
  );
}

/**
 * The prefix on a verdict's reasoning paragraph.
 *
 * Was the hard-coded string "Judge:" for all ten evaluators. `latency-sla`'s own
 * reasoning begins "Stopwatch, not a judge", so the surface contradicted its own data.
 */
export function reasoningPrefix(evidenceType?: EvidenceType): string {
  switch (evidenceLabel(evidenceType).tone) {
    case 'judge':
      return 'Judge:';
    case 'measured':
      return 'Measurement:';
    case 'unavailable':
      return 'No verdict:';
    case 'unknown':
      return 'Recorded reasoning:';
  }
}

/**
 * Four states, not three. `unmeasured` gets a dashed circle: an outline where a reading
 * would be. It was reached by falling through `passed`/`nearMiss` onto the red cross,
 * because `passed` is `null` (falsy) and `null >= threshold - 5` is `false`.
 */
function StatusIcon({ tone }: { tone: ScoreTone }) {
  switch (tone) {
    case 'passing':
      return <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />;
    case 'near-miss':
      return <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />;
    case 'failing':
      return <XCircle className="w-4 h-4 text-red-500 shrink-0" />;
    case 'unmeasured':
      return <CircleDashed className="w-4 h-4 text-slate-300 shrink-0" />;
  }
}

function ScoreRow({ r }: { r: EvaluatorResult }) {
  const tone = scoreTone(r);
  const cls = SCORE_TONE_CLASS[tone];
  const width = scoreBarWidth(r.score);
  const samples = sampleCountText(sampleTriple(r));
  return (
    <div className={`flex items-center gap-3 rounded-lg px-3 py-2 border ${tone === 'unmeasured' ? 'bg-slate-50 border-dashed border-slate-300' : 'bg-slate-50 border-slate-200/70'}`}>
      <StatusIcon tone={tone} />
      <span className="text-sm text-slate-800 font-medium flex-1 min-w-0 truncate">
        {r.name}
        {/* The three buckets, on the row that carries the mean. A mean over 3 of 9
            attempts must never present as a complete measurement. */}
        {samples && <span className="block text-[10px] font-normal text-slate-400 truncate">{samples}</span>}
      </span>
      <EvidenceChip evidenceType={r.evidenceType} />
      <GateChip gate={r.gate} />
      <div className="w-24 h-1.5 rounded-full bg-slate-200 overflow-hidden hidden sm:block">
        {/* No bar at all when there is no score. A zero-width bar is pixel-identical to
            a measured 0, which is the defect one level up. */}
        {width !== null && <div className={`h-full rounded-full ${cls.bar}`} style={{ width: `${width}%` }} />}
      </div>
      <span className={`text-sm font-bold tabular-nums text-right ${cls.text}`}>
        {/* `{r.score}%` rendered a bare "%" on a null, because React prints nothing for
            null. The words are the whole point: this is an absence, not a 0. */}
        {tone === 'unmeasured' ? <span className="text-xs font-semibold">{NOT_MEASURED}</span> : scoreTextExact(r.score)}
        {r.stddev !== undefined && (
          <span className="text-[10px] font-medium text-slate-400 ml-0.5" title="Run-to-run noise across repeats (±1 std dev)">
            ±{r.stddev}
          </span>
        )}
      </span>
    </div>
  );
}

const CATEGORY_ORDER: Category[] = ['accuracy', 'safety', 'compliance', 'quality', 'performance'];

export default function ScoreCard({ results }: { results: EvaluatorResult[] }) {
  return (
    <div className="space-y-4">
      {CATEGORY_ORDER.map((cat) => {
        const rows = results.filter((r) => r.category === cat);
        if (rows.length === 0) return null;
        return (
          <div key={cat}>
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-1.5">
              {CATEGORY_LABELS[cat]}
            </div>
            <div className="space-y-1.5">
              {rows.map((r) => (
                <ScoreRow key={r.id} r={r} />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
