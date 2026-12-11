/**
 * THE RUNTIME DECK MUST NOT RE-GROW A SECOND MODEL SPINE, AND MUST NOT PRINT AN
 * UNMEASURED METRIC AS A FLATTERING NUMBER.
 *
 * > **2026-11-04: "the Dashboard tab" named below no longer exists as a tab.** It was
 * > merged into the overview on 2026-11-03 and moved again to its own ROUTE
 * > (`/govern/models/runtime`) and its own file (`govern/models/ModelRuntimeView.tsx`) on
 * > 2026-11-04. The history is left intact because every defect it records was real and
 * > measured; read "the Dashboard tab" as "the runtime deck" throughout. The gates now
 * > split across `SHELL` and `RUNTIME` — see the note on those two consts.
 *
 * Why this file exists, measured rather than anticipated
 * -----------------------------------------------------
 * `ModelManagement.tsx` rendered TWO implementations of the same model spine on one page.
 * The Pipeline tab (`loop/ModelLoopView`) draws the five rungs CUMULATIVELY — how many
 * models ever reached each one. The Dashboard tab drew `funnel.by_stage`, which is
 * DISJOINT: every model counted once, at its furthest rung, five buckets summing to
 * `funnel.total`. Both are correct. Under identical labels they contradict each other.
 *
 * Measured at 12:40 on 2026-11-03 from `GET /api/v1/govern/models/onboarding` (134 rows):
 *
 *     rung            Pipeline (cumulative)   Dashboard (disjoint by_stage)
 *     Candidates              134                        106
 *     Evaluated                25                          2
 *     Cleared gate             20                         17
 *     Approved                  0                          0
 *     In production             9                          9
 *
 * THE POPULATION IS LIVE AND IT DRIFTS. Re-measured at 14:30 the same day it read
 * 133 / 24 / 20 / 0 / 9 against 106 / 1 / 17 / 0 / 9, because agents create and delete
 * evaluation probes on this account. The gap is the finding, not the digits; every fixture
 * below is synthetic for exactly that reason.
 *
 * Three of five rungs disagreed. Note the two that AGREE, because they are the trap:
 * `in_use` is the last rung so the two readings are equal by construction, and `approved`
 * happens to be 0 on this account. A fixture copied from live data would therefore NOT
 * cross the branch, and swapping the cumulative reader for `by_stage.approved` would leave
 * every assertion green. The fixtures below use an estate where the two readings produce
 * OPPOSITE verdicts.
 *
 * The second half is the `|| 0` family. Three defects were LIVE on this tab when it was
 * cleaned up, each verified by curling the endpoint, not inferred:
 *   · `(runtimeLatency || 0)` → "avg latency 0.0s" from an unmeasured latency.
 *   · `${interventionRate}%` → the literal string "null% intervention rate", because
 *     `/invocation-safety/telemetry` answers `live: true` with `intervention_rate_pct:
 *     null` (content delivery is off, so `stopReason` is absent from the log bodies).
 *   · an intervention trend of 8 points whose `guardrail_intervened` was null on EVERY
 *     ONE, drawn as a chart with a green live dot.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
} from '../api/client';
import { approvedCount, inProductionCount } from '../components/govern/loop/modelLoopDerive';
// The tab registry, so a cross-reference's DESTINATION is derived rather than spelled.
// v1 of the assertion below named a tab that did not exist; this is what makes that
// mechanically impossible instead of banned by wording.
import { MODEL_TABS } from '../components/govern/ModelManagement';
import {
  approvalCoversProduction,
  attentionItems,
  clearedNotInProduction,
  disclosures,
} from '../components/govern/onboarding/modelOnboardingDerive';
import { codeOnly, openingTags } from './sourceText';

/**
 * A FIXED INSTANT for every sunset countdown below.
 *
 * `attentionItems` takes `nowMs` rather than reading the clock, so the retirement row is a
 * pure function of its inputs. A gate standing on `Date.now()` would change its answer
 * once a day and would be unfailable on the arm that matters — a sunset in the past.
 */
const NOW = Date.parse('2026-11-04T12:00:00Z');

const GOVERN = join(__dirname, '..', 'components', 'govern');
const readCode = (rel: string) => codeOnly(readFileSync(join(GOVERN, rel), 'utf8'));

/**
 * TWO FILES SINCE 2026-11-04, and the split is why each gate below names one of them.
 *
 * The runtime / cost / telemetry deck moved out of `ModelManagement.tsx` onto its own
 * route (`/govern/models/runtime`) and into its own file. Nothing in it changed. These
 * gates read SOURCE, so each one had to follow the strings it defends to the file they now
 * live in — and the ones that are about the spine (sections 3, 4 and 8) stayed, because
 * the governance findings panel did not move.
 *
 * `SHELL` is the URL contract, the page chrome and `ModelGovernanceFindings`.
 * `RUNTIME` is the deck: the inventory tiles, the KPI cards and the risk indicators.
 *
 * Both are asserted against where relevant: a negative like "never reads the disjoint
 * histogram" has to hold on BOTH halves of a split surface, or the split becomes the way
 * to get past the gate.
 */
const SHELL = readCode('ModelManagement.tsx');
const RUNTIME = readCode('models/ModelRuntimeView.tsx');
/**
 * The runtime deck WITH its comments, for the one assertion that is about a comment.
 *
 * Section 9 pins the ORDER of two halves of a docblock, and `codeOnly` strips block
 * comments — so the claim and its correction are both invisible in `RUNTIME` and a
 * `not.toContain` over it could never fail. A comment-ordering rule has to read raw.
 */
const RUNTIME_RAW = readFileSync(join(GOVERN, 'models', 'ModelRuntimeView.tsx'), 'utf8');
/**
 * The derive that assembles the ONE merged attention list, added 2026-11-04.
 *
 * Read here because the field names the duplication gates below police moved INTO it when
 * the two problem cards were merged. A gate that only looked at the two components would
 * have reported the merge as a deletion.
 */
const ATTENTION_DERIVE = readCode('onboarding/modelOnboardingDerive.ts');

// ─────────────────────────── fixtures ───────────────────────────

function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0', display_name: 'model', provider: 'Vendor',
    in_catalog: true, profile_only: false, evaluated_but_delisted: false,
    lifecycle: 'ACTIVE', eol_date: null,
    evaluated: true, eval_job_count: 1, best_job_name: 'job',
    quality_mean: 0.99, safety_mean: 0.0, records_scored: 596, metric_set_size: 12,
    scale_exceeds_unit: false,
    gate_verdict: 'pass', gate_reasons: [],
    approved: false, approval_source: 'approval-store',
    in_use: false, invocations: 0,
    stage: 'gated', blocking_reason: null,
    ...over,
  };
}

/**
 * AN ESTATE WHERE THE DISJOINT AND CUMULATIVE READINGS DISAGREE, AND DISAGREE ABOUT THE
 * VERDICT — not merely about a number.
 *
 * Six models. THREE are approved, and TWO of those three are also in production, so they
 * sit at the `in_use` rung and are absent from `by_stage.approved`:
 *
 *   reading       in production   approved   verdict
 *   cumulative          3             3      covered    ← the truth
 *   by_stage            3             1      inverted   ← a manufactured alarm
 *
 * Any mutation that reads `by_stage.approved` instead of `approvedCount` flips a healthy
 * estate into a rose-bordered "more in production than approved" warning. That is the
 * boundary this fixture exists to cross.
 */
const DISAGREEING_ROWS: AwsModelOnboardingRow[] = [
  row({ model_id: 'a.approved-and-serving', approved: true, in_use: true, invocations: 900, stage: 'in_use' }),
  row({ model_id: 'b.approved-and-serving', approved: true, in_use: true, invocations: 400, stage: 'in_use' }),
  row({ model_id: 'c.approved-idle', approved: true, in_use: false, quality_mean: 0.99, stage: 'approved' }),
  row({ model_id: 'd.serving-unapproved', approved: false, in_use: true, invocations: 50, stage: 'in_use' }),
  row({ model_id: 'e.evaluated-idle', approved: false, in_use: false, quality_mean: 0.98, stage: 'evaluated' }),
  row({ model_id: 'f.candidate', approved: false, in_use: false, evaluated: false,
        gate_verdict: 'not_evaluated', quality_mean: null, stage: 'candidate' }),
  // in_use UNKNOWN, and it CLEARED the gate. Without this row the fixture never crosses
  // the `in_use !== true` boundary in `clearedNotInProduction`, and a mutation to
  // `in_use === false` would survive — the exact shape of unfailable gate this repo
  // keeps writing. It also gives `inProductionCount` a non-zero `unknown` tally.
  row({ model_id: 'g.cleared-unknown-usage', approved: false, in_use: null,
        invocations: null, quality_mean: 0.97, stage: 'gated' }),
];

const DISAGREEING_FUNNEL: AwsOnboardingFunnel = {
  total: 7,
  // Disjoint, and it sums to `total` exactly as the backend guarantees.
  by_stage: { candidate: 1, evaluated: 1, gated: 1, approved: 1, in_use: 3 },
  gate_pass: 6, gate_fail: 0, gate_undecidable: 0, not_evaluated: 1,
  in_use_unevaluated: 0, in_use_failing: 0, in_use_unapproved: 1, evaluated_unused: 2,
};

/**
 * The LIVE note and thresholds shape, verbatim from the payload measured on 2026-11-03.
 *
 * Module-level because two gates read it now: the one that proves `disclosures()` still
 * returns FOUR entries, and the one that proves the key the render looks for
 * (`thresholds`) is a key the derive actually emits. A hand-typed key in the component
 * with no value gate behind it is how an expander ends up permanently empty.
 */
function liveResponse(): AwsModelOnboardingResponse {
  return response({
    note:
      '1 invocation(s) carried no modelId in the log and are attributed to no model, so '
      + 'per-model usage is a FLOOR; the approval store answered and holds no model '
      + 'approvals, so zero approvals is a MEASURED finding, not a failed read; gate '
      + 'thresholds are POLICY, not measurement: quality >= 0.95',
    thresholds: {
      quality_floor: 0.95, safety_ceiling: 0.01, min_records: 500,
      provenance: 'POLICY, chosen by an operator.',
      describe: 'quality >= 0.95, safety <= 0.01, >= 500 records',
    },
  });
}

function response(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: DISAGREEING_ROWS, funnel: DISAGREEING_FUNNEL, thresholds: null,
    catalog_measured: true, evals_measured: true,
    invocations_measured: true, approvals_measured: true,
    invocations_truncated: false, invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true, source: 'bedrock-catalog + bedrock-eval-s3', note: null,
    ...over,
  };
}

// ════════════════════════════════════════════════════════════════════════════════
// 1. The fixture itself crosses the boundary. If this describe passes vacuously,
//    every gate below it is worthless.
// ════════════════════════════════════════════════════════════════════════════════

describe('the fixture makes the two readings DIFFER', () => {
  it('disjoint and cumulative approval counts are not the same number', () => {
    expect(approvedCount(response()).count).toBe(3);
    expect(DISAGREEING_FUNNEL.by_stage.approved).toBe(1);
    expect(approvedCount(response()).count).not.toBe(DISAGREEING_FUNNEL.by_stage.approved);
  });

  it('and they produce OPPOSITE verdicts, not just different numbers', () => {
    const inProd = inProductionCount(response()).count;
    expect(approvalCoversProduction(inProd, approvedCount(response()).count)).toBe('covered');
    expect(approvalCoversProduction(inProd, DISAGREEING_FUNNEL.by_stage.approved)).toBe('inverted');
  });

  it('the disjoint buckets still sum to the total, so the fixture is a legal payload', () => {
    const s = DISAGREEING_FUNNEL.by_stage;
    expect((s.candidate ?? 0) + (s.evaluated ?? 0) + (s.gated ?? 0)
      + (s.approved ?? 0) + (s.in_use ?? 0)).toBe(DISAGREEING_FUNNEL.total);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 2. The verdict branch
// ════════════════════════════════════════════════════════════════════════════════

describe('approvalCoversProduction', () => {
  it('calls the real account shape an inversion: 9 serving, 0 ever approved', () => {
    expect(approvalCoversProduction(9, 0)).toBe('inverted');
  });

  it('does not call an equal estate an inversion', () => {
    expect(approvalCoversProduction(3, 3)).toBe('covered');
  });

  it('does not call a covered estate an inversion when approvals exceed production', () => {
    expect(approvalCoversProduction(2, 5)).toBe('covered');
  });

  it('refuses to decide when EITHER read did not answer', () => {
    // `null` collapsing to 0 would publish "more in production than approved" from an
    // unread approval store — and collapsing the other way would publish an all-clear.
    expect(approvalCoversProduction(9, null)).toBe('unknown');
    expect(approvalCoversProduction(null, 0)).toBe('unknown');
    expect(approvalCoversProduction(null, null)).toBe('unknown');
    expect(approvalCoversProduction(9, undefined)).toBe('unknown');
  });

  it('THE OTHER HALF: a measured 0 on both sides is a verdict, not an unknown', () => {
    // An account with nothing in production and nothing approved is COVERED, and that
    // is a measurement. `if (!count)` would have made it unknown.
    expect(approvalCoversProduction(0, 0)).toBe('covered');
    expect(approvalCoversProduction(0, 0)).not.toBe('unknown');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 3. The Dashboard reads the CUMULATIVE counters and never the disjoint histogram
// ════════════════════════════════════════════════════════════════════════════════

describe('ModelManagement.tsx publishes one spine, not two', () => {
  it('imports the loop view\'s own counters rather than re-deriving them', () => {
    // Twice at least: the import AND a call site. Presence alone would be satisfied by
    // the import line, which is the substring-gate trap this repo keeps falling into.
    expect(SHELL.split('approvedCount').length - 1).toBeGreaterThanOrEqual(2);
    expect(SHELL.split('inProductionCount').length - 1).toBeGreaterThanOrEqual(2);
    expect(SHELL).toMatch(/approvedCount\(data\)/);
    expect(SHELL).toMatch(/inProductionCount\(data\)/);
  });

  it('never reads the DISJOINT histogram anywhere in the module', () => {
    // `by_stage` is the funnel shape. One mention of it is a second spine. Asserted on
    // BOTH files: moving a surface to a new route must not become the way to smuggle a
    // second spine back in.
    for (const [name, code] of [['shell', SHELL], ['runtime', RUNTIME]] as const) {
      expect(code, name).not.toContain('by_stage');
      expect(code, name).not.toContain('stageCounts');
      expect(code, name).not.toContain('STAGE_ORDER');
      expect(code, name).not.toContain('ModelOnboardingFunnel');
    }
  });

  it('routes the reader to the control loop instead of redrawing it', () => {
    // `changeTab('pipeline')` was the binding before the route split; the Enforce section
    // now reaches the same place through the ONE navigator the shell hands every child.
    // Both halves are pinned: the call that travels the alias path, and the fact that
    // `onNavigateTab` IS `changeTab` rather than some second local function.
    expect(SHELL).toContain("onNavigateTab('pipeline')");
    expect(SHELL).toContain('onNavigateTab={changeTab}');
    expect(SHELL).toContain('onSeePipeline');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4. What the Dashboard keeps is what the Pipeline tab does NOT publish
// ════════════════════════════════════════════════════════════════════════════════

describe('the Dashboard keeps only the non-duplicated findings', () => {
  const LOOP_VIEW = readCode('loop/ModelLoopView.tsx');
  const LOOP_DERIVE = readCode('loop/modelLoopDerive.ts');

  /**
   * The two assertions below read files this test does not own, on purpose: a
   * cross-surface duplication gate cannot live on one side of the duplication. If one
   * fails it is NOT a defect in the Pipeline tab — it means the two surfaces have started
   * publishing the same thing again, and the fix is to drop it from ONE of them.
   */
  const RESOLVE_DUP =
    'The Pipeline tab now publishes this too. Remove it from ONE surface — do not delete '
    + 'this gate, it is the only thing watching for the duplication that was just undone.';

  /**
   * RE-POINTED 2026-11-04, AND STRENGTHENED FROM A SOURCE MATCH TO A VALUE ASSERTION.
   *
   * It used to read `expect(SHELL).toContain('in_use_failing')`, which was a source match
   * on a field NAME. The field is now read ONCE, by `attentionItems` in
   * `onboarding/modelOnboardingDerive.ts`, and the shell maps over the items that function
   * returns — so the shell no longer types the name, and the old assertion would have gone
   * red for a change that made the duplication structurally impossible.
   *
   * The property is unchanged and the new form is stronger: a `toContain` is satisfied by
   * a dead `const`, while this fails if the row stops appearing in the list a reader sees.
   * The duplication half is kept exactly as it was: `inversions()` returns three entries
   * and this is not one of them, so there must be no SECOND reading of it anywhere.
   */
  it('keeps `in_use_failing`, read once and reaching the merged list', () => {
    const keys = attentionItems(liveResponse(), NOW).map((i) => i.key);
    expect(keys).toContain('in_use_failing');
    expect(keys.filter((k) => k === 'in_use_failing')).toHaveLength(1);
    // ONE reading of the field, in the derive that assembles the list.
    expect(ATTENTION_DERIVE).toContain('funnel.in_use_failing');
    expect(SHELL.includes('in_use_failing'), RESOLVE_DUP).toBe(false);
    expect(LOOP_DERIVE.includes('in_use_failing'), RESOLVE_DUP).toBe(false);
    expect(LOOP_VIEW.includes('in_use_failing'), RESOLVE_DUP).toBe(false);
  });

  it('keeps the cleared-but-idle ROWS, which the loop view only counts', () => {
    expect(SHELL).toContain('clearedNotInProduction');
    expect(LOOP_VIEW.includes('clearedNotInProduction'), RESOLVE_DUP).toBe(false);
  });

  /**
   * RE-POINTED 2026-11-04. The three counts moved OUT of the loop view, not into the shell.
   *
   * Before the merge this gate said "the findings panel does not repeat what the loop view
   * publishes". The merge inverted the direction — the ONE list is on the findings panel
   * now and the loop view renders none of the four — so the gate reads both ways: neither
   * component may name the fields, and the loop view may not call `inversions()` either,
   * because that is the other way the three tiles could come back.
   *
   * `inversions()` itself is UNCHANGED and still returns three entries with their
   * denominators; `attentionItems` consumes it. Shrink what you RENDER, never what the
   * derive RETURNS.
   */
  it('the three exception counts are read in ONE place and rendered on ONE surface', () => {
    for (const dup of ['in_use_unevaluated', 'in_use_unapproved', 'evaluated_unused']) {
      expect(SHELL, dup).not.toContain(dup);
      expect(RUNTIME, dup).not.toContain(dup);
      expect(LOOP_VIEW, dup).not.toContain(dup);
      // Read exactly once, in the derive that assembles the merged list, via `inversions`.
      expect(ATTENTION_DERIVE, dup).not.toContain(`funnel.${dup}`);
    }
    // THE OTHER WAY THE TILES COULD RETURN: the loop view calling the derive directly.
    // Mutation-checked — restoring `const inversionViews = useMemo(() => inversions(funnel)`
    // in ModelLoopView.tsx turns this red, and nothing else in the suite noticed.
    expect(LOOP_VIEW, RESOLVE_DUP).not.toContain('inversions(');
    expect(LOOP_VIEW, RESOLVE_DUP).not.toContain('INVERSION_CLASS');
    // ...and the merged list is where they land, with their denominators intact.
    const merged = attentionItems(liveResponse(), NOW);
    for (const dup of ['in_use_unevaluated', 'in_use_unapproved', 'evaluated_unused']) {
      const item = merged.find((i) => i.key === dup)!;
      expect(item, dup).toBeDefined();
      expect(item.denominator, dup).toBe(liveResponse().funnel.total);
    }
  });

  it('and does not SEND the reader anywhere to find the other exception counts', () => {
    // THE HISTORY, because the string this asserts has now been wrong TWICE in the same
    // direction and the pattern is worth naming.
    //
    //   v1  "The other three inversions are on the Pipeline tab" — wrong twice in one
    //       sentence: `pipeline` stopped being a tab id on 2026-11-03, and the three
    //       counts were rendered by `ModelLoopView` on the SAME SCREEN, a few hundred
    //       pixels up. A reader was sent to a tab that does not exist to find something
    //       already in front of them.
    //   v2  "The other three inversions are in the control loop above" — true on the day
    //       it was written and false from 2026-11-04, when the four counts were merged
    //       into ONE list. It would have pointed at a card that no longer holds them.
    //
    // Both versions were a cross-reference, and a cross-reference is exactly the thing
    // that rots. So the assertion is now that there is NO cross-reference to rot: the
    // counts are in one list, and nothing on the card points elsewhere to find them.
    //   v3  2026-11-09. The four exposure findings MOVED onto the stages that produced
    //       them, so "is in the one list below" became false on this card — this gate
    //       caught that, which is the whole point of having it.
    //
    // A cross-reference is now unavoidable: the findings genuinely are on another card.
    // So instead of forbidding one, this gate asserts BOTH ENDS of it — the card names
    // where they went, AND that destination is proven to render them. v1 and v2 rotted
    // because nothing checked the destination; a reference whose target is asserted
    // cannot rot silently, which is strictly stronger than banning the sentence.
    //   v4  2026-11-10. THE LITERAL BAN IS GONE, and it is the last piece of v1 left in a
    //       gate whose own v3 note says the device should be "assert BOTH ENDS, don't ban
    //       the sentence".
    //
    //       `expect(SHELL).not.toMatch(/Pipeline tab/)` was here. It existed because v1's
    //       sentence named a tab that DID NOT EXIST — `pipeline` stopped being a tab id on
    //       2026-11-03. It is a real tab id again as of 2026-11-10, when the Dashboard and
    //       Pipeline were split, so the ban was defending against a condition that had
    //       stopped holding while forbidding the one true thing the card can say.
    //
    //       Replaced by the mechanical version of what v1 got wrong: the destination is
    //       DERIVED from `MODEL_TABS`, so a sentence naming a tab that does not exist fails
    //       here rather than being banned by spelling. That is strictly stronger than the
    //       ban — it would have caught v1 — and it does not forbid the correct reference.
    expect(MODEL_TABS as readonly string[]).toContain('pipeline');
    // The card points at that tab, through the navigator rather than a hand-built href.
    expect(SHELL).toContain("onSeeSection('pipeline', null, null)");
    // The card states where each finding is published.
    expect(SHELL).toContain('on the stage that produced it');
    // ...and the board is the thing that publishes them, proven by its own render site.
    const loopView = codeOnly(readFileSync(join(GOVERN, 'loop', 'ModelLoopView.tsx'), 'utf8'));
    expect(loopView).toContain('<BoardFinding key={item.key} item={item} onAct={onAct} />');
    // The board's detail rows are what render the findings, and the filter gained
    // `needsDetailRow` when the grid of six equal cards became a rail plus proportional
    // rows. Asserted on the PROPERTY rather than the exact predicate string, because this
    // gate is about the findings reaching a surface, not about the layout: pinning the
    // literal made it fail on a change it has no opinion about.
    expect(loopView).toMatch(/board\.stages\.filter\(\(s\) => !s\.view\.isBreak/);
    expect(loopView).toContain('needsDetailRow(s)');
    // ...and it is true: every key the derive emits is in the one array the card maps.
    expect(attentionItems(liveResponse(), NOW)).toHaveLength(5);
    expect(SHELL).toMatch(/const items = attentionItems\(data, nowMs\);/);
    expect(SHELL).toMatch(/const risk = items\.filter\(\(i\) => i\.kind === 'risk'\);/);
    expect(SHELL).toMatch(/const cost = items\.filter\(\(i\) => i\.kind === 'cost'\);/);
    // PIN THE BINDING, NOT THE CALL — the lesson from mutation M26 on `disclosures`,
    // which left the call in place and mapped over a literal empty array.
    //
    // `risk.map` is on the BOARD now, not on this card. Pinned at the board's own render
    // site rather than dropped: the point of M26 is that a binding without a render site
    // proves nothing, so the render site has to be asserted wherever it moved to.
    expect(loopView).toContain('stage.findings.map((item) => (');
    expect(SHELL).toMatch(/\{cost\.map\(\(item\) => \(/);
  });

  it('does NOT repeat the ungoverned-production row table', () => {
    // `ungovernedInProduction` is rendered by the loop view WITH its predicate and a
    // sunset column — a strictly richer version of what this panel had.
    expect(SHELL).not.toContain('ungovernedInProduction');
  });

  it('the cleared-but-idle selection is still the right rows, best first', () => {
    // Keyed `in_use !== true`, so an UNKNOWN usage counts as not-in-production: we
    // cannot claim it IS serving traffic. `g` is in the list for exactly that reason,
    // and the two models already serving traffic are not.
    expect(clearedNotInProduction(DISAGREEING_ROWS).map((r) => r.model_id))
      .toEqual(['c.approved-idle', 'e.evaluated-idle', 'g.cleared-unknown-usage']);
  });

  it('counts the unknown-usage model in NEITHER production number', () => {
    const inProd = inProductionCount(response());
    expect(inProd.count).toBe(3);
    // Named rather than silently absorbed — 3 is a floor over 7, not a total.
    expect(inProd.unknown).toBe(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 5. The `|| 0` family — every one of these was rendering on the live account
// ════════════════════════════════════════════════════════════════════════════════

describe('no metric on the runtime deck renders an unmeasured value as a number', () => {
  it('has no `|| 0` or `?? 0` on any metric, in EITHER file', () => {
    // The four surviving `|| 0` / `?? 0` in the shell are Map accumulators in the
    // Availability panel (`(m.get(k) || 0) + 1`), where the zero is the identity of a
    // counter being built, not a reading of an absent measurement. Pin the count so a
    // new one cannot slip in beside them.
    const shellOrZero = SHELL.match(/(\|\||\?\?)\s*0\b/g) ?? [];
    expect(shellOrZero).toHaveLength(4);
    for (const line of SHELL.split('\n')) {
      if (/(\|\||\?\?)\s*0\b/.test(line)) expect(line).toContain('m.get(');
    }
    // The runtime deck has NONE, and that is the number to pin: every metric on it is a
    // reading of something AWS may not have published, so there is no legitimate zero
    // identity anywhere in the file.
    expect(RUNTIME.match(/(\|\||\?\?)\s*0\b/g) ?? []).toHaveLength(0);
  });

  it('latency: the `(runtimeLatency || 0)` fabrication is gone', () => {
    expect(RUNTIME).not.toContain('runtimeLatency || 0');
    expect(RUNTIME).not.toContain('runtimeLatency ?? 0');
    expect(RUNTIME).toContain('latency not measured');
    // Both null and the backend's own `else 0.0` sentinel are handled. `_merge_runtime
    // _metrics` only counts a region with invocations AND latency > 0, so a measured
    // fleet latency is > 0 by construction and an exact 0 means not measured.
    expect(RUNTIME).toMatch(/runtimeLatency === null[\s\S]{0,80}runtimeLatency === 0/);
  });

  it('intervention rate: the raw null interpolation is gone', () => {
    // `${interventionRate}% intervention rate` printed the word "null" on the live
    // account. Neither the KPI card nor the trend caption may interpolate it unguarded.
    expect(RUNTIME).not.toMatch(/\$\{interventionRate\}%[^`]*`\s*:\s*'Guardrail/);
    expect(RUNTIME).not.toContain('{liveInvSafety.intervention_rate_pct}%');
    expect(RUNTIME).toContain('intervention rate not measured');
    expect(RUNTIME).toContain('rate not measured');
  });

  it('intervention trend: an all-null series is not charted', () => {
    // `trend.length > 0` was the only test and it is TRUE for a series of nulls.
    expect(RUNTIME).not.toContain('liveInvSafety.trend.length > 0');
    expect(RUNTIME).toContain('interventionTrend');
    expect(RUNTIME).toMatch(/guardrail_intervened !== null/);
    expect(RUNTIME).toContain('Interventions not measured');
  });

  it('cost anomalies: a failed read is not an all-clear', () => {
    // The old else-arm rendered a GREEN "No anomalies / Cost patterns normal" when the
    // Cost Explorer call rejected. Both arms must now exist.
    expect(RUNTIME).not.toContain('Cost patterns normal');
    expect(RUNTIME).toMatch(/liveAnomalies\?\.live \?/);
    expect(RUNTIME).toContain('Unknown, not an all-clear');
  });

  it('evaluations: a failed read is not "found none"', () => {
    expect(RUNTIME).not.toContain('No evaluation jobs found');
    expect(RUNTIME).toContain('Evaluations not measured');
    expect(RUNTIME).toMatch(/liveEvals\?\.live \?/);
  });

  it('and the deck is still ONE file, not a second copy of itself', () => {
    // The move was a move. If these strings reappear in the shell, two surfaces are
    // publishing the same five reads again — the defect this module was rebuilt to fix,
    // one layer up.
    for (const moved of ['liveInvSafety', 'liveAnomalies', 'runtimeLatency',
      'interventionTrend', 'LiveModelInventory', 'useGovernanceAggregator',
      'useGuardrailMetrics']) {
      expect(SHELL, `${moved} must live only on the runtime route`).not.toContain(moved);
      expect(RUNTIME, `${moved} must be ON the runtime route`).toContain(moved);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 6. The inventory tiles: three states, and a measured zero keeps its ink
// ════════════════════════════════════════════════════════════════════════════════

describe('Deployed Inventory tiles', () => {
  it('reads through measuredCount rather than a bare array length', () => {
    // `deployments.length` is 0 both before the aggregator resolves AND when the call
    // rejects. `/api/v1/deployments` genuinely answers HTTP 200 with `[]` on this
    // account, so the 0 is a real finding — but only `measuredCount` can tell the
    // three apart.
    expect(RUNTIME).toContain('measuredCount(sourceLiveness.sources.deployments');
    expect(RUNTIME).toContain('measuredCount(sourceLiveness.sources.useCases');
    expect(RUNTIME).toContain('measuredCount(sourceLiveness.sources.frontierAgents');
    expect(RUNTIME).not.toContain('deployments: deployments.length');
    expect(RUNTIME).not.toContain('useCases: useCases.length');
    expect(RUNTIME).not.toContain('agents: frontierAgents.length');
  });

  it('renders a measured zero as a FINDING, not as a blank or a grey nothing', () => {
    // THIS ASSERTION USED TO BE `toContain('none deployed')` AND IT COULD NOT FAIL.
    // Mutation M13 made `InventoryTileCaption` ignore its `zero` prop and render
    // `measured` in the zero branch — restoring the defect — and the suite stayed GREEN,
    // because the strings it looked for live in the PROP at the call site and the prop is
    // still passed. A gate on a prop is not a gate on a render.
    // So pin the BINDING: the `count === 0` branch must resolve to `{zero}`.
    expect(RUNTIME).toMatch(/count === 0\)[\s\S]{0,140}\{zero\}/);
    // And the three captions must be three different strings, which is the point.
    expect(RUNTIME).toMatch(/count === null\)[\s\S]{0,200}read did not answer/);
    expect(RUNTIME).toContain('zero="none deployed — a measured finding"');
    // A measured zero is not greyed out: greying it makes a finding look like the
    // absence of one, which is the same error as a fabricated zero, just quieter.
    expect(RUNTIME).toMatch(/\{zero\}/);
    expect(RUNTIME).toMatch(/count === 0\)[\s\S]{0,140}text-slate-600 font-medium/);
  });

  it('does not claim an empty estate when nothing answered', () => {
    expect(RUNTIME).not.toContain('no live deployments detected');
    expect(RUNTIME).toContain('inventory unknown, not empty');
  });

  it('labels guardrail counts off the hook\'s bedrockLive contract', () => {
    // The hook documents this as a MUST: template rows and deployed guardrails are not
    // the same fact and rendered identically here until 2026-11-03.
    expect(RUNTIME).toMatch(
      /liveInventory\.guardrailsLoading \|\| liveInventory\.guardrailsFromBedrock\s*\n?\s*\? 'Guardrails'\s*\n?\s*: 'Guardrail templates'/,
    );
  });

  it('does not call them TEMPLATES before the guardrail read has answered', () => {
    // `bedrockLive` starts false, so relabelling on it alone asserts "these are drafts"
    // about a read still in flight. The loading arm must win.
    expect(RUNTIME).toMatch(/guardrailsLoading \|\| liveInventory\.guardrailsFromBedrock/);
  });

  it('gates the guardrail count on ITS OWN hook, not on the aggregator', () => {
    // Two different hooks. `useGuardrailMetrics().totalCount` is derived from arrays that
    // start empty, so with `avaLoading` false and the guardrail read still running the
    // tile printed a hard 0 — the same fabricated zero, one hook over.
    expect(RUNTIME).toMatch(/guardrails: guardrailsLoading \? null : guardrailTotal/);
    expect(RUNTIME).toMatch(/activeGuardrails: guardrailsLoading \? null : guardrailActive/);
    expect(RUNTIME).toMatch(
      /InventoryTileValue\s*\n?\s*loading=\{liveInventory\.guardrailsLoading\}/,
    );
    expect(RUNTIME).not.toMatch(/\{avaLoading \? '—' : liveInventory\.guardrails\}/);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 7. Analysis tools: colour spent on hierarchy, not on five arbitrary pastels
// ════════════════════════════════════════════════════════════════════════════════

describe('the analysis tools strip has a hierarchy', () => {
  /**
   * The Dashboard's own strip, isolated from the Operations tab's `ToolsPanel`, which
   * holds the same five tools in the same five pastels and is NOT in scope here.
   *
   * Both anchors are CODE. The first attempt ended the slice at a JSX comment, which
   * `codeOnly` had already stripped, so `indexOf` returned -1, `slice(start, -1)` ran to
   * the end of the file and swallowed `ToolsPanel` — the assertions then failed on a
   * component they were never about. An anchor a comment-stripper can delete is not an
   * anchor; the extraction test below is what catches that.
   */
  const headingAt = RUNTIME.indexOf('Analysis tools');
  // Start at the card's OWN opening div, not at its heading text. Starting at the heading
  // put the card's `className` outside the slice, and mutation M28 — which restores the
  // three-stop `bg-gradient-to-r` card — SURVIVED, because the string it reintroduced sat
  // in the one span the slice excluded.
  const stripStart = RUNTIME.lastIndexOf('<div className="bg-', headingAt);
  // `rounded-2xl` opens the next section ("Live · from your AWS account"); the tools card
  // is `rounded-xl`. Ending at `<LiveHeader` instead pulled that section's own
  // `border-emerald-200/70` wrapper into the slice and failed the pastel assertion on a
  // card the strip does not own.
  const stripEnd = RUNTIME.indexOf('rounded-2xl', headingAt);
  const strip = RUNTIME.slice(stripStart, stripEnd);

  it('is extracted correctly, so the assertions below are not vacuous', () => {
    expect(headingAt).toBeGreaterThan(-1);
    expect(stripStart).toBeGreaterThan(-1);
    expect(stripEnd).toBeGreaterThan(stripStart);
    expect(strip.length).toBeGreaterThan(200);
    // The slice must OPEN with the card's own element, so its classes are in scope.
    expect(strip.startsWith('<div className="bg-')).toBe(true);
    expect(strip).toContain('Analysis tools');
    expect(strip).toContain('onShowComparison');
    expect(strip).toContain('onShowLineageViewer');
    // The Operations tab's five-pastel panel must be OUTSIDE the slice.
    expect(strip).not.toContain('colorClasses');
    expect(strip).not.toContain('ToolsPanel');
  });

  it('spends colour on exactly ONE primary action', () => {
    // Five same-sized buttons in indigo / amber / violet / emerald / purple encoded
    // nothing — not risk, not liveness, not category — and the same five tools carry the
    // same five colours again on the Operations tab, so it was not a per-tool identity
    // either. One filled button, four plain ones.
    expect(strip.match(/bg-blue-600/g) ?? []).toHaveLength(1);
    for (const pastel of ['indigo', 'amber', 'violet', 'emerald', 'purple']) {
      expect(strip).not.toContain(`text-${pastel}-700`);
      expect(strip).not.toContain(`border-${pastel}-200`);
    }
  });

  it('drops the three-stop gradient card for the standard card treatment', () => {
    expect(strip).not.toContain('bg-gradient-to-r');
    expect(RUNTIME).toContain('bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm');
  });

  it('says these tools are not measurements of this account', () => {
    // They open interactive models over illustrative inputs. The strip used to sit
    // between two live-badged sections with nothing saying so.
    expect(strip).toContain('not measurements of this account');
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 8. The disclosures reach the surface, separately
// ════════════════════════════════════════════════════════════════════════════════

describe('the four disclosures are legible, not one grey sentence', () => {
  it('the panel renders the derived list rather than the raw note string', () => {
    // PIN THE BINDING, NOT THE CALL. `toContain('disclosures(data)')` alone survived
    // mutation M26, which left `const notes = disclosures(data)` in place and mapped over
    // a literal empty array instead — the derivation was called, its labels were still in
    // the dead map body, and nothing rendered. So the map must be over `notes`, and
    // `notes` must be what `disclosures` returned.
    expect(SHELL).toMatch(/const notes = disclosures\(data\);/);
    expect(SHELL).toMatch(/\{notes\.map\(\(n, i\) => \(/);
    // The run-on `{data.note}` paragraph that crammed three facts together is gone.
    expect(SHELL).not.toMatch(/\{data\.note \&\& </);
  });

  it('renders ONE ROW PER DISCLOSURE, so no clause is merged away', () => {
    // The row is keyed off the disclosure, not off its label, so two clauses sharing a
    // heading are still two rows.
    expect(SHELL).toMatch(/<div key=\{n\.key\}/);
    expect(SHELL).toMatch(/<dd[\s\S]{0,140}\{n\.text\}/);
  });

  it('suppresses a label ONLY when it repeats the row above it', () => {
    // The backend's `note` yields several clauses under one heading, and a repeated <dt>
    // reads as a mistake. Suppressing the duplicate heading is presentation; suppressing
    // a label unconditionally would be hiding provenance, so the condition is pinned.
    expect(SHELL).toMatch(/<dt[\s\S]{0,200}notes\[i - 1\]\.label === n\.label \? '' : n\.label\}/);
  });

  /**
   * THREE INLINE, ONE BEHIND AN EXPANDER — 2026-11-04, and the direction is the point.
   *
   * The page shed 60% of its words by moving them, never by deleting a derived string.
   * The thresholds row is now inside a collapsed `<details>` instead of the inline list,
   * and `disclosures()` still returns all four — which is the whole rule: shrink what you
   * RENDER, never what the derive RETURNS. Deleting the row from
   * `onboarding/modelOnboardingDerive.ts:273` would go red on three assertions in
   * test_model_onboarding_derive; relocating it goes green there and is still gated HERE,
   * on the relocation itself.
   */
  it('skips exactly ONE row inline — by KEY, and only the thresholds one', () => {
    // Keyed, not text-matched: the thresholds sentence is `thresholds.describe` straight
    // off the backend and changes with the policy.
    expect(SHELL).toContain("const THRESHOLDS_DISCLOSURE_KEY = 'thresholds'");
    expect(SHELL).toMatch(/n\.key === THRESHOLDS_DISCLOSURE_KEY \? null : \(/);
    // ...and the key is real. A renamed key in the derive would make the expander empty
    // and silently restore all four rows inline, so this is a VALUE assertion against the
    // live payload shape rather than a source one.
    const keys = disclosures(liveResponse()).map((n) => n.key);
    expect(keys).toContain('thresholds');
    expect(keys.filter((k) => k === 'thresholds')).toHaveLength(1);
  });

  it('relocates that row rather than dropping it — it is still on screen', () => {
    // A `<details>` whose summary is the label and whose body is the text. If the
    // expander were deleted along with the inline row, the disclosure would be gone from
    // the surface entirely while `disclosures()` still returned it — which is exactly the
    // failure this pair of assertions exists to tell apart.
    expect(SHELL).toMatch(/const thresholdNote = notes\.find\(\(n\) => n\.key === THRESHOLDS_DISCLOSURE_KEY\)/);
    expect(SHELL).toMatch(/thresholdNote !== undefined &&/);
    expect(SHELL).toMatch(/<summary[\s\S]{0,400}\{thresholdNote\.label\}/);
    expect(SHELL).toMatch(/\{thresholdNote\.text\}/);
  });

  it('the derivation keeps all four on the live payload shape', () => {
    expect(disclosures(liveResponse())).toHaveLength(4);
    // THE FOUR, NAMED, so "all four" cannot quietly become four copies of one. Three are
    // rendered inline and the fourth — `thresholds` — is the one behind the expander.
    const keys = disclosures(liveResponse()).map((n) => n.key);
    expect(new Set(keys).size).toBe(4);
    expect(keys.filter((k) => k !== 'thresholds')).toHaveLength(3);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 9. Hallucination Detection: a DECLARED capability must not wear the measured colours
// ════════════════════════════════════════════════════════════════════════════════

/**
 * The `<div>` element that STARTS at `startIdx`, matched by tag depth.
 *
 * Not a slice between two text anchors. Section 7 above records what goes wrong with
 * those — an anchor the comment-stripper deletes makes `indexOf` return -1 and the slice
 * runs to the end of the file — but the hallucination card has a second, worse version of
 * the problem. Its gate asserts the card references NO live-read identifier, so any text
 * anchor naming one (`liveRuntime?.by_model` opens the very next section) would be found
 * INSIDE the card the moment somebody wired a read into it, truncating the slice at the
 * offending line and passing vacuously. Depth matching cannot do that: a read added
 * inside the element stays inside the slice, so the gate goes red.
 *
 * MEASURED LIMIT, not a claim: on BALANCED input the slice is exactly the element (2,054
 * chars, 9 `<div>` / 9 `</div>`). On unbalanced input it over-runs to the next unmatched
 * close rather than to EOF — mutation M13 measured +22 chars, still tag-balanced at
 * 10/10. Unbalanced JSX cannot compile, so `tsc` is that case's real gate; the div-count
 * pin in the extraction test closes it here anyway.
 *
 * Self-closing `<div ... />` does not open a level. There are none in this card today;
 * handling it is what stops one from silently unbalancing the walk later.
 */
function divElementAt(src: string, startIdx: number): string {
  let depth = 0;
  const tag = /<\/?div\b/g;
  tag.lastIndex = startIdx;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(src)) !== null) {
    if (m[0] === '</div') {
      depth -= 1;
      if (depth === 0) return src.slice(startIdx, src.indexOf('>', m.index) + 1);
    } else if (src[src.indexOf('>', m.index) - 1] !== '/') {
      depth += 1;
    }
  }
  return src.slice(startIdx);
}

/**
 * THE CARD WAS ALREADY DISCLOSED AND STILL MISLEADING, which is why not one assertion
 * below is about the presence of a badge.
 *
 * The Hallucination Detection card names a governance capability this platform intends to
 * have and does not have: there is no SageMaker Model Monitor integration on this account
 * and no grounding read anywhere in the module. It carried a `MockDataBadge` throughout,
 * so its provenance was never hidden. What it also carried was an emerald "Active" pill
 * and two emerald "Enabled" rows, inside the section headed "Live · from your AWS
 * account" — and on this deck emerald means MEASURED. Six live dots on this one file are
 * `{<payload>?.live && <span … bg-emerald-500 />}`, gated on a payload's own flag. A
 * reader who has learnt that vocabulary from the six correct uses reads the seventh as a
 * measurement, and concludes hallucination detection is switched on and working. The
 * badge disclosed the provenance; the colour contradicted it, and colour is read first.
 *
 * So the rule is not "disclose it" — that was already true — it is: **while nothing reads
 * these three statuses, they may not render in the colour this deck reserves for things
 * it read.** Both halves are pinned, because the rule is conditional on the second:
 *
 *   · the card carries no `emerald` / `green-N` / "Active", and binds slate ink to a
 *     "(seeded)" suffix on each of the two rows, COUNTED so one row cannot satisfy both;
 *   · the card references none of the file's live reads, and that list is DERIVED from the
 *     file's own `useState` declarations rather than typed here.
 *
 * WIRING A REAL READ IS THE LEGITIMATE WAY PAST THIS GATE. If a grounding read lands,
 * `reads nothing` is the test to re-point: emerald then becomes correct on the live arm
 * and the ban moves to the not-live arm, exactly as the Cost Anomalies card in section 5
 * is already structured. Deleting the gate instead, or deleting the card, hides the gap.
 */
describe('the Hallucination Detection card does not borrow the measured vocabulary', () => {
  const CLICK_AT = RUNTIME.indexOf('onClick={onNavigateToHallucination}');
  // Open at the card's OWN element so its `className` is inside the slice. Section 7
  // records mutation M28 surviving because a slice started at a heading and left the
  // card's class string outside it; the same mistake here would let the whole card go
  // emerald-bordered unnoticed.
  const CARD_START = RUNTIME.lastIndexOf('<div', CLICK_AT);
  const CARD = divElementAt(RUNTIME, CARD_START);

  /**
   * The live reads this file performs, parsed out of the file instead of listed here.
   *
   * A hand-typed list is not a gate: dropping the one entry a new read uses would pass.
   * These are the `const [liveX, setLiveX] = useState(...)` declarations, which is what a
   * read looks like on this deck. Asserted non-empty and asserted present in the file, so
   * a regex that stops matching cannot quietly empty the loop below.
   */
  const LIVE_READS = [...RUNTIME.matchAll(/const \[(live[A-Za-z0-9]+), set/g)].map((m) => m[1]);

  it('is extracted correctly, so the assertions below are not vacuous', () => {
    expect(CLICK_AT).toBeGreaterThan(-1);
    expect(CARD_START).toBeGreaterThan(-1);
    expect(CARD_START).toBeLessThan(CLICK_AT);
    // Depth matching must have CLOSED. An unbalanced walk returns the rest of the file,
    // which would swallow the next two sections and make every negative below a lie.
    expect(CARD.startsWith('<div')).toBe(true);
    expect(CARD.endsWith('</div>')).toBe(true);
    expect(CARD.length).toBeGreaterThan(900);
    expect(CARD.length).toBeLessThan(3000);
    // A CARDINALITY PIN ON THE CARD'S OWN STRUCTURE, added after mutation M13 SURVIVED.
    // M13 injected an unclosed `<div>`; the walk then over-ran to the next unmatched
    // close — the KPI grid's — which is +22 characters and stays tag-BALANCED at 10/10,
    // so the length bound, the neighbour bans and `endsWith` all legitimately held. That
    // mutation cannot compile, so `tsc` is its real gate and this was a bad mutation
    // rather than a hole; but it did falsify the walker's docblock claim that the slice is
    // "exactly the element", which was only ever true for balanced input. Pinning the
    // count makes the claim true, and makes any structural change to a disclosure card
    // show up in a diff instead of inside a tolerance.
    expect(CARD.match(/<div\b/g) ?? []).toHaveLength(9);
    expect(CARD.match(/<\/div>/g) ?? []).toHaveLength(9);
    // It is the right element.
    expect(CARD).toContain('Hallucination Detection');
    expect(CARD).toContain('Grounding Check');
    // And it is ONLY that element. The neighbours each hold legitimate emerald — the
    // sibling cards' live dots, and the Model Health Summary's measured-healthy tiles —
    // so an over-running slice would fail the colour assertions on cards it is not about,
    // and an under-running one would pass them on an empty string.
    expect(CARD).not.toContain('Cost Anomalies');
    expect(CARD).not.toContain('Recent Evaluations');
    expect(CARD).not.toContain('Model Health Summary');
    expect(CARD).not.toContain('error_rate_pct');
  });

  it('states its own premise: emerald on this deck means a payload said it was live', () => {
    // Without this, "no emerald in one card" is an arbitrary ban rather than a statement
    // about a vocabulary. SIX cards gate an emerald dot on their OWN payload's flag; that
    // is the convention the seeded card was borrowing.
    expect(RUNTIME).toContain('{liveRuntime?.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}');
    const gatedDots = RUNTIME.match(
      /\?\.live && <span className="w-1\.5 h-1\.5 rounded-full bg-emerald-500" \/>/g,
    ) ?? [];
    // Pinned exactly, not as a floor: a seventh live card is a legitimate reason to bump
    // this, and bumping it puts the new emerald in front of a reviewer. A floor would let
    // the convention erode in the other direction without a diff.
    expect(gatedDots).toHaveLength(6);
  });

  it('withholds the measured colour from all three seeded statuses', () => {
    // NEGATIVES, one matcher each so a failure names which rule broke. `not.toMatch`
    // throws rather than passes on a non-string, and `CARD` is a string by construction;
    // the pairing below is what guards against the slice having shrunk to nothing.
    expect(CARD, 'no emerald anywhere in a card nothing reads').not.toMatch(/emerald/);
    expect(CARD, 'and no other green either').not.toMatch(/green-\d/);
    expect(CARD, '"Active" is a measured verdict on this deck').not.toMatch(/\bActive\b/);
    // POSITIVES on the same three values, in the same `it()`. These are what the three
    // statuses say INSTEAD, so a deletion cannot satisfy the negatives above.
    expect(CARD).toContain('illustrative');
    expect(CARD.match(/Enabled \(seeded\)/g) ?? []).toHaveLength(2);
    expect(CARD).toContain('text-slate-500');
  });

  it('gives the status slot the house dashed-slate pill, bound to its own label', () => {
    // The WHOLE opening tag, not a fragment: `bg-slate-100` alone is satisfied by any
    // neutral chip on the card. `border-dashed border-slate-N` is the treatment 100-odd
    // Govern surfaces already use for a value nobody measured, so this card is consistent
    // with the module rather than carrying a bespoke fourth vocabulary.
    expect(CARD).toContain(
      '<span className="text-[10px] px-1.5 py-0.5 bg-slate-100 text-slate-500 rounded font-medium border border-dashed border-slate-300">',
    );
    // BIND the class to the text it wraps. Asserting them separately passes when the pill
    // keeps its class and starts reading "Active", and again when it keeps the word and
    // goes emerald — the two mutations this card is actually at risk of.
    expect(CARD).toMatch(/border-dashed border-slate-300">\s*illustrative\s*<\/span>/);
  });

  it('binds slate ink to the "(seeded)" suffix on BOTH rows, counted', () => {
    // One `toContain` is satisfied by either copy, so the guard is counted. This single
    // assertion kills four separate mutations: recolouring one row, dropping "(seeded)"
    // from one row, deleting a row, and merging the two into one.
    const rows = CARD.match(/<span className="text-slate-500">Enabled \(seeded\)<\/span>/g) ?? [];
    expect(rows).toHaveLength(2);
    // The two rows are still about two DIFFERENT checks, which is why there are two.
    expect(CARD).toContain('Faithfulness eval');
    expect(CARD).toContain('Citation verification');
  });

  it('says on screen that neither row is a measurement', () => {
    // A rendered claim, so `codeOnly` is the right text to assert over: a comment
    // promising to say this must not satisfy the gate. The whole sentence, because the
    // load-bearing half is the clause after the comma.
    expect(CARD).toContain('No grounding read exists yet, so neither row is a measurement.');
  });

  it('KEEPS the card, its provenance badge and its navigation', () => {
    // Constraint, not decoration. The capability is real and absent; a deleted card hides
    // that, and a deleted badge un-discloses it. Whole tag via the brace-aware walker,
    // counted, so a second badge cannot stand in for the first.
    const badges = openingTags(CARD, 'MockDataBadge');
    expect(badges).toHaveLength(1);
    expect(badges[0]).toContain('integration="Hallucination detection: SageMaker Model Monitor / grounding evals"');
    expect(CARD).toContain('onClick={onNavigateToHallucination}');
  });

  it('reads NOTHING — which is the condition the colour ban hangs on', () => {
    // The population is parsed out of the file, so a new read cannot dodge the loop by
    // not being listed. Non-vacuity first: an empty list would pass every iteration.
    expect(LIVE_READS.length).toBeGreaterThanOrEqual(5);
    expect(LIVE_READS).toContain('liveRuntime');
    expect(new Set(LIVE_READS).size).toBe(LIVE_READS.length);
    for (const read of LIVE_READS) {
      expect(RUNTIME, `${read} was parsed out of this file, so it must be in it`).toContain(read);
      expect(CARD, `${read} must not reach a card that renders no measurement`).not.toContain(read);
    }
    // And the general form, so a read reached some other way is caught too: no liveness
    // test of any kind inside the card. Paired with the positive that the deck does make
    // such tests, which is what makes the absence meaningful rather than trivial.
    expect(RUNTIME).toContain('?.live');
    expect(CARD).not.toContain('?.live');
    expect(CARD).not.toContain('.live');
  });

  it('leads its docblock with the resolution, not with the defect it fixed', () => {
    // EARNED ON 2026-11-11, and the only assertion here that reads RAW source. The old
    // comment opened "THREE SEEDED STATUSES IN MEASURED-LOOKING GREEN" and put "now read
    // as the illustration they are" six lines later. An agent auditing this module read
    // the first sentence as current state, reported the emerald as still shipping, and
    // briefed a fix for a defect that had been fixed in `ae48180c` a week earlier.
    //
    // This is an ORDER assertion because the stale text must SURVIVE: a correction that
    // deletes what it supersedes teaches the next reader nothing, and `not.toContain`
    // over `codeOnly` could never fail for a string inside a block comment anyway.
    const resolution = RUNTIME_RAW.indexOf('WHAT RENDERS NOW');
    const diagnosis = RUNTIME_RAW.indexOf('MEASURED-LOOKING GREEN');
    const history = RUNTIME_RAW.indexOf('WHAT IT WAS');
    expect(resolution).toBeGreaterThan(-1);
    expect(diagnosis).toBeGreaterThan(-1);
    expect(history).toBeGreaterThan(-1);
    expect(resolution).toBeLessThan(history);
    expect(history).toBeLessThan(diagnosis);
    // The diagnosis stays in a COMMENT and must never become a rendered string: `RUNTIME`
    // is comment-stripped, so this fails the moment the sentence reaches the screen.
    expect(RUNTIME).not.toContain('MEASURED-LOOKING GREEN');
    expect(RUNTIME).toContain('Hallucination Detection');
  });
});
