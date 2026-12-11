/**
 * SPEND × GOVERNANCE STATE — the join this module is for.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS IS THE DASHBOARD'S CENTREPIECE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Both halves were already on the wire and neither had ever been joined. `/govern/cost/
 * by-model` knows what each model COSTS; `/govern/models/onboarding` knows whether each one
 * was evaluated, gated and approved. Separately they are a finance report and a compliance
 * report. Together they answer the only question a FinOps/GRC dashboard exists to answer:
 * HOW MUCH ARE WE SPENDING ON MODELS NOBODY SIGNED OFF?
 *
 * Measured live 2026-11-10 over the 2026-06-01→2026-12-01 window: $26,786.97 of model
 * spend, **100% of it on models with no recorded approval**, and $18,158.37 (67.8%) on
 * models that were never evaluated at all. The single largest line is Claude Fable 5 at
 * $15,102.20, sitting at stage `candidate`.
 *
 * ── PER-MODEL COST IS GENUINELY MEASURED HERE, AND AN EARLIER NOTE OF MINE SAID OTHERWISE ──
 * SUPERSEDED: I had written that no per-model split can be measured because "a Bedrock
 * InvokeModel call is not a tagged resource". The premise is true and the conclusion does
 * not follow. That rule is about per-AGENT attribution, where the agent genuinely is not a
 * resource and any split is pro-rata. The MODEL is encoded by AWS itself in the Cost
 * Explorer `USAGE_TYPE` dimension (`USE1-Claude4.5Sonnet-input-tokens-…`), which is what
 * `_fetch_by_model` groups by — a published AWS dimension, not a derivation. So this renders
 * under a Live badge, and the earlier caveat does not transfer.
 *
 * The real weakness is narrower and is published instead: the model NAME is PARSED out of
 * that usage type by `_model_from_usage_type`, so a SKU matching neither known format falls
 * through to its raw string and will not join.
 *
 * ── THE TWO WINDOWS DO NOT MATCH, AND THAT IS NOT A DEFECT ────────────────────────────────
 * Cost covers six months. The spine's `in_use` comes from invocation metrics over roughly
 * the last 30 days. So a model can honestly be the biggest spender AND `in_use: false` —
 * Claude Fable 5 is exactly that today. Both are correct; presenting them side by side
 * without saying so is what would make it a lie, which is why `windowMismatch` exists and
 * every consumer renders it.
 *
 * ── UNMATCHED ROWS ARE PUBLISHED, NEVER DROPPED ───────────────────────────────────────────
 * A cost row that joins to no model is spend on something the governed list does not
 * contain, which is a FINDING rather than noise — and silently dropping it would understate
 * the total. This repo has the scar: a headline count once iterated the catalog instead of
 * the response, so a catalog omission deleted a row from the numerator AND the denominator
 * at once. `unmatched` is therefore its own bucket with its own amount.
 *
 * `Guardrails` is the one deliberate exclusion. Cost Explorer meters guardrail invocations
 * under their own usage type and the backend buckets them as `Guardrails` on purpose; it is
 * not a model, so it is held out of the model total and reported separately rather than
 * being counted as unmatched spend.
 */

import type { AwsCostByModel, AwsModelOnboardingRow } from '../../../api/client';

/** The literal bucket the backend uses for guardrail usage types. Not a model. */
export const GUARDRAIL_BUCKET = 'Guardrails';

/** One cost row, joined to its governance state. */
export interface SpendRow {
  /** The name Cost Explorer's usage type parsed to. The join key. */
  model: string;
  amount: number;
  /** Null when no model in the spine carries this display name. */
  spine: AwsModelOnboardingRow | null;
  /**
   * WHY this row is a concern, worst first, or null when it is fully governed.
   * Derived from the spine row; always null when `spine` is null (an unmatched row's
   * concern is that it is unmatched, which is a different bucket).
   */
  concern: 'unmatched' | 'not_evaluated' | 'gate_failing' | 'not_approved' | null;
}

export interface SpendUnderGovernance {
  /** Every cost row except the guardrail bucket, descending by amount. */
  rows: SpendRow[];
  /** Model spend only — guardrails excluded. The denominator for every share below. */
  total: number;
  /** Spend on models with no recorded approval decision. */
  notApproved: number;
  /** Spend on models that were never evaluated. A subset of `notApproved` in practice. */
  notEvaluated: number;
  /** Spend on models whose gate verdict is a MEASURED fail. Not the unmeasured ones. */
  gateFailing: number;
  /** Spend that joined to no model in the governed list. */
  unmatched: number;
  /** The guardrail bucket, reported rather than hidden. Not part of `total`. */
  guardrails: number;
  /** Cost Explorer's own window, passed through verbatim. */
  periodStart: string;
  periodEnd: string;
  /**
   * TRUE whenever both sides answered, because the windows genuinely differ (cost is
   * months, `in_use` is ~30 days of metrics). A constant today, and a field rather than a
   * hardcoded string in the component so that a future aligned-window read can turn it off
   * in one place.
   */
  windowMismatch: boolean;
}

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE THREE TILES FILTER THIS LIST, AND `concern` IS THE WRONG KEY TO FILTER IT WITH
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * ── WHY THE FILTER IS ON THE CARD AND NOT IN THE URL ──────────────────────────────────────
 * The tiles used to navigate, and briefly carried a `scope` of `in_use_failing`. That was
 * removed because the scope's rows (`failingInProduction` — in production AND failing) are
 * NOT the rows `gateFailing` was summed over (every model with a failing verdict that has
 * spend). A new scope key cannot fix it either: `scopeRows(key, rows)` is handed the model
 * rows ALONE and has no cost data, so a spend-weighted scope could only ever render a
 * SUPERSET of the models the amount came from. A url claiming a filter it does not apply is
 * the `?stage=gated` defect this module has already fixed once.
 *
 * Filtering the list ON THE CARD is exact BY CONSTRUCTION, because these rows are the very
 * set each tile summed over. Nothing is inferred, nothing is re-fetched, and no second
 * surface has to agree.
 *
 * ── AND WHY NOT FILTER ON `SpendRow.concern` ──────────────────────────────────────────────
 * Because the three tallies OVERLAP and `concern` does not. `concern` is one row's single
 * WORST problem (`rowConcern`: never-evaluated outranks a failing gate outranks a missing
 * approval), so a never-evaluated row reads `not_evaluated` and nothing else — while that
 * same row's dollars are counted in BOTH `notEvaluated` and `notApproved`, which is
 * deliberate and is what the independent-tallies note in the join below is about.
 *
 * So `rows.filter(r => r.concern === 'not_approved')` returns a strict SUBSET of the rows
 * behind the amount on that tile, and the list would not add up to the number that revealed
 * it. That is a quiet UNDERSTATEMENT of exposure, it is the easy mistake here, and it is
 * what the summing gate in `test_dashboard_spend_join.test.ts` exists to catch.
 *
 * ── ONE DEFINITION PER QUESTION, CALLED BY EVERY CONSUMER ─────────────────────────────────
 * The tally loop in `spendUnderGovernance`, `rowConcern` and `spendRowsMatching` all CALL
 * these three predicates rather than restating `approved !== true` a third time. That makes
 * the summing property structural rather than a coincidence two copies have to maintain —
 * and the gate asserts the sharing as well as the sum, because shared code that drifts back
 * into two copies still satisfies a value assertion on the day it is written.
 */
export const SPEND_FILTERS = ['not_approved', 'not_evaluated', 'gate_failing'] as const;

/** The tile a reader can filter by. Deliberately NOT `SpendRow['concern']` — see above. */
export type SpendFilterKey = (typeof SPEND_FILTERS)[number];

/**
 * The question each tile asks, answered from the joined model row.
 *
 * `!== true` rather than `=== false` in two of the three, on purpose: these fields carry a
 * read that may not have happened, and an absent answer must read as "no evidence on
 * record", never as "fine".
 */
export const SPEND_FILTER_PREDICATE: Record<
  SpendFilterKey, (spine: AwsModelOnboardingRow) => boolean
> = {
  not_approved: (spine) => spine.approved !== true,
  not_evaluated: (spine) => spine.evaluated !== true,
  // MEASURED fail only. UNMEASURED IS NOT FAIL — this module's oldest rule, and the place
  // it is easiest to break is a predicate reading `gate_verdict !== 'pass'`.
  gate_failing: (spine) => spine.gate_verdict === 'fail',
};

/**
 * The rows one tile was summed over: joined to a model, and answering that tile's question.
 *
 * UNMATCHED ROWS MATCH NO TILE, because they are in none of the three tallies — the join
 * reaches them in the `unmatched` arm and never in the three `if`s. Including them here
 * would make a filtered list add up to MORE than the tile that opened it.
 */
export function spendRowsMatching(key: SpendFilterKey, rows: SpendRow[]): SpendRow[] {
  const asks = SPEND_FILTER_PREDICATE[key];
  return rows.filter((r) => r.spine !== null && asks(r.spine));
}

/**
 * The published amount per tile, as a TOTAL record — so a fourth tile cannot be added
 * without deciding which number it publishes, and cannot publish an invented field. Three
 * KPI tiles one card up read `funnel.operated`, `funnel.cleared` and `funnel.approved`,
 * none of which existed, and rendered "not measured" over a read that had succeeded.
 */
export function spendTallies(joined: SpendUnderGovernance): Record<SpendFilterKey, number> {
  return {
    not_approved: joined.notApproved,
    not_evaluated: joined.notEvaluated,
    gate_failing: joined.gateFailing,
  };
}

/** Rounded the way the tallies are, so a filtered sum is comparable to a published one. */
export function sumSpend(rows: SpendRow[]): number {
  return round2(rows.reduce((t, r) => t + r.amount, 0));
}

/**
 * WHAT THE LIST RENDERS, AND EVERYTHING IT HAS TO SAY ABOUT WHAT IT IS NOT RENDERING.
 *
 * A derived view rather than a `slice` at the render site, because the honest version of a
 * filtered list is four numbers and not one: a reader who sees three rows where there were
 * fifteen must be able to tell "the other twelve do not match" from "the other twelve are
 * gone" from "the other twelve match and did not fit".
 *
 * `hidden` and `capped` are therefore SEPARATE fields for two genuinely different causes.
 * Collapsing them is how "3 of 15" ends up on screen over the top 8 of a 14-row match.
 */
export interface SpendListView {
  /** The rows on screen: the filter applies to ALL rows first, THEN the cap. */
  visible: SpendRow[];
  /** How many rows the filter matched, BEFORE the cap. The filtered denominator. */
  matched: number;
  /** Every row with model spend, filtered or not. The denominator that never moves. */
  overall: number;
  /** Rows the FILTER holds back. A measured 0 when every row matches, not an absence. */
  hidden: number;
  /** Rows the CAP holds back. A different cause from `hidden` and reported separately. */
  capped: number;
  /**
   * The smallest amount on screen — what the capped rows sit below.
   *
   * NULL WHEN NOTHING IS CAPPED, never 0: "models with spend below $0" is a false statement
   * about an estate whose rows all fit, and it is the kind of zero this module bans.
   */
  capThreshold: number | null;
  /** TRUE when there is nothing to render, so the list can say "none" instead of going blank. */
  none: boolean;
}

export function spendListView(
  rows: SpendRow[],
  filter: SpendFilterKey | null,
  max: number,
): SpendListView {
  const matching = filter === null ? rows : spendRowsMatching(filter, rows);
  const visible = matching.slice(0, max);
  const capped = matching.length - visible.length;
  const smallest = visible.length === 0 ? null : visible[visible.length - 1];
  return {
    visible,
    matched: matching.length,
    overall: rows.length,
    hidden: rows.length - matching.length,
    capped,
    capThreshold: capped > 0 && smallest !== null ? smallest.amount : null,
    none: visible.length === 0,
  };
}

/**
 * Share of `total`, as a percentage, or null when there is nothing to divide by.
 *
 * NULL ON A ZERO DENOMINATOR, never 0. `0 / 0` is `NaN` in JS and `NaN.toFixed(1)` is the
 * string "NaN", which renders. A "0.0% of spend is unapproved" caption over an estate whose
 * spend could not be read is the most flattering possible lie.
 */
export function shareOfTotal(part: number, total: number): number | null {
  if (total <= 0) return null;
  return (part / total) * 100;
}

/**
 * Worst concern for one joined row, or null if nothing is wrong with it.
 *
 * ORDER IS THE POINT and it is not alphabetical: never-evaluated outranks a failing gate,
 * which outranks a missing approval. A model with no evidence at all is a worse position
 * than one with evidence that came back bad, because the second is a decision someone can
 * make and the first is not.
 *
 * `gate_verdict` is consulted for a MEASURED fail only. UNMEASURED IS NOT FAIL: a
 * `not_evaluated` or `undecidable` verdict is reported as its own state by the first arm or
 * left to the approval arm, never folded into the failure count.
 *
 * CALLS `SPEND_FILTER_PREDICATE`, so the three questions are defined once in this file and
 * the badge on a row cannot disagree with the tile that revealed it. Only the PRECEDENCE
 * lives here — which is the one thing this function adds, and the one thing a tile must not
 * use, since a tile counts every row that answers its question and not just the rows for
 * which it is the worst answer.
 */
export function rowConcern(spine: AwsModelOnboardingRow | null): SpendRow['concern'] {
  if (spine === null) return 'unmatched';
  if (SPEND_FILTER_PREDICATE.not_evaluated(spine)) return 'not_evaluated';
  if (SPEND_FILTER_PREDICATE.gate_failing(spine)) return 'gate_failing';
  if (SPEND_FILTER_PREDICATE.not_approved(spine)) return 'not_approved';
  return null;
}

/**
 * Join the cost breakdown to the model spine.
 *
 * JOINS ON `display_name`, which is what makes it work AND is its one fragility. The
 * backend's `_model_from_usage_type` normalises both AWS usage-type formats to Bedrock's own
 * catalog display name specifically so this key lines up. Verified against live data rather
 * than taken from that docstring: 14 of 16 rows matched, the two that did not being
 * `Guardrails` (held out by design) and `Claude Sonnet 4` (real spend, no catalog row — the
 * unmatched bucket doing its job on its first run).
 */
export function spendUnderGovernance(
  cost: { by_model: AwsCostByModel[]; period_start: string; period_end: string },
  spineRows: AwsModelOnboardingRow[],
): SpendUnderGovernance {
  const byName = new Map<string, AwsModelOnboardingRow>();
  for (const r of spineRows) byName.set(r.display_name, r);

  let total = 0;
  let notApproved = 0;
  let notEvaluated = 0;
  let gateFailing = 0;
  let unmatched = 0;
  let guardrails = 0;
  const rows: SpendRow[] = [];

  for (const c of cost.by_model) {
    if (c.model === GUARDRAIL_BUCKET) {
      guardrails += c.amount;
      continue;
    }
    const spine = byName.get(c.model) ?? null;
    total += c.amount;
    if (spine === null) {
      unmatched += c.amount;
    } else {
      // These three are INDEPENDENT tallies, not a partition: a never-evaluated model is
      // also unapproved and belongs in both. They are rendered as separate shares of the
      // same total rather than as segments of one bar, which would imply they sum.
      //
      // EACH ONE CALLS THE PREDICATE A TILE FILTERS WITH, so the amount published on a tile
      // and the rows a click reveals are the same question asked once. Inlining
      // `spine.approved !== true` back into this loop is the drift the sharing gate exists
      // to catch: two copies agree on the day they are written and nothing keeps them so.
      if (SPEND_FILTER_PREDICATE.not_approved(spine)) notApproved += c.amount;
      if (SPEND_FILTER_PREDICATE.not_evaluated(spine)) notEvaluated += c.amount;
      if (SPEND_FILTER_PREDICATE.gate_failing(spine)) gateFailing += c.amount;
    }
    rows.push({ model: c.model, amount: c.amount, spine, concern: rowConcern(spine) });
  }

  rows.sort((a, b) => b.amount - a.amount);

  return {
    rows,
    total: round2(total),
    notApproved: round2(notApproved),
    notEvaluated: round2(notEvaluated),
    gateFailing: round2(gateFailing),
    unmatched: round2(unmatched),
    guardrails: round2(guardrails),
    periodStart: cost.period_start,
    periodEnd: cost.period_end,
    windowMismatch: true,
  };
}

/** Two decimals, so a sum of rounded cents does not render fourteen digits of float noise. */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
