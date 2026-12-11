/**
 * THE LIFECYCLE BOARD — every finding lands on exactly one surface, and none falls between.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS GATES, and why the accounting identity is the whole test
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The Overview used to render two cards: a 623px stack of six near-identical pink rows, and
 * a COLLAPSED seven-step diagram. The findings moved onto the stages that produced them, so
 * there are now two possible render sites for a finding — a stage card on the board, or the
 * cost block on the findings card — and exactly one correct answer per finding.
 *
 * That is a split, and a split is where things get lost. A `.filter()` on either side drops
 * a finding silently and both surfaces still look complete, which is the shape of defect
 * this repo keeps finding: a number that disappears from a dashboard while every test stays
 * green. So the central test here is an IDENTITY over `ATTENTION_ORDER` — every key is on
 * the board or declared not-a-stage, never both, never neither — and the population comes
 * from the derive's own exhaustive `Record`, not from a list retyped here.
 *
 * ── THE OTHER HALF: NULL IS NOT ZERO, PER STAGE ──────────────────────────────────────────
 * The board does arithmetic the old funnel did not: `dropFromPrevious` subtracts two stage
 * counts. In JS `null` coerces to 0, so `previous.count - view.count` with an unanswered
 * previous read publishes the stage's own count as the drop — a fabricated number with no
 * visible symptom. Both operands are null-checked, and that is asserted as a VALUE here
 * rather than as a source match, because the failure is arithmetic and a source gate cannot
 * see arithmetic.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  FINDING_SLOT,
  lifecycleBoard,
  type BoardSlot,
} from '../components/govern/loop/modelLifecycleBoard';
import {
  ENFORCE_GAP,
  STAGE_META,
  enforceStage,
  type LoopStageView,
} from '../components/govern/loop/modelLoopDerive';
import { LOOP_STAGES, type LoopStage } from '../components/govern/loop/useModelControlLoop';
import {
  ATTENTION_ORDER,
  type AttentionItem,
  type AttentionKey,
} from '../components/govern/onboarding/modelOnboardingDerive';
import { codeOnly } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

const VIEW = read('loop', 'ModelLoopView.tsx');
const SHELL = read('ModelManagement.tsx');

/** A stage view with everything measured. Overridden per test. */
function stage(name: LoopStage, over: Partial<LoopStageView> = {}): LoopStageView {
  return {
    stage: name,
    label: STAGE_META[name].label,
    icon: STAGE_META[name].icon,
    definition: STAGE_META[name].definition,
    count: 10,
    denominator: 100,
    countLabel: null,
    health: 'measured',
    method: `method for ${name}`,
    state: `state for ${name}`,
    isBreak: name === 'enforce',
    selectable: true,
    ctaLabel: `see ${name}`,
    ...over,
  };
}

const allStages = (over: Partial<Record<LoopStage, Partial<LoopStageView>>> = {}) =>
  LOOP_STAGES.map((n) => stage(n, over[n] ?? {}));

function item(key: AttentionKey, over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key,
    kind: key === 'evaluated_unused' ? 'cost' : 'risk',
    label: `label ${key}`,
    value: 3,
    denominator: 135,
    severity: 'present',
    hint: `hint ${key}`,
    rows: null,
    sunsets: [],
    rowsMatchCount: null,
    act: { label: `act ${key}`, why: `why ${key}`, target: { to: 'stage', stage: 'score' } },
    list: null,
    ...over,
  };
}

describe('every finding lands on exactly one surface', () => {
  it('ACCOUNTING IDENTITY: each key is on the board or declared not-a-stage, never both', () => {
    // The population is the derive's own exhaustive `Record`, keyed by `AttentionKey`, so
    // a sixth finding cannot compile without a slot. `ATTENTION_ORDER` is the independent
    // second source: it is the canonical key list and is maintained for the tiebreak, not
    // for this test, so the two agreeing is a real cross-check rather than a tautology.
    const keys = Object.keys(FINDING_SLOT) as AttentionKey[];
    expect([...keys].sort()).toEqual([...ATTENTION_ORDER].sort());

    const stageSlots: BoardSlot[] = [...LOOP_STAGES];
    for (const key of ATTENTION_ORDER) {
      const slot = FINDING_SLOT[key];
      const onBoard = stageSlots.includes(slot);
      const notStage = slot === 'cost';
      // Exactly one is true. Both would mean two renders of one number; neither would mean
      // the finding reaches no screen at all.
      expect(onBoard !== notStage, `${key} -> ${slot}`).toBe(true);
    }
  });

  it('the board renders the stage findings and the findings card renders the rest', () => {
    const board = lifecycleBoard(allStages(), ATTENTION_ORDER.map((k) => item(k)));
    const placed = board.stages.flatMap((s) => s.findings.map((f) => f.key));
    const declined = board.notStageFindings;

    // Nothing is lost between the two.
    expect([...placed, ...declined].sort()).toEqual([...ATTENTION_ORDER].sort());
    // Nothing is in both.
    expect(placed.filter((k) => declined.includes(k))).toEqual([]);
    // And the one declined today is the cost row, which stays with its evidence table.
    expect(declined).toEqual(['evaluated_unused']);

    // BOTH RENDER SITES ARE ASSERTED, so a move cannot drop a surface. The board maps the
    // per-stage findings; the shell maps the cost ones.
    expect(VIEW).toContain('stage.findings.map((item) => (');
    expect(SHELL).toMatch(/\{cost\.map\(\(item\) => \(/);
    // The board must NOT also render cost — that is the double-render this split risks.
    expect(VIEW).not.toMatch(/board\.cost/);
  });

  it('a finding the frontend has not been taught is NAMED, not filtered away', () => {
    // Reachable only from a backend key the type does not have, which is why it is forced
    // here with a cast. A `.filter()` would have shown a clean board over a short truth.
    const rogue = item('newly_invented_finding' as AttentionKey);
    const board = lifecycleBoard(allStages(), [rogue]);
    expect(board.unplaced).toEqual(['newly_invented_finding']);
    expect(board.stages.flatMap((s) => s.findings)).toEqual([]);
    // ...and the surface renders it, so it is not a field only a test can see.
    expect(VIEW).toContain('board.unplaced.length > 0');
    expect(VIEW).toContain('{board.unplaced.join(\', \')}');
  });
});

describe('the board publishes all seven stages, in order, unfiltered', () => {
  it('renders every stage even when its read did not answer', () => {
    const board = lifecycleBoard(
      allStages({ schedule: { count: null, health: 'unknown' } }),
      [],
    );
    expect(board.stages).toHaveLength(7);
    expect(board.stages.map((s) => s.view.stage)).toEqual([...LOOP_STAGES]);
    // The unmeasured stage is present, with its position intact — not dropped, which is
    // how the old Recharts funnel lost a row.
    expect(board.stages[0].view.count).toBeNull();
    expect(board.stages[0].position).toBe(1);
    // ANSWERED IS KEYED ON HEALTH, NOT ON A NUMERIC COUNT. Only `schedule` was given
    // health 'unknown' here, so six answered. The fixture's `enforce` is `isBreak` with a
    // count, and `off_by_design` stages publish a label rather than a number - counting
    // `count !== null` understated this to 5 of 7 on the live account, which read as two
    // failed reads when nothing had failed.
    expect(board.answeredStages).toBe(6);
    expect(board.totalStages).toBe(7);
    // ...and a stage that publishes a LABEL instead of a count still counts as answered.
    const labelled = lifecycleBoard(
      allStages({ schedule: { count: null, countLabel: 'cron(0 6 ? * MON *)', health: 'off_by_design' } }),
      [],
    );
    expect(labelled.answeredStages).toBe(7);
  });

  it('positions are 1-based and match the canonical order', () => {
    const board = lifecycleBoard(allStages(), []);
    for (const [i, s] of board.stages.entries()) {
      expect(s.position, s.view.stage).toBe(i + 1);
      expect(s.view.stage).toBe(LOOP_STAGES[i]);
    }
    // The enforce stage is the seventh and is the only break.
    expect(board.stages.filter((s) => s.view.isBreak).map((s) => s.position)).toEqual([7]);
  });
});

describe('the drop between stages is measured or absent, never inferred', () => {
  it('subtracts only when BOTH sides answered', () => {
    const board = lifecycleBoard(
      allStages({ schedule: { count: 100 }, submit: { count: 90 } }),
      [],
    );
    expect(board.stages[0].dropFromPrevious).toBeNull();   // nothing before the first
    expect(board.stages[1].dropFromPrevious).toBe(10);
  });

  it('A NULL PREVIOUS COUNT YIELDS NULL, NOT THE STAGE OWN COUNT', () => {
    // THE ARITHMETIC TRAP THIS TEST EXISTS FOR. `null - 90` is `-90` in JS and
    // `(null ?? 0) - 90` is `-90` too; worse, `90 - null` is `90`, which would publish the
    // stage's entire count as "the drop" and read as a catastrophic fall-off that never
    // happened. Both directions asserted as values — a source gate cannot see this.
    const prevNull = lifecycleBoard(
      allStages({ schedule: { count: null }, submit: { count: 90 } }),
      [],
    );
    expect(prevNull.stages[1].dropFromPrevious).toBeNull();

    const thisNull = lifecycleBoard(
      allStages({ schedule: { count: 100 }, submit: { count: null } }),
      [],
    );
    expect(thisNull.stages[1].dropFromPrevious).toBeNull();
  });

  it('a measured zero drop is 0, which is NOT the same as null', () => {
    const board = lifecycleBoard(
      allStages({ schedule: { count: 50 }, submit: { count: 50 } }),
      [],
    );
    expect(board.stages[1].dropFromPrevious).toBe(0);
    expect(board.stages[1].dropFromPrevious).not.toBeNull();
  });

  it('the surface prints the drop only when it is measured AND positive', () => {
    // A `null` must not render as a dash: a dash reads as "none fell out", which is a
    // claim. And a `-0` is noise. One guard covers both and is asserted whole.
    // BINDING-TOLERANT, and that is the repair. This asserted the literal
    // `stage.dropFromPrevious`, which broke when the drop moved onto the rail CONNECTOR
    // and the binding became `s.dropFromPrevious` -- a gate with no opinion about layout
    // failed on a layout change. The PROPERTY is what matters: a null-and-positive guard,
    // never a coalesce and never truthiness.
    expect(VIEW).toMatch(
      /(?:stage|s)\.dropFromPrevious !== null && (?:stage|s)\.dropFromPrevious > 0/,
    );
    expect(VIEW).not.toMatch(/dropFromPrevious\s*\?\?/);
    expect(VIEW).not.toMatch(/dropFromPrevious\s*\|\|/);
    // AND IT IS ON THE CONNECTOR, not inside a stage box. The drop is the only fact on
    // this screen that is about two stages at once, so it belongs between them -- it used
    // to render inside the destination card, which attributed it to one stage.
    //
    // ASSERTED ON ORDER, NOT ON THE COMMENT. My first version asserted the connector's
    // docblock text over `VIEW`, which is `codeOnly(...)` -- so it stripped the very
    // comment it was looking for and could never pass. The repo already has this trap
    // written down in both directions; I walked into the positive half.
    const iConnector = VIEW.indexOf('{i > 0 && (');
    const iDrop = VIEW.indexOf('dropFromPrevious !== null');
    const iNode = VIEW.indexOf('onClick={() => onSelectStage?.(s.view.stage)}');
    expect(iConnector).toBeGreaterThan(0);
    expect(iDrop).toBeGreaterThan(iConnector);
    expect(iDrop).toBeLessThan(iNode);
  });
});

describe('tone is derived from health and findings, never passed in', () => {
  it('the break outranks every other signal', () => {
    const board = lifecycleBoard(allStages(), []);
    const enforce = board.stages.find((s) => s.view.isBreak);
    expect(enforce?.tone).toBe('break');
  });

  it('a real finding makes the stage present, even beside an unanswered one', () => {
    const board = lifecycleBoard(
      allStages(),
      [
        item('in_use_unevaluated', { severity: 'present', value: 2 }),
        item('in_use_failing', { severity: 'unknown', value: null }),
      ],
    );
    // They land on different stages, so check each on its own slot.
    const score = board.stages.find((s) => s.view.stage === 'score');
    const gate = board.stages.find((s) => s.view.stage === 'gate');
    expect(score?.tone).toBe('present');
    expect(gate?.tone).toBe('unknown');
  });

  it('an unknown stage never reads as clear, and a measured zero does', () => {
    const unknown = lifecycleBoard(allStages({ submit: { health: 'unknown' } }), []);
    expect(unknown.stages.find((s) => s.view.stage === 'submit')?.tone).toBe('unknown');

    // A MEASURED ZERO IS AN EARNED ALL-CLEAR, and must be distinguishable from an
    // unanswered read. This is the module's most repeated defect in miniature.
    const clear = lifecycleBoard(
      allStages(),
      [item('in_use_failing', { severity: 'none', value: 0, act: null })],
    );
    expect(clear.stages.find((s) => s.view.stage === 'gate')?.tone).toBe('clear');
  });

  it('every tone has a distinct shell class, so two states cannot look alike', () => {
    /**
     * SLICED TO `TONE_CLASS` FIRST, AND MUTATION IS WHY.
     *
     * The first version matched `new RegExp('\\n  ' + tone + ": '([^']+)'")` against the
     * WHOLE file and SURVIVED the mutation that gives two tones the same class. The reason
     * is the trap this repo already has a name for: `HEALTH_LABEL` and `HEALTH_PILL` are
     * also `Record`s in this file and they also have `unknown:` and `measured:` keys at the
     * same indentation, so the match landed on a sibling map and never saw `TONE_CLASS`
     * change at all. A window from the first match in a file that has two of something
     * passes or fails on the wrong subject.
     *
     * Both slice anchors are code, and the slice length is checked, because a `-1` from
     * `indexOf` would silently make this the whole file again.
     */
    const start = VIEW.indexOf('const TONE_CLASS: Record<BoardTone, string> = {');
    expect(start).toBeGreaterThan(0);
    const block = VIEW.slice(start, VIEW.indexOf('};', start));
    expect(block.length).toBeGreaterThan(80);
    expect(block.length).toBeLessThan(600);

    const tones = ['break', 'present', 'unknown', 'clear'] as const;
    const classes = tones.map((t) => {
      const m = block.match(new RegExp(`${t}: '([^']+)'`));
      return m ? m[1] : null;
    });
    // Every tone is present in the map...
    expect(classes.filter((c) => c === null)).toEqual([]);
    // ...and no two share a class, which is what keeps four states four on screen.
    expect(new Set(classes).size).toBe(tones.length);
  });

  /**
   * THE THREE RENDERED ENFORCE STRINGS IN THIS FILE WERE GATED BY NOTHING, found 2026-11-11.
   *
   * `RAIL_STATUS.break`, `HEALTH_LABEL.broken` / `.refusing` and the break card's chip all
   * reach the screen, all three said the control did not exist, and a grep of `src/tests`
   * for any of them returned only a comment. The module's own `stageActDerive` declared
   * `iam:PutRolePolicy` for the same stage on the same screen.
   *
   * SLICED, for the reason this file already documents one test above: `HEALTH_LABEL`,
   * `HEALTH_PILL` and `RAIL_STATUS` are all `Record`s in this file with keys at the same
   * indentation, so an unsliced regex lands on whichever sibling map comes first and never
   * sees its subject change.
   */
  it('the rail word is true of BOTH stages that can reach the break tone', () => {
    const start = VIEW.indexOf('const RAIL_STATUS: Record<BoardTone, string> = {');
    expect(start).toBeGreaterThan(0);
    const block = VIEW.slice(start, VIEW.indexOf('};', start));
    expect(block.length).toBeGreaterThan(80);
    expect(block.length).toBeLessThan(400);

    // `break` is reached by `enforce` (control built, proven, attached to nothing) AND by
    // `schedule` (cadence genuinely absent), so the shared word must be true of both.
    // "not built" was false for the first of them, and so was "refusing" — which this
    // comment claimed until 2026-11-12, after the refusal had been removed.
    expect(block).toContain("break: 'not in effect'");
    expect(block).not.toMatch(/break: 'not built'/);

    // IT MUST EQUAL `enforceStage().countLabel`, or the duplicate-suppression check in
    // this file stops matching and node 7 prints two different strings for one fact. The
    // two are compared rather than both asserted against a literal, so they cannot drift
    // apart while each still passes its own check.
    const railBreak = block.match(/break: '([^']+)'/)?.[1];
    expect(railBreak).toBeTruthy();
    expect(enforceStage().countLabel).toBe(railBreak);
  });

  it('`broken` and `refusing` are different words, because they are different findings', () => {
    const start = VIEW.indexOf('const HEALTH_LABEL: Record<StageHealth, string> = {');
    expect(start).toBeGreaterThan(0);
    const block = VIEW.slice(start, VIEW.indexOf('};', start));
    expect(block.length).toBeGreaterThan(80);
    expect(block.length).toBeLessThan(400);

    // `broken` KEEPS "Not built" -- `schedule` reaches it honestly when its cadence is
    // absent, so relabelling the shared state was never the fix.
    expect(block).toContain("broken: 'Not built'");
    // `ready_unattached` must say the control EXISTS and is not in effect. Both halves, or
    // the label lies in one direction or the other.
    //
    // RENAMED AND RELABELLED 2026-11-11: the member was `refusing` and the label "Built,
    // refusing". The refusal came from two guards that could never be satisfied; once
    // those were narrowed the act ran against the account, so error vocabulary became
    // wrong in both the identifier and the text. The member was renamed too, because a
    // state called `refusing` is what the next author restates.
    expect(block).toMatch(/ready_unattached: 'Built, not attached'/);
    const label = block.match(/ready_unattached: '([^']+)'/)?.[1];
    expect(label).toBeTruthy();
    // Still says BUILT, still does not claim it is working, and no longer claims a refusal.
    expect(label).not.toMatch(/not built/i);
    expect(label).toMatch(/built/i);
    expect(label).not.toMatch(/refus/i);
    expect(label).toMatch(/not attached/i);
    // And the two must not collapse into the same word, which is what made the defect
    // invisible: one label for two findings with two different remediations.
    // Paired with the positives above, because `expect(A).not.toBe(B)` where BOTH sides
    // could go undefined is one of this repo's measured blind spots — here `label` is
    // asserted truthy first, so a deleted member fails rather than passing.
    expect(block.match(/broken: '([^']+)'/)?.[1]).not.toBe(label);
  });

  it('the break card chip states what is true of the account, not that nothing exists', () => {
    // The chip beside the break card's heading. It read "no control exists".
    expect(VIEW).toContain('nothing attached');
    expect(VIEW).not.toContain('no control exists');
    // Paired with the positive, so a deleted chip fails rather than passing the absence
    // check. And the card must still render the verdict and state from ENFORCE_GAP rather
    // than restating either locally.
    expect(VIEW).toContain('{ENFORCE_GAP.verdict}');
    expect(VIEW).toContain('{ENFORCE_GAP.what}');
    // GATED AT BOTH ENDS. The card names `ENFORCE_GAP` as its source AND the constant is
    // asserted to carry the refusal, because a cross-reference whose destination nothing
    // checks is exactly how two of this module's claims previously went stale while their
    // gates stayed green.
    // The verdict is PROSE, not the health identifier — a bulk rename of the
    // `refusing` -> `ready_unattached` state briefly rewrote this assertion into the
    // identifier, which would have passed on a string that never renders.
    /*
     * RE-POINTED 2026-11-14, THIRD TIME, AND THE DIRECTION FINALLY STOPS MOVING.
     *
     * History worth keeping, because it is the argument for the current shape:
     *   2026-11-11  asserted /not built/i          — died when the apply arm shipped
     *   2026-11-12  asserted 'Built and ready'     — died because it could not distinguish
     *                                                a control that had run from one that
     *                                                had not
     *   2026-11-12  asserted 'nothing is attached' — died 2026-11-13 when a canary attach
     *                                                landed on soc-agent-bedrock-role
     *
     * Every one of those pinned a STATE. State changes, so each gate had a shelf life and
     * each expired while still green on the day before. The current assertion pins a
     * CAPABILITY — the control exists and prevents — plus a structural property: this
     * constant renders at mount, before the click-gated plan is fetched, so it cannot know
     * what is attached and must not claim it in either direction.
     *
     * The board's both-ends guarantee is preserved by pointing the cross-reference at the
     * thing that MEASURES attachment, rather than at a constant that guesses it.
     */
    expect(ENFORCE_GAP.verdict).toMatch(/proven/i);
    expect(ENFORCE_GAP.verdict).toMatch(/prevent/i);
    expect(ENFORCE_GAP.verdict).not.toContain('nothing is attached');
    // The board must still carry the unattached-vs-attached question somewhere a reader
    // lands, and `plan` is the field that names what the plan covers.
    expect(ENFORCE_GAP.plan).toMatch(/floor|lower bound/i);
  });
});

describe('the finding row keeps its denominator and its three severities apart', () => {
  it('renders the value through a null check, never a fallback', () => {
    expect(VIEW).toContain('{measured ? item.value : NOT_MEASURED}');
    expect(VIEW).not.toMatch(/item\.value \?\? 0/);
    expect(VIEW).not.toMatch(/item\.value \|\| 0/);
    expect(VIEW).not.toMatch(/item\.value &&/);
  });

  it('the denominator travels with the count', () => {
    // A bare numerator on a dashboard is the shape of claim this module keeps retracting.
    expect(VIEW).toContain('item.denominator !== null &&');
    expect(VIEW).toContain('of {item.denominator}');
  });

  it('a measured zero and an unanswered read say DIFFERENT things when there is no act', () => {
    expect(VIEW).toContain("item.severity === 'none' ? 'nothing to do' : 'not measured'");
  });

  it('the act comes from the derive, and this surface constructs no target', () => {
    // A URL may PRESELECT, a URL may never ACT. The board hands back the derive's own
    // target; the lead resolves it. A literal target built here would be a second
    // definition of where a finding goes.
    expect(VIEW).toContain('onAct(act.target)');
    expect(VIEW).not.toMatch(/to:\s*'section'/);
    expect(VIEW).not.toMatch(/to:\s*'model'/);
    // And the lead's resolver is exhaustively switched, so a fourth target kind fails to
    // compile rather than rendering a dead button.
    expect(SHELL).toContain('const unhandled: never = target;');
  });
});
