/**
 * THE INNOVATION FUNNEL: the three PRE-GOVERNANCE stages, which had no surface at all.
 *
 * WHY THIS EXISTS. Measured against the live demo account on 2026-11-30: 8 of 10 registered
 * use cases sit in Ideation, Prototype or Prove Value. The gate table does not cover those
 * stages - correctly, because a prototype has nothing to attest - so every one of them
 * rendered as "No gate applies" on the Approvals strip and appeared nowhere else. Eight
 * tenths of the portfolio was invisible, and the one number that mentioned them
 * (`not_applicable_count`) said only how many there were.
 *
 * That is a reporting gap, NOT a governance gap. These use cases are pre-governance by
 * design and this surface must never imply they are failing a gate they are not subject to.
 *
 * ────────────────────────────────────────────────────────────────────────────────────────
 * WHAT THIS DELIBERATELY DOES NOT RENDER, AND WHY. Three figures are available on the row
 * and all three would be dishonest here.
 *
 * 1. RISK SCORE. Every live row carries `risk_score: 9` with `scoring_is_default: true` -
 *    arithmetic over 26 sub-criteria that are all still the model default. The board already
 *    publishes that flag so a surface can refuse the number, and the portfolio response note
 *    says in words "do not read the risk distribution as a finding". A funnel card showing
 *    "Risk 9" would present an untouched form as an assessment. So the card shows whether
 *    the use case has been SCORED, never what the score is.
 *
 * 2. ONLY ONE OF THE THREE REMAINS A REFUSAL, AND THIS ENTRY RECORDS WHY IT STOPPED BEING
 *    ONE. It read: "`days_in_stage` is 5.729 for seven of the eight... It is days since
 *    seeding, not residency." That was wrong, and wrong by inference rather than by
 *    measurement - every value on this estate is within 0.06 of every other, and I concluded
 *    the figure was an artefact instead of reading the store. A live record carries a real
 *    history entry (`{stage: 'Ideation', at: '2026-11-24T22:25:02', from_stage: null}`) and
 *    `UseCaseLifecycle.stage_entered_at` walks history in reverse to find it, so the number
 *    IS stage residency derived from a recorded transition. The uniformity is a property of
 *    the demo data: all ten use cases were registered in one pass, so they entered their
 *    stages simultaneously, and "every use case has been in its stage about the same time"
 *    is TRUE of this estate. The card states the figure plainly now, with
 *    `AGE_IS_TIME_IN_STAGE` explaining the uniformity so it is not read as approximation.
 *
 * 3. A CONVERSION RATE BETWEEN STAGES, which IS still refused. A funnel invites one and it
 *    would be the denominator-is-its-own-numerator defect: with no record of use cases that
 *    LEFT each stage, "3 of 7 reached Prove Value" is computed over the survivors only.
 *    Measured: every live record has exactly ONE history entry with `from_stage: null` -
 *    nothing has moved since registration - so there are no exits to divide by and
 *    stage-to-stage dwell comparison is equally uncomputable. The counts are shown; the rate
 *    is not, and the surface says why.
 *
 * WHAT IT DOES RENDER is what is genuinely measured: the stage each use case is in, its
 * business domain and AI type as DECLARED on the Plan record, and whether any AWS agent is
 * attributed to it by the `ava:use-case-id` tag.
 *
 * ON AGENT ATTRIBUTION: `agent_count` is 0 on the default board read because the fleet join
 * is gated behind `include_build` (it costs a fleet-wide read, measured at 14.6s cold on an
 * estate of 55 runtimes). So 0 here means NOT REQUESTED, not "no agents" - and this surface
 * must not say "no agents attributed" off an unrequested read. It reads `agentsRequested` and
 * renders the distinction.
 */
import { useMemo, useState } from 'react';

import type { UseCasePortfolioRow } from '../../../api/client';
import SubmitIdeaForm from './SubmitIdeaForm';
// NAMED export from the module's own icon barrel, not a default from a top-level `Icon`.
// Verified against the four sibling panels in this directory rather than assumed - the first
// version of this import was `from '../../Icon'`, a path that does not exist.
import { Icon } from '../icons';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/**
 * The three pre-governance stages, in order.
 *
 * DUPLICATED FROM THE LIFECYCLE MODEL ON PURPOSE, and the duplication is bounded: the
 * backend's `PRE_GOVERNANCE_STAGES` is the authority and this list is asserted against the
 * client's own `LifecycleStage` union by the gate for this file. A fourth pre-governance
 * stage added server-side will fail that assertion rather than silently vanish from this
 * view - which is the failure mode a hand-kept list usually has.
 */
const FUNNEL_STAGES = ['Ideation', 'Prototype', 'Prove Value'] as const;

/** What each stage is FOR, so the column header teaches rather than just labels. */
const STAGE_MEANING: Record<(typeof FUNNEL_STAGES)[number], string> = {
  Ideation: 'An idea with a sponsor. Nothing is built and nothing is asked of it.',
  Prototype: 'Something runs. Not governed, not deployed, no gate applies yet.',
  'Prove Value': 'Running against real work to establish whether it is worth governing.',
};

/**
 * What `days_in_stage` measures, and the one thing a reader must not conclude from it.
 *
 * CORRECTED 2026-11-30, AND THE FIRST VERSION OF THIS CONSTANT WAS FALSE. It read "Age is
 * time since the lifecycle record was written, not time spent in this stage - AVA records no
 * stage-exit history." That was reasoning from a correlation to a wrong cause: every value on
 * the reference estate is within 0.06 of every other, and I concluded the metric was an
 * artefact. Then I read the store. A live record carries a real history entry
 * (`{stage: 'Ideation', at: '2026-11-24T22:25:02', from_stage: null}`) and
 * `UseCaseLifecycle.stage_entered_at` walks history in reverse to find it, so `days_in_stage`
 * IS stage residency, correctly derived from a recorded transition. The uniformity is a
 * property of the DEMO DATA - all ten records were created in one seeding pass, so they all
 * entered their stage at the same moment - and "every use case has sat in its stage for about
 * the same time" is a true statement about this estate, not a defect in the number.
 *
 * WHAT IS GENUINELY ABSENT is multi-entry history. Every live record has exactly ONE entry
 * with `from_stage: null`; nothing has moved since. So this number is trustworthy and
 * stage-to-stage DWELL COMPARISON and CONVERSION RATES are still not computable, which is why
 * those remain refused below. `stage_entered_at` returns null when no history records it, so a
 * record genuinely seeded without history reports no age at all rather than a wrong one.
 */
const AGE_IS_TIME_IN_STAGE =
  'Time in this stage, measured from the recorded transition into it. Values are close ' +
  'together on this estate because every use case was registered in one pass, so they all ' +
  'entered their stage at the same moment - not because the figure is approximate.';

export default function UseCaseInnovationFunnel({
  rows,
  agentsRequested,
  live,
  onIdeaSubmitted,
}: {
  rows: UseCasePortfolioRow[];
  /** Whether the board read paid for the fleet join. False means agent_count is UNREQUESTED. */
  agentsRequested: boolean;
  live: boolean;
  /**
   * Refetch the board after an idea is recorded.
   *
   * REQUIRED, NOT OPTIONAL, and that is deliberate. An optional callback would let a caller
   * mount the submit affordance without a refetch, so the idea would be written and the board
   * would keep showing the old rows - the user would conclude the submit silently failed and
   * submit again. A duplicate idea is a worse outcome than a compile error.
   */
  onIdeaSubmitted: () => void;
}) {
  const [submitOpen, setSubmitOpen] = useState(false);
  const byStage = useMemo(() => {
    const out = new Map<string, UseCasePortfolioRow[]>();
    for (const s of FUNNEL_STAGES) out.set(s, []);
    for (const r of rows) {
      if (r.stage && out.has(r.stage)) out.get(r.stage)!.push(r);
    }
    return out;
  }, [rows]);

  const total = useMemo(
    () => FUNNEL_STAGES.reduce((n, s) => n + (byStage.get(s)?.length ?? 0), 0),
    [byStage],
  );

  /**
   * THE TWO REASONS A PORTFOLIO ROW IS NOT IN A COLUMN, SPLIT - because they are opposite
   * findings and this component used to conflate them.
   *
   * The header reads "{total} of {rows.length} use cases are here", and `byStage` drops
   * anything whose stage is not one of the three. So a reader seeing "8 of 10" could not tell
   * whether the missing two were PAST the funnel (fine, by design) or had no lifecycle stage
   * at all (a gap in the record). My own silent drop, and the same class of defect this file's
   * docblock refuses elsewhere.
   *
   * It was not hypothetical. Until the Plan create path was wired to establish an Ideation
   * entry stage, EVERY use case created through the drawer had `stage: null` - so the one
   * surface built to show the pre-governance stages excluded every newly submitted idea while
   * counting it in its own denominator.
   *
   * `beyond` is NOT a finding: a use case at Submitted or Deployed has left the funnel, which
   * is the funnel working. `stageless` IS one, and it is also the user-visible safety net for
   * a failed lifecycle write on create - that path logs for the operator and deliberately does
   * not fail the create, so this footnote is how everybody else learns it happened.
   */
  const { stageless, beyond } = useMemo(() => {
    const funnelStages = new Set<string>(FUNNEL_STAGES);
    let s = 0;
    let b = 0;
    for (const r of rows) {
      if (!r.stage) s += 1;
      else if (!funnelStages.has(r.stage)) b += 1;
    }
    return { stageless: s, beyond: b };
  }, [rows]);

  // A SURFACE WITH NO POPULATION SAYS SO, rather than drawing three empty columns that read
  // as "nothing in the pipeline". And it distinguishes an unread board from an empty one.
  if (!live) {
    return (
      <>
        <div className={`${CARD} p-6`}>
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600" />
            The portfolio could not be read, so the funnel is showing nothing rather than zero.
          </div>
          {/* SUBMIT STAYS AVAILABLE ON AN UNREADABLE BOARD, deliberately. `POST /prioritization`
              is a different call from the portfolio read and does not depend on it, so denying
              idea capture here would couple recording an idea to an unrelated read failure.
              What the user does lose is confirmation that it landed in a column - and the
              honest consequence is stated rather than papered over. */}
          <div className="mt-4 pt-3 border-t border-slate-200/60">
            <button
              type="button"
              onClick={() => setSubmitOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700"
            >
              <Icon name="plus" className="w-3.5 h-3.5" />
              Submit an idea
            </button>
            <p className="text-[10px] text-slate-500 mt-2">
              Recording an idea is a separate write and still works. The board cannot be read
              right now, so this will not show you where it landed.
            </p>
          </div>
        </div>
        <SubmitIdeaForm
          open={submitOpen}
          onClose={() => setSubmitOpen(false)}
          onSubmitted={onIdeaSubmitted}
        />
      </>
    );
  }

  return (
    <div className="space-y-4">
      <div className={`${CARD} p-4`}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Innovation funnel</h3>
            <p className="text-xs text-slate-600 mt-1 max-w-3xl">
              The three stages before governance begins. {total} of {rows.length} use cases are
              here{beyond > 0 && <>, and {beyond} {beyond === 1 ? 'has' : 'have'} moved past
              the funnel into governance</>}. No approval gate applies to the ones here, which
              is by design and not a finding &mdash; the gate table starts at Submitted.
            </p>
          </div>
          <div className="flex items-start gap-4 shrink-0">
            {/* THE ENTRY POINT THE FUNNEL DID NOT HAVE. Until this existed the surface showing
                the pre-governance stages was entirely read-only (0 buttons, 0 handlers) and
                nothing could enter it: creation wrote no lifecycle stage, so a new use case
                reported `stage: null` and was dropped from every column. */}
            <button
              type="button"
              onClick={() => setSubmitOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 whitespace-nowrap"
            >
              <Icon name="plus" className="w-3.5 h-3.5" />
              Submit an idea
            </button>
            <div className="text-right">
              <div className="text-2xl font-semibold text-slate-900 tabular-nums">{total}</div>
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">pre-governance</div>
            </div>
          </div>
        </div>
        {/* THE STAGELESS ROWS, REPORTED RATHER THAN DROPPED. See the `stageless` derive for
            why this is separate from `beyond`: one is the funnel working, one is a gap. */}
        {stageless > 0 && (
          <div className="flex items-start gap-2 mt-3 rounded-lg bg-amber-50 border border-amber-200 p-2.5">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
            <p className="text-[10px] text-amber-800">
              {stageless} {stageless === 1 ? 'use case has' : 'use cases have'} no lifecycle
              stage recorded, so {stageless === 1 ? 'it is' : 'they are'} in the portfolio and
              in the count above but in none of the columns below. That is a gap in the record,
              not a measured zero &mdash; a use case registered before the Plan create path
              established an entry stage, or one whose stage write failed. Opening it from the
              portfolio and recording a stage puts it in the funnel.
            </p>
          </div>
        )}

        {/* NO CONVERSION RATE. See the file docblock: with no stage-exit history any
            stage-to-stage percentage is computed over survivors only. */}
        <div className="text-[10px] text-slate-400 mt-3 border-t border-slate-200/60 pt-2">
          Stage-to-stage conversion is not shown: AVA records no stage-exit history, so a rate
          would be computed over the use cases still present and would overstate progression.
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {FUNNEL_STAGES.map(stage => {
          const items = byStage.get(stage) ?? [];
          return (
            <div key={stage} className={`${CARD} p-4 flex flex-col`}>
              <div className="flex items-baseline justify-between">
                <h4 className="text-sm font-semibold text-slate-900">{stage}</h4>
                <span className="text-lg font-semibold text-slate-900 tabular-nums">
                  {items.length}
                </span>
              </div>
              <p className="text-[10px] text-slate-500 mt-1 mb-3">{STAGE_MEANING[stage]}</p>

              {items.length === 0 ? (
                <div className="text-[11px] text-slate-400 italic py-2">
                  Nothing at this stage. The portfolio was read, so this is a measured zero.
                  {/* THE CALL TO ACTION GOES ON IDEATION ONLY. An empty Prototype or Prove
                      Value stage is not closed by submitting a new idea - it is closed by
                      promoting something that already exists, which is a different act and
                      not offered here. Putting "submit an idea" under all three would invite
                      the wrong one twice. */}
                  {stage === 'Ideation' && (
                    <button
                      type="button"
                      onClick={() => setSubmitOpen(true)}
                      className="block mt-1.5 text-[11px] font-medium text-indigo-600 hover:text-indigo-700 not-italic"
                    >
                      Submit the first idea
                    </button>
                  )}
                </div>
              ) : (
                <ul className="space-y-2">
                  {items.map(r => (
                    <li
                      key={r.use_case_id}
                      className="rounded-lg border border-slate-200/60 bg-white/60 p-2.5"
                    >
                      <div className="text-xs font-medium text-slate-900 leading-snug">
                        {r.name ?? r.use_case_id}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                        {r.business_domain && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                            {r.business_domain}
                          </span>
                        )}
                        {r.ai_type && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                            {r.ai_type}
                          </span>
                        )}
                        {/* SCORED-OR-NOT, never the score. `scoring_is_default` true means
                            every sub-criterion is untouched, so the number is arithmetic on
                            a blank form. */}
                        {r.scoring_is_default === true ? (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-400 border border-slate-200"
                            title="Every risk sub-criterion is still the model default, so the stored score is arithmetic on an untouched form rather than an assessment. The score is deliberately not shown."
                          >
                            not scored
                          </span>
                        ) : (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700">
                            scored
                          </span>
                        )}
                        {/* AGENT ATTRIBUTION, and 0 is only reported when it was MEASURED. */}
                        {agentsRequested ? (
                          (r.agent_count ?? 0) > 0 ? (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700">
                              {r.agent_count} agent{r.agent_count === 1 ? '' : 's'}
                            </span>
                          ) : (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-500 border border-slate-200">
                              no agent attributed
                            </span>
                          )
                        ) : (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-400 border border-slate-200"
                            title="The fleet join was not requested on this read, so how many agents are attributed is unknown rather than zero. Enable the fleet toggle above to measure it."
                          >
                            agents not measured
                          </span>
                        )}
                      </div>
                      {typeof r.days_in_stage === 'number' && (
                        <div
                          className="text-[10px] text-slate-400 mt-1.5"
                          title={AGE_IS_TIME_IN_STAGE}
                        >
                          {r.days_in_stage < 1
                            ? 'in this stage today'
                            : `${Math.floor(r.days_in_stage)}d in this stage`}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>

      <div className={`${CARD} p-3`}>
        <div className="flex items-start gap-2">
          <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
          <p className="text-[10px] text-slate-500">{AGE_IS_TIME_IN_STAGE}</p>
        </div>
      </div>

      <SubmitIdeaForm
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        onSubmitted={onIdeaSubmitted}
      />
    </div>
  );
}
