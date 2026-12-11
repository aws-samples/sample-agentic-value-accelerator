/**
 * SectionOpener — the three lines every section of this module opens with.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT, measured by driving the deployed build on 2026-11-05
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * The user's words, after being shown the first round of fixes: *"i dont see the UI
 * overhaul and how that all comes together"*. They were right, and this is half of why.
 * Each of the seven sections opened in its own shape, so nothing told a reader where they
 * were in the loop or what this screen had measured:
 *
 *     Overview    "What needs attention" + five findings, each with an act   <- the pattern
 *     Inventory   four runtime stat tiles, then an 8-row runtime table
 *     Evaluate    a billable-action card
 *     Approve     "Stage 5 of the loop — Approve" + four lines of prose      <- half of it
 *     Operate     a monitoring chart
 *     Enforce     "Stage 7 of the loop — Enforce" + a prose statement        <- half of it
 *     Evidence    a sub-tab strip, straight in
 *
 * Two sections already carried "Stage N of the loop", which is the seed of the grammar;
 * this component is that seed extracted, so the other five cannot each invent their own
 * opening and the two that had it cannot drift apart.
 *
 * ── WHY THE VERDICT IS A PROP AND NOT A READ ─────────────────────────────────────────────
 * The obvious build is for the shell to read the loop and hand each section its state. It
 * is the wrong build here: `useModelControlLoop` pulls the spine, drift AND dependencies,
 * and `/govern/model-dependencies` is 213 SECONDS cold (measured, and recorded in that
 * hook's own docblock). Mounting it in the shell would put that read on the arrival path of
 * every section — the exact defect this module already fixed once by moving the dependency
 * panel onto its own sub-tab.
 *
 * So each section passes what it ALREADY HAS IN HAND. Zero new requests, and the component
 * guarantees the SHAPE is identical while the numbers stay owned by the surface that
 * measured them.
 *
 * ── `null` VERDICT IS NOT "NOT MEASURED", AND THE DIFFERENCE IS LOAD-BEARING ──────────────
 * A section that holds no counts passes `null` and gets no verdict line at all: it makes no
 * claim. A section whose READ FAILED passes `{ measured: false }` and gets a dashed,
 * explicitly-unknown line. Collapsing those two would make a section that never measured
 * anything look like one whose source just died, and the reverse — which is this module's
 * most-repeated defect in a different costume.
 *
 * ── THE STAGE IS NAMED, NOT NUMBERED, AND THAT IS A BUG FIX ───────────────────────────────
 * This took a bare `stage: number`, and two of the six call sites were WRONG. Measured by
 * driving the deployed build on 2026-11-09, reading the rendered headers:
 *
 *     Inventory  "Stage 2 of 7"   stage 2 is `submit` — "an evaluation job is created
 *                                 against a model and a dataset". Inventory does nothing
 *                                 of the kind; it is the model population. Submitting
 *                                 happens on Evaluate, one tab over.
 *     Evaluate   "Stage 3 of 7"   the section covers THREE stages — `submit`
 *                                 (RunProbeAction), `score` (the leaderboard) and `gate`
 *                                 (the `?sub=gate` deployment gate). So a reader who
 *                                 clicked through to the Gate sub-tab read "Stage 3 of 7"
 *                                 over the stage-4 surface.
 *
 * Consequence a reader could see without clicking anything: the headers went 2, 3, 5, 6, 7.
 * Stage 4 was claimed by nothing, and stage 1 by nothing, while the grammar insisted on
 * seven. A number prop cannot catch that — any integer compiles. So the prop is now a
 * STAGE NAME (or a pair, for a section that spans), the number is DERIVED from
 * `LOOP_STAGES`, and the label is read from `STAGE_META`. Mislabelling Inventory now means
 * literally typing `stage="submit"` on it, next to the word Inventory.
 *
 * `LOOP_STAGES` is also now the source of the COUNT. It was a literal `7` beside a
 * seven-element array, which is the self-summing shape this repo keeps finding: adding a
 * stage would have left every header saying "of 7".
 *
 * ── WHERE STAGE 1 LIVES, STATED RATHER THAN IMPLIED ───────────────────────────────────────
 * `schedule` has no section and that is correct — a recurring probe is an AWS-side cadence,
 * not a screen. It is measured (`scheduler:GetSchedule` + `states:DescribeStateMachine`,
 * `loop/modelLoopDerive.ts:563`) and it renders on the Overview loop strip. The stage
 * tooltip names that, so "no section" reads as a decision instead of an omission.
 *
 * ZERO PARAGRAPH TAGS. `what` goes in the heading's `title=`, per the house rule that a
 * method must be AVAILABLE and verifiable rather than permanently visible.
 * Gated by src/tests/test_model_section_opener.test.ts.
 */

import type { ReactNode } from 'react';

import { Icon } from '../icons';
import { STAGE_META } from '../loop/modelLoopDerive';
import { LOOP_STAGES, type LoopStage } from '../loop/useModelControlLoop';

/** What a section has measured about itself, in one line, with its denominators. */
export interface SectionVerdict {
  /**
   * The line a reader sees. MUST carry its denominator when it carries a count — "7 of 134"
   * and not "7" — because this is the first thing on the screen and a bare numerator here
   * is the shape of claim this module keeps having to retract.
   */
  text: string;
  /**
   * False when the read behind `text` did not answer. The line then renders dashed and
   * unknown rather than as a fact. NOT the same as passing no verdict at all.
   */
  measured: boolean;
}

/**
 * DERIVED from the canonical ordered array, never a literal. A seven beside a
 * seven-element list is the shape that lets the list grow while every header keeps
 * saying "of 7".
 */
export const LOOP_STAGE_COUNT = LOOP_STAGES.length;

/** One stage, or the inclusive span a section covers when it covers more than one. */
export type SectionStage = LoopStage | readonly [LoopStage, LoopStage];

/** 1-based position, because a reader counts from one and `indexOf` does not. */
function stagePosition(name: LoopStage): number {
  return (LOOP_STAGES as readonly string[]).indexOf(name) + 1;
}

/**
 * The stages a section covers, normalised. A pair given out of order is sorted rather than
 * thrown on: a backwards range is an authoring slip, and rendering "Stages 4-2" or crashing
 * a section are both worse than rendering the span the author plainly meant. The test pins
 * both orders.
 */
export function coveredStages(stage: SectionStage): LoopStage[] {
  if (typeof stage === 'string') return [stage];
  const [a, b] = [stagePosition(stage[0]), stagePosition(stage[1])].sort((x, y) => x - y);
  return LOOP_STAGES.slice(a - 1, b);
}

/** "Stage 5 of 7" / "Stages 2-4 of 7". */
export function stageLabel(stage: SectionStage): string {
  const covered = coveredStages(stage);
  const first = stagePosition(covered[0]);
  const last = stagePosition(covered[covered.length - 1]);
  return first === last
    ? `Stage ${first} of ${LOOP_STAGE_COUNT}`
    : `Stages ${first}-${last} of ${LOOP_STAGE_COUNT}`;
}

/** Names the covered stages and what each one MEANS, so a span is not a bare number. */
export function stageTooltip(stage: SectionStage): string {
  const covered = coveredStages(stage);
  const each = covered
    .map((s) => `${stagePosition(s)}. ${STAGE_META[s].label} - ${STAGE_META[s].definition}`)
    .join(' ');
  const scope = covered.length === 1
    ? `This section is stage ${stagePosition(covered[0])} of ${LOOP_STAGE_COUNT}.`
    : `This section covers ${covered.length} of the ${LOOP_STAGE_COUNT} stages.`;
  return `${scope} ${each} Stage 1 (Schedule) has no section of its own on purpose - a `
    + `recurring probe is an AWS-side cadence, not a screen - and it is measured and shown `
    + `on the Overview pipeline board. Stages 1 to 6 OBSERVE; stage 7 PREVENTS, and its `
    + `control is built and proven - applied to nine roles and reverted - with nothing `
    + `attached today, so nothing is blocked right now.`;
}
/*
 * CORRECTED 2026-11-12. The last sentence read "its control is built but refusing, so
 * nothing is blocked today", which stopped being true on 2026-11-11 at 13:05 when
 * `d538cb32` landed: the two guards that made the apply unsatisfiable were narrowed, the
 * plan completed, and `iam:PutRolePolicy` ran on nine roles and was reverted.
 *
 * THIS IS THE WIDEST-REACHING INSTANCE OF THAT STALE CLAIM, which is why it is called out
 * here rather than just fixed. `stageTooltip` is rendered as the `title=` on EVERY
 * section's stage chip (see the `title={stageTooltip(...)}` site below), so one wrong
 * clause about stage 7 appeared on every tab in the module, not on the Enforce surface
 * alone. Commit `7302e281` swept four rendered strings for exactly this staleness a day
 * earlier and did not reach this one.
 *
 * "Refusing" and "nothing attached" are INDEPENDENT claims and only the first changed.
 * Nothing is attached - that part was and remains true - but the reason is a revert, not a
 * refusal, and a reader who takes "nothing is blocked" as evidence that nothing CAN be
 * blocked is being misled. Hence "built and proven ... with nothing attached today".
 */

type OpenerBody = {
  title: string;
  /** One sentence on what this section is for. Rendered in a `title=`, never as body copy. */
  what: string;
  verdict?: SectionVerdict | null;
  /** The section's own control, if it has one. Rendered right of the title. */
  action?: ReactNode;
};

/**
 * A section either IS one or more loop stages, or it is not a stage AND SAYS WHY.
 *
 * `notStage` is required on the null arm rather than defaulted, deliberately. The default
 * would have been Evidence's reason ("what you can SHOW about the loop afterwards"), and
 * the second non-stage section to exist would then have silently inherited a sentence that
 * is false about it. Inventory is that second section: it is the POPULATION the loop runs
 * over, which is a different kind of not-a-stage.
 */
export type SectionOpenerProps =
  | (OpenerBody & { stage: SectionStage; notStage?: never })
  | (OpenerBody & { stage: null; notStage: string });

export function SectionOpener({
  stage,
  notStage,
  title,
  what,
  verdict,
  action,
}: SectionOpenerProps) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            {stage !== null ? (
              <span
                className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 tabular-nums shrink-0 cursor-help"
                title={stageTooltip(stage)}
              >
                {stageLabel(stage)}
                <span className="ml-1 normal-case tracking-normal text-slate-400">
                  {coveredStages(stage).map((s) => STAGE_META[s].label).join(' → ')}
                </span>
              </span>
            ) : (
              /* The reason comes from the CALLER. Two sections are not stages for two
                 different reasons, and one inheriting the other's would be a false
                 sentence rendered under a confident label. */
              <span
                className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 shrink-0 cursor-help"
                title={notStage}
              >
                Not a loop stage
              </span>
            )}
            <h3 className="text-sm font-semibold text-slate-900 cursor-help" title={what}>
              {title}
            </h3>
          </div>
          {/* THE VERDICT LINE. Absent when the section makes no claim; dashed and explicit
              when its read failed. Those are different states and read differently. */}
          {verdict ? (
            verdict.measured ? (
              <div className="text-[11px] text-slate-600 mt-1 tabular-nums">{verdict.text}</div>
            ) : (
              <div className="text-[11px] text-slate-500 mt-1 flex items-start gap-1.5">
                <Icon name="exclamation-triangle" className="w-3 h-3 mt-0.5 shrink-0 text-slate-400" />
                <span className="border-b border-dashed border-slate-300">{verdict.text}</span>
              </div>
            )
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
    </div>
  );
}

export default SectionOpener;
