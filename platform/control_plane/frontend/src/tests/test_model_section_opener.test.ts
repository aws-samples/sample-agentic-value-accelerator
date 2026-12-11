/**
 * EVERY SECTION OF THIS MODULE OPENS THE SAME WAY, AND THE TWO KINDS OF SILENCE DIFFER.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT WAS MEASURED, IN THE RUNNING APP, BEFORE ANY OF THIS WAS WRITTEN
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * The user, after being shown a first round of reachability fixes: *"i dont see the UI
 * overhaul and how that all comes together"*. Driving the deployed build showed why — the
 * seven sections each opened in their own shape, so nothing said where in the loop a reader
 * was or what the screen had measured:
 *
 *     Overview    "What needs attention" + five findings, each with an act   <- the pattern
 *     Inventory   four runtime stat tiles, then an 8-row runtime table
 *     Evaluate    a billable-action card
 *     Approve     "Stage 5 of the loop - Approve" + FOUR paragraphs          <- half of it
 *     Operate     a monitoring chart
 *     Enforce     "Stage 7 of the loop - Enforce" + a prose statement        <- half of it
 *     Evidence    a sub-tab strip, straight in
 *
 * Approve and Enforce already carried the stage line. `SectionOpener` is that seed
 * extracted, so the other five cannot each invent an opening and those two cannot drift.
 *
 * ── THE DISTINCTION THIS FILE EXISTS FOR ────────────────────────────────────────────────
 * A section with NO verdict (`null`) makes no claim and renders no line. A section whose
 * READ FAILED (`measured: false`) renders a dashed, explicitly-unknown line. Collapsing
 * those makes a section that never measured anything look like one whose source just died,
 * and the reverse — the same defect this module polices everywhere else, in a new costume.
 * `tsc` sees no difference between the two, so it is asserted over the SOURCE here.
 *
 * ── WHY THERE IS NO SNAPSHOT OR RENDER TEST ─────────────────────────────────────────────
 * This repo's vitest has no jsdom. So the component's CONTRACT is asserted structurally and
 * its per-section WIRING by reading `ModelManagement.tsx` — which is what every other gate
 * in this module does, and which caught the real defects (a prop-less mount, a dropped
 * scope) that a snapshot would have happily recorded.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { STAGE_META } from '../components/govern/loop/modelLoopDerive';
import { LOOP_STAGES, type LoopStage } from '../components/govern/loop/useModelControlLoop';
import {
  LOOP_STAGE_COUNT,
  coveredStages,
  stageLabel,
  stageTooltip,
} from '../components/govern/models/SectionOpener';
import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

const OPENER = read('models', 'SectionOpener.tsx');
const CODE = read('ModelManagement.tsx');

/**
 * One `<SectionOpener ... />` element, whole, so its props can be read together.
 *
 * `openingTags` IS THE HOUSE HELPER AND MY HAND-ROLLED VERSION WAS BROKEN. The first draft
 * scanned with `indexOf('<SectionOpener')`, and mutation caught it: renaming the component
 * to `SectionOpenerX` left this file GREEN, because the shorter name is a PREFIX of the
 * longer one. `sourceText.openingTags` guards against exactly that — its docblock names the
 * case ("so `<LiveDataBadge` does not match `<LiveDataBadgeRow`") — and it is brace-depth
 * aware, so a prop value containing `>` cannot truncate a tag and hide an attribute that is
 * really there. Reusing it rather than writing a third parser is the same rule this module
 * applies to its derives.
 */
const openerTags = (source: string): string[] => openingTags(source, 'SectionOpener');

describe('the opener keeps the two kinds of silence apart', () => {
  it('renders no verdict line when a section makes no claim', () => {
    // `verdict ? ... : null` — absent means absent. An `?? { text: 'not measured' }` here
    // would turn "this section holds no counts" into "this section's read failed".
    expect(OPENER).toContain('{verdict ? (');
    expect(OPENER).toContain(') : null}');
  });

  it('branches on `measured`, so an unanswered read cannot render as a fact', () => {
    expect(OPENER).toContain('verdict.measured ? (');
    // The unmeasured arm is visibly different — dashed, with a warning icon — rather than
    // the same line in a different shade.
    expect(OPENER).toContain('border-dashed');
    expect(OPENER).toContain("Icon name=\"exclamation-triangle\"");
  });

  it('declares `measured` as required, so a verdict cannot omit its own provenance', () => {
    // `measured?: boolean` would default a missing flag to falsy and silently dash a real
    // measurement — or, with a `?? true`, publish an unmeasured one as fact.
    expect(OPENER).toContain('measured: boolean;');
    expect(OPENER).not.toContain('measured?: boolean');
  });

  it('derives the stage count from the ordered array, never a literal beside it', () => {
    expect(LOOP_STAGE_COUNT).toBe(LOOP_STAGES.length);
    expect(LOOP_STAGE_COUNT).toBe(7);
    // It WAS `export const LOOP_STAGE_COUNT = 7;` sitting beside a seven-element array —
    // the self-summing shape this repo keeps finding. Adding an eighth stage would have
    // left all six headers reading "of 7".
    expect(OPENER).toContain('LOOP_STAGES.length');
    expect(OPENER).not.toMatch(/LOOP_STAGE_COUNT = 7/);
  });

  it('a null stage is STATED, not left blank, and the reason comes from the caller', () => {
    // An empty slot would read as an oversight; "Not a loop stage" is the claim.
    expect(OPENER).toContain('Not a loop stage');
    expect(OPENER).toContain('stage !== null ? (');
    // THE REASON IS A REQUIRED PROP, NOT A DEFAULT. A default would have been Evidence's
    // reason, and Inventory — the second non-stage section — would have silently inherited
    // a sentence that is false about it. Asserted on the type, because `tsc` is what
    // actually enforces it and a reader needs to see which arm carries it.
    expect(OPENER).toContain('{ stage: null; notStage: string }');
    expect(OPENER).toContain('title={notStage}');
    expect(OPENER).not.toMatch(/notStage\s*\?\?/);
  });

  it('a span names every stage it covers, so a range is not a bare number', () => {
    expect(coveredStages('approve')).toEqual(['approve']);
    expect(coveredStages(['submit', 'gate'])).toEqual(['submit', 'score', 'gate']);
    // A backwards pair is an authoring slip, and "Stages 4-2" or a crash are both worse
    // than the span the author plainly meant. Both orders give the same answer.
    expect(coveredStages(['gate', 'submit'])).toEqual(['submit', 'score', 'gate']);
    expect(stageLabel('approve')).toBe('Stage 5 of 7');
    expect(stageLabel(['submit', 'gate'])).toBe('Stages 2-4 of 7');
    // The tooltip must DEFINE each covered stage rather than just number it.
    const tip = stageTooltip(['submit', 'gate']);
    for (const s of ['submit', 'score', 'gate'] as const) {
      expect(tip, s).toContain(STAGE_META[s].label);
      expect(tip, s).toContain(STAGE_META[s].definition);
    }
  });

  it('the per-section sentence is a tooltip, never body copy', () => {
    // The four-paragraph Approve header is what this replaced. `test_model_prose_density`
    // caps this file at 0 paragraphs; this asserts the mechanism that makes 0 achievable.
    expect(OPENER).toContain('title={what}');
    expect(OPENER).not.toMatch(/<p[ >]/);
  });
});

describe('every sub-route section opens with it', () => {
  const tags = openerTags(CODE);

  it('all six sub-routes mount one, and the landing mounts none', () => {
    // Six: inventory, evaluate, approve, operate, enforce, evidence. NOT the overview —
    // the landing IS the pattern already, leading with the verdict and an act per finding,
    // and a stage header above it would announce a position the front door does not have.
    // Same reasoning `NEXT_STEPS` records for not mounting the next-step card there.
    expect(tags).toHaveLength(6);
  });

  /**
   * THE STAGE EACH SECTION CLAIMS, parsed from the call sites. Named, never numbered.
   *
   * THIS ASSERTION USED TO PIN THE DEFECT. It read
   * `expect(stages.sort()).toEqual(['2','3','5','6','7','null'])` with the comment "Stage 1
   * and 4 are not sections: the loop's first stage is the schedule and its fourth is the
   * gate, both of which are rendered on the Overview rather than owning a tab". The stage-4
   * half of that was FALSE — the gate is `?tab=evaluate&sub=gate`, inside the Evaluate
   * section, which was claiming stage 3. So the gate asserted the wrong mapping with
   * confidence, and a `toEqual` on a hand-typed list is exactly how: it pins whatever was
   * there the day it was written.
   *
   * It is now an accounting identity instead, derived from `LOOP_STAGES`: every stage is
   * covered by exactly one section or is in `NO_SECTION` with a reason. There is nowhere
   * for a stage to go missing.
   */
  type Claim =
    | { kind: 'span'; stages: readonly [LoopStage, LoopStage] }
    | { kind: 'one'; stage: LoopStage }
    | { kind: 'none'; reason: string | null }
    | { kind: 'unparsed'; tag: string };

  const claimed: Claim[] = tags.map((t): Claim => {
    const span = t.match(/stage=\{\[\s*'([a-z]+)'\s*,\s*'([a-z]+)'\s*\]\}/);
    if (span) return { kind: 'span', stages: [span[1] as LoopStage, span[2] as LoopStage] };
    const one = t.match(/stage="([a-z]+)"/);
    if (one) return { kind: 'one', stage: one[1] as LoopStage };
    if (/stage=\{null\}/.test(t)) {
      return { kind: 'none', reason: t.match(/notStage="([^"]+)"/)?.[1] ?? null };
    }
    return { kind: 'unparsed', tag: t.slice(0, 70) };
  });

  /**
   * The stages that deliberately have NO section, each with the reason it has none.
   *
   * `schedule` is the only one, and it is not an omission: a recurring probe is an AWS-side
   * cadence rather than a screen. It is measured — `scheduler:GetSchedule` +
   * `states:DescribeStateMachine`, `loop/modelLoopDerive.ts:563` — and it renders on the
   * Overview loop strip. Adding an entry here is how you declare a stage sectionless, and
   * the identity below makes that declaration mandatory rather than optional.
   */
  const NO_SECTION: Partial<Record<LoopStage, string>> = {
    schedule: 'an AWS-side cadence, not a screen; measured and rendered on the Overview loop strip',
  };

  it('every call site parses, so a prop shape change cannot go unnoticed', () => {
    const unparsed = claimed.filter((c) => c.kind === 'unparsed');
    expect(unparsed).toEqual([]);
  });

  it('the stage prop is a NAME, so a wrong stage has to be typed out in words', () => {
    // `stage={2}` on Inventory was the real defect and a bare number cannot catch it: any
    // integer compiles. A `LoopStage` does not — `stage="inventory"` is a type error, and
    // `stage="submit"` beneath the word Inventory is a sentence someone has to write.
    expect(CODE).not.toMatch(/<SectionOpener[\s\S]{0,400}?stage=\{\d+\}/);
    expect(OPENER).toContain('export type SectionStage = LoopStage | readonly [LoopStage, LoopStage]');
  });

  it('ACCOUNTING IDENTITY: all seven stages are covered once, or sectionless with a reason', () => {
    const covered: LoopStage[] = [];
    for (const c of claimed) {
      if (c.kind === 'one') covered.push(c.stage);
      else if (c.kind === 'span') covered.push(...coveredStages(c.stages));
    }
    // Nothing claimed twice. Two sections claiming one stage is the drift this prevents,
    // and it is a different failure from a stage going missing.
    expect(new Set(covered).size, `duplicates in ${covered.join(',')}`).toBe(covered.length);

    // Nothing missing. Every stage is either on a section or declared sectionless.
    const accountedFor = new Set<string>([...covered, ...Object.keys(NO_SECTION)]);
    const unaccounted = LOOP_STAGES.filter((s) => !accountedFor.has(s));
    expect(unaccounted, 'stages claimed by no section and not declared sectionless').toEqual([]);

    // And nothing declared sectionless is ALSO on a section, which would make the reason a
    // lie. This is the direction a hand-kept list always forgets.
    const contradictory = Object.keys(NO_SECTION).filter((s) => covered.includes(s as LoopStage));
    expect(contradictory, 'declared sectionless yet claimed by a section').toEqual([]);

    // The span is real, not decorative: at least one section covers more than one stage.
    expect(claimed.some((c) => c.kind === 'span')).toBe(true);
  });

  it('the two non-stage sections give DIFFERENT reasons', () => {
    // The point of making `notStage` required. Inventory is the population the loop runs
    // over; Evidence is what can be shown about the loop afterwards. Those are different
    // kinds of not-a-stage, and a shared default would have published one as both.
    const reasons = claimed.filter((c) => c.kind === 'none').map((c) => (c as { reason: string | null }).reason);
    expect(reasons).toHaveLength(2);
    for (const r of reasons) expect(r).toBeTruthy();
    expect(new Set(reasons).size).toBe(2);
    expect(reasons.join(' | ')).toContain('the full list of models every later stage is counted against');
    expect(reasons.join(' | ')).toContain('SHOWN about the pipeline afterwards');
  });

  it('every one carries a `what` sentence, so no section opens unexplained', () => {
    for (const tag of tags) {
      expect(tag, tag.slice(0, 60)).toMatch(/what=/);
    }
  });

  it('the Approve header is no longer four paragraphs of prose', () => {
    // It read: "A recorded decision that a model may be used, and by whom. Approving a
    // model RECORDS a decision; it does not restrict anything..." as body copy. Verbatim
    // into the tooltip, not deleted — the claim still has to be reachable.
    expect(CODE).toContain('Approving a model RECORDS a decision');
    expect(CODE).not.toMatch(/<p className="text-\[11px\] text-slate-500 mt-0\.5 max-w-2xl leading-snug">\s*\n\s*A recorded decision/);
  });

  /**
   * THE TOOLTIP'S CLOSING SENTENCE WAS GATED BY NOTHING, found 2026-11-11.
   *
   * `stageTooltip` ends every section header's `title=` with a sentence about stage 7, and
   * it read "stage 7 would PREVENT, and it is not built". It renders on SIX section
   * headers — the widest reach of any of the stale strings — and no test asserted any of
   * its text. The one existing `stageTooltip` test builds a tip for `['submit','gate']`
   * and checks the span arithmetic, which never reaches this clause.
   *
   * Asserted on the RETURNED VALUE, not the source, so the comment that explains the fix
   * cannot satisfy it.
   *
   * ── RE-POINTED 2026-11-12, AND THIS GATE HAD BECOME THE DEFECT IT WAS BUILT TO CATCH ──
   * It asserted `/built but refusing/` and `/nothing is blocked today/`. Both were accurate
   * when written at 08:14 on 2026-11-11 and false by 13:05, when `d538cb32` narrowed two
   * unsatisfiable guards and drove `iam:PutRolePolicy` to nine roles, then reverted it. So
   * for a day this gate REQUIRED the rendered tooltip to carry a false claim: correcting
   * the string turned the gate red, and the only way to make it green was to put the
   * falsehood back.
   *
   * That is the same failure as the string it polices, one level up — and it is the second
   * time in this very file, whose earlier version pinned `['2','3','5','6','7','null']`
   * with a comment asserting stage 4 was "rendered on the Overview", which was untrue.
   *
   * THE LESSON, which is why this is written at length: a gate that pins a STATUS claim
   * inherits that claim's expiry date. Pin the SHAPE (a stage-7 sentence exists, names the
   * stage, and is neither an absence nor an enforcement) and pin the superseded wordings as
   * NEGATIVES, so a regression to any earlier falsehood fails while a future true
   * restatement does not. The negatives below are the real ratchet: three stale spellings,
   * none of which may ever return.
   */
  it('the tooltip says stage 7 prevents, is built and proven, and is attached to nothing', () => {
    // Read off a NON-enforce section on purpose: this clause is appended to every
    // header's tooltip, so a reader on Approve is told about stage 7 too.
    for (const stage of ['approve', 'enforce'] as const) {
      const tip = stageTooltip(stage);
      // The seventh stage must be described as EXISTING, as PROVEN, and as not currently
      // in effect. All three, because dropping any one of them is how this sentence has
      // been wrong twice: "built" alone invites "so it is working", and "nothing is
      // blocked" alone invites "so it cannot block".
      expect(tip, stage).toMatch(/stage 7 PREVENTS/);
      expect(tip, stage).toMatch(/built and proven/i);
      expect(tip, stage).toMatch(/applied to nine roles and reverted/i);
      expect(tip, stage).toMatch(/nothing\s+attached today/i);
      expect(tip, stage).toMatch(/nothing is blocked right now/i);
      // THE RATCHET: every wording this sentence has worn and outgrown. Not an absence,
      // not a refusal, not a working control. A regression to any of these fails here.
      expect(tip, stage).not.toMatch(/is not built/i);
      expect(tip, stage).not.toMatch(/stage 7 would PREVENT/);
      expect(tip, stage).not.toMatch(/built but refusing/i);
      expect(tip, stage).not.toMatch(/\brefusing\b/i);
      // The sentence the clause hangs off must survive, or this gate would pass on a
      // tooltip that simply dropped the stage-7 statement altogether.
      expect(tip, stage).toMatch(/Stages 1 to 6 OBSERVE/);
    }
  });

  it('Enforce keeps its own weight, because its gap is the module finding', () => {
    // The opener states the position; the rose card states the finding. Flattening the one
    // stage whose mechanism is not in effect into a neutral header would make the module's
    // biggest gap the quietest thing on screen.
    expect(CODE).toContain('border-2 border-dashed border-rose-300');
    // RE-POINTED 2026-11-11: this asserted the chip read `no control exists`, which was
    // false — the control exists and refuses. The chip now states the fact that IS true of
    // the account, and the negative beside it stops the old wording returning.
    expect(CODE).toContain('nothing attached');
    expect(CODE).not.toContain('no control exists');
    expect(CODE).toContain('{ENFORCE_GAP.plan}');
    // And the stage line is not now said TWICE — once by the opener, once by the card.
    expect(CODE).not.toContain('Stage 7 of the loop — Enforce');
  });

  it('the opener is NOT lazy, because it is on six arrival paths', () => {
    // A separate chunk for a header would add a round trip to every section.
    expect(CODE).toContain("import SectionOpener from './models/SectionOpener'");
    expect(CODE).not.toContain("lazy(() => import('./models/SectionOpener'))");
  });
});

describe('Inventory shows one population, not two', () => {
  const REGISTRY = read('ModelRegistry.tsx');

  it('the runtime deck is off the embedded section', () => {
    /**
     * MEASURED: the Inventory section opened with four runtime stat tiles and an 8-row
     * table headed "Models In Use" (invocations, latency, error rate, tokens, cost), while
     * the 131-row GOVERNANCE table with the Act column sat far below. Two tables of
     * "models" on one screen, over different populations, with different columns and
     * different sources — the four-populations defect this module spent November fixing at
     * the data layer, reappearing at the UI layer.
     *
     * `models/ModelRuntimeView.tsx` renders THE SAME COMPONENT, so the section was also
     * carrying a duplicate of the Runtime & cost view's own hero. Nothing was deleted: it
     * is still there, on the view named for exactly that content.
     */
    /**
     * RE-POINTED 2026-11-17, FROM THE IMPLEMENTATION TO THE PROPERTY.
     *
     * This asserted `REGISTRY).toContain('{!embedded && <LiveModelInventory />}')` plus the
     * import -- i.e. it pinned the MECHANISM by which the deck was kept off the embedded
     * section, and a comment explaining that standalone mode keeps it.
     *
     * Standalone mode has since been deleted: `ModelRegistry` is mounted in exactly one
     * place (`ModelManagement.tsx`, as `<ModelRegistry embedded />`), so `!embedded` was
     * never true and that whole block -- back-link, standalone heading, Analysis Tools
     * strip and this deck -- rendered nowhere. Removing it satisfies "the deck is off the
     * embedded section" MORE strongly than guarding it did.
     *
     * So the assertion is now the property itself, which is implementation-independent:
     * this component must not render the deck at all, and the deck must still have a home.
     * Had it been written this way originally it would not have needed re-pointing.
     */
    expect(REGISTRY).not.toContain('<LiveModelInventory');
    // NON-VACUITY: prove we are reading the real file rather than an empty string, and
    // that the governance table this section is actually for is still here.
    expect(REGISTRY).toContain('Governance Catalog');
  });

  it('and the deck still has a home', () => {
    const runtime = read('models', 'ModelRuntimeView.tsx');
    expect(runtime).toContain('<LiveModelInventory />');
  });
});
