/**
 * THE SPEND × GOVERNANCE JOIN — the dashboard's centrepiece, gated.
 *
 * This join is the most consequential derive on the model dashboard: it is the number a
 * reader will quote in a meeting ("we spend $26k on models nobody approved"). Every way it
 * can be quietly wrong is a way to overstate or understate an exposure, so each fixture
 * below CROSSES the branch it is about rather than sitting on one side of it — which is
 * this repo's standing lesson about unfailable gates, earned five times in one night by a
 * fixture that never reached the boundary.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly } from './sourceText';
import {
  GUARDRAIL_BUCKET,
  rowConcern,
  shareOfTotal,
  spendListView,
  spendRowsMatching,
  spendTallies,
  spendUnderGovernance,
  sumSpend,
  SPEND_FILTERS,
} from '../components/govern/models/dashboardSpendDerive';
import type { AwsModelOnboardingRow } from '../api/client';

const SRC = resolve(__dirname, '..');

/** A fully-governed model. Every fixture below is this with ONE field changed. */
function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0',
    display_name: 'Good Model',
    provider: 'Vendor',
    in_catalog: true,
    profile_only: false,
    evaluated_but_delisted: false,
    lifecycle: 'ACTIVE',
    eol_date: null,
    legacy_at: null,
    evaluated: true,
    eval_job_count: 1,
    best_job_name: 'job',
    quality_mean: 0.99,
    safety_mean: 0.001,
    records_scored: 500,
    metric_set_size: 4,
    scale_exceeds_unit: false,
    gate_verdict: 'pass',
    gate_reasons: [],
    approved: true,
    approval_source: 'approval-store',
    in_use: true,
    invocations: 100,
    decommissioned: false,
    decommissioned_at: null,
    decommission_reason: null,
    decommission_actor: null,
    successor_model_id: null,
    decommission_decision_id: null,
    stage: 'in_use',
    blocking_reason: null,
    ...over,
  } as AwsModelOnboardingRow;
}

const WINDOW = { period_start: '2026-06-01', period_end: '2026-12-01' };

describe('shareOfTotal refuses to divide by nothing', () => {
  it('is null on a zero denominator rather than NaN or 0', () => {
    /**
     * THE BRANCH THIS EXISTS FOR. `0 / 0` is `NaN` in JS and `NaN.toFixed(1)` is the
     * STRING "NaN", which renders happily. The alternative mistake is worse: coercing it
     * to 0 publishes "0.0% of spend is unapproved" over an estate whose spend could not be
     * read, which is the most flattering possible lie.
     */
    expect(shareOfTotal(0, 0)).toBeNull();
    expect(shareOfTotal(5, 0)).toBeNull();
    expect(shareOfTotal(5, -1)).toBeNull();
    // ...and it DOES divide when there is something to divide by, so the null above is a
    // decision and not a function that never returns a number.
    expect(shareOfTotal(25, 100)).toBe(25);
    expect(shareOfTotal(0, 100)).toBe(0);
  });
});

describe('rowConcern ranks evidence absence above evidence failure', () => {
  it('reports never-evaluated ahead of a failing gate, and the order is the point', () => {
    /**
     * CROSSES THE PRECEDENCE BOUNDARY. This model is BOTH never-evaluated and carrying a
     * fail verdict, so a wrong precedence shows up here and nowhere else. A single-concern
     * fixture would pass under any ordering.
     *
     * Never-evaluated must win: a failing gate is a decision someone can act on, and an
     * absence of evidence is not.
     */
    expect(rowConcern(row({ evaluated: false, gate_verdict: 'fail', approved: false })))
      .toBe('not_evaluated');
    // Evaluated, so the fail is now the worst thing true about it.
    expect(rowConcern(row({ evaluated: true, gate_verdict: 'fail', approved: false })))
      .toBe('gate_failing');
    // Evaluated and passing, so the only gap left is the missing decision.
    expect(rowConcern(row({ evaluated: true, gate_verdict: 'pass', approved: false })))
      .toBe('not_approved');
    // Nothing wrong with it at all. The NEGATIVE CONTROL: without this, a function that
    // returned a concern for every input would satisfy every assertion above.
    expect(rowConcern(row())).toBeNull();
    expect(rowConcern(null)).toBe('unmatched');
  });

  it('does NOT treat an unmeasured gate verdict as a failure', () => {
    /**
     * UNMEASURED IS NOT FAIL — this module's oldest rule, and the place it is easiest to
     * break is a tally that reads `gate_verdict !== 'pass'`.
     *
     * Both rows below are evaluated and neither has a `pass`, so a mutant using
     * `!== 'pass'` would call both failures. `undecidable` means scored on a metric set the
     * gate cannot judge; `not_evaluated` means no evidence. Neither is a model that was
     * measured and found short.
     */
    expect(rowConcern(row({ evaluated: true, gate_verdict: 'undecidable', approved: false })))
      .toBe('not_approved');
    expect(rowConcern(row({ evaluated: true, gate_verdict: 'not_evaluated', approved: false })))
      .toBe('not_approved');
    // And an approved one with an undecidable verdict has no concern at all - so the two
    // above are reporting the MISSING APPROVAL, not smuggling the verdict in.
    expect(rowConcern(row({ evaluated: true, gate_verdict: 'undecidable', approved: true })))
      .toBeNull();
  });
});

describe('the join accounts for every dollar it was given', () => {
  it('keeps unmatched spend IN the total instead of dropping it', () => {
    /**
     * THE DEFECT THIS REPO HAS ALREADY SHIPPED ONCE, in a different surface: a headline
     * count iterated the CATALOG rather than the response, so a catalog omission removed a
     * row from the numerator AND the denominator at once and the percentage looked fine.
     *
     * The fixture crosses it: `Ghost Model` has $400 of spend and NO spine row. A
     * implementation that skipped unjoinable rows would report a total of $100 here, and
     * the assertion on `total` is what catches it.
     */
    const out = spendUnderGovernance(
      {
        ...WINDOW,
        by_model: [
          { model: 'Ghost Model', amount: 400 },
          { model: 'Good Model', amount: 100 },
        ],
      },
      [row()],
    );
    expect(out.total).toBe(500);
    expect(out.unmatched).toBe(400);
    expect(out.rows.map(r => r.model)).toEqual(['Ghost Model', 'Good Model']);
    expect(out.rows[0].spine).toBeNull();
    expect(out.rows[0].concern).toBe('unmatched');
    // The matched row really did match, so `unmatched` is discriminating rather than
    // everything falling into one bucket.
    expect(out.rows[1].spine?.model_id).toBe('vendor.model-v1:0');
    expect(out.rows[1].concern).toBeNull();
  });

  it('holds guardrail spend OUT of the model total and still reports the amount', () => {
    /**
     * TWO FAILURE MODES, OPPOSITE DIRECTIONS, and this fixture crosses both: counting
     * guardrails as a model overstates model spend, and dropping them silently loses $89
     * of real spend off a page claiming to account for the bill. So the assertion is a
     * pair — not in `total`, and not zero either.
     */
    const out = spendUnderGovernance(
      {
        ...WINDOW,
        by_model: [
          { model: GUARDRAIL_BUCKET, amount: 89.06 },
          { model: 'Good Model', amount: 100 },
        ],
      },
      [row()],
    );
    expect(out.total).toBe(100);
    expect(out.guardrails).toBe(89.06);
    // NOT in the unmatched bucket either, which is the subtler wrong answer: it would
    // render as "spend the governed list does not account for" when in fact it is
    // accounted for and deliberately excluded.
    expect(out.unmatched).toBe(0);
    expect(out.rows.map(r => r.model)).toEqual(['Good Model']);
  });

  it('tallies the three exposures INDEPENDENTLY, because they overlap', () => {
    /**
     * THE ARITHMETIC CLAIM THE CARD MAKES. A never-evaluated model is also unapproved, so
     * it belongs in BOTH tallies and the three do not sum to the total. If they were ever
     * made disjoint, three numbers on screen would each shrink and the exposure would read
     * as smaller than it is.
     *
     * The fixture crosses it deliberately: $300 of never-evaluated spend must appear in
     * `notEvaluated` AND in `notApproved`, so `notApproved` is 700 and not 400.
     */
    const out = spendUnderGovernance(
      {
        ...WINDOW,
        by_model: [
          { model: 'Never Scored', amount: 300 },
          { model: 'Failed', amount: 400 },
          { model: 'Signed Off', amount: 50 },
        ],
      },
      [
        row({ display_name: 'Never Scored', evaluated: false, gate_verdict: 'not_evaluated', approved: false }),
        row({ display_name: 'Failed', evaluated: true, gate_verdict: 'fail', approved: false }),
        row({ display_name: 'Signed Off' }),
      ],
    );
    expect(out.total).toBe(750);
    expect(out.notApproved).toBe(700);
    expect(out.notEvaluated).toBe(300);
    expect(out.gateFailing).toBe(400);
    // The approved row is in NONE of the three. Without this, a derive that counted every
    // row in every tally would satisfy the three assertions above.
    expect(out.notApproved + out.gateFailing).not.toBe(out.total);
    expect(shareOfTotal(out.notApproved, out.total)).toBeCloseTo(93.33, 1);
  });

  it('joins on display_name, so a model_id match alone does not count', () => {
    /**
     * PINS THE JOIN KEY. The backend normalises the Cost Explorer usage type to Bedrock's
     * catalog DISPLAY NAME specifically so this lines up; measured live 2026-11-10, 14 of
     * 16 rows joined. A mutant joining on `model_id` would find nothing here and report
     * 100% of spend as outside the governed list — a dramatic, entirely false finding.
     */
    const out = spendUnderGovernance(
      { ...WINDOW, by_model: [{ model: 'Claude Fable 5', amount: 15102.2 }] },
      [row({ display_name: 'Claude Fable 5', model_id: 'us.anthropic.fable-5-v1:0' })],
    );
    expect(out.unmatched).toBe(0);
    expect(out.rows[0].spine?.display_name).toBe('Claude Fable 5');

    // The negative: the SAME spend against a spine row whose display name differs does not
    // join, even though it is plainly the same model to a human.
    const miss = spendUnderGovernance(
      { ...WINDOW, by_model: [{ model: 'Claude Fable 5', amount: 15102.2 }] },
      [row({ display_name: 'Fable 5', model_id: 'us.anthropic.fable-5-v1:0' })],
    );
    expect(miss.unmatched).toBe(15102.2);
  });

  it('passes the Cost Explorer window through verbatim', () => {
    // A COST WITHOUT ITS PERIOD is the same defect as a numerator without its denominator,
    // and this surface nearly shipped one: the by-model total ($26,876 over six months) and
    // the trend total ($6,438 over 30 days) look contradictory until the windows are read.
    const out = spendUnderGovernance(
      { period_start: '2026-06-01', period_end: '2026-12-01', by_model: [] },
      [],
    );
    expect(out.periodStart).toBe('2026-06-01');
    expect(out.periodEnd).toBe('2026-12-01');
    // Both sides answered and there is genuinely no spend: every bucket is a measured zero.
    expect(out.total).toBe(0);
    expect(out.rows).toEqual([]);
    // ...and the share of it is NULL, not 0%. See the first describe block.
    expect(shareOfTotal(out.notApproved, out.total)).toBeNull();
  });

  it('the KPI tiles read the SAME helpers as the findings card, not invented fields', () => {
    /**
     * ══════════════════════════════════════════════════════════════════════════════════════
     * THE DEFECT THIS PINS WAS ON SCREEN, AND READING THE TYPE WOULD NOT HAVE FOUND IT
     * ══════════════════════════════════════════════════════════════════════════════════════
     *
     * `DashboardKpis` first read `funnel.operated`, `funnel.approved` and `funnel.cleared`.
     * None of the three exists. In TypeScript that is `undefined`, `?? null` turns it into
     * null, and null renders as the honest-looking string "not measured" — so three of five
     * tiles claimed a read had not happened while the findings card DIRECTLY BELOW THEM
     * published those same numbers from the same response. Measured by driving the built
     * page 2026-11-10: tiles "not measured / not measured / not measured" above a card
     * reading "9 in production · 1 ever approved · of 136 models".
     *
     * Both halves of that are serious and the second is worse. A false "not measured" is a
     * claim that a read failed when it succeeded; two contradictory numbers on one screen
     * is the disjoint-populations defect this whole module was rebuilt to remove,
     * reintroduced by the card meant to summarise it.
     *
     * THE FIX IS SHARED CODE, SO THIS ASSERTS SHARING rather than asserting two numbers
     * match — because a test that recomputed the expected value would itself be a third
     * implementation. `modelLoopDerive` owns the counts; both surfaces import them.
     */
    const kpis = codeOnly(readFileSync(
      join(SRC, 'components', 'govern', 'models', 'DashboardKpis.tsx'), 'utf8',
    ));
    const shell = codeOnly(readFileSync(
      join(SRC, 'components', 'govern', 'ModelManagement.tsx'), 'utf8',
    ));

    // The three helpers, CALLED (not merely imported — an import line satisfies a bare
    // substring match, which is how a sibling mutation in this change came back green).
    for (const call of ['inProductionCount(data)', 'approvedCount(data)', 'gatedCount(funnel)']) {
      expect(kpis, `${call} must be the tile's source`).toContain(call);
    }
    // ...and the findings card calls the same two, so the pair cannot diverge.
    expect(shell).toContain('inProductionCount(data)');
    expect(shell).toContain('approvedCount(data)');

    // ── THE INVENTED FIELDS ARE BANNED BY NAME ─────────────────────────────────────────
    // Over `codeOnly`, so the docblock that explains the mistake does not satisfy the ban
    // it describes — the trap this repo has hit three times in one day.
    for (const dead of ['funnel.operated', 'funnel.cleared', 'funnel?.operated', 'funnel?.cleared']) {
      expect(kpis, `${dead} does not exist on the response`).not.toContain(dead);
    }

    // ── THE "ever approved" TILE'S HINT MUST NOT DENY THE ENFORCE CONTROL ──────────────
    //
    // ADDED 2026-11-11, and it was gated by nothing. This hint renders on the module's
    // front door and read "the stage that would PREVENT an unapproved model from being
    // invoked is stage 7, and it is not built" -- while stage 7's apply arm was shipped,
    // ADMIN-gated and calling `iam:PutRolePolicy`. It is the right place to mention stage
    // 7 (an approval restricting nothing is the point of the tile), so the sentence is
    // corrected rather than removed, and pinned in both directions.
    // RE-POINTED 2026-11-12, AND THIS GATE IS WHY THE SITE WAS FOUND AT ALL. The sweep that
    // corrected the same sentence on `SectionOpener.tsx` and the Approve section MISSED this
    // one; a grep over comments and audit reports did not surface it. This assertion going
    // red did. That is the entire argument for pinning a rendered claim rather than trusting
    // a review -- so the pin stays, re-aimed, and the stale wordings become negatives.
    expect(kpis).toContain('Approving restricts nothing');
    expect(kpis).toMatch(/built and proven/i);
    expect(kpis).toMatch(/nothing attached today/i);
    expect(kpis).toMatch(/nothing is blocked right now/i);
    // THE RATCHET: every superseded spelling. "not built" was the 2026-11-11 falsehood,
    // "refusing" the 2026-11-12 one. Neither may return.
    expect(kpis).not.toMatch(/it is not built/i);
    expect(kpis).not.toMatch(/refusing to attach/i);
    expect(kpis).not.toMatch(/nothing is blocked today/i);
    // Over `codeOnly`, which is correct here because this string RENDERS -- it is a `hint`
    // prop, not a comment, so stripping comments cannot make the ban unfailable. Note the
    // corollary that bit this file: because `codeOnly` strips the comment, the explanatory
    // block above CAN quote the stale wording without tripping the negatives.

    // ── AND THE `{ count, unknown }` SHAPE IS CONSUMED, NOT FLATTENED ──────────────────
    // `count: null` means that helper's OWN read failed, which is the distinction a funnel
    // field could not carry. Reading `.count` is what preserves it; `?? 0` anywhere here
    // would turn a failed read back into a confident zero.
    expect(kpis).toContain('inProd.count');
    expect(kpis).toContain('approved.count');
    expect(kpis).toContain('inProd.unknown');
    expect(kpis).toContain('approved.unknown');

    /**
     * ── AND NO `?? 0` ANYWHERE IN THE FILE ──────────────────────────────────────────────
     *
     * THE ONE MUTATION OF FIVE THAT SURVIVED THE FIRST RUN. `value={inProd.count ?? 0}`
     * still contains the string `inProd.count`, so every assertion above passed over a
     * tile that renders a confident **0** for a read that failed. That is the worst
     * possible version of this defect: "not measured" at least tells the truth, while a 0
     * under a Live badge says "no models are in production" about an estate nobody could
     * look at — and it is reported as a clean, specific, actionable number.
     *
     * `or 0` is this codebase's most-counted defect (812 frontend sites in one audit) and
     * it is wrong in BOTH directions. A blanket ban is the right device for THIS file
     * because nothing here legitimately needs one: `Kpi` takes `number | null` and renders
     * the null arm itself, so every value may pass through unchanged.
     *
     * `?? null` is of course still fine, and `|| 0` is banned alongside it because it is
     * the same bug with looser semantics — it also eats a measured zero.
     */
    expect(kpis, 'a failed read must never be coerced to 0').not.toContain('?? 0');
    expect(kpis, '|| 0 eats a measured zero as well as a null').not.toContain('|| 0');
  });

  it('orders rows by amount descending, so the biggest exposure is first', () => {
    const out = spendUnderGovernance(
      {
        ...WINDOW,
        by_model: [
          { model: 'Small', amount: 1 },
          { model: 'Huge', amount: 9000 },
          { model: 'Middle', amount: 50 },
        ],
      },
      [],
    );
    expect(out.rows.map(r => r.amount)).toEqual([9000, 50, 1]);
  });
});

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE TILES FILTER THE LIST, AND THE ONE PROPERTY THAT MAKES THAT HONEST
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * A tile prints an amount and a click narrows the list below it to the rows that amount was
 * summed over. The property that must hold, and the only one worth a gate here, is that
 * THOSE ROWS ADD UP TO THAT AMOUNT. Everything else about this feature is cosmetic; this is
 * the difference between a filter and a plausible-looking lie.
 *
 * WHY IT IS NOT AUTOMATIC. The three tallies OVERLAP by design (a never-evaluated model is
 * also unapproved, so its dollars are in both), while `SpendRow.concern` is the row's single
 * WORST problem. So the obvious implementation — `rows.filter(r => r.concern === key)` —
 * returns a strict subset for two of the three tiles and the list silently understates the
 * exposure the tile just published. The fixture below CROSSES that overlap on purpose, which
 * is what makes the obvious implementation fail here rather than pass by luck.
 */
describe('a tile reveals exactly the rows it was summed over', () => {
  /**
   * ONE ESTATE FOR THIS BLOCK, AND ITS SHAPE IS THE GATE RATHER THAN DECORATION:
   *
   *   Never Scored  $300  never evaluated     -> in `notEvaluated` AND in `notApproved`
   *   Failed        $400  measured fail       -> in `gateFailing`  AND in `notApproved`
   *   Undecidable   $120  verdict unmeasured  -> in `notApproved` ONLY
   *   Signed Off     $50  fully governed      -> in none of the three
   *   Ghost Model    $25  no model row at all -> `unmatched`, so in none of the three
   *
   * Three of the five rows contribute to `notApproved` and each reaches it a DIFFERENT way,
   * so `notApproved` is 820 and not 120. A `concern`-keyed filter returns one row and $120.
   */
  const ESTATE = spendUnderGovernance(
    {
      ...WINDOW,
      by_model: [
        { model: 'Never Scored', amount: 300 },
        { model: 'Failed', amount: 400 },
        { model: 'Undecidable', amount: 120 },
        { model: 'Signed Off', amount: 50 },
        { model: 'Ghost Model', amount: 25 },
      ],
    },
    [
      row({ display_name: 'Never Scored', evaluated: false, gate_verdict: 'not_evaluated', approved: false }),
      row({ display_name: 'Failed', evaluated: true, gate_verdict: 'fail', approved: false }),
      row({ display_name: 'Undecidable', evaluated: true, gate_verdict: 'undecidable', approved: false }),
      row({ display_name: 'Signed Off' }),
    ],
  );

  it('the rows a tile reveals sum to EXACTLY the amount printed on that tile', () => {
    /**
     * THE MOST IMPORTANT ASSERTION IN THIS FILE.
     *
     * Two halves, and both are needed. The tallies are pinned to literals first, so this is
     * not two mutations of one expression agreeing with each other — mutate a predicate and
     * the `toEqual` below goes red on its own. Then every tile's filtered rows are summed
     * and compared to the published figure.
     */
    const tallies = spendTallies(ESTATE);
    expect(ESTATE.total).toBe(895);
    expect(tallies).toEqual({ not_approved: 820, not_evaluated: 300, gate_failing: 400 });

    for (const key of SPEND_FILTERS) {
      const matching = spendRowsMatching(key, ESTATE.rows);
      // NON-VACUITY FIRST. `sumSpend([]) === 0` would satisfy the comparison below for any
      // tile whose tally happened to be 0, which is how a filter that matches nothing passes
      // a summing gate.
      expect(matching.length, `${key} matched no rows, so its sum proves nothing`)
        .toBeGreaterThan(0);
      expect(sumSpend(matching), `${key}: the rows a click reveals must sum to the tile`)
        .toBe(tallies[key]);
    }

    // ...and the membership exactly, in the order the card renders it, so "sums to the same
    // number" cannot be satisfied by a different set of rows that happens to add up.
    expect(spendRowsMatching('not_approved', ESTATE.rows).map(r => r.model))
      .toEqual(['Failed', 'Never Scored', 'Undecidable']);
    expect(spendRowsMatching('not_evaluated', ESTATE.rows).map(r => r.model))
      .toEqual(['Never Scored']);
    expect(spendRowsMatching('gate_failing', ESTATE.rows).map(r => r.model))
      .toEqual(['Failed']);
  });

  it('filtering on `concern` would UNDERSTATE the tile, which is why it is not used', () => {
    /**
     * THE WRONG IMPLEMENTATION, EXECUTED, so the reason is a measurement rather than a
     * claim in a comment. `concern` is one row's worst problem and nothing else:
     */
    expect(ESTATE.rows.map(r => [r.model, r.concern])).toEqual([
      ['Failed', 'gate_failing'],
      ['Never Scored', 'not_evaluated'],
      ['Undecidable', 'not_approved'],
      ['Signed Off', null],
      ['Ghost Model', 'unmatched'],
    ]);

    // Only ONE row reads `not_approved`, though THREE are counted in the tile.
    const naive = ESTATE.rows.filter(r => r.concern === 'not_approved');
    expect(naive.map(r => r.model)).toEqual(['Undecidable']);
    expect(sumSpend(naive)).toBe(120);
    expect(sumSpend(naive)).not.toBe(spendTallies(ESTATE).not_approved);
    // The real filter reaches all three, and this pair is the whole point of the change: a
    // reader clicking $820 must not be shown $120 of rows.
    expect(sumSpend(spendRowsMatching('not_approved', ESTATE.rows))).toBe(820);
    // The same understatement, one tile over: a never-evaluated row's worst problem is its
    // missing evidence, so it is the only one of the two failing-ish rows that `concern`
    // labels at all.
    expect(ESTATE.rows.filter(r => r.concern === 'gate_failing').map(r => r.model))
      .toEqual(['Failed']);
  });

  it('an unmatched row is in the total and in NO tile, because it is in no tally', () => {
    /**
     * `Ghost Model` has real spend and no model row. It belongs in the total (the join
     * publishes it rather than dropping it) and in none of the three tiles, because the
     * join only reaches the three `if`s in the matched arm.
     *
     * Including it in a filter would make a filtered list add up to MORE than the tile that
     * opened it — the opposite error from the `concern` one above, and just as quiet.
     */
    expect(ESTATE.rows.map(r => r.model)).toContain('Ghost Model');
    expect(ESTATE.unmatched).toBe(25);
    expect(sumSpend(ESTATE.rows)).toBe(ESTATE.total);
    for (const key of SPEND_FILTERS) {
      const names = spendRowsMatching(key, ESTATE.rows).map(r => r.model);
      // A positive beside the negative: the filter did return rows, it just never that one.
      expect(names.length).toBeGreaterThan(0);
      expect(names, `${key} must not claim an unmatched row it never counted`)
        .not.toContain('Ghost Model');
    }
  });

  it('applies the filter to EVERY row and the cap AFTERWARDS, reporting the two separately', () => {
    /**
     * THE "3 OF 16" DEFECT. The list is capped at 8 rows, so a filter that matches 14 shows
     * 8 of them — and a caption that says "8 of 16" has described the cap as if it were the
     * filter, while one that says "14 of 16" has described rows that are not on screen.
     * Both are wrong in a way nobody can see, so the derive reports four numbers and the
     * card spends a sentence on each.
     */
    const all = spendListView(ESTATE.rows, null, 8);
    expect(all.visible.map(r => r.model))
      .toEqual(['Failed', 'Never Scored', 'Undecidable', 'Signed Off', 'Ghost Model']);
    expect(all.matched).toBe(5);
    expect(all.overall).toBe(5);
    expect(all.hidden).toBe(0);
    expect(all.capped).toBe(0);
    expect(all.capThreshold).toBeNull();
    expect(all.none).toBe(false);

    const unapproved = spendListView(ESTATE.rows, 'not_approved', 8);
    expect(unapproved.visible.map(r => r.model))
      .toEqual(['Failed', 'Never Scored', 'Undecidable']);
    expect(unapproved.matched).toBe(3);
    // THE DENOMINATOR THAT NEVER MOVES. A reader must be able to see that two models did not
    // vanish, and `overall` is what the card says that with.
    expect(unapproved.overall).toBe(5);
    expect(unapproved.hidden).toBe(2);
    expect(unapproved.capped).toBe(0);
    expect(unapproved.capThreshold).toBeNull();
    expect(unapproved.none).toBe(false);

    // CROSSES THE CAP BOUNDARY: a cap of 2 over a 3-row match. `matched` must still be 3,
    // and `capped` (1, held back by the cap) must stay distinct from `hidden` (2, held back
    // by the filter) — two different causes, two different numbers, in one view.
    const capped = spendListView(ESTATE.rows, 'not_approved', 2);
    expect(capped.visible.map(r => r.model)).toEqual(['Failed', 'Never Scored']);
    expect(capped.matched).toBe(3);
    expect(capped.capped).toBe(1);
    expect(capped.hidden).toBe(2);
    expect(capped.none).toBe(false);
    // The threshold is the smallest amount ON SCREEN, which is what "and N more below $X"
    // means. Not the smallest match, and not the smallest row in the estate.
    expect(capped.capThreshold).toBe(300);

    // ...and the cap still works with no filter, over a different population, so the two
    // are genuinely independent rather than one being a special case of the other.
    const trimmed = spendListView(ESTATE.rows, null, 2);
    expect(trimmed.matched).toBe(5);
    expect(trimmed.capped).toBe(3);
    expect(trimmed.hidden).toBe(0);
    expect(trimmed.capThreshold).toBe(300);
  });

  it('a filter that matches nothing reports NONE, so the list never goes silently blank', () => {
    /**
     * A blank `<ul>` under a tile reading $0 is indistinguishable from a broken card, and
     * under a filter it reads as "those models are gone". So emptiness is a published flag
     * with a sentence behind it, not an absence of list items.
     *
     * `none` is a BOOLEAN asserted both ways on purpose: `not.toBeNull()` and `not.toBe(x)`
     * both PASS against `undefined` in this vitest, so a deleted field would sail through a
     * gate written that way. `toBe(true)` / `toBe(false)` fail on a missing field.
     */
    const governed = spendUnderGovernance(
      { ...WINDOW, by_model: [{ model: 'Signed Off', amount: 50 }] },
      [row({ display_name: 'Signed Off' })],
    );
    // There IS a row, and the tile beside it is a MEASURED zero — which is exactly the
    // situation where a blank list would be read as a failure.
    expect(governed.rows.length).toBe(1);
    expect(governed.notEvaluated).toBe(0);

    const view = spendListView(governed.rows, 'not_evaluated', 8);
    expect(view.none).toBe(true);
    expect(view.visible).toEqual([]);
    expect(view.matched).toBe(0);
    expect(view.hidden).toBe(1);
    expect(view.overall).toBe(1);
    expect(view.capThreshold).toBeNull();
    // DISCRIMINATING: the same rows with no filter are not none, so `none` is not a constant.
    expect(spendListView(governed.rows, null, 8).none).toBe(false);

    // The empty estate: nothing to show, nothing capped, and NO zero standing in for a
    // threshold that does not exist.
    const empty = spendListView([], null, 8);
    expect(empty.none).toBe(true);
    expect(empty.overall).toBe(0);
    expect(empty.matched).toBe(0);
    expect(empty.hidden).toBe(0);
    expect(empty.capped).toBe(0);
    expect(empty.capThreshold).toBeNull();
    // ...and the share of nothing is still null rather than 0.0%. See the first describe.
    expect(shareOfTotal(0, 0)).toBeNull();
  });

  it('the tally, the row badge and the filter ask each question ONCE', () => {
    /**
     * THE SUMMING PROPERTY IS STRUCTURAL, NOT A COINCIDENCE TWO COPIES MAINTAIN.
     *
     * `spendUnderGovernance`'s loop, `rowConcern` and `spendRowsMatching` all call
     * `SPEND_FILTER_PREDICATE`. Inlining `spine.approved !== true` back into the loop is the
     * drift this asserts against: two copies agree on the day they are written, and the
     * value assertions above would keep passing right up until one of them changed.
     *
     * COUNTED, not `toContain`ed. Each predicate must be called TWICE — once by the tally
     * loop and once by `rowConcern` — and a single `toContain` is satisfied by either copy,
     * which is this repo's standing lesson about a guard that must exist in two places.
     */
    const derive = codeOnly(readFileSync(
      join(SRC, 'components', 'govern', 'models', 'dashboardSpendDerive.ts'), 'utf8',
    ));
    for (const call of [
      'SPEND_FILTER_PREDICATE.not_approved(spine)',
      'SPEND_FILTER_PREDICATE.not_evaluated(spine)',
      'SPEND_FILTER_PREDICATE.gate_failing(spine)',
    ]) {
      const hits = derive.match(new RegExp(call.replace(/[.()]/g, '\\$&'), 'g')) ?? [];
      expect(hits.length, `${call}: the tally loop AND rowConcern must both call it`).toBe(2);
    }
    // ...and the inline restatements are gone from the tally loop. Over `codeOnly`, so the
    // docblock that quotes the old lines to explain them does not satisfy the ban — the trap
    // this repo has hit three times in one day. These are CODE constructs, which is the
    // direction `codeOnly` is safe in.
    expect(derive).not.toContain('if (spine.approved !== true)');
    expect(derive).not.toContain('if (spine.evaluated !== true)');
    expect(derive).not.toContain("if (spine.gate_verdict === 'fail')");
    // The predicate map is keyed by the filter key as a TOTAL record, so a fourth tile
    // cannot arrive without a predicate. A `Record<string, …>` annotation would widen it and
    // the compiler would stop checking - the same way `as const satisfies` matters in
    // `CoreBadge`. Asserted as the whole construct, not the fragment `Record<`.
    expect(derive).toContain('SpendFilterKey, (spine: AwsModelOnboardingRow) => boolean');
  });

  it('the card filters on a tile click and keeps the write section as a SECONDARY act', () => {
    /**
     * FOUR THINGS, ALL OF THEM A DEFECT THIS MODULE HAS ALREADY PAID FOR ONCE:
     *   · the primary click filters, and TOGGLES — an active tile clears rather than
     *     re-applying, or the only way out of a filter is a page reload;
     *   · the surviving navigation passes `scope: null`, because no `AttentionKey` names
     *     these rows and `scopeRows` has no cost data to weight them by. A url claiming a
     *     filter it does not apply is `?stage=gated`;
     *   · the list reads the derive rather than slicing locally, so the filter and the cap
     *     are applied in one place and in that order;
     *   · a failed read is never coerced to 0 on this card either.
     */
    const card = codeOnly(readFileSync(
      join(SRC, 'components', 'govern', 'models', 'SpendUnderGovernance.tsx'), 'utf8',
    ));
    // WHOLE INVOCATIONS. `setFilter(` alone would be satisfied by the clear button below.
    expect(card, 'the active tile must clear the filter, not re-apply it')
      .toContain('onClick={() => setFilter(active ? null : key)}');
    expect(card, 'the clear control in the filter caption')
      .toContain('onClick={() => setFilter(null)}');
    expect(card, 'the secondary act is a navigation with NO scope')
      .toContain('onClick={() => onSeeSection(tile.section, null, null)}');
    // ...and it is the ONLY navigation out of this card, so there is no second call site
    // quietly passing a scope. Counted, because one `toContain` is met by either copy.
    expect((card.match(/onSeeSection\(/g) ?? []).length).toBe(1);

    // The filter and the cap come from the derive, in that order, in one place.
    expect(card).toContain('spendListView(joined.rows, filter, MAX_ROWS)');
    expect(card).toContain('{view.visible.map((r) => (');
    expect(card, 'a local slice would re-implement the cap beside the derive that owns it')
      .not.toContain('joined.rows.slice(');
    // The "none" arm is driven by the derive's flag rather than by `length === 0` here.
    expect(card).toContain('{view.none && (');

    // The tiles are ONE list, rendered in the derive's order, keyed by a total record.
    expect(card).toContain('const TILES: Record<SpendFilterKey, {');
    expect(card).toContain('SPEND_FILTERS.map((key) => {');

    // THE FILTER STAYS LOCAL. `?scope=` already means an `AttentionKey` in this module and a
    // second meaning for one key is how two filters disagree about one word.
    expect(card).toContain('useState<SpendFilterKey | null>(null)');
    expect(card).not.toContain('useSearchParams');

    // `or 0` is this codebase's most-counted defect and is wrong in both directions.
    expect(card, 'a failed read must never be coerced to 0').not.toContain('?? 0');
    expect(card, '|| 0 eats a measured zero as well as a null').not.toContain('|| 0');
  });
});
