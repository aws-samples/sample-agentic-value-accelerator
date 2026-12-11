/**
 * THE LIFECYCLE BOARD — one structure where the Overview had two, and the stages own the
 * findings.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT WAS WRONG, measured by driving the deployed build on 2026-11-09
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The user's words: *"i dont like the overview page we need to enhance this and show all
 * modules in the lifecyle in a better format"*. Driving `/govern/models` showed exactly why:
 *
 *     What needs attention              623px   six near-identical pink rows, stacked
 *     From candidate to production      195px   the funnel
 *     "How a model gets governed"         --    COLLAPSED. 7 steps. click to expand
 *     "Automatic re-evaluation"           --    COLLAPSED  (this is stage 1)
 *     "What on this page is POLICY"        --    COLLAPSED
 *
 * So the seven-stage control loop — the thing that explains what this module IS — was the
 * least visible element on the module's own front door, a grey "click to expand" strip
 * below two other cards. Three of the five cards were collapses.
 *
 * ── AND THE REASON IT WAS COLLAPSED WAS SOUND, WHICH IS WHY THIS IS A JOIN AND NOT A FLAG ─
 * `ModelLoopView.tsx:634` records the argument for closing it, and it was right at the time:
 * *"It is the card that TEACHES the module — seven steps, what each one does, what each one
 * costs — and an operator who opens this surface is asking what is wrong, not how the thing
 * works. Teaching before telling is the wrong order."* 678px of definitions, second on the
 * page, every visit.
 *
 * That argument applies to a stage card that carries only a DEFINITION. It stops applying
 * once the stage carries the finding that belongs to it. Opening the card without changing
 * what it holds would have re-created the 678px of teaching; so this file changes what it
 * holds first. Each stage still has a definition — in a `title=`, where a method and a
 * definition belong — and what it RENDERS is its own measured state plus the findings whose
 * subject is that stage.
 *
 * ── THE JOIN, AND WHY IT IS EXHAUSTIVE ───────────────────────────────────────────────────
 * The two populations already exist and are already fetched by `useModelControlLoop`:
 * `loopStages()` publishes seven stages, each with a count, a denominator, a health and a
 * method; `attentionItems()` publishes five findings, each with its own act, scope and
 * severity. Nothing here reads the network — this is a restructure, not a new surface, and
 * the module's most expensive read (`/govern/model-dependencies`, 213s cold) must stay off
 * the Overview's arrival path.
 *
 * `FINDING_SLOT` is a total `Record<AttentionKey, BoardSlot>`, so a sixth finding does not
 * compile until someone decides which stage it is about. That is deliberate and it is the
 * same device the rest of this module now uses: the alternative is a `.filter()` that
 * silently drops an unmapped finding, which is how a number disappears from a dashboard
 * while every test stays green.
 *
 * ── WHY `cost` IS A SLOT AND NOT A STAGE ─────────────────────────────────────────────────
 * `evaluated_unused` is the largest number on the reference account (19) and it is WASTE,
 * not exposure — `modelOnboardingDerive.ts` already separates it for exactly that reason:
 * *"Ranking it beside three rows that mean 'something ungoverned is serving customer
 * traffic' would make the biggest number the most urgent one, which is false."* It is not
 * about a stage of the loop; it is about models that completed the loop and were never used.
 * So it has its own slot, below the board, under its own label — preserving a distinction
 * this module already earned rather than flattening it into stage 3.
 */

import type { AttentionItem, AttentionKey } from '../onboarding/modelOnboardingDerive';
import { LOOP_STAGES, type LoopStage } from './useModelControlLoop';
import type { LoopStageView } from './modelLoopDerive';

/** Where a finding lands: one of the seven stages, or the cost slot that is not a stage. */
export type BoardSlot = LoopStage | 'cost';

/**
 * WHICH STAGE EACH FINDING IS ABOUT. Total over `AttentionKey`, on purpose.
 *
 * The mapping is "which stage's job did not get done", not "where would I go to fix it" —
 * those differ, and conflating them is how a dashboard ends up pointing at the wrong
 * screen. `in_use_unevaluated` is a SCORE failure (the model reached production with no
 * score), and the act on it opens Evaluate; the finding belongs to stage 3 either way. The
 * act's own destination is unchanged and still comes from `AttentionItem.act`.
 *
 *   in_use_unevaluated   score     in production, and no score was ever produced
 *   in_use_failing       gate      the gate judged it and it did not pass
 *   in_use_unapproved    approve   no human recorded a decision
 *   legacy_in_use        operate   AWS deprecated it and it is still serving
 *   evaluated_unused     cost      completed the loop, never used. Not a stage failure.
 *
 * `schedule`, `submit` and `enforce` take no finding, and each for its own reason:
 * `schedule` publishes its own state (and on this account the read does not answer, which
 * is a stage-level unknown rather than a finding over models), `submit` has no failure mode
 * that produces an exposed model, and `enforce` IS the finding — `ENFORCE_GAP` is a
 * measured statement about a control that is built and unattached, not a count of rows.
 *
 * CORRECTED 2026-11-12: the last clause called `ENFORCE_GAP` "a measured absence of a
 * control". The control is not absent — `iam:PutRolePolicy` was applied to nine roles on
 * 2026-11-11 (`d538cb32`) and reverted, each policy read back to confirm. What is measured
 * is that nothing is ATTACHED, which is a decision rather than a missing mechanism. The
 * distinction is the one `ENFORCE_GAP.verdict` already makes ("Proven end to end, then
 * reverted — nothing is attached, so the loop does not close here"); this comment was the
 * stale half. That verdict read "Built and ready" when this note was written and was
 * strengthened later the same day, because "built and ready" is also how a control nobody
 * has executed reads — do not quote the old wording back.
 */
export const FINDING_SLOT: Record<AttentionKey, BoardSlot> = {
  in_use_unevaluated: 'score',
  in_use_unapproved: 'approve',
  legacy_in_use: 'operate',
  in_use_failing: 'gate',
  evaluated_unused: 'cost',
};

/**
 * A card's tone. DERIVED from the stage's health and its findings, never passed in.
 *
 *   break      the loop does not close here. One stage only, and it outranks everything.
 *   present    a finding on this stage has a non-zero measured count.
 *   unknown    something here did not answer. NOT a negative finding.
 *   clear      measured, and nothing to do. Earned, not assumed.
 */
export type BoardTone = 'break' | 'present' | 'unknown' | 'clear';

export interface BoardStage {
  view: LoopStageView;
  /** 1-based, so a reader counts from one and `indexOf` does not. */
  position: number;
  /** The findings whose subject is this stage, in the order `attentionItems` ranked them. */
  findings: AttentionItem[];
  tone: BoardTone;
  /**
   * How many models fell out between the previous stage and this one.
   *
   * **null when either side is unmeasured, and that is the whole point.** A drop computed
   * against an unanswered read is a fabricated number, and this module's most repeated
   * defect is a null that rendered as a 0. Null here means "cannot be computed", and the
   * surface must not print a dash that reads like "none".
   */
  dropFromPrevious: number | null;
}

export interface LifecycleBoard {
  /** All seven, in `LOOP_STAGES` order. Never filtered — a missing stage is a defect. */
  stages: BoardStage[];
  /**
   * The keys this board deliberately does NOT render, because they are not about a stage.
   *
   * Keys, not items. The board does not render them, so handing it the rows would create a
   * field no surface shows — the terminal-field defect this repo has hit before (a
   * `hop_coverage` rendered in one component and consumed by nothing). What a consumer
   * needs from here is the ANSWER to "is this finding mine?", and the key is that answer.
   *
   * `evaluated_unused` is the only one today and it stays on the findings card, directly
   * above the 17-row table a promote-or-retire decision is taken on. Splitting a row from
   * its own evidence would have been the worse IA, and the row was never a stage failure:
   * those models completed the loop and then nothing invoked them.
   *
   * The gate pairs this with the render sites both ways — every key here is rendered by the
   * findings card, every key NOT here is rendered by the board — so a finding cannot fall
   * between the two surfaces.
   */
  notStageFindings: AttentionKey[];
  /**
   * Findings that reached no slot. ALWAYS EMPTY, and asserted to be.
   *
   * It exists so the failure is VISIBLE rather than silent. `FINDING_SLOT` is total over
   * `AttentionKey`, so the only way to populate this is a key that exists at runtime and
   * not in the type — a backend adding a finding the frontend has not been taught. A
   * `.filter()` would have dropped it and shown a clean board over an incomplete truth.
   */
  unplaced: string[];
  /**
   * How many of the seven READS ANSWERED. The board's own honesty line.
   *
   * ── KEYED ON HEALTH, NOT ON `count !== null`, AND THAT WAS A REAL DEFECT ────────────────
   * The first version counted stages with a numeric count and the surface printed "5 of 7
   * stages answered". Driving the live build showed that reading was wrong in the
   * flattering-to-nobody direction: it UNDERSTATED. Two stages have no number to publish
   * and both of them answered perfectly well —
   *
   *   `schedule`  publishes a `countLabel` (the cron expression) instead of a count. The
   *               read succeeded; there is simply nothing here to count. It is
   *               `off_by_design`, which this module treats as CORRECT rather than a fault.
   *   `enforce`   has no ROWS to count: its control acts on roles, not on models, so there
   *               is no per-model population to total. "Built, proven, and attached to
   *               nothing" is an ANSWER, and a measured one — it is the module's largest
   *               finding.
   *               CORRECTED 2026-11-12. This read: *"has no mechanism to count. 'The
   *               control does not exist' is an ANSWER"*. The control does exist and has
   *               run — nine roles written and reverted on 2026-11-11 (`d538cb32`). The
   *               original sentence also conflated two different reasons for having no
   *               count: having no mechanism, versus having a mechanism whose unit is not
   *               the model. It is the second, and it would stay true even once something
   *               is attached.
   *
   * So `count !== null` conflates "no count to publish" with "the read failed", which is
   * the same null-means-zero confusion this module polices everywhere else, one level up.
   * `health === 'unknown'` is the one state that means a read did not answer, so that is
   * the predicate. The number is 7 on a healthy account and drops only when something
   * genuinely did not respond — which is exactly when a reader needs to see it.
   */
  answeredStages: number;
  totalStages: number;
}

function toneFor(view: LoopStageView, findings: AttentionItem[]): BoardTone {
  // The break outranks every other signal: a stage whose mechanism is not in effect cannot
  // be "clear" because nothing was measured that could clear it.
  // `refusing` joins the predicate 2026-11-11. `enforce` is already caught by `isBreak`, so
  // this arm is for the next stage that gains a control which declines to run: a built
  // control that refuses is not a clear stage, and leaving it to `isBreak` alone would mean
  // relying on a second flag being set by hand.
  if (view.isBreak || view.health === 'broken' || view.health === 'ready_unattached') return 'break';
  if (findings.some((f) => f.severity === 'present')) return 'present';
  // A stage whose own read failed, or whose finding did not answer, is UNKNOWN. Checked
  // after `present` so a stage with one real finding and one unanswered read still reads as
  // having something to do, and before `clear` so an unknown never reads as nothing to do.
  if (view.health === 'unknown' || findings.some((f) => f.severity === 'unknown')) return 'unknown';
  return 'clear';
}

/**
 * Join the stages to the findings. Pure, no reads, no clock.
 *
 * Both inputs are passed rather than fetched so the Overview keeps paying for exactly the
 * requests it already made. `stages` is expected to be the full seven; if a caller hands in
 * fewer, the board renders fewer rather than inventing the rest — a fabricated stage would
 * be worse than a visibly short board, and the gate asserts the length.
 */
export function lifecycleBoard(
  stages: LoopStageView[],
  items: AttentionItem[],
): LifecycleBoard {
  const bySlot = new Map<string, AttentionItem[]>();
  const unplaced: string[] = [];
  for (const item of items) {
    const slot: BoardSlot | undefined = FINDING_SLOT[item.key];
    if (slot === undefined) {
      unplaced.push(item.key);
      continue;
    }
    const list = bySlot.get(slot);
    if (list) list.push(item);
    else bySlot.set(slot, [item]);
  }

  const ordered = LOOP_STAGES
    .map((name) => stages.find((s) => s.stage === name))
    .filter((s): s is LoopStageView => s !== undefined);

  const boardStages: BoardStage[] = ordered.map((view, i) => {
    const previous = i > 0 ? ordered[i - 1] : null;
    // Both sides must be measured. `previous.count === null` is an unanswered read, not a
    // zero, so the drop is not computable and must not be guessed at.
    const dropFromPrevious =
      previous !== null && previous.count !== null && view.count !== null
        ? previous.count - view.count
        : null;
    const findings = bySlot.get(view.stage) ?? [];
    return {
      view,
      position: i + 1,
      findings,
      tone: toneFor(view, findings),
      dropFromPrevious,
    };
  });

  return {
    stages: boardStages,
    notStageFindings: (bySlot.get('cost') ?? []).map((i) => i.key),
    unplaced,
    answeredStages: boardStages.filter((s) => s.view.health !== 'unknown').length,
    totalStages: LOOP_STAGES.length,
  };
}
