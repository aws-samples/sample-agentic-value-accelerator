/**
 * Pure derivations over the model onboarding payload.
 *
 * Extracted from the components so the honesty rules are VALUE-ASSERTABLE: none of them
 * is visible to `tsc`, because `count ?? 0`, `count || 0` and `if (count)` are all
 * perfectly typed and all three destroy the distinction this feature rests on.
 *
 * THE ONE RULE. An inversion of `null` means A READ FAILED, not "zero found". Rendering
 * it as 0 would publish "no ungoverned production use" at precisely the moment the system
 * lost the ability to see any — the reassuring answer and the broken answer would be
 * pixel-identical. `formatInversion` therefore has no numeric fallback at all.
 *
 * WHERE THE FUNNEL WENT, and why `stageCounts` is no longer here (2026-11-03).
 * ---------------------------------------------------------------------------
 * `funnel.by_stage` is a DISJOINT histogram: every model is counted once, at the furthest
 * rung it has evidence for, and the five buckets sum to `funnel.total`. The Pipeline tab
 * publishes the CUMULATIVE reading of the same rungs — how many models ever reached each
 * one. Both are correct and they are different numbers, and until this commit the Dashboard
 * tab drew `by_stage` as a five-rung funnel using the SAME five labels the Pipeline tab
 * uses for the cumulative reading. Measured on this account at 12:40 on 2026-11-03 via
 * `GET /api/v1/govern/models/onboarding`: disjoint said 106 candidates / 2 evaluated /
 * 17 cleared, cumulative said 134 / 25 / 20. Three of five rungs disagreed on one screen.
 *
 * The funnel shape now exists ONCE, on the Pipeline tab (`loop/ModelLoopView.tsx`), so
 * `STAGE_ORDER` and `stageCounts` were deleted rather than left compiling: a funnel
 * derivation with no renderer is an invitation to draw a second funnel. `STAGE_LABEL`
 * stays — `dossier/ModelList.tsx` labels individual rows with it, which is a per-row
 * statement and cannot contradict a total. The ladder itself lives in
 * `loop/useModelControlLoop.SPINE_STAGES`.
 *
 * Gated by src/tests/test_model_onboarding_derive.test.ts.
 * Backend half: backend/tests/test_model_onboarding_gate.py (27 mutations, 27 killed).
 */

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
  GateVerdict,
  OnboardingStage,
} from '../../../api/client';
// The three exception counts and the sunset queue, CONSUMED rather than recomputed.
//
// `attentionItems` below is the one merged list the overview renders, and it is assembled
// from functions that already exist and are already value-gated: a second local reading of
// `funnel.in_use_unevaluated` here would agree on the day it was written and then drift,
// which is the defect that put the same question on two cards in the first place. This
// import direction is safe — `loop/modelLoopDerive.ts` imports nothing from this directory.
import {
  inversions,
  legacySunsets,
  // THE LOOP DERIVE'S `ungovernedInProduction`, NOT THIS FILE'S, AND THE TWO ARE NOT
  // INTERCHANGEABLE. This file has had a copy since before the loop existed and it sorts
  // with `(b.invocations ?? 0) - (a.invocations ?? 0)`, which files a model whose
  // invocation count did not parse alongside a model measured at zero. The loop's version
  // uses `-1` for an unmeasured count so it sorts LAST and is distinguishable, which is
  // the right answer for a list of models in production: an unmeasured row is not the
  // least-used one, it is an unmeasured one. The order here is the order of the chips a
  // reader sees, so the card uses the version that keeps them apart. Both copies stay --
  // each is pinned by its own gate -- and `test_model_attention_derive` asserts WHICH one
  // the card gets, because the difference is invisible unless a row has a null count.
  ungovernedInProduction as ungovernedInProductionOrdered,
  type InversionView,
  type LegacySunset,
} from '../loop/modelLoopDerive';

/** Rendered for an inversion whose read did not answer. Never "0". */
export const CANNOT_TELL = 'cannot tell';

export const STAGE_LABEL: Record<OnboardingStage, string> = {
  candidate: 'Candidate',
  evaluated: 'Evaluated',
  gated: 'Cleared gate',
  approved: 'Approved',
  in_use: 'In production',
};

export const VERDICT_LABEL: Record<GateVerdict, string> = {
  pass: 'Cleared',
  fail: 'Failed',
  undecidable: 'Cannot judge',
  not_evaluated: 'Not evaluated',
};

/**
 * Colour for a gate verdict.
 *
 * `not_evaluated` and `undecidable` are deliberately NEUTRAL, not red. Red would say
 * "this model is bad"; the truth is "nobody has measured it" and "the threshold does not
 * apply to it". Only a measured miss earns red.
 */
export const VERDICT_CLASS: Record<GateVerdict, string> = {
  pass: 'bg-emerald-100 text-emerald-700',
  fail: 'bg-rose-100 text-rose-700',
  undecidable: 'bg-slate-100 text-slate-600',
  not_evaluated: 'bg-amber-50 text-amber-700',
};

/**
 * Format a funnel inversion. There is NO numeric fallback on purpose.
 *
 * `0` is a real, good finding and must render as "0". `null`/`undefined` means a read
 * failed and must render as text a reader cannot mistake for a count.
 */
export function formatInversion(value: number | null | undefined): string {
  if (value === null || value === undefined) return CANNOT_TELL;
  return String(value);
}

/** True when this inversion is a real measured number (including a real 0). */
export function inversionMeasured(value: number | null | undefined): boolean {
  return value !== null && value !== undefined;
}

/**
 * Severity of an inversion, for ordering and colour. A `null` is NOT the least severe —
 * not knowing whether you have ungoverned production use is its own problem — so it maps
 * to a distinct 'unknown' rather than collapsing into 'none'.
 */
export function inversionSeverity(
  value: number | null | undefined,
): 'unknown' | 'none' | 'present' {
  if (!inversionMeasured(value)) return 'unknown';
  return (value as number) > 0 ? 'present' : 'none';
}

/**
 * The coverage line. Publishes the denominator and names what was never evaluated,
 * because `gate_pass` alone would read as the whole story.
 */
export function gateCoverageLine(funnel: AwsOnboardingFunnel): string {
  const measured = funnel.gate_pass + funnel.gate_fail + funnel.gate_undecidable;
  return (
    `${measured} of ${funnel.total} model(s) have a gate verdict · ` +
    `${funnel.not_evaluated} never evaluated`
  );
}

/**
 * Rows that are in production WITHOUT a completed evaluation — ungoverned production use.
 *
 * Keyed on `in_use === true`, never truthiness, because `in_use` is `boolean | null` and
 * a null must not be read as either value.
 */
export function ungovernedInProduction(
  rows: AwsModelOnboardingRow[],
): AwsModelOnboardingRow[] {
  return rows
    .filter((r) => r.in_use === true && r.gate_verdict === 'not_evaluated')
    .sort((a, b) => (b.invocations ?? 0) - (a.invocations ?? 0));
}

/** Rows in production that FAILED the gate — worse than unevaluated, and rarer. */
export function failingInProduction(
  rows: AwsModelOnboardingRow[],
): AwsModelOnboardingRow[] {
  return rows.filter((r) => r.in_use === true && r.gate_verdict === 'fail');
}

/** Rows that cleared the gate but are not in production — the ready-to-promote set. */
export function clearedNotInProduction(
  rows: AwsModelOnboardingRow[],
): AwsModelOnboardingRow[] {
  return rows
    .filter((r) => r.gate_verdict === 'pass' && r.in_use !== true)
    .sort((a, b) => (b.quality_mean ?? -1) - (a.quality_mean ?? -1));
}

/**
 * Which reads failed, as reader-facing sentences. Empty array means every read answered.
 *
 * This is what stops a degraded funnel from looking healthy: if the invocation read
 * died, the stage histogram still renders perfectly well and only this tells anyone.
 */
export function degradedReads(data: AwsModelOnboardingResponse): string[] {
  const out: string[] = [];
  if (!data.catalog_measured) {
    out.push('The model catalog could not be read, so the candidate pool is a floor.');
  }
  if (!data.evals_measured) {
    out.push(
      'The evaluation read failed, so models read as not-evaluated for want of a READ ' +
      'rather than for want of an evaluation.',
    );
  }
  if (!data.invocations_measured) {
    out.push(
      'The invocation read did not answer, so production use is unknown for every model ' +
      'and the ungoverned-use counts cannot be computed.',
    );
  } else if (data.invocations_truncated) {
    out.push(
      'The per-model invocation grouping hit its row cap, so a model shown as not in ' +
      'production may simply have fallen off the list.',
    );
  }
  if (!data.approvals_measured) {
    out.push(
      'No approval decision can be recorded yet, so approval state is unknown rather ' +
      'than negative.',
    );
  }
  return out;
}

/**
 * Does the approval record cover what is actually running?
 *
 * THE INPUTS MUST BE THE CUMULATIVE COUNTS, not `funnel.by_stage`. `by_stage` is disjoint
 * — each model counted once at its furthest rung — so `by_stage.approved` EXCLUDES every
 * model that is approved AND in production, which are exactly the models that make the
 * answer "covered". Feeding it here manufactures an inversion out of a healthy estate.
 * On the live account both readings are 0 and the substitution is invisible, so the gate
 * fixture in test_model_dashboard_tab.test.ts uses an estate where they disagree.
 *
 * `unknown` is a THIRD state and is not the good one: with either read unanswered,
 * "approvals cover production" is a guess in the flattering direction.
 */
export function approvalCoversProduction(
  inProduction: number | null | undefined,
  approved: number | null | undefined,
): 'unknown' | 'inverted' | 'covered' {
  if (!inversionMeasured(inProduction) || !inversionMeasured(approved)) return 'unknown';
  return (inProduction as number) > (approved as number) ? 'inverted' : 'covered';
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// SCOPE — the rows a finding was about, carried to the section that can act on them
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// THE DEFECT, measured 2026-11-05 by driving the deployed build rather than reading it. The
// overview's five acts had THREE different behaviours: three never left the page (`?stage=`
// and `?model=` are in-page drill-downs), and two navigated to a section and dropped the
// finding entirely. So "7 in production with no approval -> Record approvals" arrived at a
// screen showing all 131 models, and the operator had to re-derive which seven.
//
// WHAT THIS ADDS AND WHAT IT DELIBERATELY DOES NOT. It adds the rows. It does not add a
// filter language, a saved view, or a second source of truth about what a finding means:
// every predicate below ROUTES THROUGH the function that already owns it, so there is
// exactly one implementation of "in production without an evaluation" in this module and
// the overview row and the scoped section cannot disagree.
//
// THE ARM THAT MATTERS IS `unmeasured`. Four of the five predicates test a TRI-STATE field
// (`in_use`, `approved`), and when the underlying read fails every one of those is `null`.
// A plain filter then matches nothing and the section would render an empty list under a
// heading naming a count of seven -- "no models match" where the truth is "we cannot tell
// which models match". So the measured flags are checked FIRST and the empty result is
// never reached by that path.

/** A scope is named by the finding it came from. See `AttentionTarget`. */
export type ScopeKey = AttentionKey;

/** Plain English for the banner. The reader sees why the list is short, not a filter id. */
export const SCOPE_LABEL: Record<ScopeKey, string> = {
  in_use_unevaluated: 'in production with no evaluation',
  in_use_unapproved: 'in production with no approval on record',
  legacy_in_use: 'deprecated by AWS and still serving traffic',
  in_use_failing: 'in production having failed the gate',
  evaluated_unused: 'evaluated and never used',
};

/** Which measured flags each scope's predicate depends on, so a null can be told apart. */
const SCOPE_NEEDS: Record<ScopeKey, Array<'evals' | 'approvals' | 'invocations'>> = {
  in_use_unevaluated: ['invocations', 'evals'],
  in_use_unapproved: ['invocations', 'approvals'],
  legacy_in_use: ['invocations'],
  in_use_failing: ['invocations', 'evals'],
  evaluated_unused: ['invocations', 'evals'],
};

export function isScopeKey(raw: string | null | undefined): raw is ScopeKey {
  return raw !== null && raw !== undefined && (ATTENTION_ORDER as readonly string[]).includes(raw);
}

/**
 * The rows a scope selects. ROUTED THROUGH THE EXISTING PREDICATE in every case.
 *
 * `in_use_unapproved` and `legacy_in_use` have no named function yet, so they are written
 * here in the same tri-state form the others use (`=== true` / `=== false`, never
 * truthiness) and are the only two definitions this adds.
 *
 * ── `evaluated_unused` USES `=== false`, AND THIS COMMENT ONCE SAID THE OPPOSITE ──────────
 * It was written as `in_use !== true` with a comment claiming "a row whose usage is unknown
 * is NOT counted as unused". That was wrong: `!== true` INCLUDES null, so the code did
 * exactly what the comment said it avoided. Caught by mutation — tightening it to
 * `=== false` left the gate green, which is the tell that the gate never crossed the
 * boundary and the comment was never checked against the code.
 *
 * `=== false` is the right predicate here and the direction matters: this scope backs the
 * "Promote or stop paying" act, so a model whose usage read did not answer must not appear
 * in a list offered as "nothing uses these". `clearedNotInProduction` above still uses
 * `!== true`, deliberately and without a bug — it answers "ready to promote", where
 * including an unknown is the cautious direction rather than the reckless one. Same
 * tri-state field, opposite safe default, because the ACT is different.
 */
export function scopeRows(
  key: ScopeKey,
  rows: AwsModelOnboardingRow[],
): AwsModelOnboardingRow[] {
  switch (key) {
    case 'in_use_unevaluated':
      return ungovernedInProduction(rows);
    case 'in_use_failing':
      return failingInProduction(rows);
    case 'in_use_unapproved':
      return rows
        .filter((r) => r.in_use === true && r.approved === false)
        .sort((a, b) => (b.invocations ?? 0) - (a.invocations ?? 0));
    case 'legacy_in_use':
      return rows
        .filter((r) => r.in_use === true && typeof r.lifecycle === 'string'
          && r.lifecycle.toUpperCase() !== 'ACTIVE')
        .sort((a, b) => (b.invocations ?? 0) - (a.invocations ?? 0));
    case 'evaluated_unused':
      return rows
        .filter((r) => r.evaluated === true && r.in_use === false)
        .sort((a, b) => (b.quality_mean ?? -1) - (a.quality_mean ?? -1));
    default: {
      const unhandled: never = key;
      return unhandled;
    }
  }
}

export interface ScopeView {
  /**
   * `none`          no scope asked for — the section shows everything, as before.
   * `applied`       a recognised scope that selected rows.
   * `unmeasured`    the reads the predicate needs did not answer, so WHICH rows is unknown.
   * `matched_none`  every read answered and the scope genuinely selects nothing.
   * `unrecognised`  the URL carried a token this module has no finding for.
   */
  kind: 'none' | 'applied' | 'unmeasured' | 'matched_none' | 'unrecognised';
  key: ScopeKey | null;
  /** The banner sentence. Null only for `none`, where there is nothing to say. */
  headline: string | null;
  /** The rows to render. EMPTY for every non-`applied` kind — read `kind`, not `.length`. */
  rows: AwsModelOnboardingRow[];
  /** Denominator: rows the section would show unscoped. */
  total: number;
}

/**
 * Resolve `?scope=` against the model list.
 *
 * THE ORDER OF THESE CHECKS IS THE HONESTY PROPERTY. `unmeasured` is tested before the
 * rows are filtered, so a failed read can never present as `matched_none` — those two have
 * opposite meanings and identical row counts.
 */
export function resolveScope(
  raw: string | null | undefined,
  data: AwsModelOnboardingResponse | null,
): ScopeView {
  if (raw === null || raw === undefined || raw === '') {
    return { kind: 'none', key: null, headline: null, rows: [], total: data?.rows.length ?? 0 };
  }
  const total = data?.rows.length ?? 0;
  if (!isScopeKey(raw)) {
    return {
      kind: 'unrecognised',
      key: null,
      headline: `The link asked for "${raw}", which is not a finding this module publishes. `
        + 'Showing everything instead of guessing at a filter.',
      rows: [],
      total,
    };
  }
  if (data === null) {
    return {
      kind: 'unmeasured',
      key: raw,
      headline: `The model list did not answer, so which models are ${SCOPE_LABEL[raw]} `
        + 'cannot be told. This is not an empty result.',
      rows: [],
      total,
    };
  }
  const needs = SCOPE_NEEDS[raw];
  const missing: string[] = [];
  // `!== true` on all three, not `=== false` and not `!x`. They are declared non-nullable
  // today, so the forms are equivalent — but if one ever becomes `boolean | null`, `!== true`
  // reads a null as NOT MEASURED, which is the arm that tells the truth. `=== false` would
  // read it as measured and route a blind scope into `matched_none`.
  if (needs.includes('evals') && data.evals_measured !== true) missing.push('the evaluation read');
  if (needs.includes('approvals') && data.approvals_measured !== true) {
    missing.push('the approval read');
  }
  if (needs.includes('invocations') && data.invocations_measured !== true) {
    missing.push('the invocation read');
  }
  if (missing.length > 0) {
    return {
      kind: 'unmeasured',
      key: raw,
      headline: `${missing.join(' and ')} did not answer, so which models are `
        + `${SCOPE_LABEL[raw]} cannot be told. This is not an empty result.`,
      rows: [],
      total,
    };
  }
  const selected = scopeRows(raw, data.rows);
  if (selected.length === 0) {
    return {
      kind: 'matched_none',
      key: raw,
      headline: `No model is ${SCOPE_LABEL[raw]}. Every read this needed answered, so that `
        + 'is a measured all-clear rather than a filter that found nothing.',
      rows: [],
      total,
    };
  }
  return {
    kind: 'applied',
    key: raw,
    headline: `${selected.length} of ${total} models — ${SCOPE_LABEL[raw]}`,
    rows: selected,
    total,
  };
}

/** One disclosure, with the thing it qualifies as its own label. */
export interface Disclosure {
  key: string;
  /** What this disclosure is ABOUT, so a reader can find the one that applies. */
  label: string;
  text: string;
}

/**
 * The separator the backend joins its note clauses with.
 *
 * Verbatim from `backend/src/services/govern_model_onboarding_service.py:499`
 * (`note="; ".join(notes)`), where each clause is one `notes.append(...)`. Splitting here
 * is therefore reconstructing a list the backend flattened, not guessing at punctuation.
 */
const NOTE_SEPARATOR = '; ';

/**
 * True for the note clause that restates the gate thresholds.
 *
 * Only used to DE-DUPLICATE against the richer structured `thresholds` disclosure, which
 * carries the full provenance sentence the note clause truncates. The failure mode if the
 * backend rewords its clause is that the threshold disclosure appears TWICE — never that a
 * disclosure disappears, which is the direction that would matter. Both directions are
 * gated in test_model_onboarding_derive.test.ts.
 */
function restatesThresholds(clause: string): boolean {
  return clause.toLowerCase().includes('thresholds are policy');
}

/** The backend's `note`, back as the list of clauses it was assembled from. */
export function noteClauses(note: string | null | undefined): string[] {
  if (!note) return [];
  return note
    .split(NOTE_SEPARATOR)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

/**
 * Every disclosure this payload carries, SEPARATELY.
 *
 * WHY THIS IS NOT ONE SENTENCE. The surface used to render `data.note` as a single run-on
 * line of 10px grey text, which on the live payload crammed three unrelated facts together
 * — a floor on per-model usage, the reason a zero approval count is MEASURED rather than
 * failed, and a statement that the gate thresholds are policy — and then put the
 * invocation predicate and its window in a fourth place. Each one is load-bearing: the
 * approval clause is the only thing that tells a reader "0 approved" is a finding rather
 * than a broken read, and it was the third comma of a sentence nobody finishes.
 *
 * Nothing is dropped. The threshold clause is the single exception and only because the
 * structured `thresholds` field states the same fact more fully, immediately above.
 */
export function disclosures(data: AwsModelOnboardingResponse): Disclosure[] {
  const out: Disclosure[] = [];

  // How "in production" is decided, and over what window. Structured fields, so this
  // never depends on the note being written.
  const days = data.invocation_window_hours
    ? Math.round(data.invocation_window_hours / 24)
    : null;
  out.push({
    key: 'production-predicate',
    label: 'What counts as in production',
    text:
      `Invocations matched by ${data.invocation_source || 'an unpublished predicate'}` +
      (days !== null ? `, over the last ${days} days` : ', over an unpublished window') +
      '. A model last called before that window reads as not in production.',
  });

  if (data.thresholds) {
    out.push({
      key: 'thresholds',
      label: 'The gate is policy, not a measurement',
      text: `${data.thresholds.describe}. ${data.thresholds.provenance}`,
    });
  }

  noteClauses(data.note).forEach((clause, i) => {
    if (data.thresholds && restatesThresholds(clause)) return;
    out.push({ key: `note-${i}`, label: 'Reported by the read', text: clause });
  });

  return out;
}

// ════════════════════════════════════════════════════════════════════════════════════════
// THE ONE "WHAT NEEDS ATTENTION" LIST, AND THE ACT BESIDE EACH ROW
// ════════════════════════════════════════════════════════════════════════════════════════
//
// WHY THIS EXISTS. Measured in a browser against the live app on 2026-11-04, the overview
// was 3,068px over six cards and **1,142px of it — cards 3 and 5 — answered ONE question
// from TWO code paths**: `inversions()` in `loop/modelLoopDerive.ts` rendered three
// exception tiles, and `ModelGovernanceFindings` in `ModelManagement.tsx` rendered a fourth
// plus two row tables. A reader needed one of them, not both, and neither said what to DO.
//
// So: one list, assembled HERE, from the derives that already own each number. This file
// adds no new reading of the payload — `inversions()` supplies three counts with their
// denominators, `legacySunsets()` supplies the retirement queue with both AWS dates kept
// apart, and `funnel.in_use_failing` is read once. What is new is the ACT: a destination
// per row, and the ordering that puts a measured problem above a measured zero.
//
// ── A URL MAY PRESELECT, A URL MAY NEVER ACT ─────────────────────────────────────────────
// `AttentionTarget` is a DESTINATION and nothing else. There is no arm of it that writes,
// no endpoint in it, and no `apply` anywhere in this file. Every target resolves to a
// filtered list, a section, or one model's dossier — all three of which are reads, and two
// of which then offer a plan-then-confirm control the operator has to work. A target that
// could write would make the row's href a write trigger, which is the one thing the module
// write path is not allowed to acquire.
//
// ── A MEASURED ZERO IS A FINDING AND MUST NOT SORT ITSELF OFF THE PAGE ───────────────────
// `in_use_failing` is a measured 0 on the reference account. It stays in the list with its
// own row, its own denominator and an explicit "measured" arm; it is ordered LAST among the
// risk rows because a reader works the problems first, not because a zero is less true.
// `severityRank` is the one place that ordering lives, and `null` (a read that did not
// answer) sorts ABOVE a measured zero — not knowing is worse than knowing you are clear.

/**
 * Risk or cost. Two different questions, deliberately not averaged into one list.
 *
 * `evaluated_unused` is 19 on the reference account, which is the largest number on this
 * card — and it is WASTE, not exposure. Ranking it beside three rows that mean "something
 * ungoverned is serving customer traffic" would make the biggest number the most urgent
 * one, which is false. It renders below them, under its own label, with its own act.
 */
export type AttentionKind = 'risk' | 'cost';

/**
 * Canonical order, used as the STABLE TIEBREAK inside a severity band.
 *
 * Not the render order: `attentionItems` sorts by severity first, so a `in_use_failing`
 * that stopped being zero moves up past a legacy sunset. Within one band this is the order,
 * and it is a const rather than an array literal inline so the tiebreak cannot silently
 * become "whatever order the pushes happen to be in".
 */
export const ATTENTION_ORDER = [
  'in_use_unevaluated',
  'in_use_unapproved',
  'legacy_in_use',
  'in_use_failing',
  'evaluated_unused',
] as const;

export type AttentionKey = (typeof ATTENTION_ORDER)[number];

/**
 * Where a row's act goes. A DESTINATION — see the section note above.
 *
 *   section  one of the module's own sub-routes, which is where its write controls live
 *   stage    level 2 of the overview, `?stage=`, resolved by `presetForStage`
 *   model    level 3, `?model=`, one model's dossier
 *
 * ── `scope` ON THE SECTION ARM, added 2026-11-05, and it completes an intent this file
 *    already wrote down ───────────────────────────────────────────────────────────────────
 * `in_use_unapproved` publishes `rows: null` with the stated reason that "the models are
 * named by the filtered list the act opens rather than guessed at here". The act opened no
 * filtered list. Measured by driving the live build: "Record approvals" landed on
 * `/govern/models/approve` with NO query at all, so the seven models the row counted did
 * not travel, and the panel's own ranking happened to preselect one of them — two
 * independent orderings agreeing, not carried context.
 *
 * The scope vocabulary is `AttentionKey` ITSELF rather than a new set of filter names. The
 * finding already has a canonical id, the ids are already exhaustive over this list, and
 * reusing them means a sixth navigation mechanism was not invented: `section` + `scope` is
 * the one that already existed, carrying what it always should have.
 *
 * `scope` DOES NOT WIDEN WHAT A URL CAN DO. It selects rows for a READ, exactly like
 * `?stage=` and `?model=` already do. The invariant in the section note above is unchanged
 * and is gated: a URL may preselect, a URL may never act.
 */
export type AttentionTarget =
  | { to: 'section'; section: string; sub: string | null; scope: AttentionKey | null }
  | { to: 'stage'; stage: string }
  | { to: 'model'; modelId: string };

export interface AttentionAct {
  label: string;
  /**
   * What the destination lets an operator DO, and the statement that arriving there
   * writes nothing. Rendered in a `title=`, never as body copy.
   */
  why: string;
  target: AttentionTarget;
}

export interface AttentionItem {
  key: AttentionKey;
  kind: AttentionKind;
  label: string;
  /** null = NOT MEASURED. Never 0 — a 0 here is a real, measured finding. */
  value: number | null;
  denominator: number | null;
  severity: 'unknown' | 'none' | 'present';
  /** The consequence, then the method. For a `title=`. */
  hint: string;
  /**
   * The models behind the count, or **null when this surface cannot name them**.
   *
   * null IS NOT AN EMPTY LIST. `in_use_unapproved` is published as a count by the backend
   * and its predicate is not restated here — guessing at it is how a second implementation
   * of a backend verdict gets born — so the rows for that row are unknown and the act sends
   * the reader to the list whose own gated derive computes them.
   */
  rows: AwsModelOnboardingRow[] | null;
  /** Sunset detail for the retirement queue. Empty for every other row. */
  sunsets: LegacySunset[];
  /**
   * Do the rows named here add up to the published count?
   *
   *   true   they agree
   *   false  they DISAGREE, so the named rows are a floor and the row says so
   *   null   the count is unmeasured, or the rows are not derivable at all
   *
   * This is the check that stops a row table from quietly contradicting the number above
   * it. The two come from different predicates (one the backend's, one this file's) and
   * nothing before now compared them.
   */
  rowsMatchCount: boolean | null;
  /** null when there is nothing to do: a measured zero, or an unanswered read. */
  act: AttentionAct | null;
  /**
   * Where the FULL row set is enumerated — a filtered list at level 2, never a write.
   *
   * Separate from `act` because they answer different questions and sometimes point at
   * different places: the act is "what do I do about this", the list is "which models
   * are these". A row renders the list link only when its own evidence is short of the
   * count, which is the house rule for a long panel — truncate with an onward link, never
   * add an inner scrollbar.
   */
  list: AttentionAct | null;
}

/** Worst first. A read that did not answer outranks a measured zero, deliberately. */
function severityRank(severity: 'unknown' | 'none' | 'present'): number {
  if (severity === 'present') return 0;
  if (severity === 'unknown') return 1;
  return 2;
}

/**
 * Does a derived row list agree with the published count?
 *
 * Keyed on `inversionMeasured` so an unmeasured count yields null rather than comparing a
 * number against `null` and getting a confident `false`.
 */
function rowsAgree(
  value: number | null | undefined,
  rows: AwsModelOnboardingRow[] | null,
): boolean | null {
  if (!inversionMeasured(value) || rows === null) return null;
  return (value as number) === rows.length;
}

/** The sentence appended to a row whose named models disagree with its count. */
export const ROW_COUNT_MISMATCH =
  'The models named here do not add up to that count, so treat the named list as a floor: '
  + 'the count is the backend predicate and the list is this screen matching rows itself.';

/**
 * The merged list: every exception the overview leads with, worst first, each with an act.
 *
 * `nowMs` is injected rather than read from `Date.now()` so the sunset countdowns are a
 * pure function of the inputs and a gate can stand on a fixed day.
 *
 * Returns `[]` for a null payload — never a list of zeros, which would publish four
 * all-clears over an estate nothing read.
 */
export function attentionItems(
  data: AwsModelOnboardingResponse | null,
  nowMs: number,
): AttentionItem[] {
  if (!data) return [];
  const funnel = data.funnel;
  const published = new Map<string, InversionView>(
    inversions(funnel).map((v) => [v.key, v]),
  );

  const items: AttentionItem[] = [];

  // ── in production, never evaluated ──────────────────────────────────────────────────
  const unevaluated = published.get('in_use_unevaluated');
  if (unevaluated) {
    // Derivable: both halves of the predicate are fields on the row.
    const rows = data.evals_measured && data.invocations_measured
      ? ungovernedInProductionOrdered(data.rows)
      : null;
    items.push({
      key: 'in_use_unevaluated',
      kind: 'risk',
      label: unevaluated.label,
      value: unevaluated.value,
      denominator: unevaluated.denominator,
      severity: unevaluated.severity,
      hint: `${unevaluated.hint} Matched on in_use === true and `
        + 'gate_verdict === not_evaluated, over the invocation window this card discloses.',
      rows,
      sunsets: [],
      rowsMatchCount: rowsAgree(unevaluated.value, rows),
      act: unevaluated.severity === 'present'
        ? {
          label: 'Submit an evaluation',
          why: 'Opens the Evaluate section, where submitting a Bedrock evaluation job '
            + 'states its cost first and then asks for a confirmation. Every firing bills '
            + 'inference per dataset record per model plus the judge once per metric, and '
            + 'Bedrock has no dry run — so arriving here submits nothing.',
          target: { to: 'section', section: 'evaluate', sub: null, scope: 'in_use_unevaluated' },
        }
        : null,
      list: {
        label: 'list every model serving traffic with nothing measured about it',
        why: 'Level 2 of this screen, filtered to exactly this set. It is the one '
          + 'enforcement would have stopped, and that list publishes that enforcement does '
          + 'not exist rather than reading as a backlog.',
        target: { to: 'stage', stage: 'enforce' },
      },
    });
  }

  // ── in production with no recorded approval ─────────────────────────────────────────
  const unapproved = published.get('in_use_unapproved');
  if (unapproved) {
    items.push({
      key: 'in_use_unapproved',
      kind: 'risk',
      label: unapproved.label,
      value: unapproved.value,
      denominator: unapproved.denominator,
      severity: unapproved.severity,
      hint: `${unapproved.hint} The count is the backend own predicate over the approval `
        + 'store; this screen does not restate it, so the models are named by the filtered '
        + 'list the act opens rather than guessed at here.',
      // NOT derivable here, and that is the honest answer: see `AttentionItem.rows`.
      rows: null,
      sunsets: [],
      rowsMatchCount: null,
      act: unapproved.severity === 'present'
        ? {
          label: 'Record approvals',
          why: 'Opens the Approve section: the policy that governs a deploy decision, the '
            + 'request queue, and the approve / reject controls. Recording an approval is a '
            + 'decision a human takes there; arriving records nothing.',
          target: { to: 'section', section: 'approve', sub: null, scope: 'in_use_unapproved' },
        }
        : null,
      list: {
        label: 'list the models awaiting a decision',
        why: 'Level 2 of this screen, filtered to models with no recorded approval. That '
          + 'list derives the set itself, which is why the models are named there and not '
          + 'here.',
        target: { to: 'stage', stage: 'approve' },
      },
    });
  }

  // ── LEGACY and still serving ────────────────────────────────────────────────────────
  //
  // THE COUNT IS null WHEN THE INVOCATION READ FAILED, and that arm is why this is not
  // just `serving.length`. `LegacySunset.inProduction` is `row.in_use === true`, so with a
  // dead invocation read every row reads false and the list comes back EMPTY — a confident
  // zero over an estate nothing looked at, on the row that carries an externally imposed
  // deadline. Measured 1 on the reference account.
  const servingLegacy = legacySunsets(data.rows, nowMs).filter((s) => s.inProduction);
  const legacyMeasured = data.catalog_measured && data.invocations_measured;
  const legacyValue = legacyMeasured ? servingLegacy.length : null;
  items.push({
    key: 'legacy_in_use',
    kind: 'risk',
    label: 'LEGACY and still serving traffic',
    value: legacyValue,
    denominator: funnel.total,
    severity: inversionSeverity(legacyValue),
    hint: 'AWS has marked the model LEGACY and published the date it STOPS SERVING, and it '
      + 'is being invoked. This is the only deadline on this screen that is not ours to '
      + 'move. Dates are modelLifecycle.endOfLifeTime; the separate date AWS marked it is '
      + 'in each tooltip and is provenance, not a deadline.',
    rows: legacyMeasured ? servingLegacy.map((s) => s.row) : null,
    sunsets: legacyMeasured ? servingLegacy : [],
    // Equal by construction — the count IS the list length here — so a comparison would be
    // a tautology rather than a check. Published as null for that reason.
    rowsMatchCount: null,
    act: legacyValue !== null && legacyValue > 0
      ? {
        label: 'Plan the retirement',
        why: 'Opens that model dossier, where its dependents are listed and the retirement '
          + 'is planned first and confirmed second. The plan arm writes nothing, and the '
          + 'dossier is a read until the operator works the form.',
        target: { to: 'model', modelId: servingLegacy[0].modelId },
      }
      : null,
    list: {
      label: 'list every model serving traffic',
      why: 'Level 2 of this screen, filtered to models measured as serving traffic. A '
        + 'SUPERSET of this row: there is no filtered list for "LEGACY and serving", so '
        + 'the destination is the nearest honest one rather than a filter that does not '
        + 'exist.',
      target: { to: 'stage', stage: 'operate' },
    },
  });

  // ── in production having FAILED the gate: a measured 0, and it keeps its row ────────
  const failingRows = data.evals_measured && data.invocations_measured
    ? failingInProduction(data.rows)
    : null;
  items.push({
    key: 'in_use_failing',
    kind: 'risk',
    label: 'In production having failed the gate',
    value: funnel.in_use_failing ?? null,
    denominator: funnel.total,
    severity: inversionSeverity(funnel.in_use_failing),
    hint: 'Measured against the policy thresholds, missed them, and still serving traffic. '
      + 'A measured 0 here is a real finding and is shown as one; an unanswered read is '
      + 'NOT, because on a count like this zero is the most flattering value available.',
    rows: failingRows,
    sunsets: [],
    rowsMatchCount: rowsAgree(funnel.in_use_failing, failingRows),
    act: inversionSeverity(funnel.in_use_failing) === 'present'
      ? {
        label: 'See the verdicts',
        why: 'Opens the filtered list of every model carrying a verdict against the policy '
          + 'thresholds, so the failures can be read beside what they failed on. A list.',
        target: { to: 'stage', stage: 'gate' },
      }
      : null,
    list: {
      label: 'list every model with a verdict',
      why: 'Level 2 of this screen, filtered to models judged against the policy '
        + 'thresholds. The verdict there is four-state: a model can fail, or be impossible '
        + 'to judge, and those are not the same finding.',
      target: { to: 'stage', stage: 'gate' },
    },
  });

  // ── evaluated and never used: COST, not exposure ────────────────────────────────────
  const unused = published.get('evaluated_unused');
  if (unused) {
    items.push({
      key: 'evaluated_unused',
      kind: 'cost',
      label: unused.label,
      value: unused.value,
      denominator: unused.denominator,
      severity: unused.severity,
      hint: `${unused.hint} Ranked below the exposure rows on purpose: on the reference `
        + 'account this is the largest number on the card and the least urgent one, and '
        + 'sorting by magnitude would have put it first.',
      rows: null,
      sunsets: [],
      rowsMatchCount: null,
      act: unused.severity === 'present'
        ? {
          label: 'Promote or stop paying',
          why: 'Opens the scored list, so each evaluated model can be promoted to a '
            + 'workload or taken off the re-evaluation queue. A list; it decides nothing.',
          target: { to: 'stage', stage: 'score' },
        }
        : null,
      list: {
        label: 'list the scored models',
        why: 'Level 2 of this screen, filtered to models carrying a completed evaluation '
          + 'with scores parsed out of the job output in S3.',
        target: { to: 'stage', stage: 'score' },
      },
    });
  }

  const order = (k: AttentionKey) => ATTENTION_ORDER.indexOf(k);
  return items.sort((a, b) => {
    // Cost never outranks risk, whatever its magnitude.
    if (a.kind !== b.kind) return a.kind === 'risk' ? -1 : 1;
    const bySeverity = severityRank(a.severity) - severityRank(b.severity);
    return bySeverity !== 0 ? bySeverity : order(a.key) - order(b.key);
  });
}

export interface AttentionTally {
  /** Rows with a measured count above zero. */
  needing: number;
  /** Rows whose read did not answer. Counted as NEITHER a problem nor an all-clear. */
  unmeasured: number;
  /** Rows measured at exactly zero. Findings, and rendered as findings. */
  clear: number;
  /** Risk rows only. The cost row is excluded and reported on its own. */
  riskTotal: number;
  /**
   * The headline, or null when there is no risk row at all.
   *
   * FOUR ARMS, because collapsing any pair of them is a lie in the flattering direction:
   * "nothing needs attention" over an unread estate, or "all clear" over an estate where
   * one of four checks went blind.
   */
  sentence: string | null;
}

/**
 * The one-line verdict over the merged list.
 *
 * COUNTS CHECKS, NOT MODELS, and the distinction is the honest part. The row counts overlap
 * — a model with no evaluation very likely also has no approval — and the only two sets
 * this screen can name are the ones it derives itself, so a de-duplicated model count would
 * be a floor dressed as a total. "3 of 4 checks need attention" is exact.
 */
/**
 * The act that belongs on the VERDICT card — the approval gap it names.
 *
 * ADDED 2026-11-05, and it lives here rather than in the shell for a reason the shell's own
 * gate enforces: `test_model_dashboard_tab` asserts the exception keys are read in ONE place
 * and rendered on ONE surface. My first version of the verdict card's button did
 * `risk.find((i) => i.key === 'in_use_unapproved')` in `ModelManagement.tsx`, which is a
 * second place that key is named, and the gate caught it.
 *
 * So the DERIVE owns the correspondence: the headline compares models-in-production against
 * models-ever-approved, and the finding that gap is actionable through is the unapproved-in-
 * production row. Null when that row has no act, which is the measured-clear case — the
 * card then renders no button, which is right, because there is nothing to record.
 */
export function headlineAct(items: AttentionItem[]): AttentionAct | null {
  return items.find((i) => i.key === 'in_use_unapproved')?.act ?? null;
}

export function attentionTally(items: AttentionItem[]): AttentionTally {
  const risk = items.filter((i) => i.kind === 'risk');
  const needing = risk.filter((i) => i.severity === 'present').length;
  const unmeasured = risk.filter((i) => i.severity === 'unknown').length;
  const clear = risk.filter((i) => i.severity === 'none').length;
  const riskTotal = risk.length;

  // ── "EXPOSURE checks", not "checks", and the word is load-bearing ──────────────────────
  // This tally counts `kind === 'risk'` only — four items on the reference account — while
  // the card renders FIVE numbered rows, because `evaluated_unused` is cost and is
  // deliberately excluded (waste is not exposure, and ranking the biggest number as the most
  // urgent one would be false). Measured on screen 2026-11-05: the header read "3 of 4
  // checks need attention" directly above five rows numbered 2, 7, 1, 0 and 19. A reader
  // counts five and is told four, with nothing on screen reconciling them.
  //
  // The cost row already sits under its own "COST, NOT EXPOSURE" label, so naming this
  // number's population is the whole fix: four exposure checks, plus a cost row that is not
  // one of them. Nothing is recounted and no row moved.
  const sentence = riskTotal === 0
    ? null
    : unmeasured === riskTotal
      ? 'Not one exposure check could be measured, so none of this is an all-clear.'
      : needing > 0
        ? `${needing} of ${riskTotal} exposure checks need attention`
          + (unmeasured > 0 ? `, and ${unmeasured} could not be measured.` : '.')
        : unmeasured > 0
          ? `No exposure check found a problem, but ${unmeasured} of ${riskTotal} could not be `
            + 'measured — so this is not an all-clear.'
          : `All ${riskTotal} exposure checks are measured and clear.`;

  return { needing, unmeasured, clear, riskTotal, sentence };
}

/** A model's quality as a percentage, or null when unmeasured / off-scale. */
export function qualityPercent(row: AwsModelOnboardingRow): number | null {
  if (row.quality_mean === null || row.quality_mean === undefined) return null;
  // An off-scale evaluation (Robustness scores 14-20) is not a percentage of anything.
  if (row.scale_exceeds_unit) return null;
  return row.quality_mean * 100;
}
