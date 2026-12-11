/**
 * ProgramProgress — the "Getting Started with AI Governance" block on the Govern
 * landing. The single front door: it combines the start-by-role entry points
 * with a stateful program spine — six causal steps graded from the signals the
 * Command Center already computes, an overall completeness ring, a *computed*
 * maturity stage, and a single next-best-action.
 *
 * This replaces the old split between a static getting-started guide and a
 * separate tracker (both carried a journey + maturity ladder — the guide's were
 * static, these are live). One block now owns: pick your role → see where the
 * program stands → do the next thing.
 *
 * Reads useGovernanceAggregator (same source as Command Center) so the numbers
 * reconcile. Grading logic lives in governProgram.ts (pure + testable).
 */
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import useGovernanceAggregator from './useGovernanceAggregator';
import { useAssessmentState } from './assessment/useAssessmentState';
import { Icon, type IconName } from './icons';
import {
  gradeProgram,
  nextBestAction,
  PERSONAS,
  type StepGrade,
} from './governProgram';
import { programRollup, maturityLadder } from './programRollupDerive';

/**
 * Keyed on `GradedStep.grade`, NOT on `status`.
 *
 * WHY THE KEY CHANGED. `STATUS_META` was an exhaustive `Record<StepStatus, …>` over
 * `'complete' | 'partial' | 'empty'`, and `governProgram.statusForGrade` maps a
 * not-assessed step onto `'empty'` — whose meta reads "Not started" in slate-300 with a
 * hollow-circle icon. "Not started" is a MEASURED claim about the customer's program;
 * "not assessed" is a claim about AVA's reads. Collapsing the second onto the first is
 * the same defect as rendering `0%` for an unmeasured roll-up, one chip smaller.
 *
 * `StepStatus` itself is deliberately NOT widened. It is declared in `governProgram.ts`
 * alongside the comment explaining that `grade` ships additively precisely so the legacy
 * three-value field keeps a stable meaning for other readers; widening it would change
 * that module and every consumer of `status`. Re-keying this one renderer on the
 * four-value `grade` is the smaller, exhaustive change — `Record<StepGrade, …>` is still
 * total, so a fifth grade would be a type error here rather than a silent fall-through.
 */
const GRADE_META: Record<StepGrade, { dot: string; icon: IconName; label: string }> = {
  complete: { dot: 'bg-emerald-500', icon: 'check', label: 'Complete' },
  partial: { dot: 'bg-amber-500', icon: 'circle-half', label: 'In progress' },
  empty: { dot: 'bg-slate-300', icon: 'circle', label: 'Not started' },
  // Slate, hollow, and SAID OUT LOUD. `governProgram` already overrides a not-assessed
  // step's `color` to slate so the badge and metric match this.
  'not-assessed': { dot: 'bg-slate-400', icon: 'minus', label: 'Not assessed' },
};

const ROLES_PREF_KEY = 'govern.gettingStarted.rolesOpen';
const PANEL_PREF_KEY = 'govern.gettingStarted.panelOpen';

export default function ProgramProgress() {
  const navigate = useNavigate();
  const agg = useGovernanceAggregator();
  const assessmentState = useAssessmentState();

  // Whole panel is collapsible — returns a compact status bar when closed.
  const [panelOpen, setPanelOpen] = useState<boolean>(() => {
    try { return localStorage.getItem(PANEL_PREF_KEY) !== 'closed'; } catch { return true; }
  });
  const togglePanel = () => {
    setPanelOpen(prev => {
      const nextVal = !prev;
      try { localStorage.setItem(PANEL_PREF_KEY, nextVal ? 'open' : 'closed'); } catch { /* ignore */ }
      return nextVal;
    });
  };

  // "Start by role" is collapsible so returning users can dismiss it while the
  // live spine stays visible. Default open (first-run path); choice persists.
  const [rolesOpen, setRolesOpen] = useState<boolean>(() => {
    try { return localStorage.getItem(ROLES_PREF_KEY) !== 'closed'; } catch { return true; }
  });
  const toggleRoles = () => {
    setRolesOpen(prev => {
      const nextVal = !prev;
      try { localStorage.setItem(ROLES_PREF_KEY, nextVal ? 'open' : 'closed'); } catch { /* ignore */ }
      return nextVal;
    });
  };

  const { graded, rollup, ladder, next } = useMemo(() => {
    const g = gradeProgram(agg);
    // `programRollup` wraps `programCompletenessBasis`, which was exported from
    // `governProgram` for exactly this consumer. `programCompleteness` (the `?? 0`
    // convenience wrapper) is deliberately NOT used here: its zero is a placeholder and
    // this is the surface that would have rendered it as a grade.
    const r = programRollup(g);
    return { graded: g, rollup: r, ladder: maturityLadder(r), next: nextBestAction(g) };
  }, [agg]);

  const go = (nav: string) => navigate(`/govern/${nav}`);

  // Arc length. SVG r=15.5 ⇒ circumference ≈ 97.4. `rollup.fraction` is 0 when the
  // roll-up could not be assessed, so the arc is empty and the DISPLAY carries the
  // distinction — never a red 0% arm.
  const ringDash = `${rollup.fraction * 97.4} 97.4`;

  // Collapsed-summary counts, from `grade` rather than `status`: a not-assessed step maps
  // onto `status: 'empty'`, so counting statuses would fold "nobody looked" into
  // "not started" in the one place the user sees a bare count.
  const stepsDone = rollup.stepsComplete;
  const stepsPartial = rollup.stepsPartial;
  const stepsUnassessed = graded.filter(g => g.grade === 'not-assessed').length;

  // Collapsed compact bar
  if (!panelOpen) {
    return (
      <button
        onClick={togglePanel}
        className="mb-4 w-full flex items-center justify-between gap-4 px-4 py-3 rounded-xl border border-slate-200/60 shadow-sm bg-white/80 backdrop-blur-sm hover:bg-slate-50 transition-colors animate-fade-in"
      >
        <div className="flex items-center gap-3">
          <div className="w-6 h-6 rounded-lg flex items-center justify-center bg-gradient-to-br from-indigo-600 via-violet-500 to-pink-500">
            <Icon name="bolt" className="w-3 h-3 text-white" strokeWidth={2} />
          </div>
          <span className="text-xs font-semibold text-slate-700">Getting Started</span>
        </div>

        <div className="flex items-center gap-4">
          {/* Mini completeness ring. Prints "—" and the word "not assessed" when no step
              could be graded; the arc alone cannot distinguish that from a measured 0%. */}
          <div className="flex items-center gap-2">
            <div className="relative w-7 h-7">
              <svg viewBox="0 0 36 36" className="w-7 h-7 -rotate-90">
                <circle cx="18" cy="18" r="15.5" fill="none" stroke="#e2e8f0" strokeWidth="3.5" />
                <circle cx="18" cy="18" r="15.5" fill="none" stroke={rollup.color} strokeWidth="3.5" strokeLinecap="round"
                  strokeDasharray={ringDash} />
              </svg>
              <span className="absolute inset-0 flex items-center justify-center text-[9px] font-bold text-slate-700">{rollup.display}</span>
            </div>
            <span className="text-[10px] text-slate-500">
              {rollup.assessed ? `complete (${rollup.stepsGraded}/${rollup.stepsTotal} graded)` : 'not assessed'}
            </span>
          </div>

          {/* Steps summary. The denominator is the spine, and ungraded steps are named
              rather than silently absorbed into "not done". */}
          <div className="hidden sm:flex items-center gap-3 text-[10px]">
            <span className="text-emerald-600 font-medium">{stepsDone}/{rollup.stepsTotal} done</span>
            {stepsPartial > 0 && <span className="text-amber-600 font-medium">{stepsPartial} in progress</span>}
            {stepsUnassessed > 0 && <span className="text-slate-500 font-medium">{stepsUnassessed} not assessed</span>}
          </div>

          {/* Maturity badge. `rollup.maturityLabel` is "Not assessed" when nothing was
              graded — never `maturityFor(0)`'s "Ad-hoc", which is a verdict. */}
          <span className="hidden md:inline-block px-2 py-0.5 rounded text-[9px] font-bold uppercase"
            style={{ backgroundColor: `${rollup.maturityColor}18`, color: rollup.maturityColor }}>
            {rollup.maturityLabel}
          </span>

          {/* Next action teaser */}
          {next && (
            <span className="hidden lg:inline text-[10px] text-indigo-600 font-medium truncate max-w-[180px]">
              Next: {next.action}
            </span>
          )}

          <Icon name="chevron-down" className="w-4 h-4 text-slate-400" strokeWidth={2} />
        </div>
      </button>
    );
  }

  return (
    <div className="mb-6 rounded-xl border border-slate-200/60 shadow-sm bg-white/80 backdrop-blur-sm overflow-hidden animate-fade-in">
      {/* Title — clickable to collapse */}
      <button onClick={togglePanel} className="w-full flex items-center justify-between gap-2.5 px-5 pt-4 pb-3 hover:bg-slate-50/50 transition-colors">
        <div className="flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-lg flex items-center justify-center bg-gradient-to-br from-indigo-600 via-violet-500 to-pink-500 shadow-sm shadow-violet-200">
            <Icon name="bolt" className="w-3.5 h-3.5 text-white" strokeWidth={2} />
          </div>
          <div className="text-left">
            <div className="text-sm font-semibold text-slate-900">Getting Started with AI Governance</div>
            <div className="text-[11px] text-slate-500">Pick your role, see where the program stands, do the next thing.</div>
          </div>
        </div>
        <Icon name="chevron-down" className="w-4 h-4 text-slate-400 rotate-180" strokeWidth={2} />
      </button>

      {/* Start by role — collapsible persona entry points that route into the spine */}
      <div className="px-5 pb-4">
        <button
          onClick={toggleRoles}
          aria-expanded={rolesOpen}
          className="flex items-center gap-1.5 mb-2 group"
        >
          <span className="text-[10px] font-semibold text-slate-400 group-hover:text-slate-600 uppercase tracking-wide transition-colors">Start by role</span>
          <Icon name="chevron-down" className={`w-3 h-3 text-slate-400 group-hover:text-slate-600 transition-all ${rolesOpen ? 'rotate-180' : ''}`} strokeWidth={2.5} />
          {!rolesOpen && <span className="text-[9px] text-slate-400 font-normal normal-case">7 roles</span>}
        </button>
        {rolesOpen && (
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-2">
            {PERSONAS.map(p => {
              const gapCount = assessmentState.gapsByRole[p.role] || 0;
              const hasAssessment = assessmentState.hasAssessment;

              return (
                <button
                  key={p.role}
                  onClick={() => go(p.nav)}
                  className="text-left rounded-lg border p-2.5 transition-all hover:shadow-md hover:-translate-y-0.5"
                  style={{ backgroundColor: `${p.color}08`, borderColor: `${p.color}33` }}
                >
                  <div className="flex items-center justify-between gap-1">
                    <div className="text-[11px] font-bold leading-tight" style={{ color: p.color }}>{p.role}</div>
                    {hasAssessment && gapCount > 0 && (
                      <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 font-semibold">
                        {gapCount} gaps
                      </span>
                    )}
                  </div>
                  <div className="text-[9px] text-slate-500 mt-0.5 leading-tight line-clamp-2 min-h-[1.6rem]">
                    {hasAssessment && gapCount > 0
                      ? `${gapCount} gap${gapCount !== 1 ? 's' : ''} identified in your area`
                      : p.description}
                  </div>
                  <div className="text-[9px] font-medium mt-1 truncate" style={{ color: p.color }}>→ {p.startWith}</div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Header: completeness ring + maturity ladder */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-5 p-5 border-t border-b border-slate-100 bg-gradient-to-br from-indigo-50/60 via-white to-white">
        {/* Program completeness */}
        <div className="flex items-center gap-4 lg:pr-6 lg:border-r border-slate-200">
          <div className="relative w-[72px] h-[72px] flex-shrink-0">
            <svg viewBox="0 0 36 36" className="w-[72px] h-[72px] -rotate-90">
              <circle cx="18" cy="18" r="15.5" fill="none" stroke="#e2e8f0" strokeWidth="3" />
              <circle cx="18" cy="18" r="15.5" fill="none" stroke={rollup.color} strokeWidth="3" strokeLinecap="round"
                strokeDasharray={ringDash} />
            </svg>
            <div className="absolute inset-0 flex items-center justify-center">
              {/* "—", not "0%", when nothing could be graded. */}
              <span className={`font-bold ${rollup.assessed ? 'text-base text-slate-900' : 'text-lg text-slate-400'}`}>
                {rollup.display}
              </span>
            </div>
          </div>
          <div>
            <div className="text-sm font-semibold text-slate-900">Your governance program</div>
            {/* The caption is derived, not written here: it states the denominator the
                average was ACTUALLY taken over. The old literal said "Completeness across
                the six-step program" while `programCompletenessBasis` averages only the
                steps that could be GRADED, so with any step unmeasured the sentence
                claimed a completeness over steps nobody read. See programRollupDerive. */}
            <div className="text-[11px] text-slate-500 max-w-[15rem]">
              {rollup.caption}
            </div>
            {!rollup.assessed && (
              <div className="mt-1 inline-flex items-center gap-1 text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                <Icon name="minus" className="w-2.5 h-2.5" strokeWidth={2.5} />
                Not assessed
              </div>
            )}
          </div>
        </div>

        {/* Computed maturity ladder */}
        <div className="flex-1">
          <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wide mb-1.5">
            Maturity <span className="normal-case font-normal text-slate-400">· computed, not self-declared</span>
            {/* A ladder with NO active rung is the honest rendering of an unmeasured
                roll-up. Highlighting `Ad-hoc` — which `maturityFor(0)` returns and which
                reads "No formal AI governance" — would publish a damning finding about
                the customer's program when the only finding is that AVA read nothing. */}
            {!rollup.assessed && (
              <span className="normal-case font-normal text-slate-500"> · not assessed, no stage earned</span>
            )}
          </div>
          <div className="flex gap-1.5">
            {ladder.map(({ stage, active }) => (
              <div key={stage.key} className="flex-1 rounded-lg px-2.5 py-1.5 border transition-all"
                style={{
                  backgroundColor: active ? `${stage.color}12` : 'transparent',
                  borderColor: active ? `${stage.color}66` : '#e2e8f0',
                }}>
                <div className="text-[11px] font-bold" style={{ color: active ? stage.color : '#94a3b8' }}>{stage.label}</div>
                <div className="text-[9px] text-slate-500 leading-tight mt-0.5 hidden md:block">{stage.blurb}</div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Six-step spine */}
      <div className="p-5">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2">
          {graded.map((g, i) => {
            // Keyed on `grade`, so a not-assessed step reads "Not assessed" rather than
            // borrowing `status: 'empty'`'s "Not started".
            const meta = GRADE_META[g.grade];
            const isNext = next?.id === g.id;
            return (
              <button
                key={g.id}
                onClick={() => go(g.modules[0].nav)}
                className={`relative text-left rounded-xl border p-3 transition-all hover:shadow-md hover:-translate-y-0.5 ${
                  isNext ? 'border-indigo-300 ring-1 ring-indigo-200 bg-indigo-50/30' : 'border-slate-200 bg-white'
                }`}
              >
                {/* connector arrow between steps (visual spine) */}
                {i < graded.length - 1 && (
                  <span className="hidden lg:block absolute -right-[9px] top-1/2 -translate-y-1/2 text-slate-300 text-xs z-10">›</span>
                )}
                <div className="flex items-center justify-between mb-1.5">
                  <span className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white flex-shrink-0"
                    style={{ backgroundColor: g.color }}>{g.step}</span>
                  <span title={meta.label} aria-label={meta.label}
                    className={`w-4 h-4 rounded-full flex items-center justify-center text-white ${meta.dot}`}><Icon name={meta.icon} className="w-2.5 h-2.5" strokeWidth={2.5} /></span>
                </div>
                <div className="text-[12px] font-semibold text-slate-900">{g.title}</div>
                <div className="text-[9px] text-slate-500 leading-tight mt-0.5 line-clamp-2 min-h-[1.75rem]">{g.desc}</div>
                <div className="text-[9px] font-medium mt-1.5 tabular-nums" style={{ color: g.color }}>{g.metric}</div>
                {isNext && (
                  <span className="inline-block mt-1.5 text-[8px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700">
                    Next
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Next-best-action */}
        {next ? (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-indigo-200/70 bg-gradient-to-r from-indigo-50 to-violet-50 px-4 py-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 text-white text-xs font-bold" style={{ backgroundColor: next.color }}>
                {next.step}
              </div>
              <div className="min-w-0">
                <div className="text-[10px] font-semibold text-indigo-600 uppercase tracking-wide">Next best action · {next.title}</div>
                <div className="text-[13px] font-medium text-slate-800 truncate">{next.action}</div>
              </div>
            </div>
            <button
              onClick={() => go(next.actionNav ?? next.modules[0].nav)}
              className="flex-shrink-0 text-[12px] font-semibold px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 transition-colors"
            >
              Start →
            </button>
          </div>
        ) : stepsDone === rollup.stepsTotal ? (
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-emerald-200/70 bg-emerald-50/60 px-4 py-3">
            <span className="w-5 h-5 rounded-full bg-emerald-500 text-white flex items-center justify-center"><Icon name="check" className="w-3 h-3" strokeWidth={2.5} /></span>
            <span className="text-[13px] font-medium text-emerald-800">
              Program complete across all {rollup.stepsTotal} steps — keep monitoring and reporting.
            </span>
          </div>
        ) : (
          // BELT AND BRACES, not dead code. `nextBestAction` returns null when no step is
          // both incomplete and carrying an action, and `governProgram.finish` guarantees
          // every non-complete step has one — so reaching here means that invariant broke.
          // The emerald "program complete" banner must not be the arm a broken invariant
          // falls through to: that is exactly the ScorecardStrip ternary defect, and the
          // first version of the grader DID reopen it (a partial step with only an unread
          // dimension produced `action: undefined`).
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <span className="w-5 h-5 rounded-full bg-slate-400 text-white flex items-center justify-center"><Icon name="minus" className="w-3 h-3" strokeWidth={2.5} /></span>
            <span className="text-[13px] font-medium text-slate-700">
              No next action could be determined, and {rollup.stepsTotal - stepsDone} of {rollup.stepsTotal} steps
              are not complete — so this is NOT a completed program. Re-check the step grades above.
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
