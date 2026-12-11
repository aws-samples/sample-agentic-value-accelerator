/**
 * A RATCHET ON PROSE DENSITY IN THE MODEL MANAGEMENT MODULE.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS, measured not asserted
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * The user's words: *"there is so much text on the overview tab why are we so wordy now in
 * this module it should be very clear what we are trying to do"* and *"i would rather have
 * more sub components than just really long pages"*.
 *
 * Driven in a browser against the live app on 2026-11-04, `/govern/models?tab=overview`
 * measured **4,390px of scroll, 2,086 words, 284 lines**, of which 49 blocks of 12+ words
 * accounted for **1,249 words - 60% of the tab was explanatory paragraphs**.
 *
 * All nine core modules were measured the same way, same session, same running build:
 *
 *     module              scroll px   words   prose blocks   prose words
 *     audit                     974     388              9           276
 *     data                    1,970     405              6            97
 *     command-center          3,871   1,467             15           901
 *     finops                  4,074   1,134             10           319
 *     models / overview       4,390   2,086         *** 49 ***   *** 1,249 ***
 *     agents                  4,498   1,567              6           122
 *     fleet                   4,668   1,372             13           285
 *     compliance              6,921   1,760              2           137
 *     prompt-governance       7,547   2,007              9           239
 *
 * THE DISCRIMINATOR IS NOT SCROLL LENGTH. `compliance` is 6,921px - 58% TALLER than the
 * models overview - with **2** prose blocks instead of 49, and `prompt-governance` is
 * 7,547px with 9. The house style tolerates long pages freely when the length is DATA:
 * tables, rows, tiles. The models overview was long because of explanation.
 *
 * Median across the other eight: **9.5 prose blocks, 281 prose words**. The models
 * overview was 5.2x the median blocks and 4.4x the median words.
 *
 * ── THE ROOT CAUSE, so it is not repeated ───────────────────────────────────────────
 * This repo requires that a number carry its method, its denominator and its degrade arm.
 * That was satisfied by printing all three as body copy. **"Carry the method with the
 * number" does not mean "print the method next to the number."** The method must be
 * AVAILABLE and VERIFIABLE, not permanently visible. `title=` is this repo's first choice
 * and routinely carries 40-60 words.
 *
 * ── WHY A `<p>` COUNT IS THE RIGHT PROXY ────────────────────────────────────────────
 * Measured in the same session, and the spread is not subtle:
 *
 *     AgentRegistry.tsx        0 `<p>` in 2,845 lines
 *     FleetOverview.tsx        1 `<p>` in 3,153 lines
 *     ModelManagement.tsx     16 `<p>` in 2,791 lines
 *     ModelLoopView.tsx       26 `<p>` in 1,051 lines   <- the outlier, by an order of magnitude
 *
 * A `<p>` in a Govern component is almost always explanatory body copy; findings are
 * rendered as numbers, tiles, rows and badges. So the tag count tracks the thing the user
 * complained about, and unlike a word count it is cheap and stable to assert.
 *
 * ── HOW TO SATISFY THIS GATE WITHOUT WEAKENING AN HONESTY DISCLOSURE ────────────────
 * **Shrink what you RENDER, never what the derive RETURNS.** Every honesty string on this
 * surface comes from a pure derive function and is pinned THERE. Verified: there are zero
 * render-asserting gates anywhere in src/ - every gate reads component SOURCE and asserts
 * `toContain`. So moving a string from a `<p>` into a `title=`, or behind `<details>`,
 * keeps every gate green and loses nothing.
 *
 * Worked example of the trap, verified: deleting the thresholds row from
 * `onboarding/modelOnboardingDerive.ts` goes RED on
 * `test_model_onboarding_derive.test.ts:347` and `:401` (`disclosures()` must have length
 * 4) and `:394`. Rendering only 3 of the 4 is GREEN. Take the second path, always.
 *
 * ── RATCHET, NOT A TARGET ───────────────────────────────────────────────────────────
 * The ceilings below are the counts AS REDUCED on 2026-11-04. They may be lowered freely.
 * Raising one is a deliberate act that should be argued for in the commit message, which
 * is the entire point: the original 28 accumulated one reasonable-looking paragraph at a
 * time, and no single addition ever looked wrong.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { describe, it, expect } from 'vitest';

import { codeOnly } from './sourceText';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => readFileSync(resolve(GOVERN, ...p), 'utf8');

/**
 * Opening paragraph tags in CODE. `<p>` and `<p className=...`, nothing else.
 *
 * CORRECTED on first use. The first version counted over RAW source, so a comment that
 * merely MENTIONED a paragraph tag counted as a rendered paragraph — found immediately,
 * when a sibling agent's explanatory comment pushed `ModelManagement.tsx` from 16 to 17
 * and failed this gate for writing prose ABOUT prose. That is the same substring trap this
 * repo keeps paying for, reproduced inside the gate meant to police it.
 *
 * `codeOnly` is the shared helper (`sourceText.ts:48`) rather than a third local parser;
 * its own docblock discloses that it strips block comments and whole-line `//` but
 * deliberately leaves trailing `//` alone, because a trailing comment cannot be told from
 * the `//` in a URL without lexing string literals.
 */
function countParagraphs(src: string): number {
  return (codeOnly(src).match(/<p[ >]/g) ?? []).length;
}

/**
 * The ratchet. Each entry is a measured ceiling, not an aspiration.
 *
 * `ModelLoopView` is allowed the most because it is the loop diagram itself: each of its
 * seven stage cards legitimately renders ONE sentence of state, which is a finding about
 * this account rather than reference material.
 */
const CEILINGS: Array<{ file: string[]; max: number; note: string }> = [
  {
    file: ['loop', 'ModelLoopView.tsx'],
    max: 6,
    // LOWERED 25 -> 19 on 2026-11-04, which the docblock says is free and expected.
    // 6 came out with the exceptions card: two verdict banners whose sentence moved into
    // the funnel heading's `titleTooltip` (the same sentence is the subject of the merged
    // card above it, so printing it was paying for one verdict twice), the "no gap can be
    // computed" empty state, the ungoverned-row table's heading and predicate, and the
    // retirement queue's two. All six followed the content to `ModelManagement.tsx`
    // or to a tooltip; `dropOff`, `inversions`, `legacySunsets` and `ungovernedInProduction`
    // are untouched and still gated. Still the highest in Govern and still accepted for
    // the same reason: each of the seven stage cards renders ONE sentence of state, which
    // is a finding about this account rather than reference material.
    // LOWERED 19 -> 7 on 2026-11-09, AND THE OLD REASON WAS NOT ARITHMETIC.
    //
    // The note below used to end "each of the seven stage cards legitimately renders one
    // sentence of state, which is a finding" — offered as the justification for 19. It does
    // not justify 19, and an agent reducing the file spotted why: the stage card is a MAPPED
    // component, so its seven renders come from exactly ONE `<p>` tag in source. The
    // seven-cards argument was worth 1, not 19. The other 18 were never covered by the
    // reason printed beside them, which is how a ceiling drifts into being a record of
    // whatever was there rather than a claim about what should be.
    //
    // Measured 7 now, and each one is argued individually in the file's own docblock: the
    // per-card subtitle channel, the mapped stage state, the evaluated-rung FLOOR caveat
    // (a floor read as a total is this module's most repeated defect), `ENFORCE_GAP.what`
    // and `.why` at full weight, the schedule's did-not-answer arm, and the execution
    // history. Six more sentences left the screen entirely and six captions and
    // failure-arm consequences were retagged to `div` — disclosed as retags, not counted
    // as reductions.
    note: 'measured 7, down from 19 and 25 before that. The old ceiling\'s own reason '
      + 'covered one mapped tag, not nineteen; the seven kept are argued one at a time in '
      + 'the file docblock, led by the FLOOR caveat and the two ENFORCE_GAP fields',
  },
  {
    file: ['ModelManagement.tsx'],
    max: 10,
    // LOWERED 16 -> 12 on 2026-11-04 even though this file GAINED a card, which is the
    // interesting direction. The merged attention panel absorbed the exceptions card and
    // came out shorter than the one it replaced: the four disclosures went behind one
    // collapsed summary carrying their count, the cleared-but-idle table's caption became
    // the summary's `title=`, and every per-row explanation is a `title=` on the row.
    // `disclosures()` still returns all four and its inner rendering is unchanged, so all
    // ten assertions in test_model_dashboard_tab section 8 still hold.
    note: 'measured 12, down from 16 while absorbing a card',
  },
  {
    file: ['models', 'ModelRuntimeView.tsx'],
    max: 0,
    note: 'THE EXEMPLAR, and the point of the whole exercise: 570 JSX lines and 11 card '
      + 'shells carrying ZERO paragraphs. The 1,188px AWS deck moved here off the '
      + 'landing. A `<p>` appearing in a pure data deck is the regression that started all '
      + 'of this, so the ceiling is zero rather than small',
  },
  {
    file: ['loop', 'useModelControlLoop.ts'],
    max: 0,
    note: 'a hook renders nothing; a `<p>` here would be a category error',
  },
  {
    file: ['changes', 'ModelChangeTimeline.tsx'],
    max: 0,
    note: 'the model change register, added 2026-11-04 and enrolled at ZERO on arrival '
      + 'rather than at whatever it happened to measure. It is rows, badges and one '
      + 'collapsed `<details>` per row; every explanatory string on it lives in a `title=` '
      + 'or comes out of modelChangeDerive, where the gate on the derive keeps it alive. A '
      + 'new file is exactly how the module total gets sidestepped, so a new file enters '
      + 'this list in the same commit that creates it',
  },
  {
    file: ['onboarding', 'modelOnboardingDerive.ts'],
    max: 0,
    note: 'ENROLLED 2026-11-04, when it became the module\'s largest derive: it now holds '
      + '`attentionItems`, the one merged list the overview leads with, which means it '
      + 'holds every sentence those rows show. A derive renders nothing, so a `<p>` here '
      + 'would be a category error -- and more to the point, it is exactly where the 6 '
      + 'paragraphs that left `ModelLoopView` could have come back as rendered strings '
      + 'while both per-file ceilings and the module total stayed green. It was not on '
      + 'this list before, which was an omission: the list has to grow with the module or '
      + 'the total is not defending the page',
  },
  {
    file: ['changes', 'modelChangeDerive.ts'],
    max: 0,
    note: 'a derive renders nothing. Same category error as the hook above, and listed for '
      + 'the same reason: an honesty string that moved OUT of a paragraph must not be able '
      + 'to come back as one in the file it moved to',
  },
  // ── THE WRITE PATH, added 2026-11-04 and enrolled at ZERO on arrival. ──
  //
  // Four new files in one change is exactly the shape that sidesteps a module total, so
  // all four enter this list in the commit that creates them rather than at whatever they
  // happen to measure. The write surfaces are the WORST place for body copy: the text an
  // operator needs there is the method and the consequence, and a confirm screen that
  // scrolls is a confirm screen nobody reads to the end of.
  {
    file: ['writes', 'modelWriteDerive.ts'],
    max: 0,
    note: 'a derive renders nothing. It holds every sentence the two write drawers show, '
      + 'which is the point: a paragraph here would be a rendered string that escaped the '
      + 'tooltip it belongs in',
  },
  {
    file: ['writes', 'WritePlanReview.tsx'],
    max: 0,
    note: 'the shared plan / confirm / outcome panel. Rows, chips, one table, one '
      + 'collapsed block of literal bytes, and every explanation in a `title=`',
  },
  {
    file: ['writes', 'ModelDecommissionDrawer.tsx'],
    max: 0,
    note: 'the retirement form. Labels and tooltips, no body copy',
  },
  {
    file: ['writes', 'RecordModelChangeDrawer.tsx'],
    max: 0,
    note: 'the change-record form. Same shape as the retirement drawer',
  },
  {
    file: ['writes', 'ModelRetirementRegister.tsx'],
    max: 0,
    // ENROLLED AT ZERO ON ARRIVAL, 2026-11-12, in the same commit that created the file --
    // which is what this list's accounting identity exists to force. The surface reports
    // the retirement write that `ModelDecommissionDrawer` performs, and its copy is four
    // count cells, two state banners and a table: every explanation is in a `title=`, and
    // the two banners are `div`s because their job is to distinguish a MEASURED empty
    // register from an UNREAD one, not to narrate.
    note: 'the retirement register -- the reporting surface for the decommission write. '
      + 'Count cells, two mutually exclusive state banners and a table; no body copy',
  },
  // ── THE DENY PLAN, added 2026-11-05 and enrolled at ZERO on arrival. ──
  //
  // This is the section a reader reaches when they want to know whether the loop can be
  // closed, so it is the surface most likely to attract an essay: the backend response
  // carries six method and scope strings, every one of them load-bearing. All six are
  // returned by `disclosures()` and rendered inside ONE collapsed block, and the per-row
  // explanations are `title=` attributes. Enrolled at zero in the commit that creates the
  // files, for the reason the change register was: a new file is how a module total gets
  // sidestepped.
  {
    file: ['enforce', 'modelDenyPlanDerive.ts'],
    max: 0,
    note: 'a derive renders nothing. It holds every sentence the deny-plan panel shows, '
      + 'including the five that stop this surface reading as safer than it is',
  },
  {
    file: ['enforce', 'ModelDenyApplyArm.tsx'],
    max: 0,
    note: 'the apply arm - the only surface in Govern that can attach an IAM policy. Every '
      + 'explanation is a `title=`; the refusal list is a `ul` of server-published '
      + 'sentences, which are data rather than prose this file wrote',
  },
  {
    file: ['enforce', 'ModelDenyPlanPanel.tsx'],
    max: 0,
    note: 'the deny plan. Tiles, chips, one table, three collapsed blocks and the literal '
      + 'policy bytes; every explanation in a `title=`',
  },
  // ── THE ALARM WRITE PATH, added 2026-11-05 and enrolled at ZERO on arrival. ──
  //
  // A confirm screen is the worst possible place for body copy: the text an operator needs
  // there is the act, its size and what it cannot tell them, and a confirm screen that
  // scrolls is one nobody reads to the end of. The exception the panel DOES make is each
  // alarm's `limitation` string, rendered rather than tucked into a `title=` precisely
  // because it sits above a write control - but it is a `div`, not a paragraph.
  // ── THE 33 FILES THE IMPORT GRAPH REACHED AND THE OLD LIST DID NOT. ──
  //
  // 101 paragraphs between the nineteen components here, every one on a tab or panel of
  // this module, every one capped by nothing while the gate published a 'whole-module
  // total' of 32. All nineteen are at 0 as of 2026-11-09; the fourteen data and derive
  // modules never rendered any and are enrolled so the accounting identity is total
  // rather than nearly total.
  { file: ['deploymentGateData.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['LiveModelInventory.tsx'], max: 0, note: 'measured 0 on 2026-11-09, when the import graph first reached it' },
  { file: ['LlmMonitoringPatterns.tsx'], max: 0, note: 'was 13, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['AIQualityMonitor.tsx'], max: 0, note: 'was 4, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['HallucinationDetection.tsx'], max: 0, note: 'was 14, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['ModelLineageViewer.tsx'], max: 0, note: 'was 8, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['useModelLineage.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['MRMFrameworkExplorer.tsx'], max: 0, note: 'was 8, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['awsRaiProvenance.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['ModelDependencyGraph.tsx'], max: 0, note: 'was 5, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['RiskScoringCalculator.tsx'], max: 0, note: 'was 4, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['ModelComparison.tsx'], max: 0, note: 'was 1, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['DeploymentGate.tsx'], max: 0, note: 'was 13, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['RagEvaluations.tsx'], max: 0, note: 'was 2, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['ragEvalData.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['BiasFairness.tsx'], max: 0, note: 'was 3, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['biasFairnessData.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['ModelExplainability.tsx'], max: 0, note: 'was 7, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['explainData.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['ModelOperations.tsx'], max: 0, note: 'was 3, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['modelOperationsProvenance.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['ModelLifecycle.tsx'], max: 0, note: 'was 4, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['modelSunsetPlan.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['ModelGovernance.tsx'], max: 0, note: 'measured 0 on 2026-11-09, when the import graph first reached it' },
  { file: ['metrics', 'ModelMetricsPanel.tsx'], max: 0, note: 'was 1, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['ModelMonitoring.tsx'], max: 1, note: 'was 2, reduced to 0 on 2026-11-09, RAISED to 1 on 2026-11-16. The one paragraph is the Emergency Interventions panel\'s scope line ("This panel performs nothing..."), and it is REQUIRED to render by test_emergency_interventions_do_not_act — the three cards there used to end in an Execute button that printed "Executing intervention: Pause Model" and wrote nothing, and a panel under that heading reads as intervening unless it says otherwise. Arithmetic: one <p>, rendered unconditionally, replacing three fabricated act buttons. Rendering it as a non-paragraph element to stay at 0 would be gaming this gate' },
  { file: ['ModelEvaluations.tsx'], max: 0, note: 'measured 0 on 2026-11-09, when the import graph first reached it' },
  { file: ['safety', 'LiveModelEvalLeaderboard.tsx'], max: 0, note: 'was 7, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },
  { file: ['safety', 'modelEvalLeaderboardDerive.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['safety', 'LiveBedrockEvals.tsx'], max: 0, note: 'measured 0 on 2026-11-09, when the import graph first reached it' },
  { file: ['evalData.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['modelPopulationReconcile.ts'], max: 0, note: 'a data/derive module renders nothing; enrolled so the identity is total' },
  { file: ['ModelDrawer.tsx'], max: 0, note: 'was 1, reduced to 0 on 2026-11-09. Reachable from the shell and capped by nothing until the population became the import graph' },

  // ── THE SIX FILES THAT WERE `UNREDUCED`, ALL AT ZERO SINCE 2026-11-09. ──
  //
  // 97 paragraphs between them, every sentence relocated rather than deleted. They are in
  // CEILINGS at 0 rather than in UNREDUCED at their old measurements for the reason the
  // ratchet exists: at `measured: 27` the dossier could silently regain all 27 and the gate
  // would stay green. Proven rather than assumed - an agent put its four paragraphs back
  // into `RunProbeAction` and the gate passed 42/42 against the old ceiling of 4.
  // ── THE SCP ARM, ENROLLED AT ZERO ON THE DAY IT WAS WRITTEN, 2026-11-13 ──
  //
  // A new file arriving unlisted is what the accounting identity below catches, and it
  // caught this one. Enrolled at 0 rather than at 1 because the ratchet did its job: the
  // panel shipped with a one-sentence subtitle `<p>`, the total went 76 -> 77, and the
  // question the gate forced — is this paragraph load-bearing? — had the answer no. The
  // sentence was a THIRD copy of "an SCP covers principals that do not exist yet", already
  // on the Enforce card above in both the limits list and the SCP line. It moved into the
  // heading's `title=`, which is the house pattern for reference text beside a heading.
  //
  // So the module total is unchanged at 76 despite gaining a surface, which is the outcome
  // the ratchet is for: new surfaces are allowed, new PROSE has to justify itself.
  {
    file: ['enforce', 'ModelScpPanel.tsx'],
    max: 0,
    note: 'the SCP scaling arm. Findings live in tiles, a list and a size meter; the one '
      + 'subtitle paragraph it shipped with was redundant with the Enforce card above and '
      + 'became a heading `title=`',
  },

  // ── THE LATENT-CAPABILITY ARM, ENROLLED AT ZERO ON THE DAY IT WAS WRITTEN, 2026-12-01 ──
  //
  // The accounting identity caught both files the moment the panel was mounted (the module
  // total moved 77 -> 79), which is exactly the behaviour the import-graph population was
  // built for and the reason neither needed to be remembered.
  //
  // Enrolled at 0, and the ratchet's question - is any paragraph here load-bearing? - had
  // the answer no even though this surface carries MORE unavoidable qualification than most:
  // every figure needs its window and the published set needs its bound. Both are rendered
  // as bordered claim rows and as `title=` on the figures, which is the house pattern, so
  // the qualification is on screen without a paragraph. The one place prose would have been
  // tempting is the ceiling argument; it lives on the response and renders in a tone-classed
  // row, so the backend owns the sentence and this file owns none of it.
  {
    file: ['enforce', 'LatentInvokeCapabilityPanel.tsx'],
    max: 0,
    note: 'the latent invoke-capability difference. The bound, the verdict and the window '
      + 'each render as a bordered claim row rather than body copy, and the figures carry '
      + 'their method in `title=`',
  },
  {
    file: ['enforce', 'latentCapabilityDerive.ts'],
    max: 0,
    note: 'a data/derive module renders nothing; enrolled so the identity is total',
  },
  {
    file: ['dossier', 'ModelDossier.tsx'],
    max: 0,
    note: 'was 27, the highest in the module. Eight permanently-visible method footers '
      + 'became one collapsed Method summary each, and six loop-strip stage notes that were '
      + 'rendered TWICE - as body copy AND as their own `title=` - lost the copy',
  },
  {
    file: ['dependencies', 'ModelDependencyPanel.tsx'],
    max: 0,
    note: 'was 26. The three-word provenance vocabulary was preserved rather than '
      + 'flattened: label on the chip, meaning and reliability and method in its `title=`, '
      + 'the legend behind a `<details>` whose summary IS the three chips',
  },
  {
    file: ['dossier', 'ModelList.tsx'],
    max: 0,
    note: 'was 16. A 70-word unrecognised-stage disclosure became one amber line echoing '
      + 'the token, with the sentence and the valid stages in its `title=`',
  },
  {
    file: ['approvals', 'ModelApprovalPanel.tsx'],
    max: 0,
    note: 'was 12, and had been left unenrolled on 2026-11-04 because enrolling it "would '
      + 'publish a module total of 43 rather than 31" - the paragraphs were always on the '
      + 'page. Nine stacked per-action blocks became one tooltip per row, which now also '
      + 'carries the method for all three actions where only deploy printed one before',
  },
  {
    file: ['drift', 'ModelDriftPanel.tsx'],
    max: 0,
    note: 'was 12. Its "we cannot compute this" sentences ARE the finding on this account, '
      + 'so they moved to chips that keep the count on screen rather than being cut',
  },
  {
    file: ['evals', 'RunProbeAction.tsx'],
    max: 0,
    note: 'was 4, closest to the house range already. On the default render path body copy '
      + 'went from ~59 words to 8, and the only control in the module that spends money '
      + 'keeps its cost estimate, its assumptions and its confirm language reachable',
  },
  { file: ['approvals', 'modelApprovalDerive.ts'], max: 0, note: 'a derive renders nothing' },
  { file: ['dependencies', 'modelDependencyDerive.ts'], max: 0, note: 'a derive renders nothing' },
  { file: ['dossier', 'modelDossierDerive.ts'], max: 0, note: 'a derive renders nothing' },
  { file: ['dossier', 'modelListDerive.ts'], max: 0, note: 'a derive renders nothing' },
  { file: ['drift', 'modelDriftDerive.ts'], max: 0, note: 'a derive renders nothing' },
  { file: ['evals', 'runProbeDerive.ts'], max: 0, note: 'a derive renders nothing' },
  { file: ['loop', 'modelLoopDerive.ts'], max: 0, note: 'a derive renders nothing, and it owns ENFORCE_GAP' },
  { file: ['loop', 'CadenceApplyArm.tsx'], max: 0, note: 'stage 1 act - enable or disable the evaluation schedule. BILLABLE on enable, so every explanation is a title= and the cost basis is the backend sentence verbatim' },
  { file: ['evals', 'GateThresholdArm.tsx'], max: 0, note: 'stage 4 act - the gate policy and its provenance. Four preview buckets rather than two, so unmeasured models cannot be read as failures' },
  { file: ['loop', 'modelLifecycleBoard.ts'], max: 0, note: 'a derive renders nothing. Joins the seven stages to the findings about them, so the Overview has one structure where it had two' },
  {
    file: ['models', 'SectionOpener.tsx'],
    max: 0,
    // ENROLLED 2026-11-05 in the commit that creates it — and caught by the accounting
    // assertion rather than by my remembering, which is what that assertion was added for
    // this morning. Zero is the right ceiling and not a stretch: the whole component is a
    // stage chip, a heading, one verdict line and a slot, and the per-section sentence it
    // renders lives in a `title=` because that is what made the five-paragraph Approve
    // header collapse into one line.
    note: 'the shared section opener. A chip, a heading, one verdict line and an action slot',
  },
  {
    file: ['alarms', 'eolAlarmDerive.ts'],
    max: 0,
    note: 'a derive renders nothing. It holds the four outcome arms and the four apply '
      + 'gates, which is where every sentence about a write lives',
  },
  {
    file: ['alarms', 'EolAlarmPlanPanel.tsx'],
    max: 0,
    note: 'the alarm plan, confirm and outcome. Rows, chips, one checkbox and one input',
  },
  {
    file: ['ModelRegistry.tsx'],
    max: 1,
    // ENROLLED 2026-11-05, when its rows gained the retire and record-change acts. Another
    // module ROOT file that matched no directory and was therefore scanned by nothing -
    // and unlike the exposure card this one IS the Inventory section, 1,800 lines of it.
    // Measured 1. Enrolling it also put it under the jargon scan for the first time, which
    // found FOUR user-visible strings: three `title=` tooltips saying "the onboarding spine
    // did not answer" and the fallback `MockDataBadge` saying the same, plus "it is part of
    // the population either way". All four now say "the model onboarding read" and "a model
    // this account has", which is what a reader of a model registry needs.
    note: 'measured 1. The Inventory section itself, enrolled with its row acts',
  },
  {
    file: ['ModelDeprecationExposure.tsx'],
    max: 2,
    // ENROLLED 2026-11-05, when its dry-run block became a real write path and moved into
    // `alarms/`. It is a module ROOT file, so it matched no directory and was accounted for
    // nowhere until the identity assertion below started listing root files too. Measured
    // 2, both of them a count with its two denominators - the "checked, nothing exposed"
    // sentence that exists so a zero does not read as "not checked".
    note: 'measured 2, both a count rendered with its denominators',
  },
  // ── THE DASHBOARD'S THREE NEW FILES, 2026-11-10 ────────────────────────────────────────
  // Enrolled in the commit that creates them, which is what the accounting identity below
  // forces rather than asks for: it listed all three as unlisted on their first run.
  {
    file: ['models', 'DashboardKpis.tsx'],
    max: 0,
    // Zero and not a stretch: the whole component is a five-tile count row plus a
    // sparkline. Every count carries its denominator inline and every definition - what
    // "in production" is measured from, why the AWS total is not model spend - is a
    // `title`, which is where this module's convention puts methods.
    note: 'measured 0. A tile row; the definitions are all tooltips',
  },
  {
    file: ['models', 'SpendUnderGovernance.tsx'],
    max: 2,
    // The two that raise the module total 19 -> 21, each argued, and AT MOST ONE IS EVER
    // ON SCREEN - they are on opposite arms of `joined === null`:
    //   · the join-failed explanation, which has to say that one side of a two-sided join
    //     did not answer and that the card is therefore blank BY CHOICE. "Spend against
    //     governance" rendering nothing with no explanation is indistinguishable from an
    //     estate with no spend.
    //   · the arithmetic disclosure, carrying the unmatched and guardrail amounts. It was
    //     TWO paragraphs and is one, because both answer "is the total above the whole
    //     bill?" in opposite directions and a reader checking the sum needs both at once.
    // Four others were reduced rather than enrolled: the period caption and the row-count
    // line became `div`s, matching how the rest of this module renders a caption, and the
    // two-window caveat became a clause on that caption with its explanation on hover.
    note: 'measured 2, mutually exclusive: a failed-join explanation or the arithmetic '
      + 'disclosure, never both',
  },
  {
    file: ['models', 'dashboardSpendDerive.ts'],
    max: 0,
    // A pure derive. Enrolled at zero because that is the property worth pinning for a
    // derive: the day it starts rendering anything, something has gone wrong with the
    // split between it and the component.
    note: 'measured 0. A pure derive; it renders nothing by construction',
  },
  {
    file: ['loop', 'stageActDerive.ts'],
    max: 0,
    // ENROLLED 2026-11-10, AND ITS ABSENCE UNTIL NOW WAS THE EVIDENCE OF A DEFECT.
    //
    // This file has existed and been gated for a day. It was NOT in this list because the
    // population is the shell's import graph and NOTHING IMPORTED IT - the act registry
    // described which pipeline stages can write, and no component rendered any of it. A
    // capability table nobody could see.
    //
    // It appears here only because `ModelLoopView` now renders the sentence and a per-stage
    // reach chip. So the accounting identity doubles as a terminal-field detector: a derive
    // that reaches no surface is also a file this list has never heard of.
    note: 'measured 0. A derive; it renders nothing by construction',
  },
  {
    file: ['bedrockCaptureProvenance.ts'],
    max: 0,
    // A constants file. Zero by construction, and enrolled because the accounting identity
    // forced it on its first run - which is the identity working: a new file in the shell's
    // import graph cannot arrive uncounted.
    //
    // It exists because SEVEN badges in `HallucinationDetection.tsx` described a missing
    // integration when the measured truth is that Bedrock content delivery is switched OFF
    // (`textDataDeliveryEnabled: false`), so no prompt or completion body is stored to
    // read. One place, for the same reason `sr26Provenance.ts` is one place.
    note: 'measured 0. A constants file; it renders nothing by construction',
  },
  {
    file: ['models', 'useModelOnboarding.ts'],
    max: 0,
    // A hook. Zero by construction and worth pinning for the same reason as the derive:
    // the day a fetch hook renders a paragraph, the split between it and its consumers has
    // broken down.
    note: 'measured 0. A fetch hook; it renders nothing by construction',
  },
  {
    file: ['models', 'ReadFreshness.tsx'],
    max: 0,
    // ENROLLED IN THE COMMIT THAT CREATES IT, which is the accounting identity below doing
    // its job: a new file in the shell's import graph cannot arrive uncounted.
    //
    // It renders at most ONE inline `<span>` of four words, and only once the read is
    // actually stale - the whole design point is that a fresh read says nothing, so the
    // paragraph count is 0 by construction and staying at 0 is the thing worth pinning. The
    // long-form explanation of what a stale count means lives in a `title=`, which is this
    // repo's first choice for a method a reader must be able to check but not be made to
    // read.
    note: 'measured 0. One inline span behind a staleness branch; its prose is in a title=',
  },
];

/**
 * THE REST OF THE MODULE — NOW REDUCED, AND THE LIST IS EMPTY.
 *
 * ── WHY THIS LIST EXISTS, and it is not a nicety ────────────────────────────────────────
 * `CEILINGS` was hand-maintained, and its docblock claimed "a new file enters this list in
 * the same commit that creates it". Nothing enforced that. Found 2026-11-05 by mutation:
 * DELETING a `CEILINGS` entry leaves every test green and LOWERS the module total, because
 * the total is a sum over the list itself. So the one hole the gate was written to close —
 * a new file sidestepping the total — was open the whole time, in its most direct form.
 *
 * ── WHAT MEASURING THE WHOLE MODULE FOUND, 2026-11-05 ───────────────────────────────────
 * 13 files had never been enrolled, carrying **97 paragraphs the "module total 31" was not
 * counting** — so 31 was the total of the REDUCED set and never the module's:
 *
 *     dossier/ModelDossier.tsx                27
 *     dependencies/ModelDependencyPanel.tsx   26
 *     dossier/ModelList.tsx                   16
 *     approvals/ModelApprovalPanel.tsx        12
 *     drift/ModelDriftPanel.tsx               12
 *     evals/RunProbeAction.tsx                 4
 *     ... and 7 derives/hooks already at 0
 *
 * ── AND WHAT HAPPENED TO THEM, 2026-11-09 ───────────────────────────────────────────────
 * All six were reduced to **ZERO**, by six parallel agents working one file each. Every one
 * of the 97 sentences was RELOCATED, not deleted — into a `title=` on the element it
 * qualifies, a collapsed `<details>` whose summary keeps the finding and its count, or a
 * `cursor-help` chip that keeps the number on screen and the method on hover. No derive was
 * touched, so every string stays pinned by the derive test that already guarded it.
 * Whole-module total: **131 -> 32**, re-measured independently afterwards.
 *
 * A handful of sentences stayed RENDERED by deliberate exception, as `div`s rather than
 * paragraphs, each recorded in its own file's docblock. They share one shape: a consequence
 * of a measured absence on a surface that offers a WRITE, or the entire content of a
 * container with no element for a tooltip to hang off. The precedent is
 * `alarms/EolAlarmPlanPanel.tsx`'s per-alarm `limitation`, which this file already blessed
 * for exactly that reason — it sits above a confirm control, and a caveat you must hover to
 * find is one nobody reads before approving a write.
 *
 * ── THIS LIST IS NOW EMPTY, AND IT STAYS ────────────────────────────────────────────────
 * Kept rather than deleted, because the accounting identity below needs somewhere to put a
 * file that is measured but not yet reduced — and because an empty list is a stronger
 * statement than an absent one: there is no unreduced surface left in this module. A new
 * file that cannot reach 0 belongs here, with its measurement and its reason, NOT in
 * `CEILINGS` at whatever it happens to measure.
 */
const UNREDUCED: Array<{ file: string[]; measured: number; note: string }> = [];

/**
 * The module's own internal vocabulary, banned from anything a reader sees.
 *
 * AT FILE SCOPE since 2026-11-09, because TWO scans now use it: the literal-JSX scan and
 * the derive-string ratchet below it. A second copy is exactly how the two would drift
 * apart and one of them quietly stop banning a word.
 *
 * `/i` and word-boundary anchored on purpose: `population_source` and `a.population` are
 * IDENTIFIERS and must not match, which is what keeps the derive ratchet counting sentences
 * rather than field accessors.
 */
const JARGON_WORDS = /\b(inversions?|the ladder|rungs?|population|cadence|spine|tombstones?)\b/i;

/** Every directory this module owns under `components/govern`. Shared by three gates. */
const MODULE_DIRS = [
  ['loop'], ['models'], ['changes'], ['writes'], ['dossier'], ['onboarding'], ['approvals'],
  ['dependencies'], ['drift'], ['evals'], ['enforce'], ['alarms'],
];
/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE POPULATION IS THE SHELL'S IMPORT GRAPH. IT USED TO BE A HAND-KEPT LIST OF THREE.
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * This was:
 *
 *     const MODULE_ROOT_FILES = [
 *       'ModelManagement.tsx', 'ModelDeprecationExposure.tsx', 'ModelRegistry.tsx',
 *     ];
 *
 * with the docblock "`readdirSync(GOVERN)` cannot be used here: the module root holds ~120
 * components and most belong to other Govern surfaces. So this is a list, and the identity
 * assertion below is what stops it going stale for the files it DOES name." That last clause
 * is the admission: the identity could only police the files the list already named.
 *
 * ── WHAT THAT COST, MEASURED 2026-11-09 ───────────────────────────────────────────────────
 * Walking the static AND dynamic imports out of `ModelManagement.tsx` finds **103 files
 * inside `components/govern`**. The gate covered **31**. The other 72 included nineteen
 * components carrying **101 rendered paragraphs** — more than the 97 that commit `bd0d77ef`
 * had just finished removing, and on the same kind of surface:
 *
 *     HallucinationDetection 14   ModelLineageViewer   8   ModelExplainability   7
 *     DeploymentGate         13   MRMFrameworkExplorer 8   LiveModelEvalLeaderb. 7
 *     LlmMonitoringPatterns  13   ModelDependencyGraph 5   ... and 11 more
 *
 * Every one is a tab or panel of this module, mounted by this shell, and capped by nothing.
 * SEVEN independent agents reducing those files each reported the same hole unprompted,
 * which is the clearest signal available that the list was the defect and not the oversight.
 *
 * ── WHY AN IMPORT GRAPH AND NOT A BIGGER LIST ─────────────────────────────────────────────
 * Because a bigger list has the identical failure mode one file later. The graph is an
 * INDEPENDENT population in the sense CLAUDE.md requires: it is derived from what the module
 * actually mounts, so a new surface enters the gate the moment the shell imports it, and no
 * author has to remember anything. Lazy `import()` is walked too — most of this module's
 * tabs are lazy, so a static-only walk would have missed exactly the files that were missed.
 *
 * ── AND WHY `SHARED` EXISTS, WITH ITS OWN GUARD ───────────────────────────────────────────
 * The graph also reaches genuinely shared Govern infrastructure — `icons.tsx` has 224
 * importers, `DataSourceIndicator.tsx` 194, `Drawer.tsx` 22 across 22 files in audit,
 * compliance, risk and agents. Giving those a MODEL-MODULE prose ceiling would be wrong:
 * this gate would then be the thing blocking an unrelated surface's copy.
 *
 * So they are excluded — but membership of the exclusion is VERIFIED rather than asserted.
 * `test_shared_files_are_really_shared` requires each entry to be imported by at least one
 * file OUTSIDE this module's graph. A model-only file dropped in here to dodge a ceiling
 * fails that check, because nothing outside the module imports it. That is what stops the
 * exclusion list becoming the new hiding place.
 */
const SHARED_WITH_OTHER_GOVERN_SURFACES = [
  'icons.tsx', 'DataSourceIndicator.tsx', 'StatCard.tsx', 'mockData.ts', 'KpiProvenance.tsx',
  'LiveHeader.tsx', 'a11y.ts', 'DataSourceContext.tsx', 'usePollingKey.ts', 'Drawer.tsx',
  'RegionCoverageBadge.tsx', 'useGovernanceAggregator.ts', 'UnifiedGuide.tsx',
  'metrics/metricContract.ts', 'governanceSourceLiveness.ts', 'riskScoring.ts',
  'sr26Provenance.ts', 'controlBasis.ts', 'operations/readFailure.ts', 'useAwsCost.ts',
  'CoreBadge.tsx', 'DataSourceInfo.tsx', 'useGovernModels.ts', 'usePersistedState.ts',
  'euAiActProvenance.ts', 'useGuardrailMetrics.ts', 'exportUtils.ts', 'modelKey.ts',
  'modelLifecycleStatus.ts', 'finops/expectedCost.ts', 'finops/modelPricing.ts',
  'GovernTabs.tsx', 'guardrailTelemetryMetrics.ts', 'metrics/MetricsTable.tsx',
  'seededRandom.ts', 'criFsAiRmfProvenance.ts', 'metrics/modelMetrics.ts',
  'osfiE23Provenance.ts', 'useLiveKPIs.ts',
  // Added 2026-11-30, and it entered this module's graph WITHOUT anyone touching a model
  // file. The compliance catalog's EU AI Act `Art.73` control label had been a literal in
  // `mockData.ts` stating three wrong statutory deadlines; the fix made the label DERIVED
  // (`ART_73_CATALOG_LABEL`), so `mockData.ts` -- itself listed here as shared Govern
  // infrastructure -- now imports `euAiActArticle73.ts`, which pulled it into the closure
  // and turned this accounting assertion red. The gate behaved exactly as designed: a new
  // file arrived in the module and could not stay unlisted.
  //
  // Membership is EARNED by the same rule as its two siblings already on this list.
  // `euAiActProvenance.ts` and `sr26Provenance.ts` are both reached through `mockData.ts`
  // and both imported from outside this module's graph; `euAiActArticle73.ts` is imported
  // by `operations/IncidentManagement.tsx`, `safety/IncidentPlaybooks.tsx` and
  // `ComplianceCenter.tsx`, none of which is a model surface. It is a regulatory-facts
  // module with zero JSX, so it is not a model-module file hiding from a prose ceiling --
  // which is the only thing this list could otherwise be used for.
  'euAiActArticle73.ts',
  // Added 2026-11-12 with the RBAC affordance gating. Both are imported by THREE model-module
  // files (`enforce/ModelDenyApplyArm`, `loop/CadenceApplyArm`, `evals/GateThresholdArm`) and
  // by two surfaces OUTSIDE this module's graph (`AgentKillSwitchPanel.tsx` on the fleet page
  // and `marketplace/MarketplaceLanding.tsx`), which is what `test_shared_files_are_really_
  // shared` requires of an entry here. Worth noting how narrow that was: until the kill
  // switch and the marketplace were gated, the only importer was `ModelDenyApplyArm`, so
  // these two would have had to be enrolled in `CEILINGS` at 0 instead — the exclusion is
  // earned by the second and third surfaces, not by the file being named "shared".
  'rbacGate.ts', 'useCallerRole.ts',
];

const IMPORT_SPEC = /(?:from\s+|import\(\s*)['"]([^'"]+)['"]/g;

/** Resolve a relative specifier the way Vite does, `.tsx` then `.ts` then an index file. */
function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec);
  for (const cand of [`${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts')]) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

/** Every `.ts`/`.tsx` under `components/govern` reachable from the module shell. */
function reachableFromShell(): string[] {
  const entry = resolve(GOVERN, 'ModelManagement.tsx');
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(IMPORT_SPEC)) {
      const target = resolveImport(file, m[1]);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return [...seen]
    .filter(f => f.startsWith(GOVERN))
    .map(f => relative(GOVERN, f).split(sep).join('/'));
}

/**
 * EVERY GOVERN FILE IMPORTED FROM OUTSIDE THE MODEL MODULE'S OWN GRAPH.
 *
 * Module scope, deliberately, and the three attempts are worth recording because the first
 * two were both WALL-CLOCK FLAKES rather than wrong:
 *
 *   v1  re-scanned every outsider once per shared entry — ~16,000 file reads. Timed out at
 *       the 5,000ms default outright.
 *   v2  read each outsider once and resolved all its imports. 5.65s of test time ALONE,
 *       and it failed the full suite at 9,060ms: 120 files run in parallel and share the
 *       wall clock, so it passed every time I checked it by hand.
 *   v3  added a substring pre-filter — only a file whose text mentions one of the 39
 *       basenames can import one, and `includes` is far cheaper than resolving a path.
 *       Down to 5,583ms. STILL over, which is the lesson: a gate that needs the timeout
 *       raised is a gate someone eventually deletes, so making it faster was not optional.
 *
 * v4 is this: hoisted out of the `it`. The work is a one-time scan of the tree, identical
 * for every assertion, so it belongs at import time where no per-test timeout applies.
 * The pre-filter is kept — it can only ever be too GENEROUS (a file importing `Drawer.tsx`
 * must contain the string "Drawer"), so it cannot cause a false pass.
 */
const IMPORTED_BY_OUTSIDERS: Set<string> = (() => {
  const moduleGraph = new Set(reachableFromShell());
  const basenames = SHARED_WITH_OTHER_GOVERN_SURFACES.map(
    s => (s.split('/').pop() as string).replace(/\.tsx?$/, ''),
  );
  const found = new Set<string>();
  for (const f of allComponentFiles()) {
    const rel = f.startsWith(GOVERN) ? relative(GOVERN, f).split(sep).join('/') : null;
    if (rel !== null && moduleGraph.has(rel)) continue;   // not an outsider
    const text = readFileSync(f, 'utf8');
    if (!basenames.some(b => text.includes(b))) continue;
    for (const m of text.matchAll(IMPORT_SPEC)) {
      const target = resolveImport(f, m[1]);
      if (target) found.add(target);
    }
  }
  return found;
})();

/** The files this module OWNS: everything it mounts, minus verified shared infrastructure. */
function moduleFiles(): string[] {
  const shared = new Set(SHARED_WITH_OTHER_GOVERN_SURFACES);
  return reachableFromShell().filter(f => !shared.has(f));
}

/**
 * Every component file in the app, for the shared-list guard below. Deliberately NOT scoped
 * to `govern/`: `Drawer.tsx` and friends are imported from across `components/`, and
 * narrowing the scan would make a genuinely shared file read as model-only.
 */
function allComponentFiles(): string[] {
  const root = resolve(GOVERN, '..');
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) out.push(p);
    }
  };
  walk(root);
  return out;
}

/**
 * THE RENDERED-TEXT PATTERNS, AT MODULE SCOPE SO TWO TESTS SHARE ONE COPY.
 *
 * They were inline in the scan below until 2026-11-10. They moved out because the scan
 * now has a companion that proves its REACH - a planted offender must still be caught -
 * and two copies of a regex is exactly how the copy being asserted about drifts from the
 * copy that actually runs. Returned fresh each call because every pattern carries the `g`
 * flag and therefore mutable `lastIndex` state.
 */
function jargonPatterns(): RegExp[] {
  return [
      // JSX string props a reader sees. `detail` added 2026-11-05: it is the tooltip
      // `LiveDataBadge` renders, so it is as visible as `title`, and the string it was
      // hiding in `evals/RunProbeAction.tsx` was found by hand while fixing the JSX-text
      // offender three lines below it.
      //
      // `what` and `notStage` added 2026-11-09, and `what` was hiding a live offender. An
      // agent reducing `ModelLifecycle.tsx` found `<NotMeasured what="The sunsetting
      // population, so exposure over it," />`, which reaches the screen as "The sunsetting
      // population... was not measured." It is also `SectionOpener`'s per-section sentence
      // prop, so six section openers were outside this scan entirely. That is the THIRD
      // blind spot this one scan has had: the interpolation one its own docblock records,
      // the anchoring-luck one below it, and a prop nobody thought to list.
      // `source` added 2026-11-12, and it was hiding a live offender — the FOURTH blind
      // spot of the kind listed above, found the same way as `what`: by driving the UI,
      // not by running this gate. `LiveDataBadge` renders `source` as visible text
      // (`DataSourceIndicator.tsx:684`), so `ModelRegistry.tsx` carrying
      // `source="Model onboarding spine"` reached the screen as `Live (Model onboarding
      // spine)` — and `spine` is in `JARGON_WORDS` above. Five other badges in the module
      // already use a route path, which is both jargon-free and checkable in a network tab.
      /\b(?:title|subtitle|titleTooltip|placeholder|aria-label|detail|what|notStage|source)="([^"]{4,})"/g,
      // Label-ish string values in the derives.
      //
      // `title` and `desc` ADDED 2026-11-10, AND THEY WERE HIDING TWO LIVE OFFENDERS. This
      // scan already covered `title=` as a JSX PROP and did not cover `title:` as an object
      // KEY — a distinction with no meaning to a reader, since both reach the screen.
      // `UnifiedGuide.MODELS_GUIDE` is a `{ title, desc }` array rendered on this module's
      // landing, and its first step read "One population, counted once. Five rungs —
      // candidates, evaluated, ..." The two banned words had been on the module's front
      // door the whole time, in the one shape this scan could not see.
      //
      // Found by renaming that step for an unrelated reason, which is the uncomfortable
      // part: nothing was looking, and the fix for the title is what exposed the body.
      /\b(?:label|hint|ctaLabel|countLabel|headline|summary|title|desc)\s*:\s*'([^']{4,})'/g,
      /**
       * JSX TEXT between tags - how the one this gate missed actually shipped.
       *
       * ── `;` BEFORE A LINE BREAK IS EXCLUDED, AND IT IS A FALSE-POSITIVE FIX, NOT A
       *    WEAKENING ─────────────────────────────────────────────────────────────────
       * These last two patterns anchor on `>` and `}`, which JSX uses as tag and
       * interpolation delimiters - and which TypeScript also uses for generics and block
       * ends. So over plain code the window can open at the `}` of one statement and
       * close at the `<` of a generic several lines later, capturing everything between
       * as if it were rendered text.
       *
       * That is not hypothetical: adding `useState<AwsModelOnboardingResponse | null>` to
       * `ModelManagement.tsx` on 2026-11-10 made this gate report an offender whose text
       * was three lines of a `useMemo` call. The banned word it had "found" was the local
       * variable `spine`, which renders nowhere. A gate that fires on its own module's
       * identifiers trains the next author to rename code to appease it, which is how a
       * real offender gets renamed past it too.
       *
       * A STATEMENT-ENDING `;` cannot appear in rendered JSX text, so excluding
       * `;` + line break ends the window at a statement boundary and the span can no
       * longer reach across code. An HTML ENTITY is deliberately still allowed through
       * (`doesn&apos;t` has a `;` followed by a letter, not a break), because entity-
       * bearing text is real rendered prose and dropping it would be a genuine loss of
       * reach. Mutation-checked in the test below this one: a planted offender in JSX
       * text, with and without an entity beside it, is still caught.
       */
      />\s*([A-Za-z](?:(?!;\s*[\r\n])[^<>{}]){8,})\s*</g,
      // And interpolated text like `{n} models in the population`. Same exclusion, same
      // reason - this is the arm that produced the false positive above.
      /\}\s*([A-Za-z](?:(?!;\s*[\r\n])[^<>{}]){8,})\s*</g,
    ];
}

/**
 * ── THE TIMEOUT IS A FILE-LEVEL BUDGET, 2026-11-10 ────────────────────────────────────────
 *
 * Several tests here walk the shell's whole import graph — 60-plus files, each read,
 * `codeOnly`-stripped and swept with five regexes — and vitest's default is 5000ms. Measured
 * today at 5.2s and 7.6s by two independent agents, so they fail as TIMEOUTS under any
 * concurrent load. I first raised it on the one test an agent reported and the full suite
 * then failed on a DIFFERENT test in this file with the identical cause, which is the tell
 * that the budget belongs to the file rather than to one `it`.
 *
 * A gate that fails for a reason unrelated to the property it defends is worse than a slow
 * one: it trains the next person to re-run until green, which is how a real failure gets
 * waved through. One agent today did read a timeout as a jargon offender and went hunting
 * for a string that was not there.
 *
 * The scan's cost is inherent to its REACH, and the reach is the thing this file spent a
 * week widening — from 31 of 103 files to the whole graph. So the budget moves; the
 * population does not shrink.
 */
describe('prose density stays inside the house range', { timeout: 60_000 }, () => {
  for (const { file, max, note } of CEILINGS) {
    it(`${file.join('/')} renders at most ${max} paragraphs (${note})`, () => {
      const n = countParagraphs(read(...file));
      expect(n).toBeLessThanOrEqual(max);
    });
  }

  for (const { file, measured, note } of UNREDUCED) {
    it(`${file.join('/')} does not grow past its measured ${measured} (${note})`, () => {
      expect(countParagraphs(read(...file))).toBeLessThanOrEqual(measured);
    });
  }

  it('EVERY file in the module is accounted for, so a new one cannot arrive unlisted', () => {
    /**
     * THE ASSERTION THAT MAKES THE TOTAL MEAN SOMETHING.
     *
     * Without it, both lists above are discipline rather than a gate: deleting an entry
     * removes its test AND lowers the total, and creating a file adds paragraphs that no
     * sum includes. Proven by mutation 2026-11-05 — removing a `CEILINGS` entry left the
     * whole file green, which is how 97 unenrolled paragraphs went unnoticed.
     *
     * The fix must be an accounting identity, not a second hand-maintained list, so it is
     * derived from the filesystem: every module file is in exactly one of the two lists.
     */
    const listed = new Set([
      ...CEILINGS.map(c => c.file.join('/')),
      ...UNREDUCED.map(c => c.file.join('/')),
    ]);
    const files = moduleFiles();
    // The graph walk itself must not be the thing that silently returns nothing — a broken
    // resolver would shrink the population to one file and every assertion below would pass.
    expect(files.length).toBeGreaterThanOrEqual(60);
    expect(files).toContain('ModelManagement.tsx');
    expect(files).toContain('enforce/ModelDenyPlanPanel.tsx');
    // Reached only through a LAZY `import()`, so this pins that the walker follows those.
    // A static-only walk missed precisely the tab components that went uncapped.
    expect(files).toContain('HallucinationDetection.tsx');
    expect(files).toContain('DeploymentGate.tsx');
    // Reached only through a SUBDIRECTORY that is not in MODULE_DIRS.
    expect(files).toContain('safety/LiveModelEvalLeaderboard.tsx');

    const unlisted = files.filter(f => !listed.has(f));
    expect(unlisted).toEqual([]);
    // ...and nothing is listed twice, which would double-count it in the total.
    expect(listed.size).toBe(CEILINGS.length + UNREDUCED.length);
    // ...and nothing is listed that the module does not own, which would make a ceiling
    // defend air — or, worse, let a file keep a ceiling after the shell stopped mounting it.
    const missing = [...listed].filter(f => !files.includes(f));
    expect(missing).toEqual([]);
  });

  it('SHARED files are really shared, so the exclusion list cannot become a hiding place', () => {
    /**
     * THE GUARD ON THE ONLY HAND-KEPT LIST LEFT IN THIS FILE.
     *
     * `SHARED_WITH_OTHER_GOVERN_SURFACES` is the one place a file can sit and have no prose
     * ceiling. Unguarded, it is a strictly better hiding place than the old
     * `MODULE_ROOT_FILES` omission was: an author who wanted to add 20 paragraphs to a model
     * surface could add one line here and every assertion above would still pass.
     *
     * So membership is MEASURED, not declared. A file is shared only if something outside
     * this module's own import graph imports it. That population is independent — it is a
     * scan of `components/` — so the check cannot be satisfied by saying so.
     */
    const moduleGraph = new Set(reachableFromShell());
    const outsiders = allComponentFiles().filter((f) => {
      const rel = f.startsWith(GOVERN) ? relative(GOVERN, f).split(sep).join('/') : null;
      return rel === null || !moduleGraph.has(rel);
    });
    // The outsider population must be real, or every file below would read as unshared.
    expect(outsiders.length).toBeGreaterThanOrEqual(100);

    // Computed once at module scope. See `IMPORTED_BY_OUTSIDERS`.
    const importedByOutsiders = IMPORTED_BY_OUTSIDERS;
    const notActuallyShared = SHARED_WITH_OTHER_GOVERN_SURFACES.filter(
      s => !importedByOutsiders.has(resolve(GOVERN, ...s.split('/'))),
    );
    expect(
      notActuallyShared,
      'listed as shared Govern infrastructure, but nothing outside the model module imports '
      + 'them — so they are model-module files with no prose ceiling',
    ).toEqual([]);

    // And every entry must still exist and still be reachable: a stale entry would silently
    // shrink the list, which is the direction a hand-kept list always forgets.
    const stale = SHARED_WITH_OTHER_GOVERN_SURFACES.filter(s => !moduleGraph.has(s));
    expect(stale, 'listed as shared but no longer mounted by this module').toEqual([]);
  });

  it('the jargon the gate above CANNOT see does not grow either', () => {
    /**
     * THE HOLE FOUR AGENTS FOUND INDEPENDENTLY, IN ONE PASS.
     *
     * The jargon scan above matches literal JSX attribute values and literal JSX text. So it
     * is structurally blind to every user-visible string that reaches the screen through
     * INTERPOLATION — `{coverage.text}`, `title={state.note}`, `{view.message}` — because
     * the literal lives in a derive module and the render site is a brace expression.
     *
     * Four of the six agents reducing prose in this module hit it on their own files and
     * reported it without being asked, each with a list they could not fix because the
     * strings were outside their one allowed file. A fifth found a variant: a string that
     * escaped by ANCHORING LUCK, because the text node before it started with `;` so
     * neither JSX-text pattern matched. That is three independent blind spots in one scan.
     *
     * MEASURED 2026-11-09, over string and template literals in the module's `.ts` derive
     * files, counting only those that look like a SENTENCE (four consecutive lowercase
     * words — which excludes `population_source`, `a.population as number` and bare
     * labels): **27 across 9 files**.
     *
     *     dossier/modelDossierDerive.ts    7     loop/modelLoopDerive.ts          5
     *     dossier/modelListDerive.ts       7     dependencies/…Derive.ts          2
     *     writes/modelWriteDerive.ts       2     approvals/…Derive.ts             1
     *     changes/modelChangeDerive.ts     1     drift/modelDriftDerive.ts        1
     *     loop/useModelControlLoop.ts      1
     *
     * ── WHY A RATCHET AND NOT A HARD ZERO, STATED PLAINLY ───────────────────────────────
     * Rewording 27 derive strings also means re-pinning the derive tests that assert them
     * verbatim — `test_model_list_derive.test.ts:1107` pins `/whole\s*\n?\s*population/`
     * against the LIST surface's raw source, so the obvious rewording turns that gate red,
     * and an agent correctly refused to either weaken it or hide the word in a comment
     * (a comment would satisfy a raw-source assertion and make the gate decorative).
     *
     * So this is detected and bounded today rather than fixed today. The number cannot
     * grow, the backlog is enumerated above instead of living in nobody's head, and the
     * fix is 27 one-line rewordings plus their pinning assertions.
     *
     * ── WHY THIS IS A CARDINALITY PIN AND NOT A `<=` CEILING ────────────────────────────
     * It WAS a `<=` ceiling with a `> 0` non-vacuity check, and mutation found that hole
     * the same day it was written: **deleting `population` from `JARGON_WORDS` left this
     * test GREEN.** A one-sided ceiling cannot see its own detector shrinking — the count
     * drops, `> 0` still holds because eight other words remain, and the easiest way to
     * land a new jargon sentence becomes "narrow the vocabulary that forbids it".
     *
     * There is no independent population available here (the banned vocabulary is a
     * judgement call, not a filesystem or an AST), so per CLAUDE.md a cardinality pin is
     * the only device left: assert the EXACT per-file distribution. Shrinking the
     * vocabulary, deleting a detector pattern, and adding a 28th sentence are then all
     * three visible as a diff to this map rather than as silence.
     *
     * Lowering it is still free — reword the string, drop the file's number here, and the
     * diff states what you fixed.
     */
    const DERIVE_JARGON_BY_FILE: Record<string, number> = {
      'approvals/modelApprovalDerive.ts': 1,
      'changes/modelChangeDerive.ts': 1,
      'dependencies/modelDependencyDerive.ts': 2,
      'dossier/modelDossierDerive.ts': 7,
      'dossier/modelListDerive.ts': 7,
      'drift/modelDriftDerive.ts': 1,
      'loop/modelLoopDerive.ts': 5,
      'loop/useModelControlLoop.ts': 1,
      'writes/modelWriteDerive.ts': 2,
    };
    const DERIVE_JARGON_CEILING = Object.values(DERIVE_JARGON_BY_FILE).reduce((a, b) => a + b, 0);
    const sentence = /[a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}/;
    const found: string[] = [];
    const byFile: Record<string, number> = {};
    for (const dir of MODULE_DIRS) {
      const abs = resolve(GOVERN, ...dir);
      if (!existsSync(abs)) continue;
      for (const f of readdirSync(abs)) {
        if (!f.endsWith('.ts')) continue;
        const src = codeOnly(readFileSync(resolve(abs, f), 'utf8'));
        const seen = new Set<string>();
        for (const re of [/'((?:[^'\\\n]|\\.){12,})'/g, /"((?:[^"\\\n]|\\.){12,})"/g]) {
          for (const m of src.matchAll(re)) {
            const t = m[1].trim();
            if (seen.has(t)) continue;
            seen.add(t);
            if (JARGON_WORDS.test(t) && sentence.test(t)) {
              const key = `${dir.join('/')}/${f}`;
              found.push(`${key}: ${t.slice(0, 70)}`);
              byFile[key] = (byFile[key] ?? 0) + 1;
            }
          }
        }
      }
    }
    // The detector must not be vacuous: it has to still FIND the known ones.
    expect(found.length).toBeGreaterThan(0);
    // EXACT, both directions. A file that gains a sentence fails on its own number; a file
    // that loses one fails the same way; a file that drops out of the scan entirely (because
    // the vocabulary shrank, or a detector pattern was gutted) fails on the missing key.
    expect(byFile).toEqual(DERIVE_JARGON_BY_FILE);
    // And the stated total cannot be lowered by deleting a row from the map above, which is
    // the self-summing shape CLAUDE.md names: the map is pinned, so this pins its sum too.
    expect(DERIVE_JARGON_CEILING).toBe(27);
    expect(found.length).toBe(DERIVE_JARGON_CEILING);
  });

  it('the WHOLE module total does not grow, counting the files not yet reduced', () => {
    /**
     * 34 (reduced) + 97 (not yet reduced) = 131, measured 2026-11-05.
     *
     * RAISED 128 -> 131 across one day, and the argument is the one the docblock asks
     * for: the page did not gain a paragraph. `ModelDeprecationExposure.tsx` was already
     * rendering 2, on the Operate section of a core module, and was accounted for NOWHERE -
     * it is a module root file, so it matched no directory. Enrolling it moved the
     * denominator, not the content. The alarm write path's two new files are at 0.
     *
     * Published as one number because the page a reader sees does not know which list a
     * file is on.
     *
     * ── RE-MEASURED 2026-11-09: 131 -> 32 -> 20, OVER A POPULATION THREE TIMES LARGER ────
     * The 131 above was never the module's total. It summed the ENROLLED files, and the
     * population was a hand-kept list that covered 31 of the 103 files the shell mounts —
     * so 101 paragraphs on nineteen components were outside the sum entirely. The
     * population is the import graph now, and the honest total over all 64 owned files is
     * **20**, on four files.
     *
     * ── AND IT IS EXACT, NOT A CEILING, BECAUSE A CEILING CANNOT CATCH BEING LOOSENED ────
     * This was `toBeLessThanOrEqual`, and mutation caught the obvious thing on the second
     * attempt: raising the bound from 20 back to 32 leaves it GREEN. A one-sided bound can
     * only see growth past itself, never the bound moving. Loosening it is the cheapest way
     * to land 12 paragraphs, and it is a one-character diff.
     *
     * So the total is pinned exactly, with its per-file breakdown beside it. A reduction now
     * requires editing this number — which is the point: the diff then STATES the
     * improvement instead of silently absorbing it, and a regression cannot hide in slack.
     */
    const byFile = new Map(
      [...CEILINGS.map(c => c.file), ...UNREDUCED.map(c => c.file)]
        .map(file => [file.join('/'), countParagraphs(read(...file))] as const)
        .filter(([, n]) => n > 0),
    );
    expect(Object.fromEntries(byFile)).toEqual({
      'ModelManagement.tsx': 10,
      'loop/ModelLoopView.tsx': 6,
      'ModelDeprecationExposure.tsx': 2,
      // `ModelRegistry.tsx: 1` REMOVED 2026-11-17. Its single paragraph lived in the
      // standalone-mode block, which was deleted because `!embedded` was never true on
      // the only route that mounts the component -- so that paragraph had never rendered
      // for anyone. LOWERING this total is free by this file's own convention; what needed
      // the argument was the raise to 22 the day before.
      // RAISED 19 -> 21 on 2026-11-10, and the convention this file states is that lowering
      // is free while raising needs an argument. The argument: the dashboard had no numbers
      // on it at all. The tab split left the findings card alone on the module's front
      // door, publishing two findings, no totals, no cost and ~400px of dead space - it
      // said LESS than the page it replaced, which is what the user reported. The new card
      // joins spend to governance state and the two paragraphs are the ones that join
      // cannot do without: an explanation when one side did not answer, and the amounts
      // that qualify the total. They are on opposite arms of one conditional, so the page
      // a reader sees gains ONE.
      'models/SpendUnderGovernance.tsx': 2,
      // RAISED 21 -> 22 on 2026-11-16, and the argument is the one this docblock demands.
      // The paragraph is `ModelMonitoring.tsx`'s Emergency Interventions scope line, and it
      // is the CHEAPER half of a trade: the three cards in that panel each ended in a rose
      // `Execute` button whose whole handler was `setToast('Executing intervention: ' + …)`
      // — no request, no write, no badge — under a `Critical` severity pill. Three
      // fabricated ACTS were deleted and one sentence was added to say the panel performs
      // nothing. A fabricated act is the worst defect class this repo names, and the badge
      // vocabulary cannot express it, so prose is the only instrument available here.
      // `test_emergency_interventions_do_not_act` asserts this paragraph RENDERS, so the
      // two gates now hold each other: dropping the sentence to get back to 21 goes red
      // there, and adding a second one goes red here.
      'ModelMonitoring.tsx': 1,
    });
    const total = [...CEILINGS.map(c => c.file), ...UNREDUCED.map(c => c.file)]
      .reduce((sum, file) => sum + countParagraphs(read(...file)), 0);
    expect(total).toBe(21);
  });

  // Timeout comes from the describe-level budget above; see its docblock.
  it('no user-visible heading uses this module\'s internal vocabulary', () => {
    /**
     * USER FEEDBACK, verbatim: *"like this makes no sense to a user - The inversions —
     * where the ladder and reality disagree"*. They were right, and the diagnosis matters
     * more than the fix: the three TILES under that heading were already plain English
     * ("In production with NO evaluation", "Evaluated and never used", "In production with
     * no approval"). Only the heading was unreadable, and it made a clear card look
     * obscure.
     *
     * Four headings were invented vocabulary, all replaced 2026-11-04:
     *   "The inversions — where the ladder and reality disagree" -> "What needs attention"
     *   "One population, five rungs, and the gap between approval and production"
     *                                                     -> "From candidate to production"
     *   "The control loop, drawn as it actually runs" -> "How a model gets governed"
     *   "The cadence — configured and deliberately off" -> "Automatic re-evaluation"
     *
     * WHAT THIS GATE DOES NOT DO: it does not ban these words from CODE. `funnel`,
     * `spine`, `inversions` and `cadence` are good internal names and renaming them would
     * be churn with no reader benefit — there are 53 uses of `spine` as an identifier.
     * The gate applies only to `title=` / `subtitle=` JSX props and to `label:`/`hint:`/
     * `ctaLabel:` string values, which are the things a reader actually sees.
     */
    const JARGON = JARGON_WORDS;

    /**
     * SCOPE WIDENED 2026-11-04, and the reason is that the first version missed one.
     *
     * It scanned two files and only JSX string PROPS. The write-path drawer then shipped
     * "{rows.length} models in the population" as JSX TEXT in a third file, and I found it
     * by looking at a screenshot rather than by running this gate. A gate whose file list
     * has to be remembered is a gate that will be bypassed by the next new file.
     *
     * So: every `.ts`/`.tsx` under the module's own directories, and JSX text nodes as well
     * as props. The directory list is asserted non-empty below, because a glob that matches
     * nothing passes silently and is the classic way this kind of check dies.
     *
     * ── WIDENED AGAIN 2026-11-04, AND IT CAUGHT TWO MORE ───────────────────────────────
     * The list held six sub-directories and NOT the two places a reader of this module
     * spends most of their time: `approvals/`, which is the whole of the Approve section,
     * and `ModelManagement.tsx` itself, which sits at the module root and therefore matched
     * no directory. Both were rendering banned vocabulary to users — "List the models at
     * this rung" on the Approve section's own header, and "across the onboarding spine" /
     * "Spine note:" in the approval panel. Each was found by running this gate's own
     * patterns over the two files by hand, which is the tell that the file list was the
     * weakness rather than the patterns.
     *
     * A ROOT FILE NEEDS ITS OWN LIST because `readdirSync(GOVERN)` would pull in all ~120
     * components in the module root, most of which belong to other Govern surfaces. The
     * CEILINGS list above has the same shape and the same reason.
     */
    /**
     * WIDENED A THIRD TIME 2026-11-05, and the same way the previous two were earned: by
     * listing the module's own directories and comparing them to the array this gate used.
     * Three were missing — `dependencies`, `drift` and `evals` — each a real surface a
     * reader reaches from the Operate and Evaluate sections, and each therefore able to
     * render this module's internal vocabulary with no gate watching. It caught one
     * immediately: "The model population could not be read" in `evals/RunProbeAction.tsx`.
     * `enforce` is added in the same change that creates it.
     *
     * The directory list now lives in `MODULE_DIRS` at file scope, shared with the
     * accounting assertion above, because TWO lists of the module's own directories is how
     * the next one goes stale. A directory missing from it is the quietest way this gate
     * dies, so its existence is asserted rather than `continue`d past.
     */
    // One read for every owned file, root or nested. This used to branch on the old
    // `MODULE_ROOT_FILES` list to decide which reader to use; both arms resolve the same
    // path, so the branch was only ever a way for the list to be wrong in a second place.
    const files: Array<[string, string]> = moduleFiles().map(name => [
      name,
      readFileSync(resolve(GOVERN, ...name.split('/')), 'utf8'),
    ]);

    /**
     * ══════════════════════════════════════════════════════════════════════════════════════
     * THE MODULE'S OWN GUIDE PROSE LIVES IN A *SHARED* FILE, AND WAS OUTSIDE THIS SCAN
     * ══════════════════════════════════════════════════════════════════════════════════════
     *
     * ADDED 2026-11-10, and it is the sharpest hole this scan has had — sharper than the
     * three its docblocks above already record, because the exclusion that caused it is one
     * this file deliberately defends.
     *
     * `UnifiedGuide.tsx` is in `SHARED_WITH_OTHER_GOVERN_SURFACES`, and legitimately so:
     * it is imported by surfaces across Govern, and the identity assertion verifies that
     * membership against the import graph rather than taking it on trust. So the file is
     * correctly excluded from the module's PROSE CEILING — its paragraphs are not this
     * module's to count.
     *
     * But the file holds a `*_GUIDE` constant PER MODULE, and `MODELS_GUIDE` is model-module
     * content that renders on the model module's landing page. The exclusion is FILE-level
     * while the ownership is BLOCK-level, so this module's own front-door prose had no
     * jargon gate at all.
     *
     * WHAT THAT COST, measured: the first step read "One population, counted once. Five
     * rungs — candidates, evaluated, cleared the gate, approved, in production ...". Two
     * banned words, on the landing, for the whole life of this gate. They were found by
     * renaming that step for an unrelated reason (its title said "Overview" while the tab
     * read "Dashboard") — nothing was looking, and the fix for the title is what exposed
     * the body.
     *
     * So the BLOCK is scanned here while the FILE stays excluded. Both are right.
     */
    const guideSrc = readFileSync(resolve(GOVERN, 'UnifiedGuide.tsx'), 'utf8');
    const guideStart = guideSrc.indexOf('export const MODELS_GUIDE');
    const guideEnd = guideSrc.indexOf('export const RISK_GUIDE');
    // Both anchors asserted: `indexOf` returns -1 for a missing one and `slice(-1, -1)` is
    // the empty string, which would make this whole addition silently scan nothing — the
    // exact failure mode the rest of this file is built to refuse.
    expect(guideStart, 'MODELS_GUIDE not found in UnifiedGuide.tsx').toBeGreaterThan(-1);
    expect(guideEnd, 'RISK_GUIDE (the close anchor) not found').toBeGreaterThan(guideStart);
    files.push(['UnifiedGuide.tsx:MODELS_GUIDE', guideSrc.slice(guideStart, guideEnd)]);

    // A glob that matches nothing is the quietest possible failure.
    expect(files.length).toBeGreaterThan(10);
    // ...and the guide block really is in the scanned set, named so a reader of a failure
    // knows which of the two UnifiedGuide roles reported it.
    expect(files.map(([n]) => n)).toContain('UnifiedGuide.tsx:MODELS_GUIDE');
    // ...while the FILE stays out of the prose-ceiling population, which is a different
    // claim and must not drift into the opposite one.
    expect(moduleFiles()).not.toContain('UnifiedGuide.tsx');
    // ...and so is a root file that quietly stops being read.
    expect(files.map(([n]) => n)).toContain('ModelManagement.tsx');
    expect(files.some(([n]) => n.startsWith('approvals/'))).toBe(true);
    // EVERY NAMED DIRECTORY MUST EXIST. `moduleFiles()` skips a missing one, so until this
    // assertion a typo in the list removed a whole surface from the scan and the gate still
    // reported green. Added 2026-11-05 with the three directories that had been omitted.
    expect(MODULE_DIRS.filter(d => !existsSync(resolve(GOVERN, ...d)))).toEqual([]);
    for (const dir of MODULE_DIRS) {
      expect(files.some(([n]) => n.startsWith(`${dir.join('/')}/`))).toBe(true);
    }

    const offenders: string[] = [];
    for (const [name, raw] of files) {
      const src = codeOnly(raw);
      const patterns = jargonPatterns();
      /**
       * THE SCANNED PROP LIST IS PINNED, because deleting from it is free otherwise.
       *
       * Found by mutation 2026-11-09, immediately after `what` and `notStage` were ADDED to
       * close a real offender: removing `what` again left this test GREEN. Of course it did
       * — the offender it caught had just been reworded, so the pattern now matches nothing,
       * and a pattern that matches nothing can be deleted with no effect. The next string to
       * need it would then be invisible again, and the deletion that made it invisible would
       * have been a silent one-word diff inside a regex.
       *
       * This is the same accounting shape as the rest of the file: the thing being defended
       * is the SCAN's reach, so assert the reach itself rather than only its current output.
       * The regex is the single source — the names are parsed back out of it — so the pin
       * cannot drift from what actually runs.
       */
      const scannedProps = (patterns[0].source.match(/\(\?:([^)]+)\)/) ?? ['', ''])[1].split('|');
      expect(scannedProps.sort()).toEqual([
        'aria-label', 'detail', 'notStage', 'placeholder', 'source', 'subtitle', 'title',
        'titleTooltip', 'what',
      ]);

      /**
       * ── AND THE SECOND PATTERN'S KEY LIST, PINNED THE SAME WAY, 2026-11-10 ────────────
       *
       * Only `patterns[0]` was pinned, so the `key: 'value'` arm's list was free to shrink.
       * Mutation-confirmed the day `title` and `desc` were added to it: removing them again
       * left this file GREEN, for exactly the reason the pin above exists — the two
       * offenders they caught had just been fixed, and a pattern that matches nothing can be
       * deleted with no effect.
       *
       * That is the second time this one scan has had this hole. The lesson is in
       * CLAUDE.md as "pin the scan's REACH, not just its output", and the device is the
       * same: parse the names back out of the regex that actually runs, so the pin cannot
       * drift from it.
       */
      const scannedKeys = (patterns[1].source.match(/\(\?:([^)]+)\)/) ?? ['', ''])[1].split('|');
      expect(scannedKeys.sort()).toEqual([
        'countLabel', 'ctaLabel', 'desc', 'headline', 'hint', 'label', 'summary', 'title',
      ]);

      for (const re of patterns) {
        for (const m of src.matchAll(re)) {
          const text = m[1].trim();
          if (JARGON.test(text)) offenders.push(`${name}: ${text.slice(0, 80)}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it('the scan still CATCHES a planted offender, so the `;` exclusion did not blind it', () => {
    /**
     * THE COMPANION THAT MAKES THE TIGHTENING ABOVE SAFE TO BELIEVE.
     *
     * The scan above asserts `offenders === []`, and an empty result is exactly what a
     * BROKEN scan returns. That is this file's own oldest lesson in a new place: a pattern
     * that matches nothing passes silently, and on 2026-11-09 deleting a whole prop from
     * the list left the gate green for precisely that reason.
     *
     * So when the two rendered-text patterns were narrowed on 2026-11-10 to stop them
     * spanning code, the narrowing needed a positive control. Each case below is a string
     * the scan MUST still flag, and the last two are the ones the exclusion could
     * plausibly have broken.
     */
    const mustCatch: Array<[string, string]> = [
      ['a prop', '<Thing title="Across the onboarding spine" />'],
      ['JSX text', '<p>{rows.length} models in the population</p>'],
      ['a derive label', "const x = { label: 'List the models at this rung' };"],
      // THE TWO THE EXCLUSION COULD HAVE EATEN. Multi-line rendered text, and text
      // carrying an HTML entity whose `;` is followed by a letter rather than a break.
      ['multi-line JSX text', '<p>\n  the whole population could not be read\n</p>'],
      ['text with an entity', '<p>the population doesn&apos;t include it</p>'],
    ];
    for (const [what, src] of mustCatch) {
      const hits = jargonPatterns()
        .flatMap(re => [...src.matchAll(re)].map(m => m[1].trim()))
        .filter(t => JARGON_WORDS.test(t));
      expect(hits.length, `${what} must still be caught: ${src}`).toBeGreaterThan(0);
    }

    /**
     * AND THE FALSE POSITIVE IS GONE — the negative control, which is the half that
     * actually changed. This is real code from `ModelManagement.tsx`: a block end, then a
     * statement, then a generic type argument. The old pattern opened a window at the `}`
     * and closed it at the `<`, capturing the local variable `spine` and reporting three
     * lines of a `useMemo` as rendered prose.
     */
    const realCode = [
      '  }',
      '  const resolution = useMemo(() => resolveModelTab(a, b), [a, b]);',
      '  const [spine, setSpine] = useState<AwsModelOnboardingResponse | null>(null);',
    ].join('\n');
    const falseHits = jargonPatterns()
      .flatMap(re => [...realCode.matchAll(re)].map(m => m[1].trim()))
      .filter(t => JARGON_WORDS.test(t));
    expect(falseHits).toEqual([]);
  });

  it('the house exemplars have not drifted, so the ceilings still mean something', () => {
    // Every ceiling above is justified by comparison to these two. If they quietly
    // acquired body copy, the whole convention this file polices would have moved and the
    // numbers would be defending nothing.
    //
    // Measured 2026-11-04: AgentRegistry 0 in 2,845 lines, FleetOverview 1 in 3,153.
    expect(countParagraphs(read('AgentRegistry.tsx'))).toBeLessThanOrEqual(2);
    expect(countParagraphs(read('FleetOverview.tsx'))).toBeLessThanOrEqual(3);
  });

  it('the REDUCED set total does not grow, wherever the paragraphs are moved to', () => {
    /**
     * RENAMED 2026-11-05: this was called "the module total" and it is not one. It is the
     * total of `CEILINGS` — the files that have actually been reduced. The whole-module
     * figure is 131 and is asserted in its own test above, alongside the accounting
     * assertion that makes either number trustworthy. The original docblock follows
     * unchanged, because everything it says about relocation is still exactly right; what
     * it got wrong was the scope of the word "module".
     *
     * 31 -> 34 the same day, for THREE newly-accounted files and not one new paragraph:
     * `ModelDeprecationExposure.tsx` entered `CEILINGS` at its measured 2 when its dry-run
     * block became a real write path. Those 2 were already on the Operate section and
     * counted by nothing. See the whole-module test's note.
     *
     * THE GATE THAT CANNOT BE SIDESTEPPED BY RELOCATION.
     *
     * Per-file ceilings have an obvious hole: move eight paragraphs from a capped file
     * into a new uncapped one and every ceiling passes while the page is unchanged. The
     * user's complaint was about a RENDERED PAGE, not a file, so the real invariant is the
     * module's total.
     *
     * 31 = 19 (ModelLoopView) + 12 (ModelManagement) + 0 for every other enrolled file,
     * including `onboarding/modelOnboardingDerive.ts`, enrolled in this same change
     * because it is where the relocated content landed,
     * measured 2026-11-04 after the overview was rebuilt to lead with the verdict. Down
     * from 41, and before that from 44. Lower it freely; raising it needs an argument in
     * the commit message, which is the whole point -- the original 28 in one file
     * accumulated one reasonable-looking paragraph at a time and no single addition ever
     * looked wrong.
     *
     * THE TWO MOVES THAT TOOK 41 TO 31, and neither deleted a derived string:
     *   · the two problem cards merged. 1,142px answering one question from two code
     *     paths became one list; the second copy of the verdict sentence became the
     *     funnel heading's tooltip.
     *   · the four disclosures went behind one collapsed summary carrying their count,
     *     and the loop diagram and the schedule became collapsed cards with their
     *     findings on their summary lines.
     *
     * It stayed 41 across the write path's four new files, all enrolled at zero, which is
     * the property this assertion exists to have: the ceiling list grows with the module
     * and the TOTAL does not.
     *
     * ── WHAT THIS ASSERTS NOW THAT `UNREDUCED` IS EMPTY ──────────────────────────────────
     * It summed `CEILINGS` while the assertion above summed `CEILINGS + UNREDUCED`, so the
     * two differed by exactly the unreduced set. `UNREDUCED` is `[]` as of 2026-11-09, so
     * both sums are now over the SAME population and re-asserting the number here would be
     * a duplicate — and a duplicate of a pinned number is worse than nothing, because the
     * next person to lower one has two places to look and no signal that there are two.
     *
     * So this asserts the thing that is actually still distinct: that the two populations
     * HAVE converged, and that the convergence is because the unreduced set is empty rather
     * than because someone shortened a list. If a file is ever enrolled as measured-but-not-
     * reduced again, this goes red and the exact total above becomes the two-number split
     * it used to be.
     */
    const reducedOnly = CEILINGS.reduce((sum, { file }) => sum + countParagraphs(read(...file)), 0);
    const withUnreduced = [...CEILINGS.map(c => c.file), ...UNREDUCED.map(c => c.file)]
      .reduce((sum, file) => sum + countParagraphs(read(...file)), 0);
    expect(UNREDUCED).toEqual([]);
    expect(reducedOnly).toBe(withUnreduced);
    // And the reduced set is the whole module, which is the claim the empty list makes.
    expect(CEILINGS.length).toBe(moduleFiles().length);
  });

  it('the stage card renders one paragraph, with definition and method in the tooltip', () => {
    const src = read('loop', 'ModelLoopView.tsx');
    // THE SPECIFIC REGRESSION: three stacked paragraphs per stage, times seven stages.
    expect(src).not.toMatch(/<p[^>]*>\{view\.definition\}<\/p>/);
    expect(src).not.toMatch(/Method:<\/span> \{view\.method\}/);
    // They must still be REACHABLE - moved, not deleted.
    expect(src).toContain('function stageTooltip(');
    expect(src).toContain('view.definition');
    expect(src).toContain('`Method: ${view.method}`');
    // RE-POINTED TWICE ON 2026-11-09, and the second time is the interesting one.
    //
    // It first asserted `title={tip}`, `StageCard`'s local binding. `StageCard` became
    // `BoardStageCard` (a `<div>`, not a `<button>`, because a card holding per-finding
    // act buttons cannot itself be one without nesting buttons). Then the grid of cards
    // was replaced by a RAIL plus proportional detail rows, so `BoardStageCard` is gone
    // and the tooltip lives on two surfaces: the rail node and `StageDetailRow`.
    //
    // Which is why this now COUNTS the sites rather than asserting one: a `toContain`
    // would be satisfied by either, and the rail losing its tooltip while the row kept
    // one is exactly the half-fix this gate exists to catch.
    // Asserting the whole attribute rather than the fragment, per the house rule that a
    // fragment is satisfied by a sibling line.
    expect((src.match(/title=\{stageTooltip\(/g) ?? [])).toHaveLength(2);
    expect(src).toContain('title={stageTooltip(s.view)}');
    expect(src).toContain('title={stageTooltip(view)}');
    // And `state` stays visible, because it is the finding.
    expect(src).toContain('{view.state}');
    // The card must not be a button, which is the correctness half of the change: the
    // findings inside it carry their own acts, and nested buttons break keyboard traversal.
    // The DETAIL ROW must not be a button (it holds act buttons). The RAIL NODE is
    // allowed to be one and is: it holds no nested control, only a stage label and a
    // count, and a clickable step is the affordance a rail needs.
    expect(src).not.toMatch(/<button[\s\S]{0,200}?title=\{stageTooltip\(view\)\}/);
    expect(src).toMatch(/<button[\s\S]{0,400}?title=\{stageTooltip\(s\.view\)\}/);
  });

  it('the cadence sentence is not printed twice on one screen', () => {
    const view = read('loop', 'ModelLoopView.tsx');
    const derive = read('loop', 'modelLoopDerive.ts');
    // The derive feeds it to the schedule stage card's `state` - that is its one home.
    expect(derive).toContain('automation.cadence_summary');
    // The view must not ALSO print it as body copy. Measured 2026-11-04: it did, so the
    // same backend sentence appeared twice on the overview.
    expect(view).not.toMatch(/<p[^>]*>\s*\{automation\.cadence_summary\}\s*<\/p>/);
    // Still reachable from the strip it describes.
    expect(view).toContain('title={automation.cadence_summary}');
  });

  it('the read-status card appears only when a read actually failed', () => {
    const src = read('loop', 'ModelLoopView.tsx');
    // On the happy path - the live state, all four reads answering - a full card whose
    // content is "all four answered" is a heading and two sentences saying nothing
    // happened. It must be a chip there and a card only when it is a finding.
    expect(src).toContain('unanswered.length === 0 ?');
    expect(src).toContain('All four reads answered');
    expect(src).toContain('A read did not answer');
    // The derive still returns every row with its consequence.
    expect(src).toContain('unanswered.map');
  });

  /**
   * THE DIAGRAM IS OPEN AGAIN, AND THE REASON IT WAS CLOSED IS WHY IT CAN BE.
   *
   * ── WHAT THIS GATE USED TO ASSERT, and it was right then ─────────────────────────────
   * `it('the loop diagram is collapsed, and still says the loop does not close')`. Measured
   * in a browser on 2026-11-04: the seven-step diagram was 678px and the SECOND element on
   * the page on every visit. It was reference — seven definitions and seven methods — and a
   * reader opens this surface to find out what is wrong, so it became a `<details>`.
   *
   * ── WHY IT IS OPEN FROM 2026-11-09 ───────────────────────────────────────────────────
   * The user, shown the result: *"i dont like the overview page we need to enhance this and
   * show all modules in the lifecyle in a better format"*. The collapse had worked exactly
   * as designed and the cost was that the module's own lifecycle became the least visible
   * thing on its front door — a grey "click to expand" strip under 623px of near-identical
   * pink rows.
   *
   * The old argument applies to a stage card carrying a DEFINITION. It stops applying once
   * the stage carries the FINDING that belongs to it, which is what `modelLifecycleBoard.ts`
   * now joins. So the content changed first and the card opened second: each stage renders
   * its measured count, its own state, and the findings whose subject is that stage, with
   * the definition and the method on hover where this module puts a method.
   *
   * ── WHAT THIS GATE DEFENDS NOW ───────────────────────────────────────────────────────
   * The same thing it always defended, from the opposite direction. It existed because the
   * diagram is where the module says the loop DOES NOT CLOSE, and hiding that behind a
   * closed card would be the most misleading change this module could make. Open, the risk
   * inverts: the break becomes one card among seven, and `ENFORCE_GAP` gets flattened into
   * a tidy grid cell. So this asserts the break is SEVERED — its own panel, outside the
   * grid, with both of its full-weight statements — and that opening the card did not
   * re-admit the 678px of reference prose that justified closing it.
   */
  it('the board is OPEN, and the break is severed rather than flattened into the grid', () => {
    const src = read('loop', 'ModelLoopView.tsx');
    // NOT a `<details>` any more. The card is a card, with a heading.
    expect(src).not.toMatch(/<details className=\{CARD\}>[\s\S]{0,400}How a model gets governed/);
    // RENAMED 2026-11-09 at the user's request: "instead of the model control loop can we
    // call it the model pipeline". Only the RENDERED string changed - `LOOP_STAGES`,
    // `loopStages` and `ModelLoopView` keep their names, because they are not rendered and
    // four value-gated tests pin them.
    expect(src).toContain('title="The model pipeline"');
    expect(src).not.toContain('The model control loop');
    // The six observing stages are in the grid; the seventh is NOT, and the split is on
    // `isBreak` from the derive rather than on the literal 'enforce' spelled here.
    // The grid of six equal cards became a rail plus proportional detail rows, so the
    // split is now on `isBreak` AND `needsDetailRow`. Still never on the literal
    // 'enforce', which would be a second definition of which stage is the broken one.
    expect(src).toContain('board.stages.filter((s) => !s.view.isBreak && needsDetailRow(s))');
    expect(src).not.toContain("stages.filter((s) => s.stage !== 'enforce')");
    // The break keeps its severed panel and its dashed divider.
    expect(src).toContain('the loop does not close');
    expect(src).toContain('border-2 border-dashed border-rose-300');
    // ...and BOTH full-weight statements, still interpolated from the value-gated const
    // rather than re-typed. Only the METHOD is behind a click.
    for (const field of ['what', 'why', 'method'] as const) {
      expect(src, `ENFORCE_GAP.${field} must still reach the screen`)
        .toContain(`{ENFORCE_GAP.${field}}`);
    }
    expect(src).toMatch(/<p className="text-xs text-rose-800[^"]*">\s*\n?\s*\{ENFORCE_GAP\.what\}/);
    // THE REFERENCE PROSE DID NOT COME BACK WITH THE CARD. Opening it is only defensible
    // because the stage cards tell rather than teach: the definition and the method are
    // still on hover, and this file's paragraph ceiling (6) is what stops them returning
    // as body copy. Asserted here too so the connection is stated where the card is.
    expect(src).not.toMatch(/<p[^>]*>\{view\.definition\}<\/p>/);
    expect(src).not.toMatch(/<p[^>]*>\{view\.method\}<\/p>/);
    expect(countParagraphs(src)).toBeLessThanOrEqual(6);
  });

  it('the schedule is collapsed, and its state is on the summary line', () => {
    const src = read('loop', 'ModelLoopView.tsx');
    expect(src).toMatch(/<details className=\{CARD\}>[\s\S]{0,400}Automatic re-evaluation/);
    /*
     * SLICED TO THIS CARD'S OWN SUMMARY, not matched with a window from the first
     * `<summary` in the file. The first version did the latter and FAILED — there are two
     * collapsed cards now and the loop diagram's summary comes first, so the window landed
     * on the wrong card. A window-from-the-first-match gate on a file with two of
     * something is the sibling of the substring trap: it passes or fails on the wrong
     * subject, and here it happened to fail. Both anchors are code, and the slice length
     * is checked, because a `-1` from `indexOf` would silently make this the whole file.
     */
    const start = src.indexOf('Automatic re-evaluation');
    expect(start).toBeGreaterThan(0);
    const summary = src.slice(start, src.indexOf('</summary>', start));
    expect(summary.length).toBeGreaterThan(200);
    expect(summary.length).toBeLessThan(1500);
    // ALL FOUR STATES stay distinguishable while the card is shut — enabled, deliberately
    // disabled, never built, unmeasured — because the tone pill is on the summary. A
    // `configured_disabled` painted as an error sends someone to fix a deliberate
    // configuration; an unmeasured one painted green is an all-clear over no measurement.
    expect(summary).toContain('CADENCE_TONE_CLASS[tone]');
    expect(summary).toContain('CADENCE_TONE_LABEL[tone]');
    // The in-flight arm must NOT render a verdict: the read has not finished failing yet.
    expect(summary)
      .toMatch(/automationDone \? CADENCE_TONE_LABEL\[tone\] : 'reading the schedule'/);
    // The badge travels with it, so a collapsed card is not an unbadged one.
    expect(summary).toContain('live={automationMeasured}');
  });

  it('the policy provenance block is collapsed, and still carries every line', () => {
    const src = read('loop', 'ModelLoopView.tsx');
    expect(src).toContain('<details');
    expect(src).toContain('click to expand');
    // Collapsed, NOT truncated: every line the derive returns is rendered inside.
    expect(src).toContain('provenanceLines.map');
    expect(src).toContain('provenanceLines.length');
  });
});
