/**
 * THE ONE "WHAT NEEDS ATTENTION" LIST, AND THE ACT BESIDE EACH ROW.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS FILE EXISTS, measured not anticipated
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Driven in a browser against the live app on 2026-11-04, `/govern/models` was **3,068px
 * over six cards**:
 *
 *     1  From candidate to production                356px   state
 *     2  How a model gets governed                   678px   TEACHING, a 7-step explainer
 *     3  What needs attention                        521px   what is wrong
 *     4  Automatic re-evaluation                     320px   state
 *     5  Model governance findings                   621px   WHAT IS WRONG, AGAIN
 *     6  Policy / How this data is collected                 collapsed
 *
 * **1,142px — cards 3 and 5 — answered ONE question from TWO code paths.** Card 3 was
 * `inversions()` in `loop/modelLoopDerive.ts`; card 5 was `ModelGovernanceFindings` in
 * `ModelManagement.tsx`. A reader needed one of them, not both. And nothing on the page
 * said what to DO: the model write path had landed that same day and the landing linked to
 * none of it.
 *
 * `attentionItems` is the merge. It ASSEMBLES rather than re-derives — `inversions()` for
 * three of the counts, `legacySunsets()` for the retirement queue, `funnel.in_use_failing`
 * read once — so there is still exactly one reading of every number, and it adds the two
 * things a list of counts cannot carry: an ORDER that is a verdict, and an ACT per row.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT ONLY A VALUE ASSERTION CAN SEE
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Every rule below is invisible to `tsc`. `value ?? 0`, `rows ?? []`, `severity === 'none'
 * || severity === 'unknown'`, `items.sort((a, b) => b.value - a.value)` and
 * `rows.length === value` are all perfectly typed, and each one destroys a distinction the
 * card is built to publish:
 *
 *   1. **null IS NOT ZERO, and on these counts zero is the flattering lie.** A read that
 *      did not answer must not render in the same pixels as "measured and clear".
 *   2. **A MEASURED ZERO KEEPS ITS ROW.** `in_use_failing` is 0 on the reference account.
 *      Dropping the row — or sorting it off the bottom with the unknowns — deletes the one
 *      place that will say so the day it stops being zero.
 *   3. **`rows: null` IS NOT AN EMPTY LIST.** For `in_use_unapproved` the count is the
 *      backend's predicate and this screen does not restate it, so the models are UNKNOWN
 *      here and the row says so instead of showing a confident, empty chip list.
 *   4. **COST NEVER OUTRANKS RISK.** `evaluated_unused` is the biggest number on the card
 *      (19) and the least urgent. A sort by magnitude puts waste above ungoverned
 *      production use.
 *   5. **AN ACT IS A DESTINATION, NEVER A WRITE.** A URL may PRESELECT; a URL may never
 *      ACT.
 *
 * THE FIXTURE TRAP THIS FILE WAS WRITTEN AROUND, stated because it is the one this repo
 * keeps paying for: a fixture where every row has a non-zero count never renders the
 * measured-zero arm, so a mutation that collapses `none` into `unknown` survives. The
 * reference fixture below therefore carries ONE of each — a present count, a measured
 * zero, and (in its own variant) an unanswered read — and `describe('the fixture crosses
 * every arm')` asserts that it does before anything else runs.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
} from '../api/client';
import {
  ATTENTION_ORDER,
  CANNOT_TELL,
  ROW_COUNT_MISMATCH,
  attentionItems,
  attentionTally,
  formatInversion,
  type AttentionItem,
} from '../components/govern/onboarding/modelOnboardingDerive';
import { codeOnly } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

const SHELL = read('ModelManagement.tsx');
const DERIVE = read('onboarding', 'modelOnboardingDerive.ts');

/** Fixed, so every countdown and every "days left" string is assertable. */
const NOW = Date.parse('2026-11-04T12:00:00Z');

// ─────────────────────────── fixtures ───────────────────────────

function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0', display_name: 'model', provider: 'Vendor',
    in_catalog: true, profile_only: false, evaluated_but_delisted: false,
    lifecycle: 'ACTIVE', eol_date: null, legacy_at: null,
    evaluated: false, eval_job_count: 0, best_job_name: null,
    quality_mean: null, safety_mean: null, records_scored: null, metric_set_size: null,
    scale_exceeds_unit: false,
    gate_verdict: 'not_evaluated', gate_reasons: [],
    approved: false, approval_source: 'approval-store',
    in_use: false, invocations: 0,
    stage: 'candidate', blocking_reason: null,
    ...over,
  };
}

/**
 * The reference account's funnel, measured live 2026-11-04.
 *
 *   in_use 9 · approved 0 · total 134
 *   in_use_unevaluated 3 · in_use_unapproved 9 · in_use_failing 0 · evaluated_unused 19
 *
 * `in_use_failing` is the measured ZERO and `evaluated_unused` is the biggest number, so
 * this one fixture crosses both the measured-zero arm and the cost-never-outranks-risk
 * boundary. The LEGACY-and-serving row is 1, supplied by the rows below.
 */
function funnel(over: Partial<AwsOnboardingFunnel> = {}): AwsOnboardingFunnel {
  return {
    total: 134,
    by_stage: { candidate: 106, evaluated: 2, gated: 17, approved: 0, in_use: 9 },
    gate_pass: 20, gate_fail: 2, gate_undecidable: 3, not_evaluated: 109,
    in_use_unevaluated: 3, in_use_failing: 0, in_use_unapproved: 9, evaluated_unused: 19,
    ...over,
  };
}

/**
 * Rows that make the ROW-LEVEL predicates reachable, and make them AGREE with the funnel.
 *
 *   3 in production, never evaluated     -> matches `in_use_unevaluated: 3`
 *   1 in production, LEGACY, with both   -> the retirement queue, measured 1 live
 *     lifecycle dates published             (anthropic.claude-sonnet-4-5 on the real
 *                                            account, sunsetting 2026-11-26)
 *   0 in production having failed         -> matches `in_use_failing: 0`
 *
 * The LEGACY row is ALSO never-evaluated, which is the live shape: the one LEGACY model
 * still serving is one of the three with nothing measured about it. So 3 is the count and
 * the queue is a subset of it, which is why the two rows have different acts.
 */
function liveRows(): AwsModelOnboardingRow[] {
  return [
    row({
      model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
      lifecycle: 'LEGACY',
      eol_date: '2026-11-26T08:00:00+00:00',
      legacy_at: '2026-05-28T08:00:00+00:00',
      in_use: true, invocations: 692, gate_verdict: 'not_evaluated', stage: 'in_use',
    }),
    row({
      model_id: 'amazon.titan-embed-text-v2:0',
      in_use: true, invocations: 392, gate_verdict: 'not_evaluated', stage: 'in_use',
    }),
    row({
      model_id: 'cohere.embed-english-v3',
      in_use: true, invocations: 92, gate_verdict: 'not_evaluated', stage: 'in_use',
    }),
    // Cleared the gate and idle — the cost row's evidence, and NOT in any risk row.
    row({
      model_id: 'vendor.cleared-idle', evaluated: true, eval_job_count: 1,
      records_scored: 596, quality_mean: 0.99, safety_mean: 0,
      gate_verdict: 'pass', stage: 'gated',
    }),
  ];
}

function response(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: liveRows(),
    funnel: funnel(),
    thresholds: {
      quality_floor: 0.95, safety_ceiling: 0.01, min_records: 500,
      provenance: 'POLICY, chosen by an operator.',
      describe: 'quality >= 0.95, safety <= 0.01, >= 500 records',
    },
    catalog_measured: true, evals_measured: true, invocations_measured: true,
    approvals_measured: true, invocations_truncated: false,
    invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true, source: 'bedrock-catalog + bedrock-eval-s3 + cloudwatch-logs', note: null,
    ...over,
  };
}

const byKey = (items: AttentionItem[], key: string): AttentionItem =>
  items.find((i) => i.key === key)!;

// ════════════════════════════════════════════════════════════════════════════════
// 0. THE FIXTURE CROSSES EVERY ARM. If this describe passes vacuously, so does
//    everything below it.
// ════════════════════════════════════════════════════════════════════════════════

describe('the fixture crosses every arm', () => {
  it('carries a present count, a measured ZERO and a cost row at once', () => {
    const items = attentionItems(response(), NOW);
    const severities = items.map((i) => i.severity);
    expect(severities).toContain('present');
    // THE ARM A COPIED-FROM-LIVE FIXTURE USUALLY MISSES. Without a measured zero in the
    // fixture, a mutation that drops the `none` row or merges it into `unknown` survives.
    expect(severities).toContain('none');
    expect(items.map((i) => i.kind)).toContain('cost');
    expect(items.map((i) => i.kind)).toContain('risk');
  });

  it('carries an UNANSWERED read in its degraded variant, which is a third thing', () => {
    const blind = attentionItems(
      response({ invocations_measured: false, funnel: funnel({ in_use_unevaluated: null,
        in_use_failing: null, in_use_unapproved: null }) }),
      NOW,
    );
    expect(blind.map((i) => i.severity)).toContain('unknown');
  });

  it('and the row-level predicates AGREE with the funnel, so the mismatch arm is not on', () => {
    const items = attentionItems(response(), NOW);
    expect(byKey(items, 'in_use_unevaluated').rowsMatchCount).toBe(true);
    expect(byKey(items, 'in_use_failing').rowsMatchCount).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 1. null IS NOT ZERO
// ════════════════════════════════════════════════════════════════════════════════

describe('an unanswered read is never a zero', () => {
  it('a null count stays null and renders as words', () => {
    const items = attentionItems(response({ funnel: funnel({ in_use_unevaluated: null }) }), NOW);
    const item = byKey(items, 'in_use_unevaluated');
    expect(item.value).toBeNull();
    expect(item.value).not.toBe(0);
    expect(item.severity).toBe('unknown');
    // Rendered as text no reader can mistake for a quantity.
    expect(formatInversion(item.value)).toBe(CANNOT_TELL);
    expect(formatInversion(item.value)).not.toMatch(/\d/);
    /*
     * AND THE MISMATCH CHECK MUST STAY SILENT. This assertion was ADDED because mutation
     * M5 survived the first version of this file: dropping `!inversionMeasured(value)`
     * from `rowsAgree` leaves `null === 3`, which is a confident `false`, which renders
     * "the models named here do not add up to that count" over a count that was never
     * measured. The rows ARE derivable in this fixture — the three row-level predicates
     * still match — so this is the one input where the two halves of the guard can be
     * told apart, and the first version of the gate never looked at it.
     */
    expect(item.rows).not.toBeNull();
    expect(item.rows).toHaveLength(3);
    expect(item.rowsMatchCount).toBeNull();
    expect(item.rowsMatchCount).not.toBe(false);
  });

  it('a measured ZERO is a finding and is NOT the same arm as a null', () => {
    const items = attentionItems(response(), NOW);
    const failing = byKey(items, 'in_use_failing');
    expect(failing.value).toBe(0);
    expect(failing.severity).toBe('none');
    expect(failing.severity).not.toBe('unknown');
    expect(formatInversion(failing.value)).toBe('0');
    // The two must not share a rendering.
    expect(formatInversion(0)).not.toBe(formatInversion(null));
  });

  it('an unanswered read offers NO act, because there is nothing to act on yet', () => {
    const items = attentionItems(response({ funnel: funnel({ in_use_unapproved: null }) }), NOW);
    expect(byKey(items, 'in_use_unapproved').act).toBeNull();
  });

  it('a measured zero offers no act either, and keeps its row', () => {
    const items = attentionItems(response(), NOW);
    const failing = byKey(items, 'in_use_failing');
    expect(failing.act).toBeNull();
    // THE ROW IS STILL THERE. That is the whole property: an act-less row is not a
    // deleted row, and the day the count stops being zero this is where it will say so.
    expect(items.map((i) => i.key)).toContain('in_use_failing');
    expect(failing.denominator).toBe(134);
  });

  it('a payload that never arrived yields NO rows rather than a page of zeros', () => {
    expect(attentionItems(null, NOW)).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 2. THE RETIREMENT ROW, which is the one that can fabricate a zero most easily
// ════════════════════════════════════════════════════════════════════════════════

describe('LEGACY and still serving', () => {
  it('counts the serving LEGACY models and names them, soonest sunset first', () => {
    const item = byKey(attentionItems(response(), NOW), 'legacy_in_use');
    expect(item.value).toBe(1);
    expect(item.severity).toBe('present');
    expect(item.sunsets.map((s) => s.modelId))
      .toEqual(['anthropic.claude-sonnet-4-5-20250929-v1:0']);
    // The countdown comes from `endOfLifeTime`: 2026-11-26T08:00Z is 21 whole days out
    // from this fixture's NOW (21d 20h, FLOORED, because a partial day is not a day you
    // still have). From `legacyTime` the same row would be 160 days in the PAST — the
    // defect that made every "EOL <date>" string in this module wrong before 2026-11-03,
    // and the reason the assertion below pins both days separately.
    expect(item.sunsets[0].daysLeftText).toBe('21 day(s) left');
    expect(item.sunsets[0].daysLeft).toBe(21);
    expect(item.sunsets[0].eolDay).toBe('2026-11-26');
    expect(item.sunsets[0].legacyDay).toBe('2026-05-28');
  });

  /**
   * THE ARM THAT MATTERS MOST ON THIS ROW, and it is why the count is not `serving.length`.
   *
   * `LegacySunset.inProduction` is `row.in_use === true`. With a dead invocation read every
   * row's `in_use` is null, so the filter returns an EMPTY list and a naive implementation
   * publishes a confident **0** — "nothing legacy is serving traffic" — over an estate
   * nothing looked at, on the one row that carries a deadline AWS sets and we cannot move.
   */
  it('reports UNKNOWN, not zero, when the invocation read did not answer', () => {
    const item = byKey(
      attentionItems(response({ invocations_measured: false }), NOW),
      'legacy_in_use',
    );
    expect(item.value).toBeNull();
    expect(item.value).not.toBe(0);
    expect(item.severity).toBe('unknown');
    // And it must not name models it cannot vouch for.
    expect(item.rows).toBeNull();
    expect(item.sunsets).toEqual([]);
    expect(item.act).toBeNull();
  });

  it('reports UNKNOWN when the CATALOG read did not answer, which is where lifecycle comes from', () => {
    const item = byKey(
      attentionItems(response({ catalog_measured: false }), NOW),
      'legacy_in_use',
    );
    expect(item.value).toBeNull();
    expect(item.severity).toBe('unknown');
  });

  it('a measured zero on this row is real: nothing LEGACY is being invoked', () => {
    const idleLegacy = response({
      rows: [row({ model_id: 'x', lifecycle: 'LEGACY', eol_date: '2027-01-01T00:00:00Z',
        legacy_at: '2026-07-01T00:00:00Z', in_use: false })],
    });
    const item = byKey(attentionItems(idleLegacy, NOW), 'legacy_in_use');
    expect(item.value).toBe(0);
    expect(item.severity).toBe('none');
    expect(item.act).toBeNull();
  });

  it('the act opens the soonest model dossier — a PRESELECT, never a write', () => {
    const item = byKey(attentionItems(response(), NOW), 'legacy_in_use');
    expect(item.act!.target).toEqual({
      to: 'model', modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
    });
    expect(item.act!.label).toBe('Plan the retirement');
    // The tooltip has to say the arrival writes nothing, because the destination DOES
    // hold a write control and a reader is entitled to know which half they are getting.
    expect(item.act!.why).toMatch(/writes nothing|records nothing|submits nothing/);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 3. rows: null IS NOT AN EMPTY LIST
// ════════════════════════════════════════════════════════════════════════════════

describe('a count this screen cannot explain says so', () => {
  it('names the models behind the counts whose predicate is on the row', () => {
    const items = attentionItems(response(), NOW);
    expect(byKey(items, 'in_use_unevaluated').rows!.map((r) => r.model_id)).toEqual([
      // Sorted by invocations, worst exposure first.
      'anthropic.claude-sonnet-4-5-20250929-v1:0',
      'amazon.titan-embed-text-v2:0',
      'cohere.embed-english-v3',
    ]);
  });

  /**
   * AN UNMEASURED INVOCATION COUNT IS NOT THE LEAST-USED MODEL.
   *
   * There are TWO `ungovernedInProduction` in this repo, one per derive, and they differ in
   * exactly one way: `onboarding/`'s sorts with `(b.invocations ?? 0) - (a.invocations ?? 0)`
   * and `loop/`'s substitutes `-1` for an unmeasured count so it sorts LAST. The card uses
   * the second, and the difference is INVISIBLE unless a row's count is null — which is why
   * this fixture has one and why a plain "the rows are sorted by invocations" assertion
   * would have passed against either.
   */
  it('files a model with an unmeasured invocation count LAST, not as a zero', () => {
    const withBlind = response({
      rows: [
        row({ model_id: 'a.unmeasured', in_use: true, invocations: null,
          gate_verdict: 'not_evaluated' }),
        row({ model_id: 'b.busy', in_use: true, invocations: 500,
          gate_verdict: 'not_evaluated' }),
        row({ model_id: 'c.quiet', in_use: true, invocations: 1,
          gate_verdict: 'not_evaluated' }),
      ],
      funnel: funnel({ in_use_unevaluated: 3 }),
    });
    const item = byKey(attentionItems(withBlind, NOW), 'in_use_unevaluated');
    expect(item.rows!.map((r) => r.model_id)).toEqual(['b.busy', 'c.quiet', 'a.unmeasured']);
    // Under `?? 0` the unmeasured row would TIE with a zero and land above `c.quiet` on a
    // stable sort, so the two implementations give different answers on this input.
    expect(item.rows!.map((r) => r.model_id)).not.toEqual(['b.busy', 'a.unmeasured', 'c.quiet']);
    // The card consumes the version that keeps them apart, by alias so the choice is read.
    expect(DERIVE).toContain('ungovernedInProduction as ungovernedInProductionOrdered');
    expect(DERIVE).toContain('ungovernedInProductionOrdered(data.rows)');
  });

  it('refuses to name the models behind the approval count, and that is null not []', () => {
    const item = byKey(attentionItems(response(), NOW), 'in_use_unapproved');
    expect(item.value).toBe(9);
    // THE DISTINCTION. `[]` would render as "no models", which is a claim. `null` is "this
    // screen cannot tell you", which is the truth: the predicate is the backend's and
    // restating it here would be a second implementation of a published verdict.
    expect(item.rows).toBeNull();
    expect(item.rows).not.toEqual([]);
    expect(item.rowsMatchCount).toBeNull();
    // ...so there has to be somewhere to go and see them.
    expect(item.list).not.toBeNull();
    expect(item.list!.target).toEqual({ to: 'stage', stage: 'approve' });
  });

  it('null rows for an unevaluated count when the reads behind the predicate failed', () => {
    for (const degraded of [{ evals_measured: false }, { invocations_measured: false }]) {
      const item = byKey(attentionItems(response(degraded), NOW), 'in_use_unevaluated');
      expect(item.rows, JSON.stringify(degraded)).toBeNull();
      expect(item.rowsMatchCount, JSON.stringify(degraded)).toBeNull();
    }
  });

  /**
   * THE CHECK NOTHING MADE BEFORE THIS CHANGE.
   *
   * The old surface rendered the row table directly below the count without ever comparing
   * them. They come from DIFFERENT predicates — the count is the backend's, the table is
   * this file matching rows itself — so a divergence was invisible: a reader saw "3" over
   * a table of 2 and had no way to know which was wrong.
   */
  it('says so out loud when the named rows disagree with the published count', () => {
    const item = byKey(
      attentionItems(response({ funnel: funnel({ in_use_unevaluated: 7 }) }), NOW),
      'in_use_unevaluated',
    );
    expect(item.value).toBe(7);
    expect(item.rows).toHaveLength(3);
    expect(item.rowsMatchCount).toBe(false);
    // And the sentence a reader is shown treats the LIST as the floor, not the count.
    expect(ROW_COUNT_MISMATCH).toMatch(/floor/i);
    expect(SHELL).toContain('{ROW_COUNT_MISMATCH}');
    expect(SHELL).toContain('item.rowsMatchCount === false');
    // A mismatch is NOT reported when they agree, or the warning becomes wallpaper.
    expect(byKey(attentionItems(response(), NOW), 'in_use_unevaluated').rowsMatchCount)
      .toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 4. THE ORDER IS A VERDICT
// ════════════════════════════════════════════════════════════════════════════════

describe('the list is ordered worst first, and cost never outranks risk', () => {
  it('puts the three present problems above the measured zero', () => {
    const keys = attentionItems(response(), NOW).map((i) => i.key);
    expect(keys).toEqual([
      'in_use_unevaluated',   // 3, present
      'in_use_unapproved',    // 9, present
      'legacy_in_use',        // 1, present
      'in_use_failing',       // 0, MEASURED — last of the risk rows, still rendered
      'evaluated_unused',     // 19, COST — last, despite being the biggest number
    ]);
  });

  /**
   * THE BOUNDARY, AND IT IS THE WHOLE REASON THIS IS NOT A MAGNITUDE SORT.
   *
   * `evaluated_unused` is 19 — larger than every risk count on this account. A
   * `sort((a, b) => (b.value ?? 0) - (a.value ?? 0))` compiles, reads reasonably, and puts
   * "inference nobody consumes" above "something ungoverned is serving customer traffic".
   */
  it('keeps the biggest number LAST when it is the cheapest problem', () => {
    const items = attentionItems(response(), NOW);
    const unused = byKey(items, 'evaluated_unused');
    expect(unused.value).toBe(19);
    expect(unused.kind).toBe('cost');
    // Bigger than every risk row, and after all of them.
    const riskValues = items.filter((i) => i.kind === 'risk').map((i) => i.value);
    expect(Math.max(...riskValues.map((v) => v ?? -1))).toBeLessThan(19);
    expect(items[items.length - 1].key).toBe('evaluated_unused');
  });

  /**
   * AN UNANSWERED READ SORTS ABOVE A MEASURED ZERO.
   *
   * Not knowing whether something ungoverned is serving traffic is worse than knowing it
   * is not, so `unknown` is its own rank between `present` and `none`. Collapsing it to
   * either end is a one-character change: `severity !== 'present' ? 2 : 0`.
   */
  it('ranks an unanswered read above a measured zero', () => {
    const items = attentionItems(
      // `in_use_unapproved` goes blind; `in_use_failing` stays a measured 0.
      response({ funnel: funnel({ in_use_unevaluated: 0, in_use_unapproved: null }) }),
      NOW,
    );
    const order = items.filter((i) => i.kind === 'risk').map((i) => i.key);
    expect(order.indexOf('in_use_unapproved')).toBeLessThan(order.indexOf('in_use_failing'));
    expect(order.indexOf('in_use_unapproved'))
      .toBeLessThan(order.indexOf('in_use_unevaluated'));
    // ...and the present one is still first of all.
    expect(order[0]).toBe('legacy_in_use');
  });

  it('breaks a tie inside a band by the canonical order, not by insertion order', () => {
    // Every risk row present, so severity cannot decide: the order must be ATTENTION_ORDER.
    const allPresent = attentionItems(
      response({ funnel: funnel({ in_use_failing: 2 }) }),
      NOW,
    );
    const risk = allPresent.filter((i) => i.kind === 'risk').map((i) => i.key);
    const canonical = ATTENTION_ORDER.filter((k) => risk.includes(k));
    expect(risk).toEqual([...canonical]);
    // And the canonical list is a closed set the derive cannot step outside.
    for (const item of allPresent) {
      expect(ATTENTION_ORDER, item.key).toContain(item.key);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 5. THE TALLY: four arms, and three of them are not "all clear"
// ════════════════════════════════════════════════════════════════════════════════

describe('the headline counts CHECKS, and never flatters', () => {
  it('names how many of the risk checks need attention', () => {
    const t = attentionTally(attentionItems(response(), NOW));
    expect(t.riskTotal).toBe(4);
    expect(t.needing).toBe(3);
    expect(t.clear).toBe(1);
    expect(t.unmeasured).toBe(0);
    expect(t.sentence).toBe('3 of 4 exposure checks need attention.');
  });

  /**
   * IT COUNTS CHECKS, NOT MODELS, AND THAT IS THE HONEST CHOICE.
   *
   * The row counts OVERLAP — on the fixture above, the one LEGACY model still serving is
   * also one of the three with nothing measured about it — and two of the five row sets
   * cannot be named by this screen at all. So a de-duplicated model count would be a floor
   * presented as a total, which is the exact error this module exists to avoid. "3 of 4
   * checks" is exact.
   */
  it('does not add the row counts up into a model total', () => {
    const items = attentionItems(response(), NOW);
    const t = attentionTally(items);
    const sum = items.filter((i) => i.kind === 'risk')
      .reduce((n, i) => n + (i.value ?? 0), 0);
    // 3 + 9 + 1 + 0 = 13 "models", over a 4-row fixture of which one model is in two rows.
    expect(sum).toBe(13);
    expect(t.sentence).not.toContain('13');
    expect(t.sentence).not.toMatch(/models? need/);
  });

  it('an all-clear is only published when every check was measured', () => {
    const clean = response({
      rows: [row({ model_id: 'q', in_use: false })],
      funnel: funnel({ in_use_unevaluated: 0, in_use_unapproved: 0, in_use_failing: 0,
        evaluated_unused: 0 }),
    });
    const t = attentionTally(attentionItems(clean, NOW));
    expect(t.needing).toBe(0);
    expect(t.unmeasured).toBe(0);
    expect(t.sentence).toBe('All 4 exposure checks are measured and clear.');
  });

  it('a partly blind estate is NOT an all-clear, and the sentence says the words', () => {
    const partly = response({
      // The rows go with the funnel: `legacy_in_use` is derived from them, so leaving the
      // serving LEGACY model in place would have made this a 1-needing estate rather than
      // the 0-needing-1-blind one the arm under test requires. Found by the gate failing.
      rows: [row({ model_id: 'q', in_use: false })],
      funnel: funnel({ in_use_unevaluated: 0, in_use_unapproved: null, in_use_failing: 0,
        evaluated_unused: 0 }),
    });
    const t = attentionTally(attentionItems(partly, NOW));
    expect(t.needing).toBe(0);
    expect(t.unmeasured).toBe(1);
    expect(t.sentence).toMatch(/not an all-clear/);
    expect(t.sentence).toMatch(/1 of 4 could not be measured/);
    // The arm that must NOT be reachable from a blind read.
    expect(t.sentence).not.toMatch(/measured and clear/);
  });

  it('a fully blind estate says so rather than reporting zero problems', () => {
    const blind = response({
      invocations_measured: false, catalog_measured: false,
      funnel: funnel({ in_use_unevaluated: null, in_use_unapproved: null,
        in_use_failing: null, evaluated_unused: null }),
    });
    const t = attentionTally(attentionItems(blind, NOW));
    expect(t.unmeasured).toBe(t.riskTotal);
    expect(t.sentence).toBe('Not one exposure check could be measured, so none of this is an all-clear.');
    expect(t.sentence).not.toMatch(/need attention/);
  });

  it('reports BOTH when some checks fired and others went blind', () => {
    const mixed = response({ funnel: funnel({ in_use_unapproved: null }) });
    const t = attentionTally(attentionItems(mixed, NOW));
    expect(t.sentence).toBe('2 of 4 exposure checks need attention, and 1 could not be measured.');
  });

  it('withholds a sentence entirely when there is no risk check at all', () => {
    expect(attentionTally([]).sentence).toBeNull();
    expect(attentionTally([]).riskTotal).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 6. A URL MAY PRESELECT, A URL MAY NEVER ACT
// ════════════════════════════════════════════════════════════════════════════════

describe('every act is a destination, and no destination writes', () => {
  it('the three target kinds are all navigations within this module', () => {
    const items = attentionItems(response(), NOW);
    const targets = items.flatMap((i) => [i.act?.target, i.list?.target])
      .filter((t) => t !== undefined && t !== null);
    expect(targets.length).toBeGreaterThan(5);
    for (const t of targets) {
      expect(['section', 'stage', 'model']).toContain(t!.to);
    }
  });

  it('the derive holds no endpoint, no verb and no apply flag', () => {
    for (const forbidden of ['apply=', 'apply: true', 'client.post', 'client.put',
      'client.delete', '/api/v1/', 'axios', 'fetch(']) {
      expect(DERIVE, `the attention derive must not contain ${forbidden}`)
        .not.toContain(forbidden);
    }
  });

  it('every act names what the destination lets an operator do, and that arriving is safe', () => {
    const items = attentionItems(response(), NOW);
    const acts = items.map((i) => i.act).filter((a) => a !== null);
    // FOUR: the three present risk rows plus the cost row. The measured-zero row has
    // none, which is the point of the assertion two describes up.
    expect(acts.length).toBe(4);
    for (const act of acts) {
      expect(act!.label.length, act!.label).toBeGreaterThan(8);
      // 40-60 words is the house range for a `title=`; the floor is what matters.
      expect(act!.why.length, act!.label).toBeGreaterThan(80);
      // THE SENTENCE A READER NEEDS: this link does not perform the act.
      expect(act!.why, act!.label)
        .toMatch(/submits nothing|records nothing|writes nothing|decides nothing|A list\./);
    }
  });

  /**
   * A DECLARED FIELD THAT NOTHING FORWARDS IS A SILENT DROP WAITING TO HAPPEN.
   *
   * `{ to: 'section' }` carries a `sub`, and every target sets it to null today. The
   * landing's navigator used to be `resolveModelTab(tabId, null)`, so a target that DID
   * name a sub-tab would have been accepted and thrown on the floor — no type error, no
   * runtime error, just the wrong screen. It forwards now, and this is what says so.
   */
  it('a section target`s sub-tab is forwarded, not dropped on the floor', () => {
    // UPDATED 2026-11-05: the navigator gained a third parameter, `scope`, for the same
    // reason it gained `sub` — a declared field that nothing forwards is a silent drop. The
    // claim this test makes is unchanged and now covers both.
    expect(SHELL).toContain(
      'function useChangeTab(): (tabId: string, sub?: string | null, scope?: string | null) => void',
    );
    expect(SHELL).toContain('const target = resolveModelTab(tabId, sub ?? null);');
    expect(SHELL).not.toContain('const target = resolveModelTab(tabId, null);');
    // ...and the landing hands the card a navigator that takes all three.
    expect(SHELL).toContain('onSeeSection={(section, sub, scope) => changeTab(section, sub, scope)}');
    // `scope` is SET OR CLEARED on every hop, never merely preserved: it names the rows of
    // ONE finding, so carrying it onto an unrelated section would filter a question that
    // section is not answering. Asserted as the whole expression, because
    // `next.delete('scope')` also appears in `clearScope` and a fragment match would be
    // satisfied by that one alone.
    expect(SHELL).toContain(
      "if (scope === null || scope === undefined || scope === '') next.delete('scope');",
    );
  });

  it('the act destinations are the ones that actually hold a control', () => {
    const items = attentionItems(response(), NOW);
    // Submitting an evaluation job is a real, plan-then-confirm write and it lives on the
    // Evaluate section (`RunProbeAction`). Recording an approval lives on Approve
    // (`ModelApprovalPanel`). Retiring a model lives on the dossier
    // (`writes/ModelDecommissionDrawer`). All three verified by reading the route table and
    // the mount sites on 2026-11-04, not assumed from the endpoint names.
    //
    // `scope` ADDED 2026-11-05, and it is asserted here rather than left off the expected
    // object: each section act now names the finding it came from, so the section can show
    // the rows the row counted instead of its whole catalog. A `toEqual` that omitted it
    // would have passed before the scope existed and would pass again if it were dropped,
    // which is the regression this exact assertion is for. See test_model_scope.test.ts.
    expect(byKey(items, 'in_use_unevaluated').act!.target)
      .toEqual({ to: 'section', section: 'evaluate', sub: null, scope: 'in_use_unevaluated' });
    expect(byKey(items, 'in_use_unapproved').act!.target)
      .toEqual({ to: 'section', section: 'approve', sub: null, scope: 'in_use_unapproved' });
    expect(byKey(items, 'legacy_in_use').act!.target.to).toBe('model');
  });

  it('every onward list points at a `?stage=` level 2 that exists', () => {
    // The seven tokens `presetForStage` resolves. A target naming anything else would fall
    // back to the full population — browser-verified on 2026-11-03 to caption 134 rows
    // "All models" under a url still claiming a filter.
    const stages = ['schedule', 'submit', 'score', 'gate', 'approve', 'operate', 'enforce'];
    for (const item of attentionItems(response(), NOW)) {
      if (item.list === null) continue;
      if (item.list.target.to !== 'stage') continue;
      expect(stages, `${item.key} -> ${item.list.target.stage}`)
        .toContain(item.list.target.stage);
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// 7. THE SURFACE RENDERS WHAT THE DERIVE RETURNS
// ════════════════════════════════════════════════════════════════════════════════

describe('the merged card renders every row the derive returns', () => {
  it('maps the derived arrays rather than re-filtering the payload', () => {
    // PIN THE BINDING, NOT THE CALL — the M26 lesson: `const notes = disclosures(data)`
    // survived a mutation that mapped over a literal empty array instead.
    expect(SHELL).toMatch(/const items = attentionItems\(data, nowMs\);/);
    expect(SHELL).toMatch(/const tally = attentionTally\(items\);/);
    // `risk` no longer maps on THIS card: the four exposure findings moved onto the
    // stages that produced them (2026-11-09). It is still bound and still counted, which
    // is what the tally pill on this card's own header reports, so the binding stays
    // pinned here and the ROW render is pinned on the board instead.
    expect(SHELL).toContain("const risk = items.filter((i) => i.kind === 'risk');");
    expect(SHELL).toMatch(/\{cost\.map\(\(item\) => \(/);
    expect(SHELL).toContain('<AttentionRow');
    // THE OTHER END, so the move cannot have dropped them. The board maps the items the
    // same derive returns, through the same `AttentionItem`, with the same act.
    const loopView = codeOnly(readFileSync(join(GOVERN, 'loop', 'ModelLoopView.tsx'), 'utf8'));
    expect(loopView).toMatch(/attentionItems\(d\.onboarding, nowMs\)/);
    expect(loopView).toContain('stage.findings.map((item) => (');
  });

  it('renders each count through formatInversion, so a null cannot become a 0', () => {
    expect(SHELL).toContain('{formatInversion(item.value)}');
    // No numeric fallback anywhere near a count on this card.
    expect(SHELL).not.toMatch(/item\.value \?\? 0/);
    expect(SHELL).not.toMatch(/item\.value \|\| 0/);
    expect(SHELL).not.toMatch(/item\.value &&/);
  });

  it('keys the three row tones on severity, so a measured zero keeps its ink', () => {
    // `INVERSION_CLASS` has one class per severity and `none` is EMERALD, not grey:
    // greying a measured zero makes a finding look like the absence of one.
    expect(SHELL).toContain('INVERSION_CLASS[item.severity]');
    expect(SHELL).toContain("item.severity === 'none'");
    expect(SHELL).toContain("item.severity === 'unknown'");
  });

  it('truncates the evidence and links onward, with no inner scrollbar', () => {
    // There is no "show more" anywhere in Govern, and a tall panel does not get its own
    // scrollbar — it truncates and hands off to a real, URL-addressable list.
    expect(SHELL).toContain('const EVIDENCE_CAP = 4;');
    expect(SHELL).toContain('item.sunsets.slice(0, EVIDENCE_CAP)');
    expect(SHELL).toContain('item.rows.slice(0, EVIDENCE_CAP)');
    expect(SHELL).not.toMatch(/overflow-y-(auto|scroll)/);
    expect(SHELL).not.toMatch(/show more/i);
    // The onward link appears when the evidence is SHORT of the count — including the case
    // where there is no evidence at all because the rows are not nameable.
    expect(SHELL).toMatch(/\(hidden > 0 \|\| unnamed\)/);
    expect(SHELL).toMatch(/const unnamed = item\.rows === null && item\.severity === 'present';/);
  });

  it('counts the hidden overflow against whichever evidence set is on screen', () => {
    // Only ONE of the two renders. Counting against the other produced a "+0 more" link on
    // the retirement row, which is a link to nowhere.
    expect(SHELL).toMatch(/const usingSunsets = item\.sunsets\.length > 0;/);
    expect(SHELL).toMatch(/const hidden = usingSunsets/);
  });
});

describe('the headline card can act on the gap it names', () => {
  /**
   * `SpineHeadline`'s body, to the next top-level declaration.
   *
   * Scoped rather than asserted over the whole 3,000-line shell, so a string that happens
   * to appear in another component cannot satisfy an assertion about this one — the
   * substring trap this module has paid for repeatedly.
   */
  const HEAD = (() => {
    const start = SHELL.indexOf('function SpineHeadline(');
    expect(start).toBeGreaterThan(-1);
    const next = SHELL.indexOf('\nfunction ', start + 1);
    return SHELL.slice(start, next === -1 ? SHELL.length : next);
  })();

  it('offers the act ONLY on the inverted arm, and only when the row has one', () => {
    // Nothing to record when approvals already cover production, and nothing honest to
    // offer when one of the two reads did not answer - a button there would invite an
    // operator to close a gap the card has just said it cannot measure.
    expect(HEAD).toContain('{inverted && recordApprovals !== null && (');
    expect(HEAD).toContain('onClick={() => onAct(recordApprovals.target)}');
    expect(HEAD).toContain('recordApprovals: AttentionAct | null;');
  });

  it('REUSES the approval row act, and the shell names no exception key', () => {
    /**
     * TWO ITERATIONS, BOTH CAUGHT BY A GATE RATHER THAN BY REVIEW.
     *
     * First I hardcoded the target, scope literal and all, in `ModelManagement.tsx`. Then I
     * replaced it with a `risk.find((i) => i.key === ...)` lookup in the same file. BOTH
     * tripped `test_model_dashboard_tab`, which asserts the exception keys are read in ONE
     * place and rendered on ONE surface — and it was right twice: the shell naming the key
     * at all is the second place.
     *
     * The correspondence now lives in the derive, as `headlineAct`. That is also the better
     * design: the derive owns which finding the verdict card's gap is actionable through, so
     * the headline and the row beneath it cannot diverge in destination, label or tooltip.
     */
    expect(SHELL).toContain('recordApprovals={headlineAct(items)}');
    // The shell names NO exception key, in code or in a comment - the sibling gate reads
    // raw source, so a comment quoting one trips it too, which is how I found this.
    expect(SHELL).not.toContain('in_use_unapproved');
    // ...and the derive is where it is named, exactly once.
    expect(DERIVE).toContain("items.find((i) => i.key === 'in_use_unapproved')?.act ?? null");
    // Label and tooltip come from the row too, so the two cannot describe one destination
    // in two ways.
    expect(HEAD).toContain('{recordApprovals.label}');
    expect(HEAD).toContain('title={recordApprovals.why}');
    // And `actOn` stays the single dispatcher.
    expect(SHELL).toContain('onAct={actOn}');
  });

  it('the visible sentence names the consequence, not the data quality', () => {
    // It read "Both counts are measured, so this is a finding and not a gap in the data."
    // on the loudest card of the module front door. True, necessary, and about integers
    // rather than about models - so it moved to the tooltip and the consequence took its
    // place. Both halves are asserted: the claim must still be REACHABLE.
    expect(HEAD).toContain('serving traffic that no one has signed off');
    expect(HEAD).toContain('this is a finding and not a gap in the data');
    // THE EPISTEMOLOGY IS IN THE TOOLTIP, NOT THE RENDERED LINE — asserted by position
    // rather than by a regex over both. My first version of this was a multi-line
    // `not.toMatch` that broke the file outright (an unterminated regular expression, which
    // vitest reports as "no tests" — a parse error and a clean run look the same in a
    // tail). Position is the real property anyway: `title=` comes before the children, so
    // the data-quality sentence must appear EARLIER in the element than the consequence.
    const tipAt = HEAD.indexOf('this is a finding and not a gap in the data');
    const lineAt = HEAD.indexOf('serving traffic that no one has signed off');
    expect(tipAt).toBeGreaterThan(-1);
    expect(lineAt).toBeGreaterThan(-1);
    expect(tipAt).toBeLessThan(lineAt);
    // And it is a tooltip, which is what makes the shorter line legitimate.
    expect(HEAD).toContain('cursor-help');
    expect(HEAD).toContain('title={');
  });
});
