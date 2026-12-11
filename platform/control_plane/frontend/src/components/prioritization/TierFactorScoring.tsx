/**
 * RISK TIERING ON THE PLAN SCORE STEP: the ten factors that select the control set.
 *
 * ── WHY THIS IS A SECOND SCORING MODEL AND NOT MORE SUB-CRITERIA ─────────────────────────
 * The sliders above it are a PRIORITISATION model: six dimensions, twenty-odd sub-criteria,
 * a weighted mean, and a go/no-go verdict. Its `risk_governance` dimension is one input to
 * that mean. This section is a CONTROL model: the tier it produces selects the control set,
 * the approver and the revalidation cadence. One ranks a backlog; the other decides what has
 * to be true before the thing ships. Folding the ten factors into the mean would let nine
 * ordinary scores dilute the one that moves money, which is exactly what the max rule below
 * exists to prevent.
 *
 * ── THE TWO MODELS HAVE INVERTED POLARITY, AND THAT IS THE TRAP THIS FILE IS SHAPED AROUND ─
 * The sub-criteria run 1 to 5 where 5 is GOOD. These factors run low to high where HIGH IS
 * WORSE. An operator who has just dragged twenty sliders to the right has been trained, in
 * the same scroll, that right means good. So the direction is stated in words at the top of
 * the section, the level buttons are tinted by risk band rather than by a single accent
 * colour, and every level renders its own anchor text. The scale bounds come from the
 * response (`factor_score_scale`) and the per-level tone from the factor's own scale, so a
 * recalibration that widens the scale cannot leave a stale "1-3" sentence behind it.
 *
 * ── NO TIER IS COMPUTED HERE. NOT EVEN A PREVIEW ─────────────────────────────────────────
 * The rule is a MAX over the scored factors PLUS a separate Tier 4 predicate of three
 * conjoined conditions, and the server owns both (`compute_tier`). A TypeScript second
 * implementation would drift from it, and a wrong tier shown to an approver is worse than no
 * tier - it is the one error that looks like an answer. So this file renders the tier that
 * came back from `proposeTier` and renders nothing tier-shaped before that. Note what is
 * deliberately NOT displayed while scoring: the highest score picked so far, which under
 * rule 1 IS the tier for tiers 1 to 3 and would be a client-side derive wearing a different
 * name.
 *
 * ── THE FACTOR SET IS PROVISIONAL AND SAYING SO IS NOT OPTIONAL ──────────────────────────
 * `provenance.confirmed_by_operator` is false. Three factors are verbatim from the
 * operator's Tier 4 row and the rest were inferred from repository evidence, and the split
 * is rendered per factor rather than summarised, because a screen that presents the inferred
 * ones as settled methodology is how a starting point gets quoted as a signed control
 * standard. Nothing here hand-types a factor id, name or anchor: the whole set is fetched,
 * so a recalibrated factor cannot be scored against the wording it used to carry.
 *
 * ── A PROPOSAL IS NOT AN APPROVAL ────────────────────────────────────────────────────────
 * The body carries the scores and the date and CANNOT carry an approver - the server refuses
 * one by name. `proposed_by` is who scored it. Rendering that as an approver would
 * manufacture the signature the gate is looking for, which is why REQ-07 reports a complete
 * proposal as `unmeasurable:tier-unsigned` rather than as a pass.
 */
import { useState } from 'react';
import type {
  TierRiskFactor,
  TieringMethodologyResponse,
  UseCaseTierProposal,
} from '../../api/client';
import type { Source } from './store';
import { Icon } from '../govern/icons';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** Factor id to its score, or null / absent for UNSCORED. Never 0, never a default. */
export type TierFactorScores = Record<string, number | null>;

/**
 * The methodology read, as three states.
 *
 * `error` is a state rather than an empty factor list on purpose: "we could not read the
 * factors" and "there are no factors" are different answers, and the second one would render
 * as a scoring form with nothing in it.
 */
export type TieringMethodologyState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; methodology: TieringMethodologyResponse };

/** What happened to the tier proposal after the use case itself was saved. */
export type TierProposalOutcome =
  /** The server recorded it and derived the tier it returned. */
  | { kind: 'proposed'; proposal: UseCaseTierProposal }
  /** No POST was issued, and the reason says why. NOT a claim that a tier was recorded. */
  | { kind: 'not-attempted'; reason: string }
  /** A POST was issued and the server refused it. */
  | { kind: 'failed'; reason: string };

/**
 * The whole outcome of one save: where the use case landed AND what happened to the tier.
 *
 * TWO FIELDS BECAUSE THERE ARE TWO WRITES, and they fail independently. The offline store
 * fallback saves the use case to localStorage and returns `source: 'local'`, in which case
 * there is no server record for a proposal to attach to - so "saved" must not be allowed to
 * imply "tiered".
 */
export interface UseCaseSaveOutcome {
  savedTo: Source;
  tier: TierProposalOutcome;
}

/** How many factors carry a score. Null AND undefined are both unscored. */
export function countScoredFactors(scores: TierFactorScores): number {
  return Object.values(scores).filter((v) => v !== null && v !== undefined).length;
}

/**
 * Tone for one level of one factor's scale, DERIVED from where the level sits on it.
 *
 * Per-factor bounds rather than the methodology-wide ones: a factor whose scale differs
 * would otherwise be tinted against somebody else's extremes. The band is the only thing
 * these three colours mean - the WORDS differ per factor, which is why the anchor is
 * rendered on every button instead of a shared low/moderate/high ladder.
 */
function levelTone(score: number, min: number, max: number, selected: boolean): string {
  const band = score >= max ? 'high' : score <= min ? 'low' : 'mid';
  if (band === 'high') {
    return selected
      ? 'border-rose-500 bg-rose-50 text-rose-900 ring-2 ring-rose-200'
      : 'border-slate-200 bg-white text-slate-600 hover:border-rose-300 hover:bg-rose-50/40';
  }
  if (band === 'low') {
    return selected
      ? 'border-emerald-500 bg-emerald-50 text-emerald-900 ring-2 ring-emerald-200'
      : 'border-slate-200 bg-white text-slate-600 hover:border-emerald-300 hover:bg-emerald-50/40';
  }
  return selected
    ? 'border-amber-500 bg-amber-50 text-amber-900 ring-2 ring-amber-200'
    : 'border-slate-200 bg-white text-slate-600 hover:border-amber-300 hover:bg-amber-50/40';
}

interface Props {
  state: TieringMethodologyState;
  scores: TierFactorScores;
  setScore: (factorId: string, score: number | null) => void;
  rationale: string;
  setRationale: (v: string) => void;
  /** An existing proposal these scores were seeded from, or null. NULL IS AMBIGUOUS. */
  priorProposal: UseCaseTierProposal | null;
  /** The pre-fill read FAILED. Distinct from null, and it changes what a blank form means. */
  priorProposalError: string | null;
  /** True when the drawer is editing a saved use case rather than creating one. */
  isExistingUseCase: boolean;
  disabled: boolean;
}

export default function TierFactorScoring({
  state,
  scores,
  setScore,
  rationale,
  setRationale,
  priorProposal,
  priorProposalError,
  isExistingUseCase,
  disabled,
}: Props) {
  if (state.kind === 'loading') {
    return (
      <div className={`${CARD} p-4 text-xs text-slate-500`}>
        Reading the risk-tiering factors from the methodology endpoint…
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div className={`${CARD} p-4`}>
        <div className="flex items-start gap-2 text-xs text-rose-700">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            <span className="font-semibold">
              The risk-tiering factors could not be read, so there is nothing to score here.
            </span>{' '}
            No fallback list is rendered in their place: the factor set is provisional and a
            stale copy baked into this screen would be scored against anchors the methodology
            no longer carries. The use case itself still saves. {state.message}
          </span>
        </div>
      </div>
    );
  }

  const m = state.methodology;
  const min = m.factor_score_scale.min;
  const max = m.factor_score_scale.max;
  const scored = countScoredFactors(scores);
  const total = m.factors.length;

  return (
    <div className={`${CARD} p-5 space-y-4`}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h4 className="text-sm font-semibold text-slate-800">
            Risk tiering — the factors that select the control set
          </h4>
          <div className="text-xs text-slate-500 mt-0.5">
            A separate model from the weighted scoring above, and it answers a different
            question. The sliders rank this use case against the others; these factors decide
            what has to be true before it ships — the approver, the policies, the testing and
            the revalidation cadence all follow from the tier.
          </div>
        </div>
        <Icon name="scale" className="w-5 h-5 text-slate-300 shrink-0" />
      </div>

      {/* ── POLARITY. The one thing on this screen that is actively dangerous ── */}
      <div className="rounded-xl border-2 border-rose-300 bg-rose-50/70 px-4 py-3">
        <div className="flex items-start gap-2.5">
          <Icon name="exclamation-triangle" className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
          <div>
            <div className="text-xs font-bold text-rose-900 uppercase tracking-wide">
              This scale runs the other way
            </div>
            <div className="text-[11px] text-rose-900/90 mt-1 leading-relaxed">
              The sliders above run 1 to 5 and <span className="font-semibold">5 is good</span>.
              These factors run {min} to {max} and{' '}
              <span className="font-semibold">{max} is the HIGHEST RISK</span>, {min} the
              lowest. Picking the right-hand option here is not the optimistic answer — it is
              the one that pulls this use case into a heavier control set.
            </div>
            <div className="text-[11px] text-rose-900/80 mt-1.5 leading-relaxed">
              The wording on each level is specific to its factor; there is no shared
              low/moderate/high ladder, so read the description on the option rather than
              trusting the number. Every option's own text is shown below — nothing is hidden
              behind a tooltip.
            </div>
          </div>
        </div>
      </div>

      <FactorSetProvenanceNote methodology={m} />

      {/* GUARDED ON A PROPOSAL EXISTING. A null read covers both "nobody proposed one" and
          "the store did not answer", so nothing is rendered in its place - a sentence saying
          no proposal exists would be a claim this response cannot support. */}
      {priorProposal !== null && (
        <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 px-3 py-2">
          <div className="flex items-start gap-2">
            <Icon name="arrow-path" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-indigo-600" />
            <div className="text-[11px] text-slate-700">
              <span className="font-semibold text-slate-900">
                Pre-filled from an existing proposal
              </span>{' '}
              — scored by {priorProposal.proposed_by} on{' '}
              {new Date(priorProposal.proposed_at).toLocaleString()}, which the server derived
              as {priorProposal.tier_label ?? 'no tier'}. That name is who DID THE SCORING, not
              an approver; the proposal is unsigned. Saving replaces it.
            </div>
          </div>
        </div>
      )}

      {/* A FAILED PRE-FILL READ, which a blank form cannot express. "Never tiered" and "we
          could not read what is there" look identical here and have opposite consequences,
          because a proposal write replaces whatever it finds. */}
      {priorProposalError !== null && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2">
          <div className="flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-700" />
            <div className="text-[11px] text-amber-900">
              <span className="font-semibold">
                This use case&rsquo;s existing tier proposal could not be read, so the form
                below may not reflect it.
              </span>{' '}
              The blank fields mean &ldquo;unknown&rdquo; here, not &ldquo;never assessed&rdquo;
              — and saving a proposal REPLACES whatever is on the server. {priorProposalError}
            </div>
          </div>
        </div>
      )}

      <div className="space-y-2.5">
        {m.factors.map((f) => (
          <FactorRow
            key={f.id}
            factor={f}
            value={scores[f.id]}
            onPick={(v) => setScore(f.id, v)}
            disabled={disabled}
          />
        ))}
      </div>

      <label className="block">
        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 block">
          Why these scores (optional)
        </span>
        <input
          value={rationale}
          onChange={(e) => setRationale(e.target.value)}
          disabled={disabled}
          placeholder="What drove the highest score, and anything an approver should read first"
          className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white focus:border-blue-400 focus:ring-2 focus:ring-blue-100 outline-none transition disabled:bg-slate-100"
        />
      </label>

      {/* ── what saving will and will not do. Stated BEFORE the save, not only after ── */}
      <div className="rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2.5 space-y-1.5">
        <div className="text-[11px] text-slate-700">
          <span className="font-semibold text-slate-900 tabular-nums">
            {scored} of {total}
          </span>{' '}
          factors scored.{' '}
          {scored === 0 ? (
            <>
              Nothing is scored, so saving records no tier proposal at all. The use case saves
              either way — an empty form is not an assessment, and submitting it as one would
              hand this use case a tier nobody judged.
            </>
          ) : scored === total ? (
            <>
              Every factor is scored, so the tier the server derives is a measurement rather
              than a floor.
            </>
          ) : (
            <>
              Saving proposes a <span className="font-semibold">PROVISIONAL</span> tier. The
              rule is a max over the factors that ARE scored, and an unscored factor is
              excluded from it rather than counted as {min} — so the remaining{' '}
              {total - scored} can only raise the tier, never lower it. Partial scoring is
              accepted on purpose: refusing it pushes an assessor into filling the gaps with a
              plausible number.
            </>
          )}
        </div>
        <div className="text-[11px] text-slate-600 flex items-start gap-1.5">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>
            This records a <span className="font-semibold">proposal</span>, not an approval. It
            carries the scores and the date and cannot carry an approver — the server refuses
            one by name. Signing a tier is a separate, named act in Govern, and until somebody
            signs it the gate reports this use case's tier as unsigned.
            {isExistingUseCase && ' A new proposal replaces this use case’s previous one.'}
          </span>
        </div>
        <div className="text-[11px] text-slate-600 flex items-start gap-1.5">
          <Icon name="calculator" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>
            No tier is shown while you score. The tier is a max over these factors plus a
            separate Tier 4 qualifying predicate, both owned by the server — a preview computed
            here could disagree with the real one, and a wrong tier is worse than none.
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * One factor: its name, its provenance, and its three levels with the anchor text on each.
 *
 * THE ANCHORS ARE RENDERED, NOT TOOLTIPPED. They are the only thing that says what a score
 * of 2 means for THIS factor, they differ per factor by design, and a level picked from the
 * number alone is a level picked from a scale the operator has just been trained to read
 * backwards.
 */
function FactorRow({
  factor,
  value,
  onPick,
  disabled,
}: {
  factor: TierRiskFactor;
  value: number | null | undefined;
  onPick: (score: number | null) => void;
  disabled: boolean;
}) {
  // NAMED `levelScores`, not `scores`. The two things called "scores" on this screen are the
  // operator's answers and the positions on a factor's scale, and the only max ever taken
  // here is over the SECOND - a max over the first would be the tier, which the server owns.
  const levelScores = factor.scale.map((lv) => lv.score);
  const fMin = Math.min(...levelScores);
  const fMax = Math.max(...levelScores);
  const unscored = value === null || value === undefined;

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-slate-800">{factor.name}</span>
            {/* THE SPLIT IS PER ROW, not a summary sentence. Three of these are the
                operator's own words and the rest are this module's proposal, and a reader
                scoring one of them is entitled to know which one they are holding. */}
            {factor.tier_4_component ? (
              <span className="text-[9px] px-1.5 py-0.5 rounded border border-rose-200 bg-rose-50 text-rose-700 font-semibold">
                Tier 4 condition · operator&rsquo;s own wording
              </span>
            ) : (
              <span className="text-[9px] px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-800">
                Inferred factor · not operator-confirmed
              </span>
            )}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">{factor.description}</div>
          <div className="text-[10px] text-slate-400 mt-0.5">Seeded from: {factor.evidence}</div>
        </div>
        <button
          type="button"
          onClick={() => onPick(null)}
          disabled={disabled || unscored}
          className="text-[10px] font-semibold text-slate-500 hover:text-slate-800 disabled:text-slate-300 shrink-0"
        >
          Clear
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-2.5">
        {factor.scale.map((lv) => {
          const selected = value === lv.score;
          return (
            <button
              key={lv.score}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onPick(lv.score)}
              className={`text-left rounded-lg border px-2.5 py-2 transition disabled:opacity-60 ${levelTone(lv.score, fMin, fMax, selected)}`}
            >
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-bold tabular-nums">{lv.score}</span>
                <span className="text-[11px] font-semibold">{lv.label}</span>
                {lv.score >= fMax && (
                  <Icon name="exclamation-triangle" className="w-3 h-3 ml-auto shrink-0" />
                )}
                {selected && <Icon name="check" className="w-3 h-3 ml-auto shrink-0" />}
              </div>
              <div className="text-[10px] mt-1 leading-snug">{lv.anchor}</div>
            </button>
          );
        })}
      </div>

      <div className="text-[10px] mt-1.5">
        {unscored ? (
          <span className="text-slate-500">
            Not scored — excluded from the tier rule rather than treated as {fMin}.
          </span>
        ) : (
          <span className="text-slate-600">
            Scored {value} on a {fMin}–{fMax} scale where {fMax} is the highest risk.
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Where the factor set came from, and what has NOT been confirmed.
 *
 * The headline and the counts are VISIBLE, never behind the toggle: a reader who never
 * expands this must still come away knowing the set is a proposal. The toggle holds the
 * itemised lists, which are detail rather than disclosure. Both splits are derived from the
 * response, so a factor moving between them cannot leave a stale count behind it.
 */
function FactorSetProvenanceNote({ methodology }: { methodology: TieringMethodologyResponse }) {
  const [open, setOpen] = useState(false);
  const p = methodology.provenance;
  const verbatim = methodology.factors.filter((f) => f.tier_4_component);
  const inferred = methodology.factors.filter((f) => !f.tier_4_component);

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <Icon name="beaker" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-700" />
          <div>
            <div className="text-xs font-semibold text-amber-900">
              {p.confirmed_by_operator
                ? 'Factor set confirmed by the operator'
                : `The factor set is ${p.status}`}
            </div>
            <div className="text-[10px] text-amber-900/90 mt-0.5 leading-relaxed">
              {verbatim.length} of {p.factor_count} factors are verbatim from the operator&rsquo;s
              Tier 4 row; the other {inferred.length} were inferred from repository evidence
              and are a starting point rather than signed methodology. The four tiers, the
              control dimensions and both rules ARE the operator&rsquo;s. Fingerprint{' '}
              <span className="font-mono">{p.factor_set_fingerprint}</span>.
            </div>
            <div className="text-[10px] text-amber-900/80 mt-1 italic">
              {p.calibration_invitation}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setOpen((s) => !s)}
          className="text-[10px] text-indigo-700 hover:underline shrink-0 inline-flex items-center gap-1"
        >
          <Icon name={open ? 'chevron-down' : 'chevron-right'} className="w-3 h-3" />
          {open ? 'Hide' : 'What is and is not confirmed'}
        </button>
      </div>

      {open && (
        <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-3 border-t border-amber-200 pt-2">
          <div>
            <div className="text-[10px] font-semibold text-emerald-800 uppercase tracking-wide">
              The operator&rsquo;s own ({p.confirmed.length})
            </div>
            <ul className="mt-1 space-y-0.5">
              {p.confirmed.map((c) => (
                <li key={c} className="flex items-start gap-1.5 text-[10px] text-slate-700">
                  <Icon name="check-circle" className="w-3 h-3 mt-0.5 shrink-0 text-emerald-600" />
                  <span>{c}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <div className="text-[10px] font-semibold text-amber-800 uppercase tracking-wide">
              NOT confirmed ({p.not_confirmed.length})
            </div>
            <ul className="mt-1 space-y-0.5">
              {p.not_confirmed.map((c) => (
                <li key={c} className="flex items-start gap-1.5 text-[10px] text-slate-700">
                  <Icon name="minus-circle" className="w-3 h-3 mt-0.5 shrink-0 text-amber-600" />
                  <span>{c}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="md:col-span-2 space-y-1 border-t border-amber-200 pt-1.5">
            {p.factors_considered_and_not_seeded.map((c) => (
              <div key={c.candidate} className="text-[10px] text-slate-600">
                <span className="font-mono text-slate-700">{c.candidate}</span> was considered
                and not seeded — {c.why_not_seeded}
              </div>
            ))}
            {methodology.rules.map((r) => (
              <div key={r.id} className="text-[10px] text-slate-600">
                <span className="font-medium text-slate-800">{r.statement}</span>{' '}
                {r.is_not.join(' ')} {r.why}
              </div>
            ))}
            <div className="text-[10px] text-slate-600">
              <span className="font-medium text-slate-800">
                {methodology.tier_4_predicate.source_statement}
              </span>{' '}
              All {methodology.tier_4_predicate.conditions.length} conditions must hold (
              {methodology.tier_4_predicate.conjunction}).{' '}
              {methodology.tier_4_predicate.note}
            </div>
            <div className="text-[10px] text-slate-500">{methodology.evidence_requirement}</div>
            <div className="text-[10px] text-slate-500">{methodology.note}</div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * How each value of `determined_by` reads on screen.
 *
 * A LOOKUP WITH AN EXPLICIT MISS ARM. A fourth rule added server-side renders as "this
 * screen does not recognise that rule" rather than as a blank, because an unexplained tier is
 * the defect the two-rule distinction exists to prevent.
 */
const RULE_SENTENCE: Record<string, string> = {
  'max-of-factors':
    'Derived by RULE 1 — the highest factor score. A max, not a mean and not a weighted '
    + 'composite: the control set has to cover the worst thing this use case does. It tops '
    + 'out at Tier 3 by construction, so this rule cannot have produced a Tier 4.',
  'tier-4-predicate':
    'Derived by RULE 2 — the Tier 4 qualifying predicate: three conjoined conditions, all '
    + 'met. A capability test rather than a score threshold, so the max-of-factors rule was '
    + 'not consulted and could not have produced this tier.',
  unscored:
    'No rule was applied, because not one factor was scored. That is why there is no tier '
    + 'here rather than a Tier 1.',
};

/** Tier tone, with an explicit miss arm rather than a cast. */
const TIER_TONE: Record<number, string> = {
  1: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  2: 'bg-amber-50 border-amber-200 text-amber-800',
  3: 'bg-orange-50 border-orange-200 text-orange-800',
  4: 'bg-rose-50 border-rose-200 text-rose-800',
};

/**
 * What happened when the drawer saved: the use case, and separately the tier proposal.
 *
 * THE TWO ARE NEVER COLLAPSED INTO ONE "Saved" MESSAGE. The offline localStorage fallback
 * saves the use case and leaves no server record to attach a proposal to; a refused POST
 * leaves the use case saved and the tier unrecorded. Both are PARTIAL outcomes, and a single
 * success banner over either of them would claim an assessment that is not on the server.
 *
 * The tier rendered here is the one the SERVER returned. There is no arm of this component
 * that derives a tier, which is why a failed proposal shows no tier at all rather than a
 * best guess at what it would have been.
 */
export function SaveOutcomeNotice({
  outcome,
  state,
}: {
  outcome: UseCaseSaveOutcome;
  state: TieringMethodologyState;
}) {
  const factorName = (id: string) => {
    if (state.kind !== 'ok') return id;
    return state.methodology.factors.find((f) => f.id === id)?.name ?? id;
  };
  const savedToServer = outcome.savedTo === 'api';
  const tierRecorded = outcome.tier.kind === 'proposed';
  const allWell = savedToServer && tierRecorded;

  return (
    <div
      className={`rounded-xl border px-4 py-3 ${
        allWell ? 'border-emerald-200 bg-emerald-50/70' : 'border-amber-300 bg-amber-50/70'
      }`}
    >
      {/* ── what happened to the use case ── */}
      <div className="flex items-start gap-2">
        <Icon
          name={savedToServer ? 'check-circle' : 'exclamation-triangle'}
          className={`w-4 h-4 mt-0.5 shrink-0 ${savedToServer ? 'text-emerald-600' : 'text-amber-600'}`}
        />
        <div className="text-xs text-slate-800">
          {savedToServer ? (
            <span className="font-semibold">Use case saved.</span>
          ) : (
            <>
              <span className="font-semibold">
                Use case saved to THIS BROWSER ONLY.
              </span>{' '}
              The API did not answer, so the record lives in local storage and is not on the
              server.
            </>
          )}
        </div>
      </div>

      {/* ── and, separately, what happened to the tier ── */}
      <div className="mt-2 border-t border-slate-200/70 pt-2">
        {outcome.tier.kind === 'proposed' ? (
          <ProposedTier proposal={outcome.tier.proposal} factorName={factorName} />
        ) : (
          <div className="flex items-start gap-2">
            <Icon
              name={outcome.tier.kind === 'failed' ? 'x-circle' : 'no-symbol'}
              className={`w-4 h-4 mt-0.5 shrink-0 ${
                outcome.tier.kind === 'failed' ? 'text-rose-600' : 'text-amber-600'
              }`}
            />
            <div className="text-xs text-slate-800">
              <span className="font-semibold">
                Tier proposal NOT recorded
              </span>{' '}
              — {outcome.tier.reason}
              {/* PHRASED TO BE TRUE IN BOTH ARMS. "This use case has no tier proposal" would
                  be false on a failed POST against a use case that already carried one -
                  a refused write leaves the previous proposal exactly where it was. */}
              <div className="text-[11px] text-slate-600 mt-1">
                The scores you entered are still in this form and nothing about them reached
                the server, so this use case&rsquo;s tier proposal is whatever it was before
                this save — for a new use case, none at all. Nothing downstream was selected
                from what you just entered: not the control set, not the approver ladder, not
                the revalidation cadence.
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** The tier the SERVER derived, with the rule that produced it and its signing status. */
function ProposedTier({
  proposal,
  factorName,
}: {
  proposal: UseCaseTierProposal;
  factorName: (id: string) => string;
}) {
  const tone = proposal.tier === null ? '' : TIER_TONE[proposal.tier];
  return (
    <div className="flex items-start gap-2">
      <Icon name="check-circle" className="w-4 h-4 mt-0.5 shrink-0 text-emerald-600" />
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-slate-900">Tier proposal recorded</span>
          {/* NULL IS NOT TIER 1. No `?? 1`, no fall back to the head of the axis. */}
          {proposal.tier === null ? (
            <span className="text-[11px] text-slate-600 italic">
              no tier — the server derived none from these scores
            </span>
          ) : (
            <span
              className={`inline-flex px-2 py-0.5 rounded border text-xs font-semibold ${tone || 'bg-slate-50 border-slate-200 text-slate-800'}`}
            >
              {proposal.tier_label ?? `Tier ${proposal.tier}`}
            </span>
          )}
          {proposal.provisional && (
            <span className="text-[9px] px-1.5 py-0.5 rounded border border-amber-300 bg-white/70 text-amber-900 font-semibold uppercase tracking-wide">
              Provisional
            </span>
          )}
        </div>

        <div className="text-[11px] text-slate-700 mt-1">
          {RULE_SENTENCE[proposal.determined_by]
            ?? `The server named the rule "${proposal.determined_by}", which this screen does not recognise, so no explanation is given rather than a guessed one.`}
        </div>

        {proposal.provisional && proposal.unscored_factors.length > 0 && (
          <div className="text-[11px] text-amber-900 mt-1">
            This tier is a <span className="font-semibold">FLOOR</span>, not a measurement:{' '}
            {proposal.unscored_factors.length} factor(s) are unscored and were excluded from
            the max rather than counted as the bottom of the scale, so scoring them can only
            raise the tier. Outstanding:{' '}
            <span className="font-medium">
              {proposal.unscored_factors.map(factorName).join(', ')}
            </span>
            .
          </div>
        )}

        <div className="text-[11px] text-slate-600 mt-1.5 border-t border-slate-200/70 pt-1.5">
          <span className="font-semibold text-slate-800">This is UNSIGNED.</span> Scored by{' '}
          {proposal.proposed_by} on {new Date(proposal.proposed_at).toLocaleString()} — that is
          who did the scoring, not an approver, and the proposal cannot carry one. A named
          person still has to sign the tier in Govern before it counts as evidence of an
          approval.
        </div>
        <div className="text-[10px] text-slate-500 mt-1">
          Recorded against factor set <span className="font-mono">{proposal.factor_set_fingerprint}</span>{' '}
          ({proposal.factor_set_status}), from {proposal.proposed_from}. If the factor set is
          recalibrated later, that fingerprint is how a reader can tell these scores were given
          under different factors.
        </div>
      </div>
    </div>
  );
}
