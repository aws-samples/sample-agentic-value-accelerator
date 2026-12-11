/**
 * AISafety — the AI Safety module hub + RAI Coverage Rubric.
 *
 * Landing for the Safety module: surface cards for each capability, plus the
 * Responsible-AI Coverage Rubric across AWS's 8 RAI dimensions.
 *
 * HISTORY, BECAUSE BOTH PREVIOUS VERSIONS WERE WRONG IN OPPOSITE DIRECTIONS
 * -------------------------------------------------------------------------
 * **v1** rendered "Responsible-AI Safety Posture 56%" over all 8 dimensions and was
 * structurally incapable of rendering anything else: six of the eight grades were literal
 * strings in this component, the two signal-driven ones read a field the discovery APIs
 * never populate, and `const n = agents.length || 1` meant an empty registry still
 * produced a grade.
 *
 * **v2** fixed the dishonesty and graded TWO dimensions from one input (per-agent
 * guardrail attachment), excluding the other six with a hardcoded per-dimension reason.
 * That was honest about the join never having been made and WRONG about the APIs not
 * existing — `GetGuardrail` carries six policy members, SageMaker has dedicated bias and
 * explainability APIs, `ListEnforcedGuardrailsConfiguration` reports account-level
 * enforcement, and four dimensions were already measured elsewhere in AVA and simply
 * never joined.
 *
 * **v3, this version**, renders `GET /govern/guardrails/rai-posture` and nothing else.
 * There are no literal grades, no hardcoded reasons, and no client-side blending: the
 * backend owns the derivation (`core/rai_dimension_verdicts`) so that the compliance
 * surface which will later join the same measurements cannot drift from this one.
 *
 * WHAT THIS COMPONENT STILL HAS TO GET RIGHT
 * ------------------------------------------
 *   - A dimension with no measured GRADING signal is EXCLUDED from both sides of the
 *     score and renders `NOT MEASURED` with the backend's reason verbatim. Never a band,
 *     never a zero.
 *   - `grading` vs CONTEXT signals are visually separated. A context signal can read
 *     100% (all 7 guardrails configure six harm filters) while its dimension is a gap
 *     (0 of 7 agents have one attached), and a reader must be able to see why.
 *   - `null` numerators render as `—`, never 0. `formatRaiRatio` is the only formatter.
 *   - Every ternary chain has an explicit arm; none falls through to a reassuring verdict.
 *   - The loading gate is `loading && !data`, so a settled-but-failed read reads "not
 *     measured" rather than pinning on "reading…".
 *
 * On the account this was built against the headline is 17.6% over 8 of 8 dimensions —
 * four times the measured coverage of v2 and a LOWER-confidence picture of the estate,
 * which is the correct direction for both numbers to move.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip } from 'recharts';
import GovernPageLayout from '../GovernPageLayout';
import { MockDataBadge, ProvenanceBadge } from '../DataSourceIndicator';
import { Icon, type IconName } from '../icons';
import UnifiedGuide, { SAFETY_GUIDE } from '../UnifiedGuide';
import {
  RAI_DIMENSIONS, SAFETY_SURFACES, SAFETY_PHASES,
  governRaiPostureApi, tallyRaiGrades, splitRaiSignals, formatRaiRatio,
  type RaiDimensionId, type RaiPostureResponse, type RaiDimensionAssessment, type RaiSignal,
} from './safetyData';

const tooltipStyle = {
  background: 'rgba(255,255,255,0.98)', border: '1px solid #e2e8f0',
  borderRadius: 8, fontSize: 12, color: '#0f172a', boxShadow: '0 4px 12px rgba(15,23,42,0.08)',
};

type Cov = 'strong' | 'partial' | 'gap';
const covColor: Record<Cov, string> = { strong: '#10b981', partial: '#f59e0b', gap: '#ef4444' };
const covBadge: Record<Cov, string> = {
  strong: 'bg-emerald-100 text-emerald-700',
  partial: 'bg-amber-100 text-amber-700',
  gap: 'bg-rose-100 text-rose-700',
};
const covLabel: Record<Cov, string> = { strong: 'Strong', partial: 'Partial', gap: 'Gap' };

/**
 * The band for a dimension, or `null` when it is not measured.
 *
 * An unrecognised grade string returns `null` — the NOT MEASURED arm — rather than being
 * coerced into a band. `metrics/ScorecardStrip.tsx` shipped the opposite: a ternary chain
 * whose fall-through landed on `NO GO`, swapping one false assertion for its inverse.
 */
function bandOf(d: RaiDimensionAssessment): Cov | null {
  if (!d.measured) return null;
  return d.grade === 'strong' || d.grade === 'partial' || d.grade === 'gap' ? d.grade : null;
}

// Short labels for RAI dimensions, used as chips on the surface cards so each
// card shows which dimensions it serves (the surface→dimension half of the link).
const DIM_SHORT: Record<RaiDimensionId, string> = {
  'fairness': 'Fairness',
  'explainability': 'Explainability',
  'privacy-security': 'Privacy',
  'safety': 'Safety',
  'controllability': 'Control',
  'veracity-robustness': 'Robustness',
  'governance': 'Governance',
  'transparency': 'Transparency',
};

/** One signal row. Grading rows carry a filled dot; context rows a hollow one. */
function SignalRow({ s }: { s: RaiSignal }) {
  return (
    <li className="flex items-start gap-1.5 leading-snug">
      <span
        className={`mt-[3px] w-1.5 h-1.5 rounded-full flex-shrink-0 ${
          s.grading
            ? (s.measured ? 'bg-slate-700' : 'bg-slate-300 border border-dashed border-slate-400')
            : 'border border-slate-300'
        }`}
      />
      <span className="min-w-0">
        <span className="text-slate-600">{s.label}</span>
        <span className="text-slate-400"> · </span>
        <span className={s.measured ? 'font-medium text-slate-800' : 'text-slate-400'}>
          {formatRaiRatio(s)}
        </span>
        {s.measured && s.share_pct != null && (
          <span className="text-slate-400"> ({s.share_pct}%)</span>
        )}
        {/* Three states, not two. `unmeasured_count` is now `number | null`: a
            measured 0 still renders nothing (nothing was excluded, which is the
            quiet correct case), but a null is stated rather than skipped —
            silence there would read as "nothing was excluded" at exactly the
            moment nothing was read. */}
        {s.unmeasured_count == null ? (
          <span className="text-slate-400"> · excluded count unknown</span>
        ) : s.unmeasured_count > 0 ? (
          <span className="text-slate-400"> · {s.unmeasured_count} excluded</span>
        ) : null}
        <span
          className="ml-1 text-slate-300 cursor-help"
          title={`${s.api}\n\n${s.detail}${
            s.unmeasured_reason ? `\n\nNot measured: ${s.unmeasured_reason}` : ''
          }`}
        >
          <Icon name="information-circle" className="w-2.5 h-2.5 inline" />
        </span>
      </span>
    </li>
  );
}

export default function AISafety() {
  const [posture, setPosture] = useState<RaiPostureResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    governRaiPostureApi.posture()
      .then(r => { if (!cancelled) { setPosture(r); setReadError(null); } })
      // A failed read leaves `posture` null. Every dimension then renders NOT MEASURED
      // with the axios message, which is distinguishable from a measured zero — the
      // latter arrives as `numerator: 0, denominator: 7`.
      .catch(e => { if (!cancelled) setReadError(e?.message || 'the request failed'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  // `loading && !data` — NEVER bare `loading`. A settled-but-failed read must read "not
  // measured", not "pending", and a later background refresh must not retract a verdict
  // that has already landed.
  const pending = loading && posture === null;

  /** Dimension payload by id, in the editorial order `RAI_DIMENSIONS` declares. */
  const byId = useMemo(() => {
    const m = new Map<string, RaiDimensionAssessment>();
    for (const d of posture?.dimensions ?? []) m.set(d.id, d);
    return m;
  }, [posture]);

  const tally = useMemo(
    () => tallyRaiGrades(posture?.dimensions ?? []),
    [posture],
  );

  // The score and its basis come from the payload. Nothing is recomputed here: a second
  // formula in the renderer is how a hero and a table come to disagree.
  const score = posture?.score_pct ?? null;
  const basis = posture?.basis ?? null;
  const hasScore = posture !== null && score !== null && basis !== null && !basis.fabricated;

  const donut = [
    { name: 'Strong', value: tally.strong, color: covColor.strong },
    { name: 'Partial', value: tally.partial, color: covColor.partial },
    { name: 'Gap', value: tally.gap, color: covColor.gap },
    { name: 'Not measured', value: tally.notMeasured, color: '#cbd5e1' },
  ].filter(d => d.value > 0);

  const livePanels = SAFETY_SURFACES.filter(s => s.dataBasis === 'live-panel');
  const illustrativeSurfaces = SAFETY_SURFACES.filter(s => s.dataBasis === 'illustrative');

  return (
    <GovernPageLayout
      title="AI Safety"
      description="Capability-safety and assurance for autonomous AI — organized on AWS's 8 Responsible-AI dimensions. Frontier capability thresholds, MAESTRO threat modeling, safety cases, incident management, and red-team evals, with cross-links to the operational controls that enforce them."
      badge={<MockDataBadge integration="AWS Responsible AI · NIST AI RMF · MAESTRO · CoSAI · METR" />}
      backPath="/govern"
      backLabel="Govern"
    >
      {/* Unified Guide (How to Use + Make Live in AWS) */}
      <UnifiedGuide {...SAFETY_GUIDE} />

      {/* ── Safety posture hero ─────────────────────────────────────────── */}
      <div className="mb-6 rounded-xl border border-slate-200/60 shadow-sm bg-gradient-to-br from-indigo-50/70 via-white to-white p-5">
        <div className="flex flex-col lg:flex-row lg:items-center gap-5">
          {/* Posture score — over MEASURED dimensions only, or no score at all. */}
          <div className="flex items-center gap-4 lg:pr-6 lg:border-r border-slate-200">
            <div className="relative w-20 h-20 flex-shrink-0">
              <svg viewBox="0 0 36 36" className="w-20 h-20 -rotate-90">
                <circle cx="18" cy="18" r="15.5" fill="none" stroke="#e2e8f0" strokeWidth="3" />
                {hasScore && score !== null && (
                  <circle cx="18" cy="18" r="15.5" fill="none" stroke={score >= 75 ? '#10b981' : score >= 50 ? '#f59e0b' : '#ef4444'}
                    strokeWidth="3" strokeLinecap="round" strokeDasharray={`${(score / 100) * 97.4} 97.4`} />
                )}
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                {pending ? (
                  <span className="text-[11px] font-semibold text-slate-400">reading…</span>
                ) : !hasScore ? (
                  <span className="text-lg font-bold text-slate-300" title="No RAI dimension could be measured, so no posture score is shown. This is not a score of zero.">—</span>
                ) : (
                  <span className="text-lg font-bold text-slate-900">{score}%</span>
                )}
              </div>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-slate-900">Responsible-AI Safety Posture</span>
                {/* `live` is a FLOOR over nine independent sources, so the source COUNT
                    travels with the badge rather than hiding behind one boolean. */}
                <ProvenanceBadge
                  loading={pending}
                  live={posture?.live === true}
                  source={posture ? `${posture.sources_measured}/${posture.sources_total} sources · ${posture.region}` : 'RAI posture'}
                  integration="GET /govern/guardrails/rai-posture — Bedrock guardrail policy members, account-level enforced guardrails and evaluation jobs; SageMaker bias / explainability / model-card APIs; joined with AVA fleet, PII, Automated Reasoning and audit posture"
                  detail={posture
                    ? `${posture.sources_measured} of ${posture.sources_total} independent sources answered; ${posture.basis.dimensions_measured} of ${posture.basis.dimensions_total} dimensions measured`
                    : readError}
                />
              </div>
              <div className="text-[11px] text-slate-500 max-w-md mt-0.5">
                {pending
                  ? 'Reading the 8 Responsible-AI dimensions from your AWS account…'
                  : !hasScore || basis === null
                  ? `No score: none of the 8 Responsible-AI dimensions could be measured${readError ? ` (${readError})` : ''}. Unmeasured dimensions are excluded, never graded or zeroed.`
                  : <>Mean coverage over the <span className="font-semibold text-slate-700">{basis.dimensions_measured} of {basis.dimensions_total}</span> dimensions AVA measured from your AWS account; the other {basis.excluded_ids.length} are excluded from the denominator — not graded, not counted as zero. Only signals that evidence estate coverage move a grade: configuration depth is shown beneath each dimension and never scored. Target ≥ 75%.</>}
              </div>
            </div>
          </div>
          {/* Coverage breakdown pills */}
          <div className="flex flex-wrap items-center gap-2">
            {tally.strong > 0 && <span className="flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 font-medium"><span className="w-2 h-2 rounded-full bg-emerald-500" />{tally.strong} strong</span>}
            {tally.partial > 0 && <span className="flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 font-medium"><span className="w-2 h-2 rounded-full bg-amber-500" />{tally.partial} partial</span>}
            {tally.gap > 0 && <span className="flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-lg bg-rose-50 text-rose-700 font-medium"><span className="w-2 h-2 rounded-full bg-rose-500" />{tally.gap} gap</span>}
            {pending && <span className="flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-lg bg-slate-50 text-slate-400 font-medium border border-slate-200">reading…</span>}
            {!pending && (
              <span
                className="flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 font-medium cursor-help"
                title={
                  (posture?.dimensions ?? [])
                    .filter(d => !d.measured)
                    .map(d => `${d.name}: ${d.unmeasured_reason ?? 'no reason published'}`)
                    .join('\n\n')
                  || (posture === null
                    ? `The RAI posture read did not answer${readError ? `: ${readError}` : ''}, so every dimension is unmeasured.`
                    : 'Every dimension carried at least one measured grading signal.')
                }
              >
                <span className="w-2 h-2 rounded-full bg-slate-400 border border-dashed border-slate-500" />{tally.notMeasured} not measured
              </span>
            )}
            {posture?.note && (
              <span
                className="flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 font-medium cursor-help border border-amber-200"
                title={posture.note}
              >
                <Icon name="information-circle" className="w-3 h-3" />read caveats
              </span>
            )}
            <span
              className="flex items-center gap-1.5 text-[12px] px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 font-medium cursor-help"
              title={livePanels.length > 0
                ? `Surfaces embedding a panel that reads a real source:\n${livePanels.map(s => `· ${s.name} — ${s.liveNote}`).join('\n')}\n\nThe rest of each of those pages is still illustrative.`
                : 'No safety surface embeds a panel that reads a real source.'}
            >
              {livePanels.length} with a live panel · {illustrativeSurfaces.length} illustrative
            </span>
          </div>
        </div>
      </div>

      {/* ── Safety lifecycle: surfaces grouped by phase ──────────────────── */}
      <div className="mb-8">
        <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-3">Safety lifecycle</div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
          {SAFETY_PHASES.map((phase, pi) => {
            const surfaces = SAFETY_SURFACES.filter(s => s.phase === phase.id && s.id !== 'rubric');
            return (
              <div key={phase.id} className="flex flex-col">
                <div className="flex items-center gap-2 mb-2">
                  <span className="w-5 h-5 rounded-full bg-slate-900 text-white text-[10px] font-bold flex items-center justify-center">{pi + 1}</span>
                  <div>
                    <div className="text-xs font-semibold text-slate-900">{phase.name}</div>
                  </div>
                </div>
                <div className="text-[10px] text-slate-400 mb-2 ml-7">{phase.blurb}</div>
                <div className="space-y-2 flex-1">
                  {surfaces.map(s => (
                    <Link key={s.id} to={s.path} className="group block bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-3 hover:border-indigo-300 hover:shadow-md transition-all">
                      <div className="flex items-start justify-between mb-1.5">
                        <div className="w-7 h-7 rounded-lg bg-indigo-50 flex items-center justify-center">
                          <Icon name={s.icon as IconName} className="w-3.5 h-3.5 text-indigo-600" />
                        </div>
                        {/* "LIVE PANEL", never a bare "LIVE": the page around the panel
                            is still illustrative, and `liveNote` names what is measured. */}
                        <span
                          className={`text-[9px] font-semibold px-1.5 py-0.5 rounded cursor-help ${s.dataBasis === 'live-panel' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}
                          title={s.dataBasis === 'live-panel'
                            ? `Embeds a panel that reads a real source: ${s.liveNote}. The rest of this surface is illustrative.`
                            : 'Everything on this surface is a seeded literal.'}
                        >
                          {s.dataBasis === 'live-panel' ? '● LIVE PANEL' : 'illustrative'}
                        </span>
                      </div>
                      <div className="text-[12px] font-semibold text-slate-900 group-hover:text-indigo-700 leading-tight">{s.name}</div>
                      {s.tag && <div className="text-[9px] text-slate-400 mt-0.5">{s.tag}</div>}
                      <p className="text-[10px] text-slate-500 leading-relaxed mt-1 mb-2">{s.blurb}</p>
                      <div className="flex flex-wrap gap-1">
                        {s.dimensions.slice(0, 3).map(dim => (
                          <span key={dim} className="text-[9px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-600 font-medium">{DIM_SHORT[dim]}</span>
                        ))}
                      </div>
                    </Link>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ── RAI Coverage Rubric ──────────────────────────────────────────── */}
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-sm font-semibold text-slate-900">Responsible-AI Coverage Rubric</h2>
        <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-blue-100 text-blue-700">AWS 8 dimensions · NIST crosswalk</span>
      </div>
      <p className="text-[11px] text-slate-500 max-w-3xl mb-4">
        Coverage across the 8 Responsible-AI dimensions, read from your AWS account. A dimension is graded
        only from its <span className="font-medium text-slate-600">grading signals</span> — those whose
        denominator is a population AVA enumerated and whose high numerator means the estate is actually
        protected. Signals describing how guardrails are <em>configured</em>, which job definitions exist, or
        which evaluation metrics were requested are shown as <span className="font-medium text-slate-600">context</span> and
        never move a grade: all 7 guardrails can configure six harmful-content filters while no agent has one
        attached. A dimension with no measured grading signal is{' '}
        <span className="font-medium text-slate-600">not measured</span> and excluded from both sides of the
        score above. A <span className="font-mono">—</span> is an unread value, never a zero.
      </p>

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_2fr] gap-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
          <h3 className="text-sm font-semibold text-slate-900">Coverage Distribution</h3>
          <p className="text-[11px] text-slate-500 mb-2">"Not measured" is shown as its own slice, not folded into a grade.</p>
          <ResponsiveContainer width="100%" height={200}>
            <PieChart>
              <Pie data={donut} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={50} outerRadius={80} paddingAngle={2}>
                {donut.map(d => <Cell key={d.name} fill={d.color} />)}
              </Pie>
              <Tooltip contentStyle={tooltipStyle} />
            </PieChart>
          </ResponsiveContainer>
          <div className="flex items-center justify-center gap-4 -mt-2">
            {donut.map(d => (
              <span key={d.name} className="flex items-center gap-1.5 text-[11px] text-slate-600">
                <span className="w-2.5 h-2.5 rounded-full" style={{ background: d.color }} />{d.name} ({d.value})
              </span>
            ))}
          </div>
        </div>

        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
                <th scope="col" className="px-4 py-2.5 text-left font-medium">Dimension</th>
                <th scope="col" className="px-4 py-2.5 text-left font-medium">Measured signals</th>
                <th scope="col" className="px-4 py-2.5 text-left font-medium">Context (not scored)</th>
                <th scope="col" className="px-4 py-2.5 text-center font-medium">Coverage</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {RAI_DIMENSIONS.map(d => {
                const a = byId.get(d.id) ?? null;
                const band = a ? bandOf(a) : null;
                const split = a ? splitRaiSignals(a) : { grading: [] as RaiSignal[], context: [] as RaiSignal[] };
                return (
                  <tr key={d.id} className="hover:bg-slate-50/60 align-top">
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-900">{d.name}</div>
                      <div className="text-[10px] text-slate-500 max-w-xs">{d.blurb}</div>
                      <div className="text-[9px] text-slate-400 mt-1">{d.nistCrosswalk}</div>
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {d.evidencedBy.map(e => (
                          /* KEYED BY LABEL, not by `to`. Changed 2026-11-11: two chips in
                             the veracity pillar shared one URL, so `key={e.to}` collided
                             and React logged "two children with the same key" on every
                             render. The duplicate target was itself a bug and is fixed in
                             `safetyData.ts`, but the key must not depend on destinations
                             being unique — two pillars legitimately CAN evidence the same
                             surface, and a label is what distinguishes the chips a reader
                             sees. */
                          <Link key={e.label} to={e.to} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-blue-600 hover:bg-blue-50 font-medium">{e.label}</Link>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-[10px]">
                      {pending ? (
                        <span className="text-slate-400">reading…</span>
                      ) : split.grading.length === 0 ? (
                        <span className="text-slate-400">no grading signal</span>
                      ) : (
                        <ul className="space-y-1">
                          {split.grading.map(s => <SignalRow key={s.id} s={s} />)}
                        </ul>
                      )}
                    </td>
                    <td className="px-4 py-3 text-[10px]">
                      {pending ? (
                        <span className="text-slate-400">reading…</span>
                      ) : split.context.length === 0 ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <ul className="space-y-1">
                          {split.context.map(s => <SignalRow key={s.id} s={s} />)}
                        </ul>
                      )}
                    </td>
                    <td className="px-4 py-3 text-center">
                      {pending ? (
                        <span className="text-[9px] font-medium px-2 py-0.5 rounded bg-slate-50 text-slate-400 border border-slate-200" title="Reading this dimension from your AWS account…">reading…</span>
                      ) : a !== null && band !== null ? (
                        <>
                          <span className={`text-[9px] font-semibold px-2 py-0.5 rounded ${covBadge[band]}`}>{covLabel[band]}</span>
                          <div className="text-[11px] font-semibold text-slate-800 mt-1">{a.coverage_pct}%</div>
                          <div className="text-[9px] text-slate-500 mt-0.5 max-w-[13rem] mx-auto leading-snug" title={a.evidence}>
                            {a.grading_measured}/{a.grading_total} grading · {a.context_measured}/{a.context_total} context
                          </div>
                        </>
                      ) : (
                        /* The explicit NOT MEASURED arm. There is deliberately no final
                           `else` that lands on a band: a ternary chain whose fall-through
                           produced a verdict is a defect this module already shipped. */
                        <>
                          <span
                            className="inline-flex items-center gap-1 text-[9px] font-semibold px-2 py-0.5 rounded bg-slate-50 text-slate-500 border border-dashed border-slate-300 cursor-help"
                            title={a?.unmeasured_reason
                              ?? (readError
                                ? `The RAI posture read did not answer: ${readError}`
                                : 'No measurement was published for this dimension.')}
                          >
                            <Icon name="beaker" className="w-2.5 h-2.5" />
                            Not measured
                          </span>
                          <div className="text-[9px] text-slate-400 mt-1 max-w-[13rem] mx-auto leading-snug">
                            {a?.unmeasured_reason
                              ?? (readError
                                ? `The RAI posture read did not answer: ${readError}`
                                : 'No measurement was published for this dimension.')}
                          </div>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </GovernPageLayout>
  );
}
