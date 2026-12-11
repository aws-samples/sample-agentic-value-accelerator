/**
 * Honesty gates for the use-case portfolio and pipeline surfaces.
 *
 * Every property here defends a number or a claim that this module could easily publish
 * untruthfully, and most of them defend against a specific thing the platform it was ported
 * from does. The ported layout is good; several of its numbers are not, and the difference
 * is what these gates hold.
 *
 * WHY SOURCE ASSERTIONS AND NOT RENDER TESTS. These are text assertions over the component
 * source, which is this module's established gate style (see `test_ops_hub_defect_gates`).
 * The known hazard with that style, recorded in CLAUDE.md, is that a positive assertion
 * over RAW source is satisfied by the comment that describes the line - so every positive
 * assertion below runs over `codeOnly(...)`, and the two that defend a claim living in a
 * COMMENT assert on ORDER instead, because `codeOnly` strips comments and a
 * `not.toContain` over it can never fail.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

import UseCasePipeline from '../components/govern/portfolio/UseCasePipeline';
import UseCasePortfolio from '../components/govern/portfolio/UseCasePortfolio';
import { UserContext } from '../contexts/UserContext';
import type {
  LifecycleStage,
  LifecycleStageMeta,
  UseCasePortfolioResponse,
  UseCasePortfolioRow,
} from '../api/client';

function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const DIR = join(__dirname, '..', 'components', 'govern', 'portfolio');
const raw = (f: string) => readFileSync(join(DIR, f), 'utf8');

const BOARD = codeOnly(raw('UseCasePortfolio.tsx'));
const PIPELINE = codeOnly(raw('UseCasePipeline.tsx'));
const DETAIL = codeOnly(raw('UseCaseDetail.tsx'));
const HOOK = codeOnly(raw('useUseCasePortfolio.ts'));

describe('an unscored use case never renders as a risk', () => {
  // THE DEFECT THIS PREVENTS IS MEASURED, not hypothetical: all 10 use cases on the
  // reference estate still carry the model default on every one of their 26 sub-scores, so
  // `risk_score` is 9 for all of them - mid-scale, and indistinguishable from an
  // assessment. The source platform's cards carry a Critical/High/Medium/Low chip on every
  // card, which on this data would read a confident "High" ten times over.
  // THE POPULATION IS DERIVED FROM THE FILESYSTEM, NOT LISTED HERE, AND THAT CHANGE IS
  // WHAT THIS GATE'S OWN HISTORY ARGUES FOR. It used to enumerate exactly two surfaces -
  // the pipeline card and the board row - and `UseCaseDetail.tsx` was the third. It read
  // `detail.plan.risk_score` with no `scoring_is_default` branch anywhere, so the same use
  // case rendered "not assessed" on its pipeline card and a bold 9 with "Self-assessed
  // CONDITIONAL GO" on its own page, and this gate was green the whole time. A
  // hand-maintained list is not a gate: the surface it omits is the one that breaks.
  //
  // Now: every file in the portfolio directory that MENTIONS `risk_score` is enrolled
  // automatically, so a fourth surface is covered the moment it reads the field.
  const RISK_READERS = readdirSync(DIR)
    .filter(f => f.endsWith('.tsx') || f.endsWith('.ts'))
    .map(f => [f, codeOnly(raw(f))] as const)
    .filter(([, src]) => src.includes('risk_score'));

  it('the derived population is non-empty and includes all three known surfaces', () => {
    // Without this, a glob that matched nothing would make every assertion below vacuous -
    // the failure mode of the hand-written list, one level up.
    const names = RISK_READERS.map(([f]) => f);
    expect(names.length).toBeGreaterThanOrEqual(3);
    for (const expected of [
      'UseCasePipeline.tsx',
      'UseCasePortfolio.tsx',
      'UseCaseDetail.tsx',
    ]) {
      expect(names).toContain(expected);
    }
  });

  for (const [name, src] of RISK_READERS) {
    it(`${name} branches on scoring_is_default before showing a number`, () => {
      expect(src).toMatch(/scoring_is_default === true/);
      expect(src).toContain('not assessed');
      // The three-state read matters: null is "could not be read", which is neither
      // assessed nor unassessed, and collapsing it into either is a false claim.
      expect(src).toMatch(/scoring_is_default === null/);
    });

    it(`${name} does not render risk_score outside that branch`, () => {
      // Every appearance of risk_score must be inside the guarded arm. Counting is the
      // defence a single toContain cannot give: one guarded use would satisfy a presence
      // check while an unguarded sibling rendered the raw 9.
      const uses = (src.match(/risk_score/g) || []).length;
      const guards = (src.match(/scoring_is_default/g) || []).length;
      expect(uses).toBeGreaterThan(0);
      expect(guards).toBeGreaterThanOrEqual(uses);
    });
  }

  it('the detail page withholds the VERDICT too, not just the number', () => {
    // `go_no_go` is computed from the same untouched form, so "Self-assessed CONDITIONAL
    // GO" is as unfounded as the 9 - and it is the sentence a reader actually believes.
    const detail = codeOnly(raw('UseCaseDetail.tsx'));
    const verdictAt = detail.indexOf('Self-assessed');
    expect(verdictAt).toBeGreaterThan(-1);
    expect(detail).toContain('arithmetic on an untouched form');
    // TWO SEPARATE GUARDS, COUNTED - one on the number and one on the sentence beneath it.
    // An ordering check alone SURVIVED replacing the sentence guard's condition with
    // `false`, because the text still appeared earlier in the number's guard: a source gate
    // cannot see that a branch went dead. Counting is what crosses it.
    const guards = (detail.match(/detail\.plan\.scoring_is_default === true/g) ?? []).length;
    expect(guards).toBeGreaterThanOrEqual(2);
    // And the LAST guard must still precede the verdict sentence, so neither is reordered
    // out of effect.
    expect(detail.lastIndexOf('detail.plan.scoring_is_default === true')).toBeLessThan(
      verdictAt,
    );
  });
});

describe('an absent lifecycle is not stage one', () => {
  it('the board renders a null stage as not-governed, never as the first stage', () => {
    expect(BOARD).toContain('not governed');
    // The forbidden shape: defaulting an absent stage to the axis head. Entering the
    // lifecycle is a decision somebody records, and defaulting it claims a decision
    // nobody made.
    expect(BOARD).not.toMatch(/stage\s*(\?\?|\|\|)\s*'Ideation'/);
    expect(PIPELINE).not.toMatch(/stage\s*(\?\?|\|\|)\s*'Ideation'/);
  });

  it('ungoverned rows are keyed separately rather than bucketed into a stage', () => {
    // THE ASSIGNMENT, not the presence of the key. A bare `toContain('__ungoverned__')`
    // SURVIVED replacing `s ?? '__ungoverned__'` with `s ?? 'Ideation'`, because the
    // string still appeared in the `.get('__ungoverned__')` read a few lines later - a
    // sibling occurrence satisfying the check while the bucket itself had moved. Counting
    // both ends is the fix the "count the matches" rule prescribes.
    expect(PIPELINE).toMatch(/const key = s \?\? '__ungoverned__';/);
    expect((PIPELINE.match(/__ungoverned__/g) || []).length).toBe(2);
  });
});

describe('the funnel publishes no drop-off', () => {
  it('no component consumes drop_from_previous', () => {
    // It existed on the response, produced -1 on real data, and was removed rather than
    // fixed: a stage count says where use cases are NOW, so adjacent counts have no
    // subtraction relationship once a use case can enter the lifecycle late - which is a
    // supported operation here. A consumer reappearing means the field came back.
    for (const src of [BOARD, PIPELINE, DETAIL, HOOK]) {
      expect(src).not.toContain('drop_from_previous');
      expect(src).not.toContain('dropFromPrevious');
    }
  });

  it('the board shows the three honest numbers instead', () => {
    expect(BOARD).toContain('ever_reached');
    expect(BOARD).toContain('entered_directly');
    expect(BOARD).toMatch(/\bcount\b/);
  });
});

describe('legal moves come from the server, not from the component', () => {
  it('the pipeline reads legal_next_stages off the response', () => {
    expect(PIPELINE).toContain('legal_next_stages');
  });

  it('the pipeline does not re-derive one-step-forward from a local stage order', () => {
    // The failure this prevents is the source platform's, concretely: it redeclares its
    // stage list in six files at three different lengths, and a detail view there computes
    // `stageIdx` against the nine-item list - so a pre-governance use case yields -1 and
    // every checklist item reads as not-done. A component that indexes a local axis to
    // decide the next stage is how that starts.
    expect(PIPELINE).not.toMatch(/PIPELINE_STAGES\s*\[\s*\w+\s*\+\s*1\s*\]/);
    // NESTED-PAREN-AWARE, AND WIDENED, because the old form was walk-around-able. It was
    // /indexOf\([^)]*stage[^)]*\)\s*\+\s*1/, which catches `indexOf(stage) + 1` and MISSES
    // `indexOf(stageOf(row)) + 1` - proven by running both strings past it. `[^)]*` cannot
    // cross the `)` inside `stageOf(row)`, and `stageOf` is defined in this very component,
    // so the evading form is the natural way to write the offence rather than a contrivance.
    // A ban you can step around is not a ban.
    //
    // The `stage` requirement is dropped too: this component contains ZERO `indexOf(` calls
    // of any kind (counted), so banning every `indexOf(...) + 1` costs nothing today and
    // removes the second way out - naming the argument meant an author only had to rename
    // their variable.
    expect(PIPELINE).not.toMatch(/indexOf\((?:[^()]|\([^()]*\))*\)\s*\+\s*1/);
  });

  it('a drop is checked against that list before it is sent', () => {
    // COUNTED, because a bare match is satisfied by any one site: one decides whether a
    // column highlights as a drop target, another guards the drop itself. Deleting the guard
    // left the highlight check in place and the loose assertion passed - meaning a card
    // could be dropped into a column that never lit up as a target.
    //
    // THE REGEX WAS NESTED-PAREN-BLIND AND THE PIN COUNTED THE WRONG POPULATION. It used to
    // be /legalFor\([^)]*\)\.includes\(/ pinned at 2, with a comment claiming the two were
    // "one for the drag highlight, one for the drop guard". `[^)]*` cannot cross the `)` in
    // `stageOf(dragging)`, so BOTH drag-highlight calls were invisible to it and neither of
    // the two it actually counted was a drag highlight. Measured 2026-12-03: the blind form
    // finds 2, this form finds 4 - the drop guard, the promote check, and the two
    // `legalFor(stageOf(dragging), stages).includes(` highlights, one on the board lane and
    // one on the terminal tray. A third call written with a nested-paren argument - exactly
    // the shape the drawer's next-steps strip would have taken - would NOT have tripped the
    // old pin, so the safety property this gate was cited for did not hold.
    //
    // Same failure class as the repo's recorded `client.post(` census missing
    // `client.post<T>(` and hiding 52 of 157 write sites. A bare pattern over source is how
    // a population silently shrinks, and the gate reads healthy the whole time.
    const LEGAL_FOR_INCLUDES = /legalFor\((?:[^()]|\([^()]*\))*\)\.includes\(/g;
    const calls = (PIPELINE.match(LEGAL_FOR_INCLUDES) || []).length;
    expect(calls).toBe(4);
    // Cross-check against the blind form, so a future author who "simplifies" the pattern
    // back sees the two counts diverge instead of a quietly smaller number.
    const blind = (PIPELINE.match(/legalFor\([^)]*\)\.includes\(/g) || []).length;
    expect(blind).toBe(2);
    expect(calls).toBeGreaterThan(blind);
    // And the guard specifically must be the early-return form inside the drop handler.
    expect(PIPELINE).toMatch(/if \(!legalFor\([^)]*\)\.includes\(to\)\) return;/);
  });

  it('a no-op drop is dropped rather than sent', () => {
    // The server refuses it anyway (it would append history claiming a change that did not
    // happen), but sending it would surface a 400 for an operator action that was simply
    // a mis-drop onto the origin column.
    expect(PIPELINE).toMatch(/if \(from === to\) return/);
  });
});

describe('the next steps marked on the board are the ones the store will accept', () => {
  it('the highlighted set is filtered from the server table, not from a local axis', () => {
    // The two gates above ban deriving "one stage forward" from a local order. This is the
    // same property for the SELECTION highlight, which is a second place the temptation
    // appears - and a more dangerous one, because a wrong highlight reads as advice rather
    // than as a failed drop. The real graph is not a line: Ideation reaches Prototype,
    // Prove Value AND Submitted, so any single "next" is wrong by construction.
    expect(PIPELINE).toMatch(/legalFor\(from, stages\)\.filter\(/);
  });

  it('the two terminals are excluded, so the highlight says something per use case', () => {
    // Suspended and Decommissioned are legal from every live stage, so including them would
    // light the same two lanes for every selection - a highlight that cannot discriminate is
    // decoration. They are also not lanes on this board at all, they are the tray below it.
    expect(PIPELINE).toMatch(
      /\.filter\(s => s !== 'Suspended' && s !== 'Decommissioned'\)/,
    );
  });

  it('nothing is highlighted until a use case is selected', () => {
    // The board must be quiet until asked a question. Without this arm every lane reachable
    // from anywhere would glow on arrival, which is the state that made the old board read
    // as noise rather than as a flow.
    expect(PIPELINE).toMatch(/if \(selected === null\) return \[\] as LifecycleStage\[\]/);
  });

  it('the badge renders only under the flag, never unconditionally', () => {
    expect(PIPELINE).toMatch(/\{isNextForSelected && \(/);
  });

  it('drag state outranks selection state in the lane styling ladder', () => {
    // ORDERED, not merely present. Both highlight systems write a ring on the same element,
    // so if the selection arm were tested first, a lane that is an illegal drop target would
    // still glow mid-drag - the operator would be told "you may go here" by one system while
    // the other refuses the drop. While a card is in the air the lane must answer the live
    // question; the selected use case's path forward is reference information and can wait.
    const ladder = PIPELINE.slice(PIPELINE.indexOf('rounded-xl transition-all'));
    const dimmedWhileDragging = ladder.indexOf("opacity-50'");
    const selectionArm = ladder.indexOf('isNextForSelected');
    // Both positives first: a deleted branch gives indexOf -1, and -1 is less than any
    // index, so the ordering assertion alone would pass over the deletion it exists to catch.
    expect(dimmedWhileDragging).toBeGreaterThan(-1);
    expect(selectionArm).toBeGreaterThan(-1);
    expect(dimmedWhileDragging).toBeLessThan(selectionArm);
  });

  it('the membership test does not inflate the counted legalFor call sites', () => {
    // The sibling gate pins `legalFor(...).includes(` to exactly 2 because a deleted drop
    // guard once hid behind a loose match. Testing membership against the memoised list
    // rather than calling legalFor a third time is what keeps that count meaningful, so the
    // construct is pinned here too - otherwise a future author "simplifies" it back into a
    // third call and silently retires the sibling gate's discrimination.
    expect(PIPELINE).toMatch(/nextStagesForSelected\.includes\(meta\.stage\)/);
  });
});

describe('the corrections that live in comments are pinned, because nothing else can see them', () => {
  // WHY THIS DESCRIBE EXISTS. Every other handle in this file is `codeOnly(...)`, which
  // strips comments - so a correction written INTO a comment is invisible to all of them and
  // reverting it is green. That is not hypothetical: an adversarial read found this exact
  // hole, and separately found TWO paragraphs in THIS FILE that had rotted into asserting a
  // false provenance with nothing to catch them.
  //
  // THE DEVICE IS PRESENCE OVER RAW SOURCE, NOT ABSENCE OF THE STALE PHRASE, and the reason
  // is measured. "every refresh" occurs TWICE in the raw component: once inside the
  // supersession marker that quotes and refutes it, and once in a TRUE sentence about
  // `setLoading(true)` firing on every refresh. So banning the phrase would be wrong in both
  // places. What a revert would actually remove is the corrected wording and the marker, so
  // those are what get pinned.
  const boardRaw = () => readFileSync(join(DIR, 'UseCasePortfolio.tsx'), 'utf8');

  it('the in-flight-load correction is still the corrected version', () => {
    const src = boardRaw();
    // The accurate attribution: never-set data, which is first paint or a cold failure.
    expect(src).toContain('on a first read that FAILED');
    // The supersession marker, quoting what it replaced so the correction is self-explaining.
    expect(src).toContain('NOT "every refresh"');
    // The affirmative stale claim must not come back. Measured absent 2026-12-03.
    expect(src).not.toContain('first paint and every refresh');
  });

  it('the correction cites the mechanism, not just the verdict', () => {
    const src = boardRaw();
    // A correction with no method attached is the next stale figure. This one names the two
    // call sites that make it true, so a future reader can re-derive it instead of trusting
    // it - which is the whole reason the claim was wrong the first time.
    expect(src).toContain('setData');
    expect(src).toMatch(/setLoading\(true\)/);
    // And the positive control: the comment block really is in the file this test reads, so
    // a path typo cannot make the three assertions above vacuous.
    expect(src.length).toBeGreaterThan(2000);
  });

  it('this file does not re-acquire a deferred-browser-check claim', () => {
    // Both rotted paragraphs said the backend had been reaped and that the after-figures were
    // computed rather than observed. The board was driven live on 2026-12-03, so the bare
    // claim must not reappear without the retraction around it.
    //
    // THE SEARCH STRINGS ARE SPLIT, AND THE FIRST VERSION OF THIS TEST FAILED BECAUSE THEY
    // WERE NOT. A gate that reads its OWN source is matched by its own query: `indexOf` found
    // the literal here in the test body, roughly 950 lines above the docblock it was meant to
    // judge, so the order comparison was between this code and itself and went red. Splitting
    // them means the file never contains either phrase verbatim except where it is really
    // being said. Same family as "a source assertion is satisfied by the comment that
    // describes the line", turned on itself.
    const self = readFileSync(__filename, 'utf8');
    const STALE = 'THE BROWSER CHECK IS ' + 'DEFERRED, NOT DONE';
    const RETRACTION = 'THIS PARAGRAPH SAID THE ' + 'BROWSER CHECK WAS DEFERRED';
    const stale = self.indexOf(STALE);
    const marker = self.indexOf(RETRACTION);
    // The retraction must be present at all - the positive control, so a renamed marker
    // cannot make the ordering below vacuous.
    expect(marker).toBeGreaterThan(-1);
    if (stale !== -1) {
      // And if the stale phrase is present it is only ever as a quotation INSIDE the
      // retraction, so the retraction has to come first.
      expect(marker).toBeLessThan(stale);
    }
  });
});

describe('a refused move is visible and reverted', () => {
  it('the optimistic move is undone on failure', () => {
    expect(PIPELINE).toMatch(/setOptimistic/);
    // The revert must exist in the catch, not only in the success path.
    const catchIdx = PIPELINE.indexOf('catch');
    expect(catchIdx).toBeGreaterThan(-1);
    expect(PIPELINE.slice(catchIdx)).toMatch(/delete next\[row\.use_case_id\]/);
  });

  it("the server's own detail message is surfaced rather than a generic one", () => {
    // Four refusals mean four different things - illegal / stale board / store unreachable
    // / malformed - and an operator needs to tell them apart. A generic "move failed"
    // sends someone to study the transition table when the board was merely stale.
    for (const src of [PIPELINE, DETAIL]) {
      expect(src).toMatch(/response\?\.data\?\.detail/);
    }
  });

  it('the concurrency guard is sent with the move', () => {
    for (const src of [PIPELINE, DETAIL]) {
      expect(src).toContain('expected_current_stage');
    }
  });
});

describe('terminal stages are not pipeline columns', () => {
  it('the pipeline splits columns on a null position', () => {
    // A terminal stage is an OUTCOME reachable from every live stage, so a column for it
    // would accept any card from anywhere - which is not what a pipeline column means.
    expect(PIPELINE).toMatch(/position !== null/);
    expect(PIPELINE).toMatch(/position === null/);
  });

  it('a terminal move prompts for the reason the server requires', () => {
    // Otherwise the server refuses with a 400 the operator then has to interpret, for a
    // requirement the UI already knew about from `requires_reason`.
    // THE CONDITION IS ASSERTED, not the strings near it. Replacing
    // `if (meta?.requires_reason)` with `if (false)` left both `requires_reason` and
    // `window.prompt` in the file, so a presence check passed over a prompt that could
    // never fire - and the terminal move would then be sent with no reason and refused
    // by the server with a 400 the operator has to decode.
    expect(PIPELINE).toMatch(/if \(meta\?\.requires_reason\) \{/);
    expect(PIPELINE).toMatch(/window\.prompt/);
    expect(PIPELINE).toMatch(/if \(!reason \|\| !reason\.trim\(\)\) return/);
  });
});

describe('a zero is never published where nothing was asked', () => {
  it('the board distinguishes a not-requested agent count from a measured zero', () => {
    expect(BOARD).toContain('includeBuild');
    // THE VALUE, not the caption. The old assertion matched "Not measured" anywhere in the
    // file, and those words live in the card's `sub=` caption - so swapping the VALUE from
    // NOT_MEASURED to a literal 0 left the caption intact and the gate green. That is the
    // precise defect: a hard 0 sitting underneath the words "Not measured".
    expect(BOARD).toMatch(/!includeBuild[\s\S]{0,40}\?\s*NOT_MEASURED/);
  });

  it('an incomplete agent count is marked as a floor', () => {
    // 30 of 38 agents carried the use-case tag when the port was specified and 0 of 55 do
    // now; either way an unreadable tag is not an untagged agent, so the count is a floor
    // and must say so.
    expect(BOARD).toContain('agents_complete');
    expect(PIPELINE + BOARD).toMatch(/floor/);
  });

  it('an empty column is captioned rather than blank', () => {
    // "Nothing has reached Evaluated yet" is a finding; an empty box with no caption reads
    // as a rendering gap.
    expect(PIPELINE).toContain('none at this stage');
  });
});

describe('time in stage is null, not a plausible average', () => {
  it('the board renders an em dash when days_in_stage is null', () => {
    expect(BOARD).toMatch(/days_in_stage === null/);
  });

  it('no component carries a hardcoded cycle-time figure', () => {
    // The aggregator has carried `avgTimeToProduction: 18` - a literal - in a block
    // nothing rendered. A real null is the honest predecessor to a real number.
    for (const src of [BOARD, PIPELINE, DETAIL, HOOK]) {
      expect(src).not.toMatch(/avgTimeToProduction/);
      expect(src).not.toMatch(/days_in_stage\s*(\?\?|\|\|)\s*\d/);
    }
  });
});

describe('the response note reaches the screen intact', () => {
  it('the board renders the note without a line clamp', () => {
    // The note is the only place that separates a measured zero from an unasked question.
    // The SLA work established that a note rendering through a truncation is worse than
    // none - a reader sees a confident number and a cut-off caveat.
    expect(BOARD).toMatch(/\{note\}/);
    const noteIdx = BOARD.indexOf('{note}');
    const around = BOARD.slice(Math.max(0, noteIdx - 400), noteIdx);
    expect(around).not.toMatch(/line-clamp|truncate/);
  });

  it('the detail surfaces the build coverage note when coverage is incomplete', () => {
    expect(DETAIL).toContain('coverage.note');
  });
});

describe('the Approvals tab renders the gate engine', () => {
  it('has all three tabs now that Approvals has something to show', () => {
    // THIS ASSERTED EXACTLY TWO UNTIL 2026-11-25, deliberately: Approvals depends on the
    // 31-requirement gate table, and a tab that renders nothing is worse than an absent
    // one because it promises a surface that is not there. The gate engine landed, so the
    // third tab landed with it - and the assertion moved rather than being deleted, so a
    // future empty tab still fails.
    const ids = Array.from(BOARD.matchAll(/\['(pipeline|portfolio|approvals)',/g)).map(m => m[1]);
    expect(ids.sort()).toEqual(['approvals', 'pipeline', 'portfolio']);
  });

  it('the Approvals surface distinguishes unmeasurable from unmet', () => {
    const approvals = codeOnly(raw('UseCaseApprovals.tsx'));
    // The whole point of the port: UNMET is actionable, UNMEASURABLE is a platform gap and
    // no work on the use case will turn it green. Rendering both as a red X would send an
    // operator hunting for work that does not exist.
    expect(approvals).toContain('unmeasurable');
    expect(approvals).toMatch(/unmet/);
    // And they must not share a colour.
    expect(approvals).toMatch(/unmeasurable:\s*\{[^}]*text-slate/);
    expect(approvals).toMatch(/unmet:\s*\{[^}]*text-rose/);
  });

  it('a readiness percentage is never shown without its denominator', () => {
    const approvals = codeOnly(raw('UseCaseApprovals.tsx'));
    // `readiness_pct` is null when nothing was measurable, and its denominator excludes
    // unknowns - so the unmeasurable count must ride alongside rather than be folded in.
    expect(approvals).toMatch(/readiness_pct === null/);
    expect(approvals).toContain('of measurable');
    expect(approvals).toContain('unmeasurable_count');
  });

  it('the reconciliation identity is rendered, not just computed', () => {
    const approvals = codeOnly(raw('UseCaseApprovals.tsx'));
    // ready + blocked + not-applicable + ungoverned must equal the total, or a use case has
    // been dropped from the report - which is how a blocker disappears from a dashboard
    // while every test stays green.
    expect(approvals).toContain('do not reconcile');
  });
});

describe('the risk tier on a pipeline card', () => {
  it('a null tier renders as not-tiered and NEVER as Tier 1', () => {
    // THE CHEAPEST WRONG ANSWER on this surface. An unassessed use case is not a low-risk
    // one, and a card showing Tier 1 would hand it the lightest control set on the strength
    // of an empty form - the same refusal `compute_tier` makes for an unscored factor set.
    // The GUARD itself, not just the comparison: a bare `/row\.risk_tier === null/` is
    // satisfied by RevalidationChip's identical comparison, so disabling TierChip's guard
    // survived it. Two sites read the field; both must be present.
    expect(PIPELINE).toContain('if (row.risk_tier === null) {');
    expect((PIPELINE.match(/row\.risk_tier === null/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(PIPELINE).toContain('not tiered');
    // No coalesce may put a number where the server sent null.
    expect(PIPELINE).not.toMatch(/row\.risk_tier\s*(\?\?|\|\|)\s*1/);
    expect(PIPELINE).not.toMatch(/risk_tier\s*(\?\?|\|\|)\s*[0-9]/);
  });

  it('an unreadable tier store is distinguishable from an untiered use case', () => {
    // Both render as an absent tier, and conflating them turns an outage into a claim that
    // nobody has tiered anything. The coverage flag is the only thing that separates them.
    expect(PIPELINE).toContain('tier_coverage');
    expect(PIPELINE).toMatch(/!row\.tier_coverage\.complete/);
    expect(PIPELINE).toContain('tier unknown');
    // The two labels must be different strings, or the distinction is computed and not shown.
    const unreadable = PIPELINE.indexOf('tier unknown');
    const untiered = PIPELINE.indexOf('not tiered');
    expect(unreadable).toBeGreaterThan(-1);
    expect(untiered).toBeGreaterThan(-1);
    expect(unreadable).not.toBe(untiered);
  });

  it('an unsigned tier is flagged rather than shown as a decision', () => {
    // An unsigned tier is arithmetic. Rendering it identically to a signed one would present
    // a computed class as something somebody put their name to.
    expect(PIPELINE).toMatch(/row\.tier_is_signed === false/);
    expect(PIPELINE).toContain('unsigned');
    expect(PIPELINE).toContain('carries no approver');
  });

  it('the tier tone is a table, not a ramp derived from the number', () => {
    // A tier is a control CLASS, not a score: a Tier 4 use case under Tier 4 controls is not
    // "bad". The tone table is total over the four tiers and has a fallback, so a fifth tier
    // cannot render with an undefined class string.
    expect(PIPELINE).toContain('TIER_TONE');
    for (const tier of [1, 2, 3, 4]) {
      expect(PIPELINE).toMatch(new RegExp(`${tier}:\\s*'bg-`));
    }
    expect(PIPELINE).toMatch(/TIER_TONE\[row\.risk_tier\]\s*\?\?/);
  });

  it('the absence of a revalidation chip cannot mean two different things', () => {
    // THE DEFECT I SHIPPED AND THEN FIXED: the first version rendered nothing for both
    // `current` and `unknown`, so empty space asserted "nothing to act on" for a use case
    // whose state could not be determined. `unknown` now gets its own chip, suppressed only
    // when the tier chip beside it already says "not tiered" - which is the reason for it.
    expect(PIPELINE).toMatch(/unknown:\s*\{[^}]*reval unknown/);
    expect(PIPELINE).toMatch(/status === 'unknown' && row\.risk_tier === null/);
    // And the three acted-on states must not share a colour.
    expect(PIPELINE).toMatch(/overdue:\s*\{[^}]*text-rose/);
    expect(PIPELINE).toMatch(/'due-soon':\s*\{[^}]*text-amber/);
    expect(PIPELINE).toMatch(/unknown:\s*\{[^}]*text-slate/);
  });

  it("an unknown revalidation state is never worded as up to date", () => {
    expect(PIPELINE).toContain("Not 'up to date'");
    // `current` must have NO chip at all, so the rendered set is exactly the three above.
    expect(PIPELINE).not.toMatch(/current:\s*\{\s*cls/);
  });
});

describe('the approver reflects the tier, not just the stage', () => {
  const approvals = () => codeOnly(raw('UseCaseApprovals.tsx'));

  it('the rendered approver comes from effective_approver, not from the bare stage field', () => {
    const src = approvals();
    // THE DEFECT THIS PREVENTS: `report.approver` is the ported gate table's answer alone,
    // so rendering it as "who signs" understates a Tier 4 use case at Onboarding as
    // needing Platform Engineering. The reconciled field must be what reaches the screen.
    expect(src).toContain('report.effective_approver');
    // `eff.approver` must be read for the name. Counting matches rather than asserting
    // presence once: a single `toContain` here is satisfied by the null-guard alone.
    expect((src.match(/eff\.approver/g) ?? []).length).toBeGreaterThanOrEqual(2);
    // And the stage's answer must still be RENDERED as the loser, never dropped.
    // `toContain('eff.stage_approver')` alone SURVIVED deleting the render, because the
    // `escalated` guard above reads the same field - the sibling-occurrence shape. Assert
    // the JSX interpolation itself, and count both sites.
    expect(src).toContain('{eff.stage_approver}');
    expect((src.match(/eff\.stage_approver/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('a null effective approver says the tier is unread rather than showing no approver', () => {
    const src = approvals();
    // `effective_approver: null` means the TIER STORE could not be read. That is not "no
    // approver required", and rendering it as a missing value turns an unreadable risk
    // assessment into a clean-looking screen. The component must say which it is.
    // THE ARM MUST STAY REACHABLE, and a source gate cannot see reachability - replacing
    // the guard with an unconditional `return null` made this whole branch dead code while
    // every string assertion below still matched the now-unreachable JSX. So pin the
    // guard's exact shape: only an absent STAGE approver may short-circuit it.
    expect(src).toMatch(/if \(!eff\) \{\s*if \(!report\.approver\) return null;/);
    expect(src).toContain('tier floor');
    expect(src).toMatch(/unread/);
    // The null arm must be distinguishable from the no-named-approver arm, which is a
    // different answer about a different thing (four transitions name nobody).
    expect(src).toContain('No named approver for this transition');
  });

  it('an advisory escalation is rendered as a recommendation, never as a requirement', () => {
    const src = approvals();
    // An escalation off an UNSIGNED tier rests on arithmetic, not on a decision somebody
    // signed. Presenting it as a requirement manufactures a committee obligation nobody
    // agreed to - so the two must not render identically.
    expect(src).toContain('eff.advisory');
    // NOT a bare `toContain('advisory')` - that is satisfied by the `eff.advisory` field
    // read itself, so it would pass with every rendered distinction deleted. Assert the
    // operator-facing string that tells them how to turn it into a requirement.
    expect(src).toContain('Sign the tier to make this a requirement.');
    // The word that distinguishes them must be conditional on the flag, not constant.
    expect(src).toMatch(/eff\.advisory\s*\?\s*'suggested over '\s*:\s*'required over '/);
  });

  it('an unrankable pair publishes both and chooses neither', () => {
    const src = approvals();
    // An unranked body is not a junior one. Picking one would be arbitrary, so both are
    // named - and the component must render the candidate list rather than a single name.
    expect(src).toContain('eff.ambiguous');
    expect(src).toContain("eff.candidates.join(' and ')");
    // The rendered label, not a bare 'not' - which any file satisfies.
    expect(src).toMatch(/not\s*\n?\s*rankable/);
  });

  it('every arm surfaces the resolver reason so the choice is disputable', () => {
    const src = approvals();
    // The reason is the only thing that makes an escalation arguable by an operator. Four
    // arms, four reasons: count them rather than assert one exists.
    expect((src.match(/title=\{eff\.reason\}/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
});

describe('control posture: the two blocks are never summed', () => {
  const posture = () => codeOnly(raw('UseCaseControlPosturePanel.tsx'));

  it('no element combines the two blocks into one figure', () => {
    const src = posture();
    // THE 300% DEFECT. The source platform summed a cumulative set against a replace set
    // and divided by a denominator belonging to neither. The server publishes no combined
    // field; this asserts the COMPONENT does not compute one either.
    expect(src).toContain('posture.cumulative');
    expect(src).toContain('posture.replace');
    // FORBID ANY ARITHMETIC ON A BLOCK COUNT, rather than trying to name the other operand.
    //
    // TWO FAILED ATTEMPTS BEFORE THIS ONE, and both are worth recording because both read
    // as defences while checking nothing:
    //   1. `/cumulative\.in_place\s*\+\s*\w*replace/` SURVIVED a real combined figure,
    //      because `\w` does not cross the `.` in `posture.replace` - it could never match.
    //   2. Rebuilding it with `new RegExp` threw `Invalid regular expression: Nothing to
    //      repeat`, because the backslashes were consumed going through the template
    //      literal - a pattern that cannot even compile.
    // So: no regex. Strip whitespace from the source and look for the concatenation
    // directly, which needs no escaping and cannot be eaten by a layer.
    const dense = src.replace(/\s+/g, '');
    for (const count of [
      'in_place', 'not_in_place', 'not_observable', 'total', 'observed_denominator',
    ]) {
      for (const block of ['cumulative', 'replace']) {
        expect(dense).not.toContain(`${block}.${count}+`);
        expect(dense).not.toContain(`+posture.${block}.${count}`);
      }
    }
    // The stripping must have actually happened, or every check above is vacuous over a
    // string that still contains the spaces it was meant to remove.
    expect(dense.length).toBeLessThan(src.length);
    expect(dense).toContain('posture.cumulative');
    // And it must SAY so, because the next author needs the reason not just the absence.
    expect(src).toContain('never summed');
    expect(src).toContain('no overall posture figure');
  });

  it('the coverage figure is the headline and the score never appears without it', () => {
    const src = posture();
    // `pct_of_observed` reads 100.0 off a denominator of ONE out of sixteen on a Tier 4 use
    // case, so a "100%" headline beside a critical system with fifteen unobserved
    // obligations is the most damaging thing this panel could render. Coverage leads.
    const coverageAt = src.indexOf('block.coverage_pct');
    const scoreAt = src.indexOf('block.pct_of_observed');
    expect(coverageAt).toBeGreaterThan(-1);
    expect(scoreAt).toBeGreaterThan(-1);
    expect(coverageAt).toBeLessThan(scoreAt);
    expect(src).toContain('can be observed at all');
    // The coverage sentence must name the WHOLE obligation, or "6%" has no referent.
    // `toContain('can be observed at all')` alone survived deleting `{block.total}` from
    // it, because that phrase sits on the following line.
    expect(src).toMatch(/\{block\.total\}\s*\{block\.kind\}/);
    // The observable denominator must be rendered BESIDE the score, not merely referenced.
    // A bare `toContain` survived its deletion: the field is also read by the pluralisation
    // ternary two lines down - the sibling-occurrence shape, three times today.
    expect(src).toMatch(/\{block\.observed_denominator\} observable one/);
    expect((src.match(/block\.observed_denominator/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('a null score renders as no-score and never as 0%', () => {
    const src = posture();
    expect(src).toMatch(/block\.pct_of_observed === null/);
    expect(src).toContain('not 0% in place');
    // No coalesce may put a zero where the server sent null.
    expect(src).not.toMatch(/pct_of_observed\s*(\?\?|\|\|)\s*0/);
  });

  it('not-observable is slate and never rose', () => {
    const src = posture();
    // Same rule the approval-gate strip follows for `unmeasurable`: a platform gap is not a
    // control failure, and a red X would send an operator hunting for work that does not
    // exist. The three states must not share a colour.
    expect(src).toMatch(/'not-observable':\s*\{[\s\S]{0,200}?text-slate/);
    expect(src).toMatch(/'not-in-place':\s*\{[^}]*text-rose/);
    expect(src).toMatch(/'in-place':\s*\{[^}]*text-emerald/);
    expect(src).toContain('AVA cannot observe this');
  });

  it('an observed verdict renders the signal behind it', () => {
    const src = posture();
    // A verdict with no visible basis is indistinguishable from an assumption - the defect
    // in the ported gate table where nine checks returned true with nothing behind them.
    expect(src).toMatch(/o\.signal !== null/);
    expect(src).toContain('Read from:');
  });

  it('a non-applicable posture renders the reason, not an empty block', () => {
    const src = posture();
    // An empty block reads as "this tier requires no controls", which is false for every
    // tier. The guard must check the blocks for null as well as the flag, because either
    // being null makes the render unsafe.
    expect(src).toMatch(/!posture\.applies \|\| posture\.cumulative === null \|\| posture\.replace === null/);
    // RENDERED ON BOTH ARMS, counted. A single `toContain('posture.reason')` survived
    // replacing the not-applicable arm's reason with a stock "Not applicable.", because the
    // applies-true arm reads the same field - the same sibling-occurrence hole again.
    expect((src.match(/\{posture\.reason\}/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('the panel is mounted, and between the tier and the evidence package', () => {
    const detail = codeOnly(raw('UseCaseDetail.tsx'));
    const tierAt = detail.indexOf('<UseCaseTierPanel');
    const postureAt = detail.indexOf('<UseCaseControlPosturePanel');
    const evidenceAt = detail.indexOf('<UseCaseEvidencePanel');
    expect(tierAt).toBeGreaterThan(-1);
    expect(postureAt).toBeGreaterThan(-1);
    expect(evidenceAt).toBeGreaterThan(-1);
    // Order is the claim: posture follows the tier it derives from, and precedes the
    // evidence package, which answers a different reader's question.
    expect(tierAt).toBeLessThan(postureAt);
    expect(postureAt).toBeLessThan(evidenceAt);
  });
});

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * VARIABLE LANE WIDTH: AN EMPTY LANE IS NARROW, AND IT IS STILL A LANE IN THE SEQUENCE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * THE DEFECT THIS CLOSES IS MEASURED, not hypothetical. Driving
 * `/govern/use-case-portfolio` at 1440x900 on 2026-12-02: twelve `w-52` lanes gave the board
 * an inner scrollWidth of 2306px against a 1226px scroller, so 1080px sat offscreen, only 6
 * of the 12 lanes were fully visible, and three stage names ("Risk Assessed", "Threat
 * Modeled", "Evaluated") were clipped mid-word. Exactly ONE lane was occupied.
 *
 * So the width now tracks the content: no rows -> `w-20`, rows -> `w-52`.
 *
 * THE PIXELS ARE NOT THE TAILWIND DEFAULTS. `src/index.css:46` sets `html { font-size:
 * 14.4px }`, a 90% scale on the whole app, so `w-52` = 13rem = 187.2px, `w-20` = 5rem = 72px
 * and `gap-1.5` = 0.375rem = 5.4px. That basis is what reconciles the measurement above and
 * is therefore stated rather than assumed: 12 x 187.2 + 11 x 5.4 = 2305.8px (the 2306px that
 * was measured) and 1226 / 192.6 = 6.4 (the 6 fully-visible lanes). At 16px/rem the same
 * board computes to 2562px and 5 visible, matching neither reading. After the change:
 * 187.2 + 11 x 72 + 11 x 5.4 = 1038.6px inside the 1226px scroller.
 *
 * THREE THINGS THIS BLOCK EXISTS TO STOP, each of which has already been tried once here:
 *
 *   1. A HAND-LISTED SET OF "THE EMPTY STAGES". That is not a derive, it is a snapshot of
 *      the estate on the day it was typed, and it is wrong the moment a use case moves. The
 *      render cases below occupy a DIFFERENT stage each time, so a hand-list goes red.
 *   2. WIDTH THAT DEPENDS ON THE SELECTION. A lane that resized when a card was selected
 *      would reflow the whole board on every click - worse than a clipped label. The width
 *      statements are extracted and asserted to be unable to see `selected`,
 *      `isNextForSelected`, or the drag state at all.
 *   3. TAKING THE EMPTY STAGES OUT OF THE SEQUENCE. An earlier attempt grouped them into a
 *      side rail and was reverted: the operator's instruction is "we need to see this flow
 *      left to right". The render asserts all twelve lanes come out in one flex row in
 *      lifecycle-position order, and that the terminal tray is untouched.
 *
 * WHY THERE IS A RENDER TEST HERE AT ALL, in a file whose header argues for source
 * assertions. A source assertion cannot answer "do twelve lanes come out, in order, with
 * eleven of them narrow" - that is a property of the OUTPUT, and the three defects above are
 * all output defects. `renderToStaticMarkup` needs no jsdom and no `@testing-library/react`
 * (both absent from `node_modules`, measured 2026-12-03), so it costs no dependency and no
 * change to the shared vitest config. The pattern is `test_rbac_role_affordance_rendered`'s.
 *
 * ITS TWO LIMITS, STATED RATHER THAN DISCOVERED LATER:
 *
 *   - **SSR DOES NOT RUN `useEffect` AND CANNOT CLICK.** `selected` is component state, so
 *     the "next" badge cannot be driven here. Its presence in BOTH header arms is pinned at
 *     source instead, by counting - not by one `toContain`, which either arm satisfies.
 *   - **A RENDERED CLASS IS NOT A MEASURED PIXEL.** This proves `w-20` reaches the element;
 *     it does not re-measure the scroller, because that needs a browser. That distinction
 *     still bounds what THIS FILE can prove, and it is the reason the paragraph exists.
 *   - **BUT THE BROWSER CHECK IS NO LONGER DEFERRED, and this paragraph used to say it was.**
 *     It read that the check "is DEFERRED: the backend was reaped for host memory on
 *     2026-12-03 and must not be restarted", and that the after-figures were "COMPUTED from
 *     the class names and the 14.4px root, not observed". Both were true when written and are
 *     now false: the backend was restarted on 2026-12-03 with faulthandler armed, and the
 *     board was driven at 1440x900 against the live response. **Measured, not computed:**
 *     twelve lanes at `[187, 72 x 11]` px, `scrollWidth - clientWidth` NEGATIVE (slack, not
 *     overflow), **12 of 12** lanes fully visible, board 352px tall. The arithmetic had
 *     predicted 1038.4px of content and the measurement agreed to 0.2px — which is why the
 *     old paragraph's reasoning was sound even while its provenance claim rotted.
 *   - **THE ROT IS THE LESSON, in a file whose subject is honest provenance.** A statement
 *     about the environment was written as a durable fact, the environment changed an hour
 *     later, and nothing failed — a provenance claim in a comment has no gate on it. If this
 *     needs to stay true, assert it on ORDER (the supersession marker before the stale
 *     string), because `codeOnly` strips comments and a `not.toContain` cannot see them.
 */
describe('an empty pipeline lane is narrow, and still a lane in the sequence', () => {
  /**
   * The board's twelve stages, in lifecycle order, plus the two terminals.
   *
   * VERIFIED AGAINST THE APP'S OWN TYPE rather than declared here, because a fixture that
   * drifts from the real stage list would let this whole block pass over a board that renders
   * a different number of lanes than the product does. `LifecycleStage` in `api/client.ts` is
   * the union the response is typed by.
   */
  const BOARD_SEQUENCE: LifecycleStage[] = [
    'Ideation', 'Prototype', 'Prove Value',
    'Submitted', 'Risk Assessed', 'Threat Modeled', 'Evaluated',
    'Reviewed', 'Approved', 'Onboarding', 'Deployed', 'Revalidated',
  ];
  const TERMINALS: LifecycleStage[] = ['Suspended', 'Decommissioned'];

  it('the fixture is the real stage union, not a list that can drift from it', () => {
    const client = readFileSync(join(__dirname, '..', 'api', 'client.ts'), 'utf8');
    const start = client.indexOf('export type LifecycleStage =');
    expect(start).toBeGreaterThan(-1);
    const body = client.slice(start, client.indexOf(';', start));
    // Guard the EXTRACTION before trusting the population: a trailing `//` comment carrying
    // a semicolon has truncated a union slice in this repo before, and the symptom was a red
    // gate blaming the contract instead of the comment.
    const members = [...body.matchAll(/'([^']+)'/g)].map(m => m[1]);
    expect(members.length).toBe(14);
    expect(members).toEqual([...BOARD_SEQUENCE, ...TERMINALS]);
  });

  function stageFixture(): LifecycleStageMeta[] {
    return [
      ...BOARD_SEQUENCE.map((stage, i) => ({
        stage,
        band: i < 3 ? 'pre-governance' : 'governance',
        position: i + 1,
        // Empty on purpose: nothing is selected in a static render, so no lane should carry
        // a "next" badge and the width must not change either way.
        legal_next_stages: [] as LifecycleStage[],
        requires_reason: false,
      })),
      ...TERMINALS.map(stage => ({
        stage,
        band: 'terminal',
        position: null,
        legal_next_stages: [] as LifecycleStage[],
        requires_reason: true,
      })),
    ];
  }

  /** A row with every field at its NOT-MEASURED value, so no chip claims anything. */
  function rowAt(id: string, stage: LifecycleStage): UseCasePortfolioRow {
    return {
      use_case_id: id,
      // Deliberately not a stage name: a card whose title contained one would corrupt the
      // document-order check below, which locates each lane by its stage name.
      name: `synthetic ${id}`,
      stage,
      governed: true,
      days_in_stage: null,
      declared_status: null,
      risk_score: null,
      scoring_is_default: null,
      ai_type: null,
      business_domain: null,
      cost_usd: null,
      npv: null,
      value_inputs_are_default: null,
      agent_count: 0,
      agents_complete: false,
      risk_tier: null,
      risk_tier_label: null,
      tier_is_signed: null,
      revalidation_status: null,
      revalidation_due_at: null,
      tier_coverage: null,
    };
  }

  function responseWith(rows: UseCasePortfolioRow[]): UseCasePortfolioResponse {
    return {
      rows,
      funnel: [],
      total_use_cases: rows.length,
      governed_count: rows.length,
      ungoverned_count: 0,
      unscored_count: null,
      unparseable_lifecycle_rows: 0,
      live: true,
      source: 'synthetic fixture',
      note: null,
    };
  }

  /** The board, rendered with exactly one stage occupied and the other eleven empty. */
  function renderBoard(occupied: LifecycleStage, howMany = 2): string {
    const rows = Array.from({ length: howMany }, (_, i) => rowAt(`uc-${i + 1}`, occupied));
    return renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          UserContext.Provider,
          { value: { user: null, isLoading: false, switchUser: () => {} } },
          createElement(UseCasePipeline, {
            data: responseWith(rows),
            stages: stageFixture(),
            onMoved: () => {},
          }) as ReactNode,
        ),
      ),
    );
  }

  /**
   * Every board lane's opening tag, in document order. The tray uses a different prefix.
   *
   * ATTRIBUTE-ORDER TOLERANT, and it was not. This was
   * `/<div class="rounded-xl transition-all[^"]*">/`, which requires `class` to be the FIRST
   * attribute - so adding a `style` prop before `className` made React emit
   * `<div style="..." class="rounded-xl ...">` and the matcher found ZERO lanes. Six tests
   * then failed reporting "expected 0 to be 12", which looks like the board stopped rendering
   * and was really the regex losing its anchor. Keying a structural matcher on attribute
   * ORDER is the same brittleness as keying an assertion on a class literal.
   */
  const LANE_TAG = /<div [^>]*class="rounded-xl transition-all[^"]*"[^>]*>/g;
  function laneTags(html: string): string[] {
    return html.match(LANE_TAG) ?? [];
  }

  /** A lane's inline `flex-grow`, which is where the proportional share now lives. */
  function laneGrow(tag: string): number | null {
    const m = /style="([^"]*)"/.exec(tag);
    if (m === null) return null;
    const g = /flex-grow\s*:\s*([0-9.]+)/.exec(m[1]);
    return g === null ? null : Number(g[1]);
  }

  /**
   * Does the tag carry this class as a WHOLE token?
   *
   * A `toContain('w-20')` would be satisfied by `max-w-20`, and more importantly by `w-20`
   * appearing anywhere else in the document - which is the shape of unfailable class
   * assertion this repo has been bitten by (`disabled:opacity-50` satisfying a check for
   * `disabled`). So the class attribute is parsed and its tokens compared exactly.
   */
  function hasClass(tag: string, cls: string): boolean {
    const m = /class="([^"]*)"/.exec(tag);
    if (m === null) throw new Error(`no class attribute in ${tag}`);
    return m[1].split(/\s+/).includes(cls);
  }

  /** The markup belonging to one lane: from its own opening tag to the next lane's. */
  function laneRegion(html: string, stage: LifecycleStage): string {
    const starts = [...html.matchAll(LANE_TAG)].map(m => m.index ?? -1);
    const trayAt = html.indexOf('<div class="flex-1 rounded-lg');
    if (trayAt === -1) throw new Error('the terminal tray did not render');
    const at = html.indexOf(`title="${stage}"`);
    if (at === -1) throw new Error(`no lane header titled ${stage}`);
    const mine = starts.filter(s => s > -1 && s < at).pop();
    if (mine === undefined) throw new Error(`no lane encloses ${stage}`);
    const next = starts.find(s => s > mine);
    // The LAST lane has no following lane, so bound it at the tray rather than at
    // end-of-document - otherwise its region would swallow the tray and a positive
    // assertion about one lane could be satisfied by the other.
    return html.slice(mine, next ?? trayAt);
  }

  /**
   * THIS lane's opening tag, taken from the front of its own region.
   *
   * Deliberately not "find the matching tag in `laneTags`": all eleven narrow lanes render
   * BYTE-IDENTICAL opening tags, so a search would return some other lane's and the
   * per-stage assertions below would be about a lane nobody named.
   */
  function laneTagFor(html: string, stage: LifecycleStage): string {
    const region = laneRegion(html, stage);
    return region.slice(0, region.indexOf('>') + 1);
  }

  /**
   * The text a reader actually sees, with every attribute discarded.
   *
   * THIS HELPER EXISTS BECAUSE A MUTATION SURVIVED WITHOUT IT, 2026-12-03. The empty-state
   * box carries `title={`${meta.stage} — none at this stage ...`}`, so deleting the visible
   * words - leaving an empty lane that reads as a rendering failure, which is the entire
   * defect the sentence prevents - left a raw `toContain('none at this stage')` over the
   * lane's markup GREEN, satisfied by the tooltip. Same shape as `disabled:opacity-50`
   * satisfying a check for `disabled`: the gate could not tell the notice from its own
   * hover text.
   */
  function visibleText(html: string): string {
    return html
      .replace(/<[^>]*>/g, ' ')
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ');
  }

  // ── 1. THE WIDTH IS DERIVED FROM THE ROWS ───────────────────────────────────────────────

  /**
   * The two statements that decide the width, and nothing else.
   *
   * Sliced rather than asserted by substring, so the gates below are about THIS decision
   * instead of about the file containing the words somewhere.
   */
  function widthStatements(): string {
    const a = PIPELINE.indexOf('const laneIsEmpty');
    expect(a).toBeGreaterThan(-1);
    const b = PIPELINE.indexOf('const laneWidth', a);
    expect(b).toBeGreaterThan(a);
    return PIPELINE.slice(a, PIPELINE.indexOf(';', b) + 1);
  }

  /**
   * The BOARD's lane renderer, bounded at the terminal tray's own map.
   *
   * SCOPED BECAUSE AN UNSCOPED ASSERTION SURVIVED A MUTATION, 2026-12-03. The tray's map
   * body opens with a BYTE-IDENTICAL `const rows = rowsByStage.get(meta.stage) ?? [];`, so
   * replacing the LANE's copy with a re-derive over `data.rows` left a whole-file
   * `toContain` of that line green - the gate was reading the tray's line and reporting on
   * the board's. That is the sibling-occurrence hole this repo keeps re-finding, and the
   * only reason it was caught here is that the mutation was run.
   */
  function laneBlock(): string {
    const a = PIPELINE.indexOf('{pipelineStages.map(meta => {');
    const b = PIPELINE.indexOf('{terminalStages.map(meta => {');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    return PIPELINE.slice(a, b);
  }

  /**
   * The two width class strings, PARSED FROM THE SOURCE rather than hard-coded here.
   *
   * WHY, and it is a correction to this block's own earlier design. These tests used to pin
   * the literals `w-20` and `w-52`. When the lanes moved from fixed widths to `flex-[1]` and
   * `flex-[3]` with `min-w` floors - a change made because the fixed widths left 188px of the
   * scroller unused while squeezing eleven lanes to 72px - SEVEN of them went red at once,
   * none of them for a reason that had anything to do with the rule they exist to defend.
   *
   * A gate that breaks on a legitimate implementation change is testing the implementation.
   * The RULE is: there are exactly two lane widths, they differ, the choice between them reads
   * `rows.length` and nothing else, and no other site in the file sets one. All of that is
   * expressible without naming the classes, so the source names them and the gate checks the
   * property. A regression - both arms equal, or a width that consults the selection - still
   * fails, which is the test that matters.
   */
  function laneWidths(): { empty: string; occupied: string } {
    const m = widthStatements().match(
      /const laneWidth = laneIsEmpty\s*\?\s*'([^']+)'\s*:\s*'([^']+)';/,
    );
    expect(m, 'the laneWidth ternary is no longer in the shape this gate can read').toBeTruthy();
    const [, empty, occupied] = m!;
    // The property that makes the whole block meaningful: the two arms must DIFFER. If a
    // refactor ever collapsed them, every per-lane assertion below would still pass while the
    // board rendered twelve identical lanes.
    expect(empty).not.toBe(occupied);
    return { empty, occupied };
  }

  /** The discriminating token of a width string, for `hasClass`, which matches one token. */
  const firstToken = (s: string) => s.split(/\s+/)[0];

  it("the decision reads the lane's own row count, not a list of stage names", () => {
    const stmts = widthStatements();
    expect(stmts).toContain('const laneIsEmpty = rows.length === 0;');
    // The ternary exists and its two arms differ; the classes themselves are the source's
    // business, not this gate's. See `laneWidths`.
    const { empty, occupied } = laneWidths();
    expect(empty.length).toBeGreaterThan(0);
    expect(occupied.length).toBeGreaterThan(0);
    // And `rows` is this lane's rows, off the same map the cards are drawn from - so the
    // width cannot disagree with the count in the header or with what the lane renders.
    // SCOPED TO THE BOARD, never the whole file: the tray's map opens with the identical
    // line, and an unscoped check read that one instead. See `laneBlock`.
    expect(laneBlock()).toContain('const rows = rowsByStage.get(meta.stage) ?? [];');
    // A HAND-LIST IS THE FAILURE MODE, and it has to mention either a stage name or the
    // stage itself. Neither may appear in the width decision.
    expect(stmts).not.toContain('meta.stage');
    for (const stage of [...BOARD_SEQUENCE, ...TERMINALS]) {
      expect(stmts).not.toContain(stage);
    }
  });

  it('no other site in the file sets a lane width', () => {
    // COUNTED, because a second width token is how the derive gets quietly overridden - a
    // `w-52` smuggled into one arm of the highlight ladder would pin that lane wide for a
    // reason that has nothing to do with its contents, and every assertion above would
    // still pass. One occurrence each, both inside the statements asserted above.
    const { empty, occupied } = laneWidths();
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect((PIPELINE.match(new RegExp(esc(empty), 'g')) ?? []).length).toBe(1);
    expect((PIPELINE.match(new RegExp(esc(occupied), 'g')) ?? []).length).toBe(1);
  });

  // ── 2. THE WIDTH CANNOT SEE THE SELECTION ───────────────────────────────────────────────

  it('the width decision cannot see the selection or the drag', () => {
    const stmts = widthStatements();
    // `/i` on purpose: `selected` and `isNextForSelected` differ only in case here, and a
    // case-sensitive check for one is satisfied by the absence of the other.
    expect(stmts).not.toMatch(/selected/i);
    expect(stmts).not.toMatch(/dragging/i);
    expect(stmts).not.toMatch(/isTarget/i);
    expect(stmts).not.toMatch(/isHover/i);
  });

  it('the width is interpolated outside the highlight ladder, not inside one of its arms', () => {
    // STRUCTURAL, not just textual. `${laneWidth}` sits before the ladder's own `${`, so the
    // ladder decides colour and ring only. Were the width inside the ladder it would
    // necessarily become a function of `isNextForSelected`, which is the arm the ladder's
    // last branch tests - the exact reflow-on-click the operator ruled out.
    // ORDER, not the exact class list: `${laneWidth}` must appear before the ladder opens.
    // This used to pin the whole literal including `shrink-0`, which the flex change correctly
    // removed - `shrink-0` would have stopped the lanes flexing at all.
    const cls = PIPELINE.indexOf('`rounded-xl transition-all');
    expect(cls).toBeGreaterThan(-1);
    const widthAt = PIPELINE.indexOf('${laneWidth}', cls);
    const ladderAt = PIPELINE.indexOf('isHover && isTarget', cls);
    expect(widthAt).toBeGreaterThan(cls);
    expect(ladderAt).toBeGreaterThan(widthAt);
    const ladder = PIPELINE.slice(cls);
    const laddersEnd = ladder.indexOf('}`}');
    expect(laddersEnd).toBeGreaterThan(-1);
    const arms = ladder.slice(ladder.indexOf('isHover && isTarget'), laddersEnd);
    expect(arms).toContain('isNextForSelected');
    const { empty, occupied } = laneWidths();
    expect(arms).not.toContain(empty);
    expect(arms).not.toContain(occupied);
    // And the lane must not re-acquire `shrink-0`, which would defeat the flex sizing while
    // leaving every assertion above green.
    expect(PIPELINE.slice(cls, cls + 120)).not.toContain('shrink-0');
  });

  it('a lane that is a legal next step still carries the badge at either width', () => {
    // The badge cannot be driven in a static render (`selected` is state), so it is COUNTED:
    // once in the narrow arm and once in the wide one. A single `toContain` is satisfied by
    // either copy, which would let the narrow header silently lose the marking - and an empty
    // lane is the one most likely to BE a legal next step.
    expect((PIPELINE.match(/\{isNextForSelected && \(/g) ?? []).length).toBe(2);
    const narrowArm = PIPELINE.slice(
      PIPELINE.indexOf('{laneIsEmpty ? ('),
      PIPELINE.indexOf(') : (', PIPELINE.indexOf('{laneIsEmpty ? (')),
    );
    expect(narrowArm).toContain('{isNextForSelected && (');
    // The three things the narrow header must still carry.
    expect(narrowArm).toContain('{meta.stage}');
    expect(narrowArm).toContain('{rows.length}');
    expect(narrowArm).toContain('flex-col');
    // THE NAME MUST BE READABLE WITHOUT A POINTER, which is the rule - not `truncate`, which
    // was the old implementation of it. This pinned `truncate` plus `title=`, and that pair is
    // MOUSE-ONLY: a keyboard or touch user saw `Risk Asse...` and had no way to reach the rest.
    // The name wraps now, so the full value is on screen at the 4.5rem floor. `title=` stays as
    // a convenience and is asserted, but it is no longer the only route to the text.
    expect(narrowArm).toContain('break-words');
    expect(narrowArm).not.toContain('truncate');
    expect(narrowArm).toContain('title={meta.stage}');
  });

  it('the lane share is proportional to the card count and reads nothing else', () => {
    // WHY THIS IS A STYLE AND NOT A CLASS, asserted so nobody "tidies" it back into Tailwind:
    // arbitrary values are resolved by a STATIC SCAN of the source, so `flex-[5]` works
    // because the literal is there to find and `flex-[${n}]` emits no CSS whatsoever. A
    // proportional share is only expressible as an inline style.
    expect(PIPELINE).toContain('const laneGrow = laneIsEmpty ? 1 : 1 + rows.length;');
    expect(PIPELINE).toContain('style={{ flexGrow: laneGrow, flexShrink: 1, flexBasis: 0 }}');
    // And it must not consult the selection or the drag - a share that moved on click would
    // reflow the whole board, which is what the operator ruled out. `/i` because `selected`
    // and `isNextForSelected` differ only in case.
    const decl = PIPELINE.slice(
      PIPELINE.indexOf('const laneGrow'),
      PIPELINE.indexOf(';', PIPELINE.indexOf('const laneGrow')) + 1,
    );
    expect(decl).not.toMatch(/selected/i);
    expect(decl).not.toMatch(/dragging/i);
    expect(decl).not.toMatch(/isTarget|isHover/i);
    // RENDERED, not just declared: a 2-card lane must out-grow an empty one by the card count.
    const tags = laneTags(renderBoard('Ideation', 2));
    const grows = tags.map(laneGrow);
    expect(grows.every(g => g !== null)).toBe(true);
    expect(Math.max(...(grows as number[]))).toBe(3); // 1 + 2 cards
    expect(Math.min(...(grows as number[]))).toBe(1); // empty lanes
    expect((grows as number[]).filter(g => g === 1).length).toBe(BOARD_SEQUENCE.length - 1);
  });

  // ── 3. TWELVE LANES, ONE SEQUENCE, IN POSITION ORDER ────────────────────────────────────

  it('renders twelve board lanes: one wide, eleven narrow', () => {
    const html = renderBoard('Ideation');
    const tags = laneTags(html);
    const { empty, occupied } = laneWidths();
    expect(tags.length).toBe(BOARD_SEQUENCE.length);
    expect(tags.filter(t => hasClass(t, firstToken(occupied))).length).toBe(1);
    expect(tags.filter(t => hasClass(t, firstToken(empty))).length)
      .toBe(BOARD_SEQUENCE.length - 1);
  });

  for (const occupiedStage of ['Ideation', 'Deployed'] as LifecycleStage[]) {
    it(`with only ${occupiedStage} occupied, it is the one wide lane`, () => {
      // TWO CASES AT DIFFERENT POSITIONS, which is what kills a hand-list. The estate
      // measured on 2026-12-02 had Ideation occupied and everything else empty, so a list
      // of "the empty ones" written that day would pass the Ideation case and fail this one.
      const html = renderBoard(occupiedStage);
      const { empty, occupied } = laneWidths();
      for (const stage of BOARD_SEQUENCE) {
        const tag = laneTagFor(html, stage);
        const want = stage === occupiedStage ? occupied : empty;
        const other = stage === occupiedStage ? empty : occupied;
        expect(hasClass(tag, firstToken(want))).toBe(true);
        expect(hasClass(tag, firstToken(other))).toBe(false);
      }
    });
  }

  it('all twelve lanes stay in lifecycle-position order in one horizontal row', () => {
    const html = renderBoard('Evaluated');
    // The scroller is one flex row with no wrap and no second row: that is what "see this
    // flow left to right" means, and what the reverted side-rail attempt broke.
    // RE-POINTED 2026-12-07: `max-h-[calc(100vh-22rem)]` was appended when the board took
    // ownership of its own vertical scroll so the stage headers could stick. Still pinned
    // WHOLE rather than loosened to a token match, because the reason below is that the exact
    // string is itself the no-wrap assertion - loosening it would quietly drop that.
    expect(PIPELINE).toContain(
      '<div className="pb-2 -mx-1 px-1 overflow-x-auto max-h-[calc(100vh-22rem)]">',
    );
    // ONE FLEX ROW, no wrap, no second row. `min-w-max` was deliberately REMOVED when the
    // lanes went to flex: it would have pinned the row to its content width and defeated the
    // filling. The scroll fallback now comes from the per-lane `min-w-*` floors instead, so
    // what this gate must assert is the absence of a wrap, not the presence of `min-w-max`.
    // The exact string IS the no-wrap assertion: this className carries no `flex-wrap`, and
    // pinning it whole is stronger than a file-wide ban. A file-wide `not.toContain
    // ('flex-wrap')` was tried and was wrong - two legitimate wrapping rows exist elsewhere in
    // this component (a legend and a card's chip row), so the ban accused working code.
    // RE-POINTED 2026-12-07, `items-start` -> `items-stretch`: the lanes must be equal height
    // or a sticky stage header cannot hold position, since sticky is bounded by its containing
    // block and a short lane leaves the scrollport entirely. The no-wrap property this line
    // actually defends is untouched - the string still carries no `flex-wrap`.
    expect(PIPELINE).toContain('<div className="flex gap-1.5 items-stretch">');
    // `min-w-max` is file-wide on purpose: it had exactly one use, on this row, and its return
    // anywhere would mean somebody reintroduced content-width pinning.
    expect(PIPELINE).not.toContain('min-w-max');
    // And the floors must exist, or a board with every stage occupied would compress to
    // illegibility instead of scrolling.
    const { empty, occupied } = laneWidths();
    expect(empty).toMatch(/min-w-\[/);
    expect(occupied).toMatch(/min-w-\[/);
    expect((PIPELINE.match(/pipelineStages\.map/g) ?? []).length).toBe(1);
    expect(PIPELINE).toContain('.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))');
    const board = PIPELINE.slice(
      PIPELINE.indexOf('overflow-x-auto'),
      PIPELINE.indexOf('rounded-xl transition-all'),
    );
    expect(board).not.toContain('flex-wrap');
    // DOCUMENT ORDER, read off the render: each lane's header title appears after the one
    // before it. A side rail, a second row or a collapse would break this even if all
    // twelve names were still somewhere on the page.
    const positions = BOARD_SEQUENCE.map(s => html.indexOf(`title="${s}"`));
    for (const p of positions) expect(p).toBeGreaterThan(-1);
    for (let i = 1; i < positions.length; i += 1) {
      expect(positions[i]).toBeGreaterThan(positions[i - 1]);
    }
  });

  it('an empty lane still publishes its own zero and says nothing is at the stage', () => {
    // A blank narrow lane reads as a rendering failure, and the zero is a finding - "nothing
    // has reached Evaluated" is the whole point of drawing the lane. Asserted INSIDE the
    // lane's own region, so the occupied lane's markup cannot satisfy it.
    const html = renderBoard('Ideation');
    for (const stage of BOARD_SEQUENCE.filter(s => s !== 'Ideation')) {
      const region = laneRegion(html, stage);
      // OVER THE VISIBLE TEXT, never the raw region - see `visibleText` for the mutation
      // that survived the raw form.
      expect(visibleText(region)).toContain('none at this stage');
      expect(region).toMatch(/>0<\/span>/);
    }
    const occupied = laneRegion(html, 'Ideation');
    expect(visibleText(occupied)).not.toContain('none at this stage');
    expect(occupied).toMatch(/>2<\/span>/);
  });

  it('an empty lane body is SHORT, and an occupied one keeps its drop floor', () => {
    // MEASURED, 2026-12-03, Chrome at 1440x900 against the live backend: `min-h-28` is 7rem =
    // 100.8px on this app's 14.4px root and it was on BOTH arms, so eleven empty lanes each
    // stood 101px tall to say "none at this stage" eleven times - collectively the largest
    // block of ink on the board. The floor is still needed where a card can be dropped into a
    // list, so it is conditional rather than gone, and the empty arm keeps `min-h-10` (36px)
    // because an empty lane is a drop target too.
    //
    // A SIZE CHANGE, NEVER A CONTENT REMOVAL: the header's explicit zero and the visible
    // words both stay, asserted below over `visibleText` so the box's own `title=` cannot
    // satisfy them - that exact mutation survived the raw form here yesterday.
    // THE PROPERTY, NOT THE LITERAL. This pinned the whole string
    // `laneIsEmpty ? 'min-h-10' : 'min-h-28'` and broke when the occupied arm legitimately
    // gained the card grid - the third time today a gate in this file failed on a reasonable
    // change because it was testing the implementation. What matters is which floor each arm
    // gets, so the two arms are located and checked separately.
    // Scoped to the lane block and no further. A first attempt sliced from the first
    // `laneIsEmpty`, which is the WIDTH ternary and carries no `min-h` at all - so the check
    // read a region that could not contain what it was looking for and reported -1. The two
    // `min-h` tokens appear nowhere else in the block, so the block itself is the right scope.
    const block = laneBlock();
    expect(block).toContain('laneIsEmpty');
    const shortAt = block.indexOf('min-h-10');
    const floorAt = block.indexOf('min-h-28');
    expect(shortAt, 'the empty arm must carry the short floor').toBeGreaterThan(-1);
    expect(floorAt, 'the occupied arm must keep the drop floor').toBeGreaterThan(-1);
    // ORDER IS THE DISCRIMINATOR: `laneIsEmpty ? <empty> : <occupied>`, so the short floor has
    // to come first. Swapped, both would still be present and both `indexOf` checks would
    // pass while every empty lane stood 101px tall again.
    expect(shortAt).toBeLessThan(floorAt);
    // The fixed 72px notice box is gone with it: it held a two-line sentence inside a 101px
    // body, so the words and the box disagreed about how much room the sentence needs.
    expect(PIPELINE).not.toContain('h-20 flex items-center justify-center');
    // RE-POINTED 2026-12-07, and this is the FIFTH gate in this file to go red on a legitimate
    // change for pinning an implementation. It read
    // `toContain('flex items-center justify-center text-[9px]')`, which welded the
    // box-is-sized-by-its-text property to a font SIZE - so raising that size for legibility
    // failed a gate whose own comment is about the BOX. The property is: no fixed height, and
    // vertical padding so the text sizes the element. The size itself is asserted separately,
    // where a change to it is the thing under test rather than collateral.
    const notices = PIPELINE.match(/<div\s+className="(flex items-center justify-center[^"]*)"/g) ?? [];
    expect(notices.length, 'the empty-lane notice element did not match exactly once').toBe(1);
    expect(notices[0]).toContain('py-1');
    expect(notices[0]).not.toMatch(/\bh-\d/);

    const html = renderBoard('Ideation');
    const empty = laneRegion(html, 'Prototype');
    expect(empty).toContain('min-h-10');
    expect(empty).not.toContain('min-h-28');
    expect(visibleText(empty)).toContain('none at this stage');
    expect(empty).toMatch(/>0<\/span>/);

    const occupied = laneRegion(html, 'Ideation');
    expect(occupied).toContain('min-h-28');
    expect(occupied).not.toContain('min-h-10');
  });

  // ── 4. THE TERMINAL TRAY IS NOT A LANE AND IS NOT TOUCHED ───────────────────────────────

  it('the terminal tray renders at its own width, unaffected by the lane derive', () => {
    const html = renderBoard('Ideation');
    const trayTags = html.match(/<div class="flex-1 rounded-lg[^"]*">/g) ?? [];
    expect(trayTags.length).toBe(TERMINALS.length);
    for (const tag of trayTags) {
      expect(hasClass(tag, 'flex-1')).toBe(true);
      expect(hasClass(tag, 'w-20')).toBe(false);
      expect(hasClass(tag, 'w-52')).toBe(false);
    }
    // Suspended and Decommissioned are OUTCOMES below the board, not stages in the flow, so
    // they are not in the lane count above either.
    expect(laneTags(html).length).toBe(BOARD_SEQUENCE.length);
  });

  it('the tray renderer never reads the lane width at all', () => {
    // SCOPED TO THE TRAY'S OWN BLOCK. A mutation harness was once rejected by its own
    // preflight for anchoring on `isHover && isTarget`, which appears in BOTH the lane and
    // the tray - so this gate names the tray by its own map call rather than by a shared
    // fragment.
    const tray = PIPELINE.slice(PIPELINE.indexOf('terminalStages.map(meta => {'));
    expect(tray.length).toBeGreaterThan(200);
    expect(tray).not.toContain('laneWidth');
    expect(tray).not.toContain('laneIsEmpty');
    expect(tray).toContain('flex-1 rounded-lg border px-2.5 py-2 transition-colors');
  });

  it('neither load-bearing notice renders at the near-invisible pair', () => {
    // THIS GATE DID NOT EXIST while the defect it defends was live, and the reason is worth
    // recording: the file already carried two `text-[9px]` assertions, so a reader skimming
    // for coverage would conclude the size question was gated. Both pointed at other things -
    // one at the notice's BOX (re-pointed above) and one at the next-step badge, which
    // legitimately stays at 9px. A token appearing fourteen times in one file is not evidence
    // that any particular use of it is checked.
    //
    // BOTH NOTICES ARE HERE BECAUSE TWO ELEMENTS CARRIED THE IDENTICAL PAIR and only one was
    // named in the backlog. The first fix went to the WRONG one - the tray's, found by
    // grepping the pair rather than by reading which element the item described - so this
    // asserts the pair is absent from both and a single-element gate cannot pass again.
    //
    // Neither is decorative. "none at this stage" is the entire reason an empty lane does not
    // read as a rendering failure; "requires a reason" states that a terminal stage refuses a
    // move without one, which an operator needs BEFORE attempting it. 9px is below most
    // legibility floors whatever the contrast, and the pair computes to roughly 2.6:1 on a
    // near-white row - COMPUTED FROM TOKEN VALUES, never browser-measured.
    //
    // Asserted on the RENDER and scoped to each element, because a file-wide token scan cannot
    // distinguish these from their legitimate 9px siblings, and a scan that cannot tell them
    // apart would have to ban a token this file correctly uses elsewhere.
    const html = renderBoard('Ideation');

    // Both terminals carry `requires_reason: true` in the fixture, so a 0 here would mean the
    // notice stopped rendering rather than that it rendered legibly.
    const trayNotices = html.match(/<div class="[^"]*">requires a reason<\/div>/g) ?? [];
    expect(trayNotices.length).toBe(TERMINALS.length);

    // Eleven lanes are empty in this fixture, so this reaches the lane notice too.
    const laneNotices = html.match(/<div class="[^"]*"[^>]*>none at this stage<\/div>/g) ?? [];
    expect(laneNotices.length).toBe(BOARD_SEQUENCE.length - 1);

    for (const notice of [...trayNotices, ...laneNotices]) {
      expect(notice).toContain('text-[10px]');
      expect(notice).not.toContain('text-[9px]');
      expect(notice).toContain('text-slate-500');
      expect(notice).not.toContain('text-slate-400');
    }
  });

  it('the stage header holds position while its cards scroll', () => {
    // ITEM 2 OF THE BOARD'S UI BACKLOG, closed 2026-12-07. THREE THINGS HAVE TO BE TRUE
    // TOGETHER and each was measured false on its own, so they are asserted together:
    //
    //   1. THE HEADER IS STICKY. On its own this changes nothing, which is why the backlog
    //      recorded the item as blocked. `position: sticky` resolves against the nearest
    //      ancestor SCROLL CONTAINER, and the board is one by force - `overflow-x: auto` makes
    //      `overflow-y` compute to `auto`, the spec forbids clipped-on-one-axis-visible-on-the
    //      -other - but with no height cap its scrollHeight equals its clientHeight forever, so
    //      it never scrolls and a header pinned to it cannot move.
    //   2. THE BOARD HAS A HEIGHT CAP, which turns that container into a real scrollport.
    //      `max-h`, never `h`: measured at 1756x906 the cap computes to 589.6px against a 436px
    //      board, so it does not apply and nothing about the page changes.
    //   3. THE LANES STRETCH. Sticky is bounded by its containing block. With `items-start` an
    //      empty lane was 84px against 429px for the fullest, so scrolling 133px took the six
    //      empty lanes off screen entirely - sticky fixed 6 of 12 and left `headersLost: 6`,
    //      the six being exactly the empty ones. Equal heights give every header a block tall
    //      enough to hold in.
    //
    // MEASURED AFTER ALL THREE, at 1756x620: board scrolled 133px, `main.scrollTop` stayed 0,
    // all twelve headers pinned at y=260, `headersLost: 0`.
    expect(PIPELINE).toContain('overflow-x-auto max-h-[calc(100vh-22rem)]');
    expect(PIPELINE).toContain('<div className="flex gap-1.5 items-stretch">');
    // SCOPED TO THE LANE ROW. A file-wide `not.toContain('items-start')` was written first and
    // was WRONG: two notice boxes at the top of this file use `flex items-start` correctly, to
    // top-align an icon against wrapping text. The ban failed on legitimate code the moment it
    // ran - which is the better outcome of the two, because the same mistake pointed the other
    // way is a ban nobody is subject to. The lane row is named by its own gap utility.
    expect(PIPELINE).not.toContain('flex gap-1.5 items-start');

    // The header wrapper, which serves BOTH the narrow and wide arms - so neither arm can be
    // made non-sticky without this failing. Asserted as the whole class string in order,
    // because `sticky` and `top-0` apart are two unrelated utilities.
    expect(PIPELINE).toContain('sticky top-0 z-10 px-2 py-1.5 rounded-t-xl border-b ${tone.chip}');

    // AND THE BACKGROUND MUST BE OPAQUE, or cards scroll visibly through the pinned header -
    // the standard way this ships looking broken. `tone.chip` is the source of that background,
    // so the gate reaches into `bandTone` rather than trusting the lane to supply one. All
    // three bands, because a new band with no background would be the regression.
    const HOOK_TONES = HOOK.slice(HOOK.indexOf('export function bandTone'));
    for (const bg of ['bg-rose-50', 'bg-amber-50', 'bg-indigo-50']) {
      expect(HOOK_TONES).toContain(`chip: '${bg}`);
    }

    // RENDERED: one distinct lane height across the board, which is what `items-stretch` buys
    // and what the pinning depends on. A regression to `items-start` shows up here as twelve
    // different heights even if every class above survived.
    const html = renderBoard('Ideation', 3);
    const laneBoxes = laneTags(html);
    expect(laneBoxes.length).toBe(BOARD_SEQUENCE.length);
    // The flex container is what equalises them, so assert the rendered container too - the
    // source assertion above would pass on a container that never reaches the DOM.
    expect(html).toContain('class="flex gap-1.5 items-stretch"');
  });
});

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE BOARD-LEVEL "TRUE OF EVERY CARD" ROW: UNIVERSAL *AND* MEASURED, OR SILENT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Every gate in this block defends the same defect class, found by review on 2026-12-03: the
 * board-level aggregation discarded a row-level distinction that was still correct per row.
 * The rows were checked and are fine; these are about the header.
 *
 *   1. A TIER-STORE OUTAGE RENDERED AS THE MEASURED CLAIM "none tiered". The backend sets
 *      `risk_tier: null` on EVERY row when the tier store is unreadable, unwired or
 *      unrecognised, and says so in its own note ("This is NOT an untiered portfolio - do not
 *      render it as 'not tiered'"). `every(r => r.risk_tier === null)` was therefore TRUE in
 *      that outage, and `tierStatedInHeader` then SUPPRESSED TierChip - deleting the one
 *      element that told the two states apart. Byte-identical output, plus a universal claim.
 *   2. A PARTIAL COUNT INSIDE A LINE THAT INTRODUCES ITSELF AS UNIVERSAL. `3 of 14 unscored`
 *      under "True of every card on this board" is false twice: it is true of three cards,
 *      and each of those three also renders its own "not assessed" chip.
 *   3. A NULL-BLIND NUMERATOR OVER THE WRONG DENOMINATOR. `scoring_is_default` is
 *      `boolean | null`; counting only `=== true` folded every null into "scored", so an
 *      all-null (failed) score read rendered "all scored" beside fourteen "risk unknown"
 *      chips. The denominator was the whole board while the numerator was the measured rows.
 *   6. A NULL DECLARED STATUS RENDERED AS A DECLARATION: `all 14 declared "no declared
 *      status"`, from a `?? 'no declared status'` coalesce feeding a one-element Set.
 *   7. CONSEQUENCE: with the unconditional `else` gone, `if (clauses.length === 0)` is
 *      REACHABLE for the first time, so the row can fall silent. Gated below.
 *
 * WHY THESE ARE RENDER TESTS AND NOT SOURCE ASSERTIONS. Each defect is a property of the
 * OUTPUT under a specific input, and the whole failure mode was that two different inputs
 * produced the same output. A source assertion cannot cross that boundary; a fixture that
 * does not cross it proves nothing. Every case below therefore renders SYNTHETIC rows chosen
 * to sit on the branch, and every negative is paired with the positive control that proves
 * the fixture reaches the code at all.
 *
 * WHAT THIS FILE CAN AND CANNOT ESTABLISH. `renderToStaticMarkup` establishes the rendered
 * TEXT under each input, which is exactly the axis the defect lived on, and it establishes
 * nothing about pixels, clicks or screen readers. `useEffect` does not run and `selected` is
 * component state, so nothing below clicks anything. That bound is permanent and is why the
 * source-level counts sit beside these render cases rather than being replaced by them.
 *
 * THIS PARAGRAPH SAID THE BROWSER CHECK WAS DEFERRED, AND THAT IS NO LONGER TRUE. It read:
 * "THE BROWSER CHECK IS DEFERRED, NOT DONE. The backend was reaped for host memory on
 * 2026-12-03 and must not be restarted, so the running app can only serve Demo-mode
 * placeholders." The backend was restarted later the same day and the board was driven at
 * 1440x900 against the live response, so the rendered wording IS observed: the universal line
 * reads `all 14 declared "Concept" - none tiered - none of the 14 still carries the default on
 * every sub-score`, and the figure strip above it carries that same clause with the same
 * denominator - which is the one-vocabulary property these cases exist to defend, confirmed
 * on screen rather than only in SSR.
 *
 * KEPT RATHER THAN DELETED, because the failure is the interesting part: a claim about the
 * ENVIRONMENT was written as a durable fact in a file about honest provenance, the environment
 * changed within the hour, and nothing went red - comments are stripped by `codeOnly`, so no
 * assertion here could ever have caught it. Two of these rotted the same way on the same day.
 * An environment claim either carries its date and its method, or it does not belong in a
 * comment at all.
 */
describe('the universal-facts row is universal AND measured, or it is absent', () => {
  const STAGES: LifecycleStageMeta[] = [
    ...(['Ideation', 'Prototype', 'Deployed'] as LifecycleStage[]).map((stage, i) => ({
      stage,
      band: i < 2 ? 'pre-governance' : 'governance',
      position: i + 1,
      legal_next_stages: [] as LifecycleStage[],
      requires_reason: false,
    })),
    ...(['Suspended', 'Decommissioned'] as LifecycleStage[]).map(stage => ({
      stage,
      band: 'terminal',
      position: null,
      legal_next_stages: [] as LifecycleStage[],
      requires_reason: true,
    })),
  ];

  /** A row at NOT-MEASURED on every field, then overridden per case. */
  function row(
    id: string,
    over: Partial<UseCasePortfolioRow> = {},
  ): UseCasePortfolioRow {
    return {
      use_case_id: id,
      name: `synthetic ${id}`,
      stage: 'Ideation',
      governed: true,
      days_in_stage: null,
      declared_status: null,
      risk_score: null,
      scoring_is_default: null,
      ai_type: null,
      business_domain: null,
      cost_usd: null,
      npv: null,
      value_inputs_are_default: null,
      agent_count: 0,
      agents_complete: false,
      risk_tier: null,
      risk_tier_label: null,
      tier_is_signed: null,
      revalidation_status: null,
      revalidation_due_at: null,
      tier_coverage: null,
      ...over,
    };
  }

  /** The tier read SUCCEEDED and the store holds these many records. */
  const TIER_READ_OK = {
    source: 'synthetic',
    complete: true,
    measured: 3,
    unmeasured: 0,
    note: null,
  };
  /** The tier read FAILED. This is the shape the backend publishes on an unreadable store. */
  const TIER_READ_FAILED = {
    source: 'unavailable',
    complete: false,
    measured: 0,
    unmeasured: 0,
    note: "The risk-tier store could not be read, so every row's tier is UNKNOWN. This is "
      + "NOT an untiered portfolio - do not render it as 'not tiered'.",
  };

  function render(rows: UseCasePortfolioRow[]): string {
    const data: UseCasePortfolioResponse = {
      rows,
      funnel: [],
      total_use_cases: rows.length,
      governed_count: rows.filter(r => r.stage !== null).length,
      ungoverned_count: rows.filter(r => r.stage === null).length,
      unscored_count: null,
      unparseable_lifecycle_rows: 0,
      live: true,
      source: 'synthetic fixture',
      note: null,
    };
    return renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          UserContext.Provider,
          { value: { user: null, isLoading: false, switchUser: () => {} } },
          createElement(UseCasePipeline, {
            data,
            stages: STAGES,
            onMoved: () => {},
          }) as ReactNode,
        ),
      ),
    );
  }

  /** The text a reader sees, with every tag and entity resolved. */
  function text(html: string): string {
    return html
      .replace(/<[^>]*>/g, ' ')
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&middot;/g, '·')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const LEAD_IN = 'True of every card on this board';

  /**
   * The universal row's own rendered text, or null when the row did not render.
   *
   * BOUNDED AT THE BOARD, because the words after it ("Clicking a card...") are followed by
   * twelve lanes and two trays - an unbounded slice would let any card's chip satisfy an
   * assertion about the header. The row ends at the scroller that opens the board.
   */
  function universalLine(html: string): string | null {
    const at = html.indexOf(LEAD_IN);
    if (at === -1) return null;
    // PREFIX MATCH, NOT THE WHOLE ATTRIBUTE. This read `...overflow-x-auto"` with the closing
    // quote, so appending one utility to the board wrapper turned it into -1 and five tests in
    // this block failed with "expected -1 to be greater than 1341" - a message that reads as
    // the universal row having vanished rather than as the DELIMITER having moved. This is a
    // boundary marker, not a property under test; the property is asserted where the board
    // wrapper is pinned whole.
    const boardAt = html.indexOf('class="pb-2 -mx-1 px-1 overflow-x-auto');
    expect(boardAt).toBeGreaterThan(at);
    return text(html.slice(at, boardAt));
  }

  /**
   * Every card title button's visible label, in document order.
   *
   * KEYED ON `aria-haspopup="dialog"` SINCE 2026-12-03, when the detail moved into the shared
   * modal Drawer and the card's attribute changed from `aria-expanded` - which describes a
   * disclosure, not a dialog. The attribute is the only thing that distinguishes a card title
   * from every other button in the document, so it has to be the selector; if it changes
   * again, this helper returns `[]` and the three gates that count titles go red rather than
   * passing over an empty population.
   */
  function cardTitles(html: string): string[] {
    return [...html.matchAll(/<button type="button" aria-haspopup="dialog"[^>]*>([^<]*)</g)]
      .map(m => m[1]);
  }

  // ── the fixture reaches the code at all ─────────────────────────────────────────────────

  it('the harness renders the board and can see the universal row', () => {
    // Without this every negative below could pass over a render that never happened, which
    // is the vacuous-fixture failure this file has been bitten by.
    const html = render([
      row('uc-1', { declared_status: 'Concept', tier_coverage: TIER_READ_OK }),
      row('uc-2', { declared_status: 'Concept', tier_coverage: TIER_READ_OK }),
    ]);
    expect(html).toContain('title="Ideation"');
    expect(universalLine(html)).toContain('all 2 declared "Concept"');
  });

  // ── 1. A TIER-STORE OUTAGE IS NOT "none tiered" ────────────────────────────────────────

  it('an unreadable tier store claims nothing universal and keeps the row-level disclosure', () => {
    const failed = ['uc-1', 'uc-2', 'uc-3'].map(id =>
      row(id, { declared_status: 'Concept', tier_coverage: TIER_READ_FAILED }),
    );
    const ok = ['uc-1', 'uc-2', 'uc-3'].map(id =>
      row(id, { declared_status: 'Concept', tier_coverage: TIER_READ_OK }),
    );

    // THE POSITIVE CONTROL FIRST, so the negative cannot pass by the clause being absent for
    // some unrelated reason. Same rows, same null tiers, read SUCCEEDED -> the claim is made
    // and the per-card chip is suppressed, which is the behaviour being preserved.
    const okHtml = render(ok);
    expect(universalLine(okHtml)).toContain('none tiered');
    expect(text(okHtml)).not.toContain('tier unknown');
    expect(text(okHtml)).not.toContain('not tiered');

    // AND THE FAILED READ, which is byte-identical in `risk_tier` and must not read the same.
    const failedHtml = render(failed);
    expect(universalLine(failedHtml)).not.toContain('none tiered');
    // The row-level disclosure SURVIVES - this is the element `tierStatedInHeader` deleted,
    // and losing it is what made the outage indistinguishable from an untiered portfolio.
    expect((text(failedHtml).match(/tier unknown/g) ?? []).length).toBe(3);
    // The two renders must not be the same document. A weaker check (the clause alone) would
    // pass over a fix that dropped the claim and the chip together.
    expect(failedHtml).not.toBe(okHtml);
  });

  it('a null tier_coverage is not read success either', () => {
    // `tier_coverage` is `JoinCoverage | null` on the wire. A null says nothing about whether
    // the read worked, so no universal claim may be made from it - and the row-level chip
    // treats it as "not tiered", which stays visible.
    const html = render(['uc-1', 'uc-2'].map(id =>
      row(id, { declared_status: 'Concept', tier_coverage: null }),
    ));
    expect(universalLine(html)).toContain('all 2 declared "Concept"');
    expect(universalLine(html)).not.toContain('none tiered');
    expect((text(html).match(/not tiered/g) ?? []).length).toBe(2);
  });

  // ── 2 & 3. SCORING: NULL IS NOT SCORED, AND A PARTIAL COUNT IS NOT UNIVERSAL ───────────

  /**
   * THE TWO UNIVERSAL SCORING CLAUSES, AS THE BOARD NOW WORDS THEM.
   *
   * REWORDED 2026-12-03 and the reason is a one-screen contradiction, not taste. The board
   * said "all 14 scored" while the Never Scored figure ~150px above it said "None of the 14
   * still carries the default on every sub-score" - both off the SAME `scoring_is_default`
   * flag, which only measures whether every one of the 26 sub-scores is still the default of
   * 3. That is evidence somebody touched the form, never evidence an assessment happened, so
   * "scored" is the word a reader wrongly believes and the precise wording wins. Verified
   * live the same day: `scoring_is_default` is false on all 14 rows, so the first of these is
   * what renders in production.
   */
  const ALL_READ = 'none of the 3 still carries the default on every sub-score';
  const ALL_DEFAULT = 'all 3 carry only defaults, so every risk figure is arithmetic';

  it('an all-null scoring read never renders as a universal scoring claim', () => {
    const unread = ['uc-1', 'uc-2', 'uc-3'].map(id =>
      row(id, { declared_status: 'Concept', scoring_is_default: null }),
    );
    const scored = ['uc-1', 'uc-2', 'uc-3'].map(id =>
      row(id, { declared_status: 'Concept', scoring_is_default: false, risk_score: 9 }),
    );

    // POSITIVE CONTROL: the same three rows with the scores actually read.
    const scoredLine = universalLine(render(scored));
    expect(scoredLine).toContain(ALL_READ);
    // AND THE OVERSTATEMENT IS GONE from the arm that used to carry it, so this gate fails if
    // somebody reverts the wording as well as if they revert the branch.
    expect(scoredLine).not.toContain('all 3 scored');

    // THE FAILED READ. `=== true` is false for null, so the old numerator was 0 and this
    // rendered "all scored" while every card beside it rendered "risk unknown".
    const unreadHtml = render(unread);
    const unreadLine = universalLine(unreadHtml);
    expect(unreadLine).toContain('all 3 declared "Concept"');
    expect(unreadLine).not.toContain('scored');
    expect(unreadLine).not.toContain('sub-score');
    expect(unreadLine).not.toContain('only defaults');
    // And the row-level disclosure that contradicted it is still there.
    expect((text(unreadHtml).match(/risk unknown/g) ?? []).length).toBe(3);
  });

  it('a partial scoring count never appears in the universal row', () => {
    const partial = [
      row('uc-1', { declared_status: 'Concept', scoring_is_default: true }),
      row('uc-2', { declared_status: 'Concept', scoring_is_default: false, risk_score: 9 }),
      row('uc-3', { declared_status: 'Concept', scoring_is_default: false, risk_score: 4 }),
    ];
    const allDefault = ['uc-1', 'uc-2', 'uc-3'].map(id =>
      row(id, { declared_status: 'Concept', scoring_is_default: true }),
    );

    // POSITIVE CONTROL: genuinely universal AND measured, so it IS stated once.
    expect(universalLine(render(allDefault))).toContain(ALL_DEFAULT);

    // THE PARTIAL CASE. The row still renders (the declared clause is universal), so this is
    // not passing because the whole row vanished.
    const html = render(partial);
    const line = universalLine(html);
    expect(line).toContain('all 3 declared "Concept"');
    expect(line).not.toContain('unscored');
    expect(line).not.toContain('scored');
    // BOTH REWORDED ARMS, not just the word they replaced: a partial count must not reach
    // this line under either vocabulary.
    expect(line).not.toContain('sub-score');
    expect(line).not.toContain('only defaults');
    // Not `1 of 3`, and not `1 of 1` off a corrected denominator either - no partial count.
    expect(line).not.toMatch(/\d+ of \d+/);
    // The fact is on the card that carries it, exactly once.
    expect((text(html).match(/not assessed/g) ?? []).length).toBe(1);
  });

  it('the scoring clause interpolates the measured denominator, not the board size', () => {
    // AN EQUIVALENT MUTANT IS WHAT MADE THIS NECESSARY, and it is worth recording because it
    // looks like a harmless one. With the `scoreUnread === 0` guard in place,
    // `scoreMeasured.length` and `n` are equal BY CONSTRUCTION, so swapping one for the other
    // changes no rendered output and no render test above can kill it - the mutation sweep of
    // 2026-12-03 scored it SURVIVED for exactly that reason. That makes it a LATENT defect
    // rather than a harmless one: the day somebody loosens the guard, `n` is the whole board
    // again and the header publishes the wrong-denominator error the guard exists to prevent.
    // So it is pinned at source, which is the only place the distinction is visible.
    const at = PIPELINE.indexOf('const scoreMeasured');
    expect(at).toBeGreaterThan(-1);
    const ladder = PIPELINE.slice(
      at,
      PIPELINE.indexOf('if (clauses.length === 0)', at),
    );
    expect(ladder).toContain(
      '`none of the ${scoreMeasured.length} still carries the default on every sub-score`',
    );
    expect(ladder).toContain(
      '`all ${scoreMeasured.length} carry only defaults, so every risk figure is arithmetic`',
    );
    // The word the rewording removed, pinned absent IN THE LADDER rather than in the file -
    // the comment above the ladder quotes it, and `codeOnly` has already stripped that.
    expect(ladder).not.toContain('scored`');
    // The board size may be READ here (`n - scoreMeasured.length` is how unread is counted)
    // and may never be INTERPOLATED into a published clause.
    expect(ladder).toContain('const scoreUnread = n - scoreMeasured.length;');
    expect(ladder).not.toContain('${n}');
  });

  it('the board and the figures strip describe the scoring flag in the same words', () => {
    // ONE SCREEN, ONE VOCABULARY. Both surfaces read `scoring_is_default` and they sit ~150px
    // apart, so two wordings for one flag is a contradiction a reader has to resolve by
    // reading the backend. Asserted on BOTH files, because fixing one of them is how this
    // recurs.
    const PHRASE = 'still carries the default on every sub-score';
    expect(PIPELINE).toContain(PHRASE);
    expect(BOARD).toContain(PHRASE);
  });

  // ── 6. A NULL DECLARED STATUS IS NOT A DECLARATION ─────────────────────────────────────

  it('a null declared_status is an absence of declaration, not a declaration', () => {
    const nulls = ['uc-1', 'uc-2', 'uc-3'].map(id =>
      row(id, { declared_status: null, tier_coverage: TIER_READ_OK }),
    );
    const declared = ['uc-1', 'uc-2', 'uc-3'].map(id =>
      row(id, { declared_status: 'Concept', tier_coverage: TIER_READ_OK }),
    );

    // POSITIVE CONTROL: one non-null value shared by every row IS a universal declaration.
    expect(universalLine(render(declared))).toContain('all 3 declared "Concept"');

    // THE NULL CASE. `?? 'no declared status'` made this a one-element Set and rendered
    // `all 3 declared "no declared status"` - a sentence reporting an unread or unset field
    // as something somebody declared.
    const html = render(nulls);
    const line = universalLine(html);
    // The row still renders, on the tier clause, so the absence below is the clause and not
    // the row.
    expect(line).toContain('none tiered');
    expect(line).not.toContain('declared');
    expect(text(html)).not.toContain('no declared status');
  });

  it('a mixed declared_status is not universal either', () => {
    const html = render([
      row('uc-1', { declared_status: 'Concept', tier_coverage: TIER_READ_OK }),
      row('uc-2', { declared_status: 'Production', tier_coverage: TIER_READ_OK }),
    ]);
    const line = universalLine(html);
    expect(line).toContain('none tiered');
    expect(line).not.toContain('declared');
  });

  // ── 7. THE ROW CAN FALL SILENT ──────────────────────────────────────────────────────────

  it('the universal row is absent when nothing is both universal and measured', () => {
    // Each clause is suppressed for its OWN reason: the statuses differ, one row carries a
    // tier, and one row's scores could not be read. `if (clauses.length === 0) return null`
    // was UNREACHABLE while the scoring ladder ended in an unconditional `else`.
    const html = render([
      row('uc-1', {
        declared_status: 'Concept',
        tier_coverage: TIER_READ_OK,
        risk_tier: 2,
        scoring_is_default: false,
        risk_score: 9,
      }),
      row('uc-2', {
        declared_status: 'Production',
        tier_coverage: TIER_READ_OK,
        scoring_is_default: null,
      }),
    ]);
    // The board itself rendered, so the row is absent rather than the component having failed.
    expect(html).toContain('title="Ideation"');
    expect(cardTitles(html).length).toBe(2);
    expect(universalLine(html)).toBeNull();
    expect(html).not.toContain(LEAD_IN);
  });

  // ── 5. EVERY CARD'S NAME DOES SOMETHING, AND THE RENDERED CLAIM SAYS WHAT ──────────────

  it('an ungoverned tray card gets the same expander as a lane card', () => {
    // THE DEFECT: the tray mounted `PipelineCard` with no `onSelect` while the title had just
    // become a button calling `onSelect?.()`, so an ungoverned use case's name did NOTHING -
    // no expand, no navigation - and shipped `aria-expanded="false"` for a region no click
    // could open. At HEAD that title was a `<Link>`, so this was a regression from working.
    const html = render([
      row('uc-lane', { stage: 'Ideation', declared_status: 'Concept' }),
      row('uc-tray', { stage: null, declared_status: 'Concept' }),
    ]);
    // Both cards render the SAME control. The tray card is the first in document order,
    // because the intake tray sits above the board.
    const titles = cardTitles(html);
    expect(titles).toEqual(['synthetic uc-tray', 'synthetic uc-lane']);
    // And the tray card is inside the tray, not a lane: the tray's heading precedes it.
    const trayAt = html.indexOf('Not in the lifecycle');
    expect(trayAt).toBeGreaterThan(-1);
    expect(html.indexOf('synthetic uc-tray')).toBeGreaterThan(trayAt);
    expect(html.indexOf('synthetic uc-tray')).toBeLessThan(html.indexOf('title="Ideation"'));
  });

  it('the handler is REQUIRED, so a card with no expander cannot compile', () => {
    // A RENDER CANNOT PROVE A HANDLER IS WIRED - `renderToStaticMarkup` attaches no events
    // and there is no jsdom here to click in. The structural guarantee is the TYPE: while
    // `onSelect` was optional, "this name does nothing" was a legal, silent, compiling state,
    // and that is what shipped. These two declarations are what make it a type error.
    expect(PIPELINE).toContain('onSelect: () => void;');
    expect(PIPELINE).toContain('selected: boolean;');
    expect(PIPELINE).not.toContain('onSelect?: () => void;');
    expect(PIPELINE).not.toContain('selected?: boolean;');
    // The optional-call form is gone with it: `onSelect?.()` is how an absent handler became
    // a silent no-op rather than a crash.
    expect(PIPELINE).not.toContain('onSelect?.()');
    expect(PIPELINE).toContain('onSelect();');
  });

  it('the control announces a DIALOG, not a disclosure', () => {
    // MOVED, NOT DELETED, 2026-12-03. This gate pinned `aria-expanded={selected}`, which was
    // right while the detail expanded in place and is WRONG now that it opens the shared
    // modal Drawer: `aria-expanded` describes a collapsible region, and announcing one that
    // does not exist is the same defect the intake tray shipped when the attribute rode a
    // handler-less button - a promise the control cannot keep. `aria-haspopup="dialog"` is
    // what a control that opens a modal says; the Drawer itself supplies `role="dialog"`,
    // `aria-modal` and `aria-labelledby`.
    //
    // COUNTED IN BOTH DIRECTIONS, which is the part that makes it a gate: exactly one
    // `aria-haspopup` (one card component, one title button) and exactly ZERO
    // `aria-expanded`, so re-adding the disclosure attribute alongside the dialog one is red.
    // Over `codeOnly`, so the history of the change - which names the old attribute in three
    // comments - cannot satisfy either side.
    expect((PIPELINE.match(/aria-haspopup="dialog"/g) ?? []).length).toBe(1);
    expect((PIPELINE.match(/aria-expanded/g) ?? []).length).toBe(0);
    // And the attribute is on the TITLE BUTTON, not on some container: the opener is what has
    // to carry it.
    expect(PIPELINE).toMatch(
      /onClick=\{e => \{ e\.stopPropagation\(\); onSelect\(\); \}\}\s*\n\s*aria-haspopup="dialog"/,
    );
  });

  it('EVERY card mount passes the expander, not just the ones listed here', () => {
    // THE POPULATION IS DERIVED FROM THE FILE, not enumerated: the per-mount assertions below
    // run over whatever mounts exist, so neither of them can be the one this gate forgot. A
    // hand-listed pair is exactly the gate shape this repo keeps re-finding, and the mount it
    // would omit is the one that breaks - which is literally what happened, the tray being
    // the second of two.
    //
    // A THIRD MOUNT IS NOT SILENTLY COVERED, AND THE COMMENT HERE CLAIMED IT WAS until
    // 2026-12-03. The cardinality pin on the next line makes a third mount RED, so a new
    // mount has to be acknowledged by editing this number - deliberately, because "a card is
    // mounted somewhere new" is a decision and not a detail. Safe direction, inaccurate
    // description; the description is what changed.
    const mounts = PIPELINE.split('<PipelineCard').slice(1);
    expect(mounts.length).toBe(2);
    for (const rest of mounts) {
      const body = rest.slice(0, rest.indexOf('/>'));
      expect(body).toContain('onSelect={');
      expect(body).toContain('selected={');
    }
  });

  it('the intake tray passes the expander, scoped to its own mount', () => {
    // SCOPED, because the board's own mount passes `onSelect` too - a whole-file `toContain`
    // reads the board's copy and reports on the tray's. Same sibling-occurrence hole the
    // lane-width block records for `const rows = rowsByStage.get(...)`.
    const a = PIPELINE.indexOf('{ungoverned.map(r => (');
    const b = PIPELINE.indexOf('{pipelineStages.map(meta => {');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    const trayMount = PIPELINE.slice(a, b);
    expect(trayMount).toContain('onSelect={');
    expect(trayMount).toContain('selected={selected === r.use_case_id}');
  });

  it('the rendered claim about clicking a card is true of every card', () => {
    // It said "Per-use-case detail is one click away on any card", which was false for the
    // tray's cards - the board offered no route to their detail at all. The claim now names
    // what the control does, and the terminal tray declares its own different semantics
    // where the control is rather than leaving a reader to discover it.
    const html = render([
      row('uc-1', { declared_status: 'Concept', tier_coverage: TIER_READ_OK }),
      row('uc-2', { declared_status: 'Concept', tier_coverage: TIER_READ_OK }),
    ]);
    // REWORDED 2026-12-03 WITH THE CONTROL IT DESCRIBES. The detail is the shared modal
    // Drawer now, so "expands that use case's detail below the board" became false for every
    // card on the board - the same defect one layer up from the version that was false only
    // for the tray's cards. Both stale claims are pinned absent FROM THE RENDERED TEXT, where
    // a comment cannot satisfy the check.
    expect(universalLine(html)).toContain(
      "Clicking a card's name opens that use case's detail in a panel over the board",
    );
    expect(text(html)).not.toContain('one click away on any card');
    expect(text(html)).not.toContain('expands that use case');
    expect(text(html)).not.toContain('below the board');
    // The terminal tray's rows stay links and say so, so the board has two declared
    // semantics rather than three undeclared ones.
    expect(text(html)).toContain("each name opens that use case's full page");
  });

  // ── 8. THE COMMENT CLAIMS THIS FILE CARRIES ABOUT ITSELF ───────────────────────────────

  /**
   * RAW SOURCE, NOT `codeOnly`, AND THAT IS THE WHOLE POINT. These claims live in comments,
   * which `codeOnly` strips - so a `not.toContain` over `PIPELINE` could never fail for any
   * of them. The negatives below are over RAW source, where they CAN fail, and each is
   * paired with the positive that proves the corrected figure is present. Where the
   * correction QUOTES the stale claim (a good correction must), the assertion is on ORDER
   * instead, because the stale string is legitimately still in the file.
   */
  const RAW = raw('UseCasePipeline.tsx');

  it('every lane-width figure in the file uses the 14.4px root', () => {
    // `w-52` is 13rem against `src/index.css`'s `html { font-size: 14.4px }` = 187.2px. Two
    // comments said 208px - the 16px-root figure - while the board comment expressly rejects
    // it, so the file contradicted itself about the number the whole change was sized on.
    expect(RAW).toContain('`w-52` is 13rem = 187.2px (NOT 208)');
    expect(RAW).toContain('would be 187.2px of room');
    expect(RAW).toContain('competing for a 187.2px lane');
    expect(RAW).not.toContain('would be 208px of room');
    expect(RAW).not.toContain('competing for a 208px lane');
    // The stale figure survives ONLY inside the corrections that quote it, and each
    // correction's own marker comes first.
    expect(RAW.indexOf('187.2px of room')).toBeLessThan(RAW.indexOf('187.2px, not 208'));
    expect(RAW.indexOf('187.2px lane')).toBeLessThan(RAW.indexOf('this said 208px'));
  });

  it('the empty-state notice is sized from its own padding', () => {
    // RE-POINTED 2026-12-07, AND THIS IS THE SHARPEST INSTANCE IN THE FILE: THE GATE PINNED
    // THE STALE FIGURE AND SO DEFENDED IT. It asserted `toContain('in 54px of room')` and
    // `'72 - 10.8 - 7.2 = 54px'` - a budget derived from `w-20` = 72px, a class that had not
    // been on this element since the lanes went proportional. The empty arm's floor is
    // `min-w-[4.5rem]` = 64.8px, so the true budget had been 46.8px for as long as the gate
    // insisted on 54, and the gate would have gone red on anyone correcting it.
    //
    // THE RULE THIS EARNS: a gate over a DERIVED figure must pin the derivation's INPUTS as
    // well as its result, and cross-check at least one input against the code. Pinning only
    // the result freezes a number whose premise can move silently - which is the same defect
    // class this block exists to catch, committed by the block itself.
    const lanePadding = 5.4; // `p-1.5` on the lane body, 14.4px root
    const noticePadding = 3.6; // `px-1` on the notice
    const floor = 64.8; // `min-w-[4.5rem]`
    const budget = floor - 2 * lanePadding - 2 * noticePadding;
    expect(budget).toBeCloseTo(46.8, 5);
    expect(RAW).toContain(`in ${budget.toFixed(1)}px of room`);
    expect(RAW).toContain(`${floor} - 10.8 - 7.2 = ${budget.toFixed(1)}px`);
    // THE INPUT, CROSS-CHECKED AGAINST THE CODE rather than against another comment. This is
    // the assertion the old version lacked: had it been here, the `w-20` premise could not
    // have gone stale without a failure.
    expect(RAW).toContain('`min-w-[4.5rem]` =');
    expect(PIPELINE).toContain("'min-w-[4.5rem]'");
    expect(PIPELINE).not.toContain('w-20');
    expect(RAW).not.toContain('in 54px of room');
    expect(RAW).not.toContain('72 - 10.8 - 7.2 = 54px');
    expect(RAW).not.toContain('in ~47px of room');
    // ORDER, not absence, for the superseded figure: it legitimately survives inside the
    // correction that quotes it, and a correction unable to quote what it supersedes is the
    // weaker record. The repo's own rule for a claim that lives in a comment.
    expect(RAW.indexOf('46.8px of room')).toBeLessThan(RAW.indexOf('THE 54px THIS SAID'));
  });

  it('the chip-count claim matches what HEAD actually rendered', () => {
    // Verified against `git show HEAD` on 2026-12-03: the card rendered THREE chips plus a
    // text line (risk, tier, age, and `declared_status` as a line), `agent_count` was never
    // on a card at all, and RevalidationChip returned null for every row - so the constant
    // set was 3, not 4, and there were never five chips.
    expect(RAW).not.toContain('Four of the five chips');
    expect(RAW).toContain('THREE OF THE FOUR THINGS THE CARD ACTUALLY RENDERED');
    expect(RAW).toContain('was never rendered on a card at all');
    // The reason the count exists is kept, not replaced by the correction.
    expect(RAW).toContain('they were making the one field that does harder');
  });

  it('no pixel figure in the file is a Tailwind token misread as a count', () => {
    // "a 44px-wide card" was the token `w-44`. The real chip row is 162px: a 187.2px lane
    // less the body's `p-1.5` and the card's `px-2`.
    expect(RAW).toContain('chip row 162px wide');
    expect(RAW).toContain('187.2 - 10.8 - 14.4 = 162px');
    expect(RAW).not.toContain('44px-wide card');
  });

  it('the duplicate-name comment does not claim an identity the frontend does not have', () => {
    // The backend is `" ".join((name or "").casefold().split())`; this file is
    // `.toLowerCase()`. The whitespace halves match and the CASE halves do not - JS has no
    // casefold - so the comment claiming they agree was false for exactly the non-ASCII
    // inputs it claimed they agreed on.
    expect(codeOnly(RAW)).toContain('.toLowerCase().split(/\\s+/)');
    expect(RAW).toContain('casefold().split()');
    expect(RAW).toContain('JavaScript has no casefold');
    // ORDER, not absence: the correction quotes the claim it supersedes, so the stale string
    // is still in the file and `not.toContain` would be red for documenting the fix.
    const correction = RAW.indexOf('NEARLY THE BACKEND GUARD');
    const stale = RAW.indexOf('THE SAME IDENTITY THE BACKEND GUARD USES');
    expect(correction).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(-1);
    expect(correction).toBeLessThan(stale);
    // And it appears exactly once, i.e. only inside the correction.
    expect((RAW.match(/THE SAME IDENTITY THE BACKEND GUARD USES/g) ?? []).length).toBe(1);
  });

  it('the 14.4px root the figures are derived from is really set', () => {
    // EVERY figure above rests on this one line. If the app stops scaling the root, all of
    // them are wrong by 11% and nothing else in this file would notice.
    const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8');
    expect(css).toMatch(/font-size:\s*14\.4px/);
  });
});

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE "NEVER SCORED" TILE: A READ IN FLIGHT IS NOT A FAILED READ
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Source assertions, because the tile is rendered by `UseCasePortfolio` behind
 * `useUseCasePortfolio`, which fetches on mount - a static render of it would need the hook
 * stubbed, and this file has no module mock. Two defects, both found 2026-12-03:
 *
 *   - THE SUB ARM WAS NOT GUARDED ON `loading` while the value arm beside it was, so `data`
 *     was null on every first paint and the tile read "Whether these were scored could not be
 *     read" for a read that had not finished.
 *   - THE DENOMINATOR WAS `total_use_cases` while `unscored_count` is counted over the
 *     MEASURED subset, so 10 unreadable rows plus 4 scored ones gave 0 and the tile claimed
 *     all 14 had been scored - and claimed a CAUSE ("risk figures are assessments") that
 *     `scoring_is_default === false` does not measure.
 */
describe('the Never Scored tile separates loading from a failed read', () => {
  it('the caption has a loading arm, and it is not the failed-read arm', () => {
    // ORDER inside the one ladder: `loading` must be tested FIRST, or the null arm catches
    // the in-flight state on the way past.
    const at = BOARD.indexOf('const neverScoredSub');
    expect(at).toBeGreaterThan(-1);
    const ladder = BOARD.slice(at, BOARD.indexOf('})();', at));
    expect(ladder).toContain("if (loading) return 'Awaiting read';");
    expect(ladder).toContain("return 'Whether these were scored could not be read';");
    expect(ladder.indexOf('if (loading)')).toBeLessThan(
      ladder.indexOf('could not be read'),
    );
    // Four distinct states, so none of them is doing another's job.
    expect(ladder).toContain("return 'The portfolio could not be read';");
  });

  it('the tile carries the measured denominator, never the board size', () => {
    const at = BOARD.indexOf('const neverScoredSub');
    const ladder = BOARD.slice(at, BOARD.indexOf('})();', at));
    // The denominator is the measured subset in every arm that publishes one.
    expect(ladder).toContain('scoring.measured');
    expect(ladder).not.toContain('total_use_cases');
    // And the unread rows are NAMED rather than folded into either bucket.
    expect(ladder).toContain('scoring.unread > 0');
    expect(ladder).toContain('are in neither figure');
    // The measured subset is derived from the rows, which is the only place it exists.
    expect(BOARD).toContain("data.rows.filter(r => r.scoring_is_default !== null).length");
  });

  it('the tile asserts no cause it cannot measure', () => {
    // `scoring_is_default === false` means only that not every one of the 26 sub-scores is
    // still the default of 3. That is evidence somebody touched the form, not evidence of an
    // assessment - and "risk figures are assessments" is the sentence a reader believes.
    expect(BOARD).not.toContain('risk figures are assessments');
    expect(BOARD).toContain('still carries the default on every sub-score');
  });

  it('the "every one" tone cannot be reached while anything is unread', () => {
    // RE-POINTED 2026-12-03: the four `StatCard`s became one inline strip, so there is no
    // `label="Never Scored"` or `sub={` to slice between. The ladder itself is unchanged - it
    // is a text colour now rather than a card `variant` - and it is sliced between the
    // figure's own label and the caption that follows it, so this is still an assertion about
    // THIS figure and not about the file.
    const at = BOARD.indexOf('Never scored');
    expect(at).toBeGreaterThan(-1);
    const capAt = BOARD.indexOf('{neverScoredSub}', at);
    expect(capAt).toBeGreaterThan(at);
    const arm = BOARD.slice(at, capAt);
    expect(arm).toContain('scoring.unread === 0');
    expect(arm).toContain('data.unscored_count === scoring.measured');
    expect(arm).not.toContain('data.total_use_cases');
    // The worst tone is reachable at all, i.e. the ladder still has three rungs rather than
    // having been flattened while being moved.
    expect(arm).toContain('text-rose-700');
    expect(arm).toContain('text-amber-700');
  });
});

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE DETAIL IS THE SHARED MODAL DRAWER, AND THE NEXT STEPS COME WITH IT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * THE DEFECT IS ARITHMETIC, NOT TASTE, AND IT WAS MEASURED IN CHROME at 1440x900 against the
 * live backend (badge "Live (prioritization+dynamodb)", 14 rows) on 2026-12-03:
 *
 *   - chrome above the board, by section: header 56px at y=0, orphan-records note 49px at
 *     y=70, four tab cards 53px at y=134, four stat tiles 111px at y=201, fleet toggle 35px
 *     at y=326, universal-facts line 15px at y=376; the board starts at y=402 and is 352px;
 *   - the inline detail panel opened at y=765 with height 578px, so 443px of it was BELOW a
 *     900px fold, and its body's own scrollHeight was 9630px inside a 540px cap;
 *   - `scrollIntoView({ block: 'nearest' })` did nothing about it, because that option is
 *     satisfied the moment the panel's TOP edge is visible.
 *
 * Deleting every removable piece of chrome (tiles 111 + note 49 + toggle 35 = 195px) would
 * still have left ~250px of a 578px panel off screen. A vertical stack CANNOT show the board
 * and one use case's detail together at 900px, which is why this is a restructure and not a
 * compression.
 *
 * WHY THE NEXT-STEPS STRIP IS PART OF THE SAME CHANGE. The shared Drawer is MODAL - a 40%
 * slate wash plus a backdrop blur over the whole viewport - so the "next" badges on the lane
 * headers are NOT readable while it is open. Without the strip the restructure would trade a
 * fold problem for a lost-context problem. The strip reads the SAME memoised list the badges
 * do, so they cannot disagree, and the pinned `legalFor(...).includes(` count stays at 2.
 *
 * THE LIMIT OF THIS BLOCK, STATED RATHER THAN DISCOVERED LATER. `selected` is component state
 * and `renderToStaticMarkup` neither runs effects nor clicks, so the drawer CANNOT be opened
 * in a static render - every assertion here is over SOURCE, scoped to the `<Drawer` mount so
 * it is about that element and not about the file. The rendered-output evidence for the drawer
 * is a Playwright drive recorded in `components/govern/README.md`, not this file.
 */
describe('the selected use case opens in the shared modal Drawer', () => {
  /**
   * The `<Drawer` mount's own markup. Exactly one, which is asserted before it is sliced.
   *
   * BOUNDED AT `</Drawer>`, and the first version of this helper was NOT - it returned
   * everything after the opening tag, which swallowed the terminal tray below it. The tray
   * calls `legalFor(stageOf(dragging), stages).includes(meta.stage)`, so the "no third
   * legalFor call in the strip" gate was reading the TRAY's call and reporting on the
   * drawer's. Same sibling-occurrence hole the lane-width block records for
   * `const rows = rowsByStage.get(...)`, found the same way: by the assertion going red.
   */
  function drawerMount(): string {
    const mounts = PIPELINE.split('<Drawer').slice(1);
    expect(mounts.length).toBe(1);
    const end = mounts[0].indexOf('</Drawer>');
    expect(end).toBeGreaterThan(-1);
    return mounts[0].slice(0, end);
  }

  it('the detail is mounted inside the shared Drawer at width xl', () => {
    expect(PIPELINE).toContain("import Drawer from '../Drawer';");
    const body = drawerMount();
    // `xl` is `max-w-5xl` = 921.6px on this app's 14.4px root (not 1024): the detail surface
    // is wide, and `lg`/`max-w-3xl` would reintroduce the width problem a lane had.
    expect(body).toContain('width="xl"');
    expect(body).toContain('<UseCaseDetail key={selected} useCaseId={selected} embedded />');
  });

  it('the title falls back to the id and never renders the word null', () => {
    // `name` is nullable on the wire and a nameless row is a real finding here, so the id is
    // the honest heading for one. `title={selectedRow.name}` would print "null" into the
    // element the Drawer's `aria-labelledby` points at.
    const body = drawerMount();
    expect(body).toContain('title={selectedRow?.name ?? selected}');
    expect(body).toContain('subtitle={selected}');
    expect(body).not.toContain('title={selectedRow.name}');
    // ONE `find`, so the heading cannot name a row the strip is not describing.
    expect(PIPELINE).toContain('const selectedRow = useMemo(');
    expect(PIPELINE).toContain('data.rows.find(r => r.use_case_id === selected)');
  });

  it('closing clears the selection, so the board stops marking the opened card', () => {
    // `selected` is the single source for the card ring, the lane badges and the drawer's own
    // mount, so leaving it set would re-open the drawer on the next render.
    expect(drawerMount()).toContain('onClose={() => setSelected(null)}');
  });

  it('the dead inline panel and the scroll effect it needed are GONE', () => {
    // A scroll call aimed at a panel that no longer exists is dead code, and `block: nearest`
    // was never the fix anyway. The positives above prove the drawer replaced it, so these
    // negatives cannot pass by the whole feature having been deleted.
    expect(PIPELINE).not.toContain('scrollIntoView');
    expect(PIPELINE).not.toContain('panelRef');
    expect(PIPELINE).not.toContain('max-h-[60vh]');
    expect(PIPELINE).not.toContain('Selected use case');
    // The two hooks the effect needed are no longer imported, which is what makes the removal
    // structural rather than cosmetic - a stray `useRef` would compile.
    expect(PIPELINE).toContain("import { useCallback, useMemo, useState } from 'react';");
    expect(PIPELINE).not.toContain('useRef');
    expect(PIPELINE).not.toContain('useEffect');
  });

  it('the standalone route stays reachable from inside the drawer', () => {
    // The drawer is modal, so a reader who wants to keep this surface while doing something
    // else needs a URL - and this is the only place on the board that offers one for a card.
    const body = drawerMount();
    expect(body).toContain('to={`/govern/use-case-portfolio/${selected}`}');
    expect(body).toContain('open full page');
  });

  // ── THE NEXT-STEPS STRIP ────────────────────────────────────────────────────────────────

  it('the strip reads the SAME memoised list as the lane badges', () => {
    const body = drawerMount();
    expect(body).toContain('nextStagesForSelected.map(s => (');
    // NO EXTRA `legalFor(...).includes(` CALL. The sibling gate pins the whole-file count,
    // after a deleted drop guard once hid behind a loose match - so a strip that called it
    // again would silently retire that gate's discrimination. Pinned here as well as there,
    // because the temptation is local to this mount.
    //
    // NESTED-PAREN-AWARE, and the blind form is the reason this matters here specifically.
    // The sibling pin used to be /legalFor\([^)]*\)\.includes\(/ at 2, described as "one for
    // the drag highlight, one for the drop guard" - but `[^)]*` cannot cross the `)` in
    // `stageOf(dragging)`, so neither drag highlight was ever counted. The natural way to
    // write this strip was `legalFor(stageOf(selectedRow), stages).includes(...)`, which has
    // exactly that nested shape and so would NOT have tripped the old pin. The gate cited to
    // justify reading the memo instead could not have caught the alternative.
    const LEGAL_FOR_INCLUDES = /legalFor\((?:[^()]|\([^()]*\))*\)\.includes\(/g;
    expect((PIPELINE.match(LEGAL_FOR_INCLUDES) ?? []).length).toBe(4);
    // The strongest form of the local claim: this mount contains no call at all, nested or
    // otherwise, so the count above cannot be satisfied by a call that moved in here.
    expect(body).not.toContain('legalFor(');
    // And no local stage order, which is the other way to get a wrong "next": the real graph
    // is not a line - Ideation reaches Prototype, Prove Value AND Submitted.
    expect(body).not.toContain('position + 1');
    expect(body).not.toContain('indexOf');
  });

  it('the two terminals stay excluded from the strip', () => {
    // They are legal from every live stage, so including them would print the same two chips
    // for every use case and say nothing about this one. One filter, read by both renderings.
    expect(PIPELINE).toMatch(
      /\.filter\(s => s !== 'Suspended' && s !== 'Decommissioned'\)/,
    );
    expect((PIPELINE.match(/nextStagesForSelected/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  it('an empty list is SAID, never rendered as an empty strip', () => {
    // An empty strip reads as a rendering failure, and "no legal onward move" is a finding.
    // Reachable: a stage the server's table does not list, and a card optimistically moved to
    // a terminal.
    const body = drawerMount();
    expect(body).toContain('nextStagesForSelected.length === 0');
    expect(body).toContain('no onward move is legal from');
    expect(body).toContain("the server's transition table publishes none");
  });

  it('an ungoverned row is a DIFFERENT answer from an empty list', () => {
    // `nextStagesForSelected` is empty for a row with no stage BY DESIGN, but entering the
    // lifecycle is legal at ANY stage - that is what `legalFor(null, ...)` returns - so
    // rendering the empty-list sentence for it would publish the opposite of the rule. Three
    // arms, three answers, and the unread one is a third thing again.
    const body = drawerMount();
    expect(body).toContain('entering is legal at');
    expect(body).toContain('not in the lifecycle');
    expect(body).toContain('stage not read');
    expect(body).toContain('onward moves could not be');
    // The current stage is read through `stageOf`, so an optimistic move is reflected rather
    // than the pre-move stage being described as "now".
    expect(body).toContain('stageOf(selectedRow)');
  });

  it('the board keeps its lane badges, which answer a different question', () => {
    // The strip says what THIS use case can do next; the badges say which lanes on the flow
    // those are. Both arms of the lane header still carry the badge, counted - see the
    // lane-width block for why one `toContain` is not enough.
    expect((PIPELINE.match(/\{isNextForSelected && \(/g) ?? []).length).toBe(2);
  });
});

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE FOUR FIGURES ARE ONE INLINE STRIP, AND EVERY FACT SURVIVED THE COMPRESSION
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The four `StatCard`s cost 111px at y=201, measured in Chrome at 1440x900 on 2026-12-03 -
 * the largest removable block above a board that starts at y=402. Three of their four figures
 * are already drawn on the board below (the card count, the sum of the lane counts, and the
 * scoring fact in the universal-facts line), so a tile is the wrong shape for them.
 *
 * WHAT MUST NOT BE LOST, and each of these is a gate below:
 *   - every figure keeps its `loading ? NOT_MEASURED` guard. A zero published before a read
 *     lands is the defect this module exists to prevent.
 *   - AGENTS ATTRIBUTED keeps the em dash AND a VISIBLE reason. A not-asked rendered as a
 *     count is the same defect, and a hover-only disclosure is one the reader never finds.
 *   - NEVER SCORED keeps the full `neverScoredSub` sentence visible, including the precision
 *     the board's own universal-facts line was reworded to match.
 *
 * THE RENDER TEST IS REAL HERE, unlike the drawer's: `useUseCasePortfolio` fetches in a
 * `useEffect`, which SSR does not run, so a static render of the whole surface sits exactly on
 * the not-yet-read branch - which is the branch the "em dash, never a zero" rule is about.
 */
describe('the four figures are one inline strip, and every fact survived', () => {
  /** The strip's source, bounded at the build-join card that follows it. */
  function stripSource(): string {
    const a = BOARD.indexOf('px-3 py-1.5 flex items-center flex-wrap');
    expect(a).toBeGreaterThan(-1);
    const b = BOARD.indexOf('Join the AWS fleet', a);
    expect(b).toBeGreaterThan(a);
    return BOARD.slice(a, b);
  }

  it('the StatCard grid is gone and the figures are one flex row', () => {
    expect(BOARD).not.toContain('<StatCard');
    expect(BOARD).not.toContain('grid grid-cols-4 gap-4');
    // The import went with it, or `noUnusedLocals` would be the only thing noticing.
    expect(BOARD).toContain("import { MiniStatCard } from '../StatCard';");
    expect(stripSource()).toContain('flex items-center flex-wrap');
  });

  it('all four figures still render an em dash while the read is in flight', () => {
    // COUNTED. One `toContain` is satisfied by any single guarded figure, and the figure that
    // loses its guard is the one that then publishes a zero.
    expect((stripSource().match(/loading\s*\n?\s*\?\s*NOT_MEASURED/g) ?? []).length).toBe(4);
  });

  it('the agent figure keeps its em dash and a VISIBLE not-measured reason', () => {
    const strip = stripSource();
    // THE VALUE, not the caption - swapping NOT_MEASURED for a literal 0 under the words
    // "not measured" is the precise defect the sibling gate records.
    expect(strip).toMatch(/!includeBuild[\s\S]{0,40}\?\s*NOT_MEASURED/);
    // RE-POINTED 2026-12-07 when the toggle folded into this strip. The caption used to read
    // "enable the build join below" and "below" became false - the control is now three
    // segments to the right on the same line. THE RULE IS THAT THE REASON NAMES SOMETHING THE
    // READER CAN FIND, so the assertion is on the reason being present and pointing at the
    // control, not on the old preposition. A caption directing a reader somewhere the control
    // is not is the same class of defect as no caption at all.
    expect(strip).toContain("'not measured — switch on the fleet join beside this'");
    expect(strip).not.toContain('enable the build join below');
    // AND IT IS VISIBLE, NOT HOVER-ONLY: no `title=` in the strip carries the disclosure, so
    // moving it onto one is red. The title list is asserted non-empty first, or this loop is
    // vacuous over a strip with no tooltips at all.
    const titles = [...strip.matchAll(/title=\{?\s*["'`]([^"'`]*)/g)].map(m => m[1]);
    expect(titles.length).toBeGreaterThan(0);
    for (const t of titles) expect(t).not.toContain('not measured');
  });

  it('the never-scored caption is rendered rather than hovered, with its precision intact', () => {
    const strip = stripSource();
    expect(strip).toContain('<span className="text-slate-500">{neverScoredSub}</span>');
    // The reworded caption, which the board's clause now matches. "scored" alone would be the
    // regression - the flag only measures whether every sub-score is still the default.
    expect(BOARD).toContain('still carries the default on every sub-score');
  });

  it('rendered before any read lands, the strip publishes no number at all', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          UserContext.Provider,
          { value: { user: null, isLoading: false, switchUser: () => {} } },
          createElement(UseCasePortfolio) as ReactNode,
        ),
      ),
    );
    const a = html.indexOf('>Registered<');
    const b = html.indexOf('Join the AWS fleet', a);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    const visible = html
      .slice(a, b)
      .replace(/<[^>]*>/g, ' ')
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    // All four labels are present, so the slice is the strip and not some fragment of it.
    expect(visible).toContain('Registered —');
    expect(visible).toContain('In lifecycle — (awaiting read)');
    expect(visible).toContain('Never scored — Awaiting read');
    expect(visible).toContain('Agents attributed — not measured — switch on the fleet join beside this');
    // AND NOT ONE DIGIT. Every figure here is a count, so any digit in this state is a number
    // published before the read that would justify it - including a 0.
    expect(visible).not.toMatch(/\d/);
  });

  it('the fleet-join control sits in the same card as the figure it changes', () => {
    // ITEM 5 OF THE BOARD'S UI BACKLOG, closed 2026-12-07. The toggle was its own CARD below
    // this strip. That cost ~49px of chrome (a 35px card at y=261 plus a 14px gap, measured in
    // Chrome at 1756x906) and - the half that actually matters - forced the AGENTS ATTRIBUTED
    // caption to send the reader "below" for a control governing the number printed beside it.
    //
    // THE PIXELS ARE THE WEAKER ARGUMENT and this gate does not defend them: the board measured
    // 439px in a 906px viewport with nothing scrolling, so it was not short of room. What is
    // asserted is the co-location, which is true at any viewport.
    expect(BOARD).not.toContain('px-3 py-2.5 flex items-center justify-between');

    // ONE card, not two, asserted by POSITION rather than by counting `${CARD}` over the file -
    // this surface has several legitimate cards and a count would pin an unrelated number.
    // The strip's class comes first, the toggle label after it, and no new card wrapper opens
    // between them. The slice starts AFTER the strip's own `${CARD}`, so a re-split is the only
    // thing that can put one back inside it.
    const stripAt = BOARD.indexOf('px-3 py-1.5 flex items-center flex-wrap');
    const toggleAt = BOARD.indexOf('Join the AWS fleet', stripAt);
    expect(stripAt).toBeGreaterThan(-1);
    expect(toggleAt).toBeGreaterThan(stripAt);
    expect(BOARD.slice(stripAt, toggleAt)).not.toContain('${CARD}');

    // THE COST FIGURE STAYS ON SCREEN, not folded into the tooltip with the method. The
    // component's own comment records why, and it is the one reason here that is not about
    // layout: a label claiming a minute of latency is a label telling the operator not to
    // click, so an absent or overstated cost suppresses a real capability as effectively as a
    // bug would. The full measurement and its correction ride `title=`; the decision-relevant
    // number is rendered.
    expect(BOARD).toContain('— a ~15s fleet-wide read, off by default');

    // AND THE FLOOR DISCLOSURE CAME WITH IT, still rendered rather than hovered. It qualifies
    // the Agents attributed count, and an unreadable tag counted as an untagged agent is
    // precisely the defect this module exists to prevent.
    expect(BOARD).toContain("'Some tags were unreadable — counts are a floor'");
  });
});
