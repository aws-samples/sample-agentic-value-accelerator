/**
 * ModelLoopView — the drop-off from candidate to production, and the loop behind it.
 *
 * Level 1 of the Model Management module, SECOND card now. Reads the shared
 * `useModelControlLoop` spine plus `GET /api/v1/govern/evals/automation` for the schedule.
 *
 * ══════════════════ WHAT THIS FILE STOPPED DOING ON 2026-11-04, AND WHY ═════════════════
 *
 * Measured in a browser against the live app that day, `/govern/models` was **3,068px over
 * six cards**, of which this file drew four: the funnel (356px), the seven stages (678px),
 * "What needs attention" (521px) and the schedule (320px). Two structural faults, both
 * about ORDER rather than content:
 *
 *   · a 678px seven-step explainer was the SECOND thing on the page, every visit. It
 *     teaches, and teaching before telling is backwards on a surface an operator opens to
 *     find out what is wrong.
 *   · 1,142px across two cards answered ONE question from TWO code paths: the three
 *     exception tiles here, and a fourth plus two row tables in `ModelGovernanceFindings`.
 *
 * So the exceptions left this file. They are ONE merged list now, assembled by
 * `attentionItems` in `onboarding/modelOnboardingDerive.ts` and rendered by
 * `ModelGovernanceFindings`, which the landing mounts FIRST — verdict, then the rows that
 * earn it, each with an act. `inversions()` is still the only reading of those three
 * counts; the merged list CONSUMES it, so nothing was re-derived and nothing was deleted.
 * The retirement queue and the ungoverned-production rows went with them, because the rows
 * behind a count belong beside the count.
 *
 * What stayed here is the DROP-OFF and the machinery: the five-bar funnel (the one thing on
 * the page that is a shape rather than a number), the seven stages, and the schedule. The
 * last two are COLLAPSED, with the finding on the summary line — the seventh stage does not
 * exist, and the summary says so while closed.
 *
 * ══════════ WHAT IT STOPPED DOING ON 2026-11-09: 19 PARAGRAPHS -> 7 ═══════════════════
 *
 * The 2026-11-04 pass took this file 25 -> 19 and the prose ratchet accepted 19 with one
 * reason, quoted from its own note: *"each of the seven stage cards legitimately renders
 * one sentence of state, which is a finding"*. That argument covers SEVEN paragraphs. It
 * never covered the other twelve, and this file stayed the highest `<p>` count in the whole
 * Govern module because nobody did the arithmetic of its own exemption.
 *
 * So: SEVEN now. Nothing was deleted, no derive was touched, and every sentence is still
 * on the screen or one hover/click from it.
 *
 *   THE SEVEN THAT STAY A PARAGRAPH
 *     1. `SectionHeading`'s `subtitle` — the one channel for a per-card FINDING. Three call
 *        sites. The error arm now folds its second sentence INTO it rather than stacking a
 *        paragraph under it: consolidation, not relocation. The words are unchanged and
 *        still rendered.
 *     2. the stage card's `{view.state}` — one sentence of state per stage. This IS the
 *        exemption, and it is the only paragraph here that renders seven times.
 *     3. the evaluated-rung FLOOR caveat — carries `evals_unscored` of
 *        `evals_completed_total` and names the three counts it taints. A floor disclosure
 *        nobody hovered is a number read as a total.
 *     4. `{ENFORCE_GAP.what}` — the loop does not close.
 *     5. `{ENFORCE_GAP.why}` — why that matters. Its weight is deliberate. The only thing
 *        that left the severed panel is its METHOD, now one click away rather than always
 *        on.
 *     6. the schedule's did-not-answer arm — "we could not look" is not "they are not".
 *     7. the execution-history state — never-run / unknown / last-execution: three arms,
 *        and whichever fires is a measured finding about this account.
 *
 *   THE TWELVE THAT MOVED, and where
 *     · the loading screen's justification          -> `title=` on the status line
 *     · the error arm's "failed read, not an
 *       empty estate"                               -> merged into `subtitle`, still shown
 *     · `Method: {ENFORCE_GAP.method}`              -> a collapsed Method `<details>`, the
 *                                                      shape at ModelDossier.tsx:181
 *     · "over a bounded, disclosed window"          -> `title=`; the cap and its TRUNCATED
 *                                                      flag are still rendered as values
 *     · the dependency graph's cold-load timing     -> `title=`; its "unknown, never none"
 *                                                      half stays rendered
 *     · the policy block's "reproduced word for
 *       word" method                                -> `title=` on its own `<summary>`
 *     · each unanswered read's `consequence`, "No
 *       step was measured", "Steps excluded — they
 *       are not zero", "Reading the schedule", the
 *       stale-drift headline and its verbatim
 *       `stale_drift_reason`                        -> `div`s, text unchanged
 *
 * THE SIX `div` EXCEPTIONS ARE RECORDED RATHER THAN QUIET, and the honest statement is that
 * they are a RETAG and not a reduction. Each is a list caption, an empty state, a transient
 * status, a failure-arm consequence, or the sky strip's own heading and body — a paragraph
 * is the wrong element for a caption, and the two sky-strip lines are a backend verdict
 * that exists to stop someone opening a defect against a deliberate configuration, so it
 * must not be reachable only by hover. That is the exception the prose gate's docblock
 * already blesses for `alarms/EolAlarmPlanPanel.tsx`'s per-alarm `limitation`: a caveat you
 * must hover to find is one nobody reads first.
 *
 * ── WHAT THIS SCREEN IS FOR ───────────────────────────────────────────────────────────
 *
 * The module it replaces had four disjoint populations of "model" and no view in which
 * the governance story was legible at all. This one has a single job: make the DROP-OFFS
 * and the BREAK unmissable. Measured on the reference account 2026-11-03:
 *
 *     134 candidates -> 25 evaluated -> 20 cleared the gate -> 0 approved -> 9 in production
 *
 * More models are in production than have ever been approved. That sentence is the
 * product, so it is rendered as a sentence and not left to be inferred from two tiles.
 *
 * ── THE LOOP IS DRAWN OPEN, AND THAT IS THE POINT ─────────────────────────────────────
 *
 * Seven stages: schedule, submit, score, gate, approve, operate, enforce. The seventh
 * DOES NOT EXIST. An approval is recorded in the approval store and nothing between that
 * store and `bedrock:InvokeModel` ever reads it, so a denied model is invocable. Drawing
 * this as a closed ring would assert a control that is not there — the single most
 * misleading thing this module could show — so Enforce renders as a severed stage with
 * its own panel naming the mechanism that is missing.
 *
 * ── NOTHING IS RE-DERIVED HERE ────────────────────────────────────────────────────────
 *
 * All logic lives in ./modelLoopDerive. `cadence_summary`, `stale_drift_reason`,
 * `thresholds.provenance` and `policy_provenance` are rendered VERBATIM: each is a
 * verdict or a policy statement the backend already published with its own provenance,
 * and a paraphrase is a second implementation that will drift. There is no `?? 0` in this
 * file; a count that was not measured renders as words.
 *
 * ── A DISABLED CADENCE IS CORRECT ─────────────────────────────────────────────────────
 *
 * The weekly probe exists and is DISABLED. That is the right posture — every firing bills
 * Bedrock inference per dataset record per model plus the judge once per metric, and
 * Bedrock has no dry run — so it renders in sky, not rose, and the stale drift series it
 * causes is explained with the backend's own `stale_drift_reason` so nobody chases a
 * non-bug.
 */

import { Fragment, useEffect, useMemo, useState } from 'react';

// No recharts import: the rung funnel is plain elements on purpose. See the long comment
// at the funnel's render site -- Recharts emitted 4 rectangles for 5 rows and silently
// dropped the zero-valued `Approved` rung, which is this surface's headline finding.
// `tooltipStyle` from '../mockData' went with it; the funnel's tooltip is now a `title`.

import apiClient from '../../../api/client';
import { LiveDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import {
  CADENCE_TONE_CLASS,
  CADENCE_TONE_LABEL,
  CANNOT_TELL,
  ENFORCE_GAP,
  NOT_MEASURED,
  cadenceIsError,
  cadenceTone,
  dropOff,
  enforceStage,
  formatCount,
  isMeasured,
  loopStages,
  policyProvenanceLines,
  staleDriftExplanation,
  unansweredReads,
  type LoopAutomationPayload,
  type LoopStageView,
  type StageHealth,
} from './modelLoopDerive';
import {
  attentionItems,
  type AttentionItem,
  type AttentionTarget,
} from '../onboarding/modelOnboardingDerive';
import {
  lifecycleBoard,
  type BoardStage,
  type BoardTone,
  type LifecycleBoard,
} from './modelLifecycleBoard';
import CadenceApplyArm from './CadenceApplyArm';
import { LOOP_STAGES, useModelControlLoop, type LoopStage } from './useModelControlLoop';
// THE ACT LENS. `STAGE_ACTS` carried which stages write, and `reach` carries what that
// write MUTATES - an AWS resource, or only AVA's own record. Until 2026-11-10 none of it
// had a component consumer, so the registry described a capability nothing displayed.
import {
  STAGE_ACTS, reachLabel, stageActSentence, actProofSentence,
} from './stageActDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** Tone per stage health. `off_by_design` is sky and `broken` is the only rose. */

// `broken` KEEPS "Not built" and that is deliberate, not an oversight. The `schedule` stage
// reaches `broken` when its cadence is absent (`modelLoopDerive`, `tone === 'absent'`),
// where "Not built" is the honest word. `enforce` moved OFF `broken` on 2026-11-11 for
// exactly that reason: its control IS built, so it needed a different state rather than a
// renamed shared one.
const HEALTH_LABEL: Record<StageHealth, string> = {
  measured: 'Measured',
  off_by_design: 'Off by design',
  unknown: NOT_MEASURED,
  broken: 'Not built',
  // RENAMED FROM `refusing` AND RELABELLED 2026-11-11. The member and its label both said
  // "refusing", which was true for about an hour: two guards that could never be satisfied
  // were narrowed, and the act was then driven against the account. Nothing is attached,
  // but that is now a DECISION rather than a blocked action — so the error vocabulary is
  // wrong in both the identifier and the text. The identifier was renamed rather than
  // relabelled alone, because a state called `refusing` is what the next author restates.
  ready_unattached: 'Built, not attached',
};

const HEALTH_PILL: Record<StageHealth, string> = {
  measured: 'bg-emerald-100 text-emerald-700',
  off_by_design: 'bg-sky-100 text-sky-700',
  unknown: 'bg-slate-100 text-slate-500 italic',
  broken: 'bg-rose-100 text-rose-700',
  // Rose, like `broken`: nothing is being prevented either way, and the tone a reader
  // scans must not soften just because the reason improved.
  ready_unattached: 'bg-rose-100 text-rose-700',
};

/** Colours for the drop-off bars. The approved bar is called out separately below. */

function SectionHeading({
  icon, title, subtitle, titleTooltip, right,
}: {
  icon: Parameters<typeof Icon>[0]['name'];
  title: string;
  subtitle?: string;
  /**
   * Context that explains WHY a card exists, or how its numbers were produced, without
   * spending a paragraph on it. Rendered as the heading's `title` attribute, which is this
   * repo's first choice for method and justification text (`AgentRegistry.tsx` carries 28
   * `title=` and zero body paragraphs in 2,845 lines).
   *
   * Use `subtitle` for a FINDING about this account; use `titleTooltip` for reference. The
   * distinction is why this tab fell from 49 prose blocks toward the house median of 9.5.
   */
  titleTooltip?: string;
  right?: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3 mb-3">
      <div className="flex items-start gap-2 min-w-0">
        <Icon name={icon} className="w-4 h-4 text-slate-500 mt-0.5 shrink-0" />
        <div className="min-w-0">
          <h3
            className={`text-sm font-semibold text-slate-900${titleTooltip ? ' cursor-help' : ''}`}
            title={titleTooltip}
          >
            {title}
          </h3>
          {subtitle && <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">{subtitle}</p>}
        </div>
      </div>
      {right && <div className="shrink-0">{right}</div>}
    </div>
  );
}

/**
 * The stage's definition and method, as a tooltip rather than two more paragraphs.
 *
 * WHY. This card rendered THREE paragraphs per stage -- `definition`, `state` and
 * `Method: …` -- and there are seven stages, so one card carried **21 paragraphs**.
 * Measured in the browser 2026-11-04: the overview tab was 4,390px with 49 prose blocks
 * totalling 1,249 words, against a house median of 9.5 blocks / 281 words across the
 * other eight core modules. `ModelLoopView.tsx` held 28 `<p>` in 942 lines where
 * `AgentRegistry.tsx` holds 0 in 2,845 and `FleetOverview.tsx` holds 1 in 3,153.
 *
 * `title=` is this repo's first choice for method text and routinely carries 40-60 words
 * (AgentRegistry has 28 `title=` and no body copy at all). Newline-joined, matching
 * `sourceTooltip()` in `DataSourceIndicator.tsx`.
 *
 * NOTHING IS LOST AND NO GATE MOVES. The derive still returns both strings and the gates
 * are on the derive, not the render -- `test_model_loop_derive.test.ts:1022` and `:1146`
 * assert `method.length > 0`, and there are no render-asserting gates anywhere in src/.
 * That is the general rule for this surface: **shrink what you RENDER, never what the
 * derive RETURNS.** Shortening a method string is allowed; emptying one is not, because
 * then the tooltip carries nothing and the disclosure really has been deleted.
 */
function stageTooltip(view: LoopStageView): string {
  return [view.definition, view.method && `Method: ${view.method}`]
    .filter(Boolean)
    .join('\n\n');
}

/** Tone -> card shell. The break is the only one that gets a dashed border. */
const TONE_CLASS: Record<BoardTone, string> = {
  break: 'border-rose-300 bg-rose-50/60 border-dashed border-2',
  present: 'border-rose-200/70 bg-rose-50/40',
  unknown: 'border-slate-200/70 bg-slate-50/60',
  clear: 'border-emerald-200/60 bg-emerald-50/30',
};

/**
 * ONE FINDING, ON THE STAGE IT IS ABOUT.
 *
 * The count is the loud thing and it always carries its denominator — a bare numerator on a
 * dashboard is the shape of claim this module keeps having to retract. The consequence and
 * the method travel in the `title=`, which is where this module puts a method.
 *
 * THREE SEVERITIES, THREE TREATMENTS, and collapsing any two of them would reintroduce the
 * defect this whole module is built against:
 *
 *   present   a real non-zero count. Rose, with its act.
 *   none      a MEASURED zero. Emerald, "nothing to do" — an earned all-clear.
 *   unknown   the read did not answer. Slate and italic, explicitly not a zero.
 */
function BoardFinding({
  item, onAct,
}: {
  item: AttentionItem;
  onAct?: (target: AttentionTarget) => void;
}) {
  const measured = item.value !== null;
  const act = item.act;
  return (
    <li className="flex items-start justify-between gap-2">
      <span className="flex items-baseline gap-1.5 min-w-0">
        <span
          className={`text-[13px] font-semibold tabular-nums shrink-0 ${
            item.severity === 'present'
              ? 'text-rose-700'
              : item.severity === 'none' ? 'text-emerald-700' : 'text-slate-400 italic'
          }`}
        >
          {measured ? item.value : NOT_MEASURED}
        </span>
        <span
          className="text-[10px] text-slate-600 leading-snug cursor-help underline decoration-dotted decoration-slate-300"
          title={item.hint}
        >
          {item.label}
          {item.denominator !== null && (
            <span className="text-slate-400 tabular-nums"> of {item.denominator}</span>
          )}
        </span>
      </span>
      {act && onAct ? (
        <button
          type="button"
          onClick={() => onAct(act.target)}
          title={act.why}
          className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded border border-rose-300 bg-white text-[10px] font-medium text-rose-700 hover:bg-rose-50 transition-colors"
        >
          {act.label}
          <Icon name="arrow-right" className="w-2.5 h-2.5" />
        </button>
      ) : (
        /* NO ACT IS NOT THE SAME AS NO INFORMATION. A measured zero says so; an unanswered
           read says that instead. Printing nothing here would make the two look alike. */
        <span className="shrink-0 text-[10px] text-slate-400">
          {item.severity === 'none' ? 'nothing to do' : 'not measured'}
        </span>
      )}
    </li>
  );
}

/**
 * ONE STAGE OF THE LOOP, carrying its own measured state and the findings about it.
 *
 * NOT A `<button>`, and that is a correctness point rather than a style one. The `StageCard`
 * this replaced WAS a button when selectable; a findings list inside it would nest buttons,
 * which is invalid HTML and breaks keyboard traversal. The drill-through is now an explicit
 * link-styled control on the footer, so every interactive thing on this card is its own
 * element and the card itself is a plain container.
 */
/** Rail node shells and badges, by tone. Four tones, four distinct looks. */
const NODE_CLASS: Record<BoardTone, string> = {
  break: 'border-rose-300 bg-rose-50 border-dashed',
  present: 'border-rose-200 bg-rose-50/50',
  unknown: 'border-slate-200 bg-slate-50',
  clear: 'border-emerald-200/70 bg-emerald-50/40',
};

/**
 * The rail node's one-word status, by tone. ONE SOURCE, because the duplicate-suppression
 * check compares against it: a hand-typed word in an arm would make the comparison true
 * for a string the arm no longer renders, and node 7 would print "not built" twice again.
 */
/**
 * THE REACH CHIP, one per stage, DERIVED from `STAGE_ACTS` rather than hand-kept.
 *
 * Built by mapping over `LOOP_STAGES`, so a stage cannot be added without getting a chip
 * and a stage whose reach changes cannot keep a stale one. A hand-written
 * `Record<LoopStage, ...>` here would be the twenty-ninth unsafe list in this repo.
 *
 * `null` for a stage that cannot act - there is no reach to describe, and an empty chip
 * would read as a missing value rather than a correct absence.
 */
const REACH_CHIP: Record<string, { label: string; cls: string } | null> =
  Object.fromEntries(LOOP_STAGES.map((s) => {
    const { reach } = STAGE_ACTS[s];
    if (reach === null) return [s, null];
    switch (reach.to) {
      case 'aws':
        // Amber rather than green: changing AWS is the consequential arm, not the good one.
        return [s, { label: 'changes AWS', cls: 'bg-amber-50 text-amber-800 border-amber-200' }];
      case 'record':
        return [s, {
          label: 'records only',
          cls: 'bg-slate-100 text-slate-600 border-slate-300',
        }];
      case 'both':
        return [s, { label: 'changes AWS + records', cls: 'bg-amber-50 text-amber-800 border-amber-200' }];
      default: {
        const unhandled: never = reach;
        return unhandled;
      }
    }
  }));

/**
 * Does this stage's act reach AWS at all — `aws` or `both`.
 *
 * DERIVED FROM `STAGE_ACTS`, NEVER LISTED. The population is the act table itself, so a
 * new AWS-reaching act appears on the rail the moment someone declares its `reach`, and a
 * reach downgraded from `aws` to `record` loses its marker with no second edit. A
 * hand-kept array of stage names here would be the repo's single most-repeated gate
 * defect: a list that must be remembered, whose omissions are invisible, and whose total
 * is summed over itself. `test_model_loop_derive` asserts the rendered marker count
 * EQUALS `actReachTally().changesAws`, which is the accounting identity that makes
 * the heading's "4 of those change AWS" checkable against the thing a reader can point at.
 *
 * Note `both` counts here: `operate` genuinely calls `cloudwatch:PutMetricAlarm`, and a
 * reader asking "which steps touch my account" must find it.
 */
const REACH_TOUCHES_AWS: Record<string, boolean> = Object.fromEntries(
  LOOP_STAGES.map((s) => {
    const { reach } = STAGE_ACTS[s];
    return [s, reach !== null && (reach.to === 'aws' || reach.to === 'both')];
  }),
);

/**
 * The AWS marker's look, split by whether the act has ever RUN.
 *
 * A solid amber marker means this act has moved the account and the evidence is in the
 * tooltip. A DASHED, muted one means it is built and reachable and has never run. Dashed
 * rather than a second colour because the distinction is "demonstrated vs not", not
 * "good vs bad" — a red marker here would read as a fault, and an act nobody has chosen to
 * run yet is not a defect.
 *
 * CORRECTED 2026-11-12: the last clause read *"when `enforce` not having run is the refusal
 * logic working correctly"*. `enforce` HAS run — nine roles written and reverted on
 * 2026-11-11 (`d538cb32`) — so that example inverted, and it was also the wrong reason even
 * on its own terms: a dashed marker means "never exercised", which is not the same as "a
 * guard declined". The rationale is restated without naming a stage, because any stage named
 * here duplicates a `proof.state` that lives in `STAGE_ACTS` and will drift from it.
 *
 * NOTE, measured 2026-11-12: all four AWS-reaching acts now carry `state: 'exercised'`, so
 * the dashed arm below currently renders for NOTHING. It is kept rather than deleted — it is
 * the correct rendering for the next act added to the table, and `proof.state` is a declared
 * historical fact, so a new entry legitimately starts at `'never'`.
 *
 * Keyed off `proof.state`, so it cannot disagree with the sentence above the rail.
 */
const AWS_MARKER_CLASS: Record<string, string> = Object.fromEntries(
  LOOP_STAGES.map((s) => [
    s,
    STAGE_ACTS[s].proof?.state === 'never'
      ? 'border-dashed border-slate-400 bg-slate-50 text-slate-500'
      : 'border-amber-300 bg-amber-50 text-amber-800',
  ]),
);

/**
 * The marker's tooltip: what the act reaches, AND whether it has ever done so.
 *
 * Both in one string because they are read together — "calls iam:PutRolePolicy" and "has
 * never run" are each misleading alone. The reach comes from `reachLabel`, the proof from
 * `STAGE_ACTS[...].proof`, so neither is restated here.
 */
function awsMarkerTitle(stage: LoopStage): string {
  const reach = reachLabel(stage) ?? '';
  const proof = STAGE_ACTS[stage].proof;
  if (proof === null) return reach;
  return proof.state === 'exercised'
    ? `${reach}\n\nHAS RUN against this account (${proof.on}). Evidence: ${proof.evidence}`
    : `${reach}\n\nHAS NEVER RUN against this account. ${proof.why}`;
}

// `break` SAYS "not in effect", changed from "not built" 2026-11-11. The tone is reachable
// from TWO stages with different causes -- `enforce`, whose control is built and refusing,
// and `schedule`, whose cadence can be genuinely absent -- so the shared word has to be
// true of both. "Not in effect" is; "not built" was false for one of them.
// IT MUST STAY EQUAL TO `enforceStage().countLabel`, or the duplicate-suppression check
// below stops matching and node 7 prints two different strings saying the same thing.
const RAIL_STATUS: Record<BoardTone, string> = {
  break: 'not in effect',
  present: 'to act on',
  unknown: 'not measured',
  clear: 'clear',
};

const NODE_BADGE: Record<BoardTone, string> = {
  break: 'bg-rose-600 text-white',
  present: 'bg-rose-600 text-white',
  unknown: 'bg-slate-400 text-white',
  clear: 'bg-emerald-600 text-white',
};

/**
 * ONE STAGE THAT HAS SOMETHING TO SAY — a finding about it, or a state worth reading.
 *
 * A ROW, NOT A CARD, and that is the fix for the height imbalance. The old grid gave every
 * stage an equal box, so `schedule`'s 65-word state set the row height for two stages that
 * had one line each. A row is as tall as its own content.
 *
 * The long state text stays RENDERED rather than moving to a tooltip: on this account
 * `schedule`'s state is the finding (a cadence IS configured and deliberately OFF, and why
 * that is the correct posture), and it is the kind of sentence that stops someone filing a
 * defect against a deliberate configuration. What moved to the tooltip is the DEFINITION
 * and the METHOD, which are reference.
 */
function StageDetailRow({
  stage, onSelectStage, onAct,
}: {
  stage: BoardStage;
  onSelectStage?: (stage: string) => void;
  onAct?: (target: AttentionTarget) => void;
}) {
  const { view } = stage;
  return (
    <div className={`rounded-lg border p-3 ${TONE_CLASS[stage.tone]}`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <span className="flex items-center gap-1.5 min-w-0">
          <span
            className={`w-4 h-4 rounded-full grid place-items-center text-[9px] font-bold shrink-0 ${
              NODE_BADGE[stage.tone]
            }`}
          >
            {stage.position}
          </span>
          <Icon
            name={view.icon}
            className={`w-3.5 h-3.5 shrink-0 ${
              stage.tone === 'break' ? 'text-rose-600' : 'text-slate-500'
            }`}
          />
          <span
            className="text-[11px] font-semibold text-slate-800 cursor-help"
            title={stageTooltip(view)}
          >
            {view.label}
          </span>
          {view.countLabel !== null && (
            <span className="text-[11px] font-semibold tabular-nums text-slate-700">
              {view.countLabel}
            </span>
          )}
        </span>
        <span className="flex items-center gap-2 shrink-0">
          {/* ── WHAT THIS STAGE'S ACT REACHES, ADDED 2026-11-10 ──────────────────────────
              User framing: *"ensuring that we can actually interact with our AWS services
              via AVA Govern"*. The answer differs per stage and was invisible: stage 1
              calls `scheduler:UpdateSchedule` and really does start a recurring bill, while
              stage 5 writes a row to AVA's own DynamoDB and changes nothing in Bedrock. A
              reader who records an approval and sees it succeed could reasonably believe the
              model is now restricted. It is not.

              `stageActDerive` HAS CARRIED THIS DISTINCTION AND RENDERED NONE OF IT. The
              whole registry was terminal - `stageActSentence` had no component consumer at
              all, so a capability table nothing displayed. Found by grepping the built
              bundle for its own strings and getting zero. This chip is that fix. */}
          {REACH_CHIP[stage.view.stage] !== null && (
            <span
              className={`text-[9px] px-1.5 py-0.5 rounded border cursor-help ${
                REACH_CHIP[stage.view.stage]!.cls
              }`}
              title={reachLabel(stage.view.stage) ?? undefined}
            >
              {REACH_CHIP[stage.view.stage]!.label}
            </span>
          )}
          <span className={`text-[9px] px-1.5 py-0.5 rounded ${HEALTH_PILL[view.health]}`}>
            {HEALTH_LABEL[view.health]}
          </span>
          {view.selectable && onSelectStage && (
            <button
              type="button"
              onClick={() => onSelectStage(view.stage)}
              className="text-[10px] text-blue-600 inline-flex items-center gap-1 hover:underline"
            >
              {view.ctaLabel}
              <Icon name="arrow-right" className="w-3 h-3" />
            </button>
          )}
        </span>
      </div>

      <div className="text-[10px] text-slate-600 mt-1.5 leading-snug">{view.state}</div>

      {stage.findings.length > 0 && (
        <ul className="mt-2 pt-2 border-t border-slate-200/70 space-y-1.5">
          {stage.findings.map((item) => (
            <BoardFinding key={item.key} item={item} onAct={onAct} />
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Which stages get a detail row. See `FlowRail`'s docblock for why this is proportional.
 *
 * `health !== 'measured'` is in the predicate deliberately: a stage whose state IS the
 * finding carries no `AttentionItem`, so a findings-only predicate would hide it. On this
 * account that is `schedule` (off_by_design) and `enforce` (broken).
 */
function needsDetailRow(s: BoardStage): boolean {
  return s.findings.length > 0 || s.view.health !== 'measured';
}

/**
 * THE FLOW RAIL — seven numbered nodes, left to right, with the drop ON THE CONNECTOR.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THE GRID OF CARDS WAS REPLACED, measured on the rendered page 2026-11-09
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The first version of the board rendered six equal cards in a `lg:grid-cols-3` grid. It
 * fixed the right problem — the findings reached the stages that produced them — and then
 * read as six unrelated tiles. The user, shown it: *"enhancing the pipleine user
 * experience, also look at the UI layout on the overview page, we neet to improve that"*.
 * Four concrete defects, all visible in a screenshot rather than inferred:
 *
 *   1. THE SCHEDULE CARD WAS ~2x THE HEIGHT OF ITS SIBLINGS. Its `state` is ~65 words (the
 *      cadence is configured and deliberately OFF, and why that is correct), against
 *      one-liners elsewhere. In a fixed grid that one card set the row height for three.
 *   2. NO FLOW. A pipeline whose whole point is that models fall out between stages was
 *      drawn as a grid with no direction and no connection between adjacent steps.
 *   3. THE DROP WAS INSIDE THE WRONG BOX. `-5` and `-19` are facts ABOUT A TRANSITION, and
 *      they were rendered as small amber text inside the destination card — so the one
 *      number that is about two stages sat in one of them.
 *   4. THE STEP NUMBER WAS A TINY GREY DIGIT before the icon, i.e. the thing that makes it
 *      a sequence was the least visible thing on the card.
 *
 * ── WHAT THIS RENDERS INSTEAD ─────────────────────────────────────────────────────────────
 * One rail. A numbered node per stage with its count, and a CONNECTOR between each adjacent
 * pair carrying the drop. The connector is where a drop belongs: it is the only element on
 * the screen that is about two stages at once.
 *
 * ── AND WHY THE DETAIL IS PROPORTIONAL RATHER THAN ONE CARD PER STAGE ─────────────────────
 * Below the rail, a stage gets an expanded row only when it has something to say: a finding
 * about it, or a health that is not `measured`. Six of seven qualify on this account and
 * `submit` does not, which is the correct outcome — a stage that measured cleanly and has no
 * finding has nothing for an operator to do, and giving it an equal card said otherwise.
 *
 * THE RULE THAT KEEPS THAT HONEST: `health !== 'measured'` is in the predicate, not just
 * "has a finding". `schedule` carries no finding and is `off_by_design` — its STATE is the
 * finding ("a cadence IS configured and is deliberately OFF"), and a predicate that only
 * looked for findings would have hidden it. `unknown` and `broken` qualify for the same
 * reason: a read that did not answer must not be indistinguishable from a clean one.
 */
function FlowRail({
  board, onSelectStage,
}: {
  board: LifecycleBoard;
  onSelectStage?: (stage: string) => void;
}) {
  return (
    <div className="flex items-stretch overflow-x-auto pb-1 -mx-1 px-1">
      {board.stages.map((s, i) => (
        <Fragment key={s.view.stage}>
          {i > 0 && (
            /* THE CONNECTOR. It owns the drop, because the drop is the only fact on this
               screen that is about two stages at once. A null drop renders the line and NO
               number -- not a dash, which would read as "none fell out". */
            <div className="flex flex-col items-center justify-center shrink-0 w-6 sm:w-9">
              <div className="w-full flex items-center">
                <div className="h-px flex-1 bg-slate-300" />
                <Icon name="chevron-right" className="w-3 h-3 text-slate-300 shrink-0" />
              </div>
              {s.dropFromPrevious !== null && s.dropFromPrevious > 0 && (
                <span
                  className="mt-0.5 text-[10px] font-medium text-amber-700 tabular-nums cursor-help"
                  title={`${s.dropFromPrevious} model(s) counted at ${board.stages[i - 1].view.label} are not counted at ${s.view.label}. Both stages answered, so this subtraction is measured rather than inferred.`}
                >
                  -{s.dropFromPrevious}
                </span>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => onSelectStage?.(s.view.stage)}
            disabled={!s.view.selectable || !onSelectStage}
            title={stageTooltip(s.view)}
            className={`shrink-0 w-[84px] sm:w-[104px] rounded-lg border p-2 text-left transition-shadow ${
              NODE_CLASS[s.tone]
            } ${s.view.selectable && onSelectStage ? 'hover:shadow-sm cursor-pointer' : 'cursor-help'}`}
          >
            <div className="flex items-center gap-1.5">
              {/* THE STEP NUMBER IS THE AFFORDANCE, so it is a filled marker rather than a
                  grey digit. It is what tells a reader this is step 4 of a sequence. */}
              <span
                className={`w-4 h-4 rounded-full grid place-items-center text-[9px] font-bold shrink-0 ${
                  NODE_BADGE[s.tone]
                }`}
              >
                {s.position}
              </span>
              <span className="text-[10px] font-semibold text-slate-700 truncate">
                {s.view.label}
              </span>
              {/* ── WHICH STAGES TOUCH AWS, ON THE RAIL, ADDED 2026-11-11 ─────────────────
                  MEASURED DEFECT, found by DRIVING the board rather than by any gate: the
                  heading one line above says "6 of 7 stages can act, and 4 of those change
                  AWS", and a reader could locate exactly ONE of those four. The
                  `REACH_CHIP` added 2026-11-10 lives in `StageDetailRow`, which is
                  filtered by `!isBreak && needsDetailRow(s)` at the call site -- so it is
                  structurally unreachable for precisely the three acts whose reach is
                  PURELY `aws`:
                    · `submit`   measured and finding-free, so no detail row (correctly)
                    · `enforce`  `isBreak`, so the break card renders it instead
                    · `schedule` rendered by its own automation panel
                  `operate` was the only one visible, and only because its reach is `both`.
                  So the module's answer to the user's own question -- *"ensuring that we
                  can actually interact with our AWS services via AVA Govern"* -- was the
                  one part of the act lens that did not reach the screen. Counting
                  "changes AWS" in the rendered DOM returned ZERO.

                  THE RAIL IS THE FIX RATHER THAN A FOURTH CHIP SITE because `FlowRail`
                  maps `board.stages` unconditionally: every stage is always here, so a
                  marker placed here cannot be filtered out by a predicate about findings
                  or health. The detail-row chip stays -- it carries the full `records only`
                  / `changes AWS + records` wording where there is room for it. This is the
                  locator, not a second claim.

                  It says `AWS` and not `changes AWS` because the node is 84-104px wide;
                  the full sentence is in the `title`, which is where this file already
                  puts anything that does not fit. */}
              {REACH_TOUCHES_AWS[s.view.stage] && (
                <span
                  className={`shrink-0 text-[8px] font-bold px-1 py-px rounded border cursor-help ${
                    AWS_MARKER_CLASS[s.view.stage]
                  }`}
                  title={awsMarkerTitle(s.view.stage)}
                >
                  AWS
                </span>
              )}
            </div>
            <div className="mt-1 flex items-baseline gap-1">
              {/* A LABEL-BEARING STAGE SHOWS ITS LABEL, NOT AN EM-DASH.
                  My first version rendered `—` here whenever `countLabel` was set, and that
                  was wrong in the module's most-repeated direction: an em-dash in a count
                  slot reads as "no data", while `schedule` ANSWERED and published a cron
                  expression. Truncated because a cron does not fit in 120px; the detail row
                  below carries it in full, and the node's `title=` has the whole state. */}
              {s.view.countLabel !== null ? (
                <span className="text-[10px] font-semibold text-slate-700 truncate">
                  {s.view.countLabel}
                </span>
              ) : (
                <span
                  className={`tabular-nums font-semibold ${
                    isMeasured(s.view.count)
                      ? 'text-base text-slate-900'
                      : 'text-[11px] text-slate-400 italic'
                  }`}
                >
                  {formatCount(s.view.count)}
                </span>
              )}
              {s.view.countLabel === null
                && isMeasured(s.view.count)
                && isMeasured(s.view.denominator) && (
                <span className="text-[9px] text-slate-500 tabular-nums">
                  /{formatCount(s.view.denominator)}
                </span>
              )}
            </div>
            {/* The ONE signal a reader scanning the rail needs: does this step have
                something on it. A count alone cannot say so -- `0 failed the gate` is a
                clean result and `8 in production` is the finding.
                SUPPRESSED WHEN IT WOULD REPEAT THE SLOT ABOVE. Measured on the rendered
                page: node 7 printed "not built" TWICE, because `enforce`'s `countLabel`
                was "not built" and the break arm said the same words. Both strings moved
                to "not in effect" on 2026-11-11 and they are still EQUAL, so this check
                still fires. Compared rather than special-cased on the stage name, so any
                future label that collides is caught the same way. */}
            <div className="mt-1 text-[9px] leading-tight">
              {s.view.countLabel?.trim().toLowerCase() === RAIL_STATUS[s.tone].toLowerCase() ? (
                /* The slot above already says it. An empty div keeps the node heights
                   aligned, which is what makes the rail read as one row. */
                <span className="invisible">·</span>
              ) : s.tone === 'break' ? (
                <span className="font-semibold text-rose-700">{RAIL_STATUS.break}</span>
              ) : s.tone === 'present' ? (
                <span className="font-semibold text-rose-700">
                  {s.findings.length} to act on
                </span>
              ) : s.tone === 'unknown' ? (
                <span className="text-slate-500">{RAIL_STATUS.unknown}</span>
              ) : (
                <span className="text-emerald-700">{RAIL_STATUS.clear}</span>
              )}
            </div>
          </button>
        </Fragment>
      ))}
    </div>
  );
}

export interface ModelLoopViewProps {
  /** Wired by the lead to `?stage=`. A URL may PRESELECT; a URL may never ACT. */
  onSelectStage?: (stage: string) => void;
  /**
   * Turns a finding's DESTINATION into a navigation. Resolved by the lead, which owns the
   * three navigators — this view never constructs one, so the board cannot invent a fourth
   * way to address a model. Omitted => the findings render without acts rather than with
   * dead buttons.
   */
  onAct?: (target: AttentionTarget) => void;
}

export default function ModelLoopView({ onSelectStage, onAct }: ModelLoopViewProps) {
  const d = useModelControlLoop();

  // The cadence lives on its own endpoint and has no client const (api/client.ts is owned
  // elsewhere). It is fetched independently and NEVER blocks the spine: a dead cadence
  // read must leave the cadence UNKNOWN, not leave the page empty.
  const [automation, setAutomation] = useState<LoopAutomationPayload | null>(null);
  const [automationDone, setAutomationDone] = useState(false);

  useEffect(() => {
    let active = true;
    apiClient
      .get<LoopAutomationPayload>('/api/v1/govern/evals/automation')
      // `live` false means the schedule read itself did not answer, so the payload carries
      // no cadence. Dropping it here is what makes the tile render UNKNOWN rather than a
      // verdict pulled from fields nothing measured.
      .then((r) => { if (active) setAutomation(r.data?.live ? r.data : null); })
      .catch(() => { if (active) setAutomation(null); })
      .finally(() => { if (active) setAutomationDone(true); });
    return () => { active = false; };
  }, []);

  const automationMeasured = automation !== null;

  const stages = useMemo(
    () => loopStages({
      onboarding: d.onboarding,
      spineMeasured: d.spineMeasured,
      automation,
      automationMeasured,
    }),
    [d.onboarding, d.spineMeasured, automation, automationMeasured],
  );

  const drop = useMemo(
    () => dropOff(d.onboarding, d.spineMeasured),
    [d.onboarding, d.spineMeasured],
  );
  const unanswered = useMemo(
    () => unansweredReads({
      spineMeasured: d.spineMeasured,
      driftMeasured: d.driftMeasured,
      dependenciesMeasured: d.dependenciesMeasured,
      automationMeasured,
    }),
    [d.spineMeasured, d.driftMeasured, d.dependenciesMeasured, automationMeasured],
  );
  const provenanceLines = useMemo(
    () => policyProvenanceLines(d.onboarding?.thresholds, automation),
    [d.onboarding, automation],
  );
  /**
   * THE BOARD: the seven stages, each carrying the findings that are about it.
   *
   * `attentionItems` is invoked here over `d.onboarding`, which is the SAME response
   * `ModelGovernanceFindings` reads. That is one derive called twice, not two predicates —
   * materially different from the four-populations defect this module spent November
   * fixing, where two code paths each decided for themselves what a finding was. There is
   * one definition of every finding and it lives in `modelOnboardingDerive.ts`.
   *
   * `nowMs` is frozen at mount rather than read per render: the sunset countdowns are whole
   * days, and a clock that advances between two renders would let two cards on one screen
   * disagree about how many days are left.
   */
  const nowMs = useMemo(() => Date.now(), []);
  const board = useMemo(
    () => lifecycleBoard(stages, attentionItems(d.onboarding, nowMs)),
    [stages, d.onboarding, nowMs],
  );


  const staleDrift = staleDriftExplanation(automation);
  const tone = automationMeasured ? cadenceTone(automation.cadence_status) : 'unknown';
  // The seventh stage, pulled out of the array rather than re-derived, so its wording and
  // its health come from the one place the gate tests. Found BY `isBreak`, not by position
  // and not by the literal 'enforce': `stages[stages.length - 1]` would silently render
  // some other stage's text in the severed panel if the order ever changed, and spelling
  // the name here would be a second definition of which stage is the broken one. The
  // fallback keeps the panel rendering if the spine read never produced a seventh stage.
  const enforceView = stages.find((s) => s.stage === 'enforce') ?? enforceStage();

  /**
   * The board's own view of the break, so the severed panel's number and label come from
   * the same join as every other card rather than from a second lookup. Falls back to a
   * synthesised stage when the spine produced no seventh entry — the panel must render
   * even then, because "the loop does not close" is true regardless of whether the read
   * that would have counted it answered.
   */
  const breakStage: BoardStage = board.stages.find((s) => s.view.isBreak) ?? {
    view: enforceView,
    position: board.totalStages,
    findings: [],
    tone: 'break',
    dropFromPrevious: null,
  };

  if (d.loading) {
    return (
      <div className={`${CARD} p-8 text-center`}>
        <Icon name="spinner" className="w-5 h-5 text-slate-400 animate-spin mx-auto" />
        {/* The visible half names the read that is outstanding, which is the only thing a
            reader can act on. WHY the screen is empty is a justification of a design
            choice -- reference, not a finding -- so it is on hover. The dotted
            `cursor-help` underline is this module's signal that a short line has a longer
            statement behind it (ModelDriftPanel.tsx:561). */}
        <span
          className="text-xs text-slate-500 mt-2 inline-block cursor-help underline decoration-dotted"
          title={
            'Nothing on this page is rendered until the model list answers — a count over '
            + 'an unknown list is worse than no count.'
          }
        >
          Reading the model list…
        </span>
      </div>
    );
  }

  if (d.error || !d.onboarding) {
    return (
      <div className={`${CARD} p-6 border-rose-200/70`}>
        {/* ONE PARAGRAPH, NOT TWO, AND NOTHING MOVED OFF SCREEN. The error string and the
            failed-read-vs-empty-estate distinction were two stacked paragraphs answering
            one question, and `subtitle` is already this file's channel for a finding. The
            distinction is load-bearing -- "we could not look" is not "there is nothing
            there" -- so it stays RENDERED rather than going to a tooltip, which is why
            this one is a consolidation and not a relocation. */}
        <SectionHeading
          icon="exclamation-triangle"
          title="The model list could not be loaded"
          subtitle={
            `${d.error ?? 'GET /govern/models/onboarding did not answer.'}`
            + ' This is a failed read, not an empty estate: every number on this page is'
            + ' drawn against that list, so none of them is shown.'
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* ══════════════════════════════════════════════════════════════════════════════
          THE LIFECYCLE BOARD — one structure where there were two, and the stages own
          the findings.

          WHAT THIS REPLACED, and why the old arrangement was defensible until it wasn't.
          Two cards stood here: "From candidate to production" (a five-row proportional
          funnel) and a COLLAPSED "How a model gets governed" holding the seven stage
          cards. The collapse was argued for, on this line, and the argument was right at
          the time: 678px of definitions, second on the page, teaching before telling.

          That argument holds for a stage card carrying only a DEFINITION. It stops
          holding once the stage carries the finding that belongs to it. So the join came
          first (`modelLifecycleBoard.ts`) and the card is open now: every stage renders
          its own measured count and the findings whose subject is that stage, with the
          definition and the method on hover where this module puts a method.

          THE FUNNEL BARS ARE GONE, DELIBERATELY. They drew 135 / 133 / 25 / 25 / 1 / 8 as
          proportional rows; the board publishes the same six numbers as stage counts. One
          population rendered twice on one screen is the defect this module spent November
          fixing, and the funnel's own docblock said the same thing about its banner. What
          the funnel knew that the board did not — the drop BETWEEN two stages — is now
          `dropFromPrevious`, computed only where both sides answered.

          WHAT WAS KEPT RATHER THAN DELETED: the floor caveat below (it qualifies these
          stage counts, so it belongs on the card that renders them) and the severed
          enforce panel at full weight. What was dropped is the "steps excluded from the
          chart" list, which named unmeasured steps because a bar could not show them —
          each stage card now carries its own `unknown` health pill and its own state
          sentence, so the naming happens per stage instead of in a footnote.
          ══════════════════════════════════════════════════════════════════════════════ */}
      <div className={`${CARD} p-5`}>
        <SectionHeading
          icon="arrow-path"
          title="The model pipeline"
          subtitle={
            isMeasured(drop.total)
              ? `${formatCount(drop.total)} models, counted once · `
                + `${board.answeredStages} of ${board.totalStages} reads answered`
              : 'The model list did not answer, so no stage is counted.'
          }
          /* The verdict sentence stays reachable from the heading it belongs to rather
             than being printed as a banner: the merged card above publishes the same two
             counts. `dropOff` is untouched and both arms of `sentence` are still
             value-gated at test_model_loop_derive.test.ts. */
          titleTooltip={
            drop.sentence
            ?? `Approval against production: ${CANNOT_TELL}. One of the two reads did not `
              + 'answer, so no claim is made in either direction — saying "approvals cover '
              + 'production" from an unread approval store would be the flattering half of '
              + 'that guess.'
          }
          right={
            <LiveDataBadge
              live={d.spineMeasured}
              source={d.onboarding.source}
              detail={d.onboarding.note ?? undefined}
            />
          }
        />

        {/* ── THE PIPELINE'S OWN ACT CAPABILITY, ON SCREEN AT LAST ────────────────────────
            `stageActSentence()` has existed since 2026-11-10 and had NO COMPONENT CONSUMER
            until this line. The registry behind it described which stages can write, and
            nothing displayed it - found by grepping the built bundle for its own strings
            and getting zero, which is the same terminal-field defect this repo has recorded
            elsewhere (a derive whose output reaches no surface proves nothing).

            It now states both halves, because the second is the one a governance programme
            is planned on: how many stages can act, and how many of those actually change
            AWS rather than recording a decision in AVA's own store. The per-stage chips
            below carry which is which. */}
        <div
          className="text-[10px] text-slate-600 mt-2 cursor-help"
          title="An act that changes AWS calls a named AWS API and has a consequence in the account. An act that records only writes a row in AVA's own store: it is a durable decision and an audit record, and the model behaves exactly as it did before. Both are useful; believing the second is the first is not."
        >
          {stageActSentence()}
        </div>

        {/* ── AND HOW MANY OF THOSE HAVE ACTUALLY RUN, ADDED 2026-11-11 ──────────────────
            The line above says what the acts WOULD do. On its own it invites the reading
            that every named API is a demonstrated capability, and for one of the four it
            is not: `enforce` is built, ADMIN-reachable, and has never run once. The other
            three were each verified against AWS on 2026-11-11 by reading the resource
            back, not by trusting an apply response.

            WHY THIS IS A SEPARATE LINE rather than folded into the sentence above: "can
            act" is derived from the route table and is checkable; "has run" is a declared
            historical fact that no read can reproduce. Keeping them visually distinct
            keeps the weaker claim from borrowing the stronger one's authority. Each
            stage's evidence is in its rail marker tooltip. */}
        <div
          className="text-[10px] text-slate-600 mt-1 cursor-help"
          title="Declared, not derived: nothing in the account can show that an operator once clicked a control, so each act carries the dated command that verified its effect. Hover a stage's AWS marker for that evidence."
        >
          {actProofSentence()}
        </div>

        {/* ---- the evaluated stage is a FLOOR when jobs went unread ----
             MOVED HERE WITH THE COUNTS IT QUALIFIES. `evals_unscored` is INDEPENDENT of
             `evals_measured`: the leaderboard answered and separately could not read N
             completed jobs' S3 output before its own deadline. Those models are
             indistinguishable below from never-evaluated ones, so Score, Gate and every
             verdict count are floors.

             Found by driving this screen on 2026-11-03: the Evaluated rung read 25, then
             22, then 25 again across cold loads with all four measured flags true.
             Rendered as a caveat rather than a failure because the read DID work — and
             ABOVE the stages, so the numbers are qualified before they are read. */}
        {(d.onboarding.evals_unscored ?? 0) > 0 && (
          <div className="rounded-lg border border-amber-300/70 bg-amber-50 p-3 mb-4">
            <div className="flex items-center gap-1.5 mb-1">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600" />
              <span className="text-[11px] font-semibold text-amber-900">
                The scored counts below are floors
              </span>
            </div>
            <p className="text-[11px] text-amber-900 leading-snug">
              {d.onboarding.evals_unscored} of {d.onboarding.evals_completed_total}{' '}
              completed evaluation job(s) could not be read before the leaderboard&rsquo;s
              deadline, so their metrics are UNKNOWN rather than zero and the models they
              cover appear here as not-evaluated. Score, Gate and every verdict count are
              therefore floors. Re-loading reads more of them.
            </p>
          </div>
        )}

        {/* The six observing stages. The seventh is below, severed, because it does not
            exist — rendering it as a seventh equal card would make the module's largest
            finding the quietest thing on the screen. Filtered on `isBreak`, which the
            derive owns, rather than on the name 'enforce' spelled here. */}
        {/* THE RAIL: all seven stages, in order, with the drop on each connector. The
            break is ON the rail -- a reader must see that the sequence ends in a step that
            does not exist -- and ALSO below, severed, because it is the module's largest
            finding and a 120px node cannot carry it. */}
        <FlowRail board={board} onSelectStage={onSelectStage} />

        {/* AND THE DETAIL, proportional: a row only for a stage with a finding or a health
            that is not `measured`. `submit` qualifies for neither on this account, which
            is the right outcome -- a stage that measured cleanly has nothing to act on,
            and the old grid gave it an equal card that said otherwise. */}
        <div className="mt-3 space-y-2">
          {board.stages.filter((s) => !s.view.isBreak && needsDetailRow(s)).map((s) => (
            <StageDetailRow
              key={s.view.stage}
              stage={s}
              onSelectStage={onSelectStage}
              onAct={onAct}
            />
          ))}
        </div>

        {/* The break. Its own severed panel so it cannot read as a sixth-and-a-half stage
            that merely needs filling in. */}
        <div className="mt-3 flex items-center gap-2">
          <div className="flex-1 border-t-2 border-dashed border-rose-300" />
          <span className="text-[10px] font-semibold text-rose-600 uppercase tracking-wide">
            the loop does not close
          </span>
          <div className="flex-1 border-t-2 border-dashed border-rose-300" />
        </div>

        <div className="mt-3 rounded-lg border-2 border-dashed border-rose-300 bg-rose-50/60 p-4">
          <div className="flex items-start gap-2">
            <Icon name="shield-exclamation" className="w-5 h-5 text-rose-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h4 className="text-sm font-semibold text-rose-800">
                  {breakStage.position}. {breakStage.view.label} — {ENFORCE_GAP.verdict}
                </h4>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">
                  nothing attached
                </span>
              </div>
              {/* FULL WEIGHT, both of them. The loop not closing is this module's largest
                  finding; only the METHOD is one click away. */}
              <p className="text-xs text-rose-800 mt-1.5 leading-snug font-medium">
                {ENFORCE_GAP.what}
              </p>
              <p className="text-[11px] text-slate-700 mt-2 leading-snug">{ENFORCE_GAP.why}</p>
              {onSelectStage && (
                <button
                  type="button"
                  onClick={() => onSelectStage(breakStage.view.stage)}
                  className="mt-2 text-[11px] font-medium text-rose-700 inline-flex items-center gap-1 hover:underline"
                >
                  {breakStage.view.ctaLabel}
                  <Icon name="arrow-right" className="w-3 h-3" />
                </button>
              )}
              <details className="mt-2">
                <summary
                  className="cursor-pointer list-none inline-flex items-center gap-1 text-[10px] text-slate-500"
                  title={ENFORCE_GAP.method}
                >
                  <Icon name="information-circle" className="w-3 h-3 shrink-0" />
                  <span className="font-medium text-slate-600">Method</span>
                  <span className="text-slate-400">· click to expand</span>
                </summary>
                <div className="text-[10px] text-slate-500 mt-1.5 leading-snug">
                  {ENFORCE_GAP.method}
                </div>
              </details>
            </div>
          </div>
        </div>

        {/* NO COST BLOCK HERE, AND THAT IS A DECISION. `evaluated_unused` is the one
            finding that is not about a stage - those models completed the loop and then
            nothing invoked them - so it stays on the findings card above, directly over
            the 17-row table a promote-or-retire decision is actually taken on. Splitting a
            row from its own evidence is the worse IA, and the board is only worth having
            while six stages fit on one screen. `board.notStageFindings` names the keys
            this surface declines, and the gate pairs that list against both render sites
            so a finding cannot fall between the two. */}
        {/* THE UNPLACED GUARD, RENDERED. `unplaced` is always empty — `FINDING_SLOT` is
            total over `AttentionKey` — so this arm is unreachable through the type system
            and reachable only if a backend starts publishing a finding this frontend has
            not been taught. It renders rather than being dropped because a field no
            surface shows is a field nobody can act on, which is the terminal-field defect
            this repo has hit before. A silent `.filter()` here would show a clean board
            over an incomplete truth. */}
        {board.unplaced.length > 0 && (
          <div className="mt-3 rounded-lg border border-amber-300/70 bg-amber-50 p-2.5">
            <div className="text-[11px] font-semibold text-amber-900">
              {board.unplaced.length} finding(s) could not be placed on a stage
            </div>
            <div className="text-[10px] text-amber-900 mt-1 leading-snug">
              {board.unplaced.join(', ')} — the model list published a finding this screen
              has no stage for, so it is NAMED here rather than dropped. The board below is
              incomplete until it is mapped.
            </div>
          </div>
        )}
      </div>


      {/* ── the schedule — COLLAPSED, WITH ITS STATE ON THE SUMMARY ─────────────────
           320px of state, and a reader who arrives to find out what is wrong does not
           arrive for it. WHAT MATTERS IS THE STATE, not the four facts behind it, and the
           state is the tone pill on the summary line: enabled, configured-but-disabled
           (the correct posture here, and sky rather than rose for that reason), never
           built, or unmeasured. All four stay distinguishable while the card is shut.
           Heading was "The cadence — configured and deliberately off" before 2026-11-04:
           scheduler jargon, and it carried the on/off state the pill already shows. */}
      <details className={CARD}>
        <summary className="px-5 py-3 cursor-pointer flex items-start justify-between gap-3">
          <span className="flex items-start gap-2 min-w-0">
            <Icon name="calendar" className="w-4 h-4 text-slate-500 mt-0.5 shrink-0" />
            <span className="min-w-0">
              <span className="text-sm font-semibold text-slate-900 block">
                Automatic re-evaluation
              </span>
              <span className="text-[11px] text-slate-500 block mt-0.5">
                Whether models are re-checked on a schedule, and when it last ran.
              </span>
            </span>
          </span>
          <span className="shrink-0 flex items-center gap-2">
            <span className={`text-[10px] px-2 py-0.5 rounded border ${CADENCE_TONE_CLASS[tone]}`}>
              {automationDone ? CADENCE_TONE_LABEL[tone] : 'reading the schedule'}
            </span>
            <LiveDataBadge
              live={automationMeasured}
              source="scheduler:GetSchedule + states:*"
              detail={automation?.note ?? undefined}
            />
          </span>
        </summary>
        <div className="px-5 pb-5">
        {/* THE ACT FOR STAGE 1, added 2026-11-10. Until now this card could only REPORT
            the cadence: there was no scheduler write anywhere in the backend, and the IAM
            template granted GetSchedule only. Both are built, so the stage that reads the
            schedule is also the stage that sets it.

            MOUNTED INSIDE THE COLLAPSED CARD DELIBERATELY. The arm fetches on mount (one
            scheduler:GetSchedule plus one dataset read, measured 0.9s), and a closed
            details element does not mount its children - so arriving at the Pipeline tab
            still costs nothing for a reader who is not here to change the cadence. */}
        <CadenceApplyArm />
        <div className="h-3" />
        {!automationDone ? (
          /* A three-word transient status, not body copy. The summary line above already
             carries 'reading the schedule' as the in-flight tone, so this is a label. */
          <div className="text-xs text-slate-500 italic">Reading the schedule…</div>
        ) : !automationMeasured ? (
          <div className="rounded-lg border border-slate-200/60 bg-slate-50 p-3">
            <p className="text-xs text-slate-600 leading-snug">
              <span className="font-medium">Schedule: {NOT_MEASURED}.</span> The schedule read
              did not answer, so whether models are re-checked automatically is unknown. That is
              NOT the same as &ldquo;they are not&rdquo; — saying so would blame the estate for a
              permission or network problem, and turn an unmeasured control into a measured
              absence.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className={`rounded-lg border p-3 ${CADENCE_TONE_CLASS[tone]}`}>
              <div className="flex items-center gap-2 flex-wrap">
                <Icon
                  name={cadenceIsError(tone) ? 'exclamation-triangle' : 'pause-circle'}
                  className="w-4 h-4 shrink-0"
                />
                <span className="text-xs font-semibold">{CADENCE_TONE_LABEL[tone]}</span>
                {!cadenceIsError(tone) && tone === 'off_by_design' && (
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-white/70 border border-sky-200/60 text-sky-700">
                    this is the correct state
                  </span>
                )}
              </div>
              {/* `cadence_summary` IS NOT PRINTED HERE. It is the `state` of the schedule
                  stage card above (modelLoopDerive.ts:548), so rendering it again put the
                  same backend sentence on screen TWICE -- confirmed by measurement
                  2026-11-04, and it was one of the duplicated prose blocks that took this
                  tab to 1,249 prose words against a house median of 281.

                  Still reachable, not deleted: it rides in this strip's `title` alongside
                  the facts below, and the stage card shows it in full. The backend wrote
                  the one actionable sentence and a paraphrase here would be a second
                  implementation of its reasoning. */}
              <div
                className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[10px] text-slate-600 cursor-help"
                title={automation.cadence_summary}
              >
                <span>
                  Expression:{' '}
                  <code className="text-slate-700">
                    {automation.schedule.schedule_expression ?? NOT_MEASURED}
                  </code>{' '}
                  {automation.schedule.schedule_timezone ?? ''}
                </span>
                <span>
                  Will fire on its own:{' '}
                  <span className="font-medium">
                    {automation.will_fire === null || automation.will_fire === undefined
                      ? CANNOT_TELL
                      : automation.will_fire ? 'yes' : 'no'}
                  </span>
                </span>
                <span>
                  Target:{' '}
                  {automation.state_machine.read_ok
                    ? `${automation.state_machine.status ?? NOT_MEASURED} / ${
                      automation.state_machine.machine_type ?? NOT_MEASURED}`
                    : NOT_MEASURED}
                </span>
                <span>Region: {automation.region}</span>
              </div>
            </div>

            <div className="rounded-lg border border-slate-200/60 bg-slate-50 p-3">
              {/* THE BOUND IS METHOD, SO IT IS ON HOVER; THE NUMBER NEVER LEAVES THE
                  SCREEN. `executions.cap` and its `truncated` flag are still rendered as
                  VALUES in the row below this label, so the disclosure is a measurement a
                  reader can read, not a sentence they have to trust. Only the sentence
                  about the window moved. */}
              <div
                className="text-[10px] font-medium text-slate-600 mb-1 inline-block cursor-help underline decoration-dotted"
                title={
                  'Over a bounded, disclosed window: these are the most recent executions '
                  + 'up to the cap shown beside them, not every run that ever happened. A '
                  + 'TRUNCATED flag means the cap was reached, so the counts are floors.'
                }
              >
                Execution history
              </div>
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-slate-700">
                <span>
                  Examined:{' '}
                  <span className="tabular-nums font-medium">
                    {formatCount(automation.executions.examined)}
                  </span>{' '}
                  <span className="text-slate-500">
                    (cap {automation.executions.cap}, a chosen bound
                    {automation.executions.truncated ? ', TRUNCATED' : ''})
                  </span>
                </span>
                <span>
                  Succeeded:{' '}
                  <span className="tabular-nums font-medium">
                    {formatCount(automation.executions.succeeded)}
                  </span>
                </span>
                <span>
                  Failed:{' '}
                  <span className="tabular-nums font-medium">
                    {formatCount(automation.executions.failed)}
                  </span>
                </span>
              </div>
              <p className="text-[10px] text-slate-500 mt-1.5 leading-snug">
                {/* ── "NEVER RUN" HAS TWO CAUSES AND THEY ARE OPPOSITE ────────────────
                    CORRECTED 2026-11-11. This branch rendered one sentence for both:
                    "The loop has never run. That is not an error and not a failure: the
                    schedule exists and has never been enabled." The second clause was an
                    ASSERTION ABOUT STATE that nothing here checked, and it went false the
                    moment the cadence was enabled (`a3f6c49b`). Measured today:
                    `scheduler:GetSchedule` reports State=ENABLED, enabled 2026-11-10
                    20:11 UTC, `never_run: true` -- so this paragraph was explaining a
                    never-run away as expected, one line below a card reading "The cadence
                    is ENABLED". Self-contradictory, and the reassuring half was the
                    false one.

                    An enabled cadence that has never fired is PENDING, and the operator
                    question is "when", not "why not". A disabled one is a decision.
                    `cadence_status` is already on this response, so the branch is
                    measured rather than assumed -- and `unknown` gets its own arm,
                    because a status read that did not answer must not be reported as
                    either. */}
                {automation.executions.never_run === true
                  ? automation.cadence_status === 'enabled'
                    ? 'The loop has never run, and the schedule IS enabled — so the first '
                      + 'firing is still ahead of it. Nothing has failed and no point has '
                      + 'been produced yet: a drift series needs runs this has not made.'
                    : automation.cadence_status === 'disabled'
                      ? 'The loop has never run, and the schedule is disabled. That is a '
                        + 'decision, not a failure: every firing bills inference, so '
                        + 'disabled is the safe default.'
                      : 'The loop has never run. Whether the schedule is enabled could not '
                        + 'be read, so why it has not run is UNKNOWN — not "deliberately '
                        + 'off".'
                  : automation.executions.never_run === null ||
                    automation.executions.never_run === undefined
                    ? 'Whether this loop has ever run is unknown — the execution read did not ' +
                      'answer, and a 0 in "failed" there would be an all-clear over zero ' +
                      'measurements.'
                    : `Last execution: ${automation.executions.last_execution_at ?? NOT_MEASURED}` +
                      ` (${automation.executions.last_execution_status ?? NOT_MEASURED}).`}
              </p>
            </div>

            {staleDrift && (
              <div className="rounded-lg border border-sky-200/70 bg-sky-50/60 p-3">
                <div className="flex items-start gap-2">
                  <Icon name="information-circle" className="w-4 h-4 text-sky-600 mt-0.5 shrink-0" />
                  <div>
                    {/* BOTH LINES STAY RENDERED, as `div`s rather than paragraphs. The
                        first is this strip's own heading; the second is the backend's
                        `stale_drift_reason` VERBATIM, and its job is to stop someone
                        opening a defect against a deliberate configuration. A caveat you
                        must hover to find is one nobody reads first, which is the exception
                        the prose gate's docblock blesses for the per-alarm `limitation` in
                        `alarms/EolAlarmPlanPanel.tsx`. */}
                    <div className="text-[11px] font-medium text-sky-800">
                      A stale drift series is the EXPECTED consequence of this configuration —
                      not a bug to chase.
                    </div>
                    <div className="text-[11px] text-slate-700 mt-1 leading-snug">
                      {staleDrift}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
        </div>
      </details>

      {/* ── which reads did not answer, and what each costs ───────────────────────
           A WHOLE CARD ON THE HAPPY PATH IS NOISE. This used to render unconditionally,
           and on the common path -- all four sources answering, which is the live state --
           its entire content was a cheerful "All four sources answered". That is a card,
           a heading and two sentences spent saying nothing happened.

           Now: a one-line chip when everything answered, the full card only when a read
           DID fail, which is the case where it is a finding. Six of this file's seven
           SectionHeading sites rendered unconditionally; this was one of them.

           `unansweredReads` is unchanged and still returns every row with its
           `consequence` (gated at test_model_loop_derive.test.ts:1205-1232). */}
      {unanswered.length === 0 ? (
        <div
          className="text-[10px] text-slate-500 inline-flex items-center gap-1.5 cursor-help"
          title={
            'The population, the drift series, the dependency graph and the cadence are four '
            + 'independent reads. If one dies, every panel above still renders perfectly well '
            + 'and only this line says so.'
          }
        >
          <Icon name="check-circle" className="w-3.5 h-3.5 text-emerald-600" />
          All four reads answered
          {d.enriching && (
            <span className="inline-flex items-center gap-1 text-slate-400">
              <Icon name="spinner" className="w-3 h-3 animate-spin" />
              still arriving
            </span>
          )}
        </div>
      ) : (
        <div className={`${CARD} p-5`}>
          <SectionHeading
            icon="signal"
            title="A read did not answer"
            subtitle="Every panel above still renders perfectly well without it. Only this says so."
            right={
              d.enriching ? (
                <span className="text-[10px] text-slate-500 inline-flex items-center gap-1">
                  <Icon name="spinner" className="w-3 h-3 animate-spin" />
                  still arriving
                </span>
              ) : undefined
            }
          />
          <ul className="space-y-2">
            {unanswered.map((r) => (
              <li
                key={r.key}
                className="rounded-lg border border-slate-200/60 bg-slate-50 p-2.5 flex items-start gap-2"
              >
                <Icon name="exclamation-circle" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
                <div>
                  <span className="text-[11px] font-medium text-slate-700">
                    {r.label} — did not answer
                  </span>
                  {/* A `div`, and RENDERED rather than hovered. This card exists only when
                      a read failed, so it is never on the happy path, and the consequence
                      is the finding -- "we could not look" has to say what is therefore
                      unknown or the row is a shrug. `unansweredReads` is untouched and
                      still returns every row with its `consequence`. */}
                  <div className="text-[10px] text-slate-500 mt-0.5 leading-snug">
                    {r.consequence}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {!d.dependenciesMeasured && d.enriching && (
            /* THE TIMING IS REFERENCE, THE HONESTY IS A FINDING, so the sentence splits
               along that line: the cold/warm measurement goes to the tooltip and
               "unknown, never none" stays on screen. Hiding the second half would turn an
               outstanding read into an apparent absence of dependents, which is the one
               thing this line exists to prevent. */
            <div
              className="text-[10px] text-slate-500 mt-2 leading-snug italic inline-block cursor-help underline decoration-dotted"
              title={
                'Measured on this account: the dependency graph read is 213 seconds cold '
                + 'and 0.02s warm, so on a first load it legitimately has not arrived yet.'
              }
            >
              The dependency graph has not arrived yet — dependents are unknown, never
              &ldquo;none&rdquo;.
            </div>
          )}
        </div>
      )}

      {/* ── policy, rendered verbatim, never as a finding ─────────────────────────
           COLLAPSED, not deleted. Every line here is load-bearing -- a threshold a human
           chose must never read as something the system determined -- but it is REFERENCE:
           nobody arrives at this page to read it, and it was costing 137 words and 205px
           of the 4,390px landing. The count is on the summary so its presence is visible
           while closed, which is the shape at ModelDrawer.tsx:426.

           `provenanceLines` is untouched: `policyProvenanceLines` still returns every line
           and its gate (test_model_loop_derive.test.ts:1481) still passes. Shrink what you
           RENDER, never what the derive RETURNS. */}
      {provenanceLines.length > 0 && (
        <details className={CARD}>
          {/* THE "WHY VERBATIM" NOTE IS ON THIS SUMMARY'S OWN `title=`, not a paragraph
              inside the card. It explains the RULE the card follows rather than saying
              anything about this account, and it was costing a paragraph behind a card that
              is shut by default -- i.e. a reader who opened the card to read policy lines
              first had to read a paragraph about how policy lines are rendered. The lines
              themselves are untouched and every one the derive returns is still inside. */}
          <summary
            className="px-5 py-3 cursor-pointer flex items-center justify-between gap-3"
            title={
              'Reproduced word for word from the payloads that carry them. Paraphrasing a '
              + 'provenance line is how "chosen by an operator" becomes "the system '
              + 'determined".'
            }
          >
            <span className="flex items-center gap-2 min-w-0">
              <Icon name="scale" className="w-4 h-4 text-slate-500 shrink-0" />
              <span className="text-sm font-semibold text-slate-900">
                What on this page is POLICY, not measurement
              </span>
            </span>
            <span className="text-[10px] text-slate-500 shrink-0">
              {provenanceLines.length} statement{provenanceLines.length === 1 ? '' : 's'} ·
              click to expand
            </span>
          </summary>
          <div className="px-5 pb-5">
            <ul className="space-y-2">
              {provenanceLines.map((line) => (
                <li
                  key={line}
                  className="text-[11px] text-slate-600 leading-snug rounded-lg border border-slate-200/60 bg-slate-50 p-2.5"
                >
                  {line}
                </li>
              ))}
            </ul>
          </div>
        </details>
      )}
    </div>
  );
}
