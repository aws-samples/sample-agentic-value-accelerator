/**
 * Pure derivations for the filtered model list (level 2 of the model control loop).
 *
 * WHY A SEPARATE .ts. Every rule below is invisible to `tsc`: `in_use ?? false`,
 * `invocations ?? 0`, `if (row.in_use)` and `String(matched)` are all perfectly typed and
 * each one destroys a distinction the module exists to publish. Only a VALUE assertion
 * stops them, so the logic lives here and the component only arranges pixels.
 *
 * ── THE FOUR RULES THIS FILE ENFORCES ─────────────────────────────────────────────────
 *
 * 1. A FILTER WHOSE READ FAILED MUST DISABLE ITSELF, NOT RETURN AN EMPTY LIST. This is
 *    the defect the whole module exists to prevent, and "stale" is the worst case: when
 *    the drift read dies, every model's `driftSeries` is empty, so a naive `some(stale)`
 *    returns ZERO models — rendering "nothing is stale" at exactly the moment the system
 *    lost the ability to see staleness at all. An unanswerable question and a clean answer
 *    are pixel-identical otherwise. `applyFilters` therefore returns a non-null
 *    `unanswerable` and an EMPTY `rows`, and the two are checked separately by the gate.
 *
 * 2. A FAILED READ MAKES THE FIELD UNKNOWN REGARDLESS OF WHAT VALUE IS SITTING IN IT.
 *    `productionState` and `approvalState` therefore take the provenance flag as a
 *    REQUIRED argument. A one-argument version would compile and would read `in_use:
 *    false` off a row whose invocation read never answered.
 *
 * 3. `null` IS NOT `0` AND IS NOT `false`. `in_use` is `boolean | null` (three states, not
 *    a checkbox) and `invocations` is `number | null` — measured live 2026-11-03, it is
 *    null on 125 of 134 rows, so `?? 0` here is not a hypothetical. A measured 0 sorts
 *    ABOVE an unmeasured null, because "we looked and found none" outranks "we never
 *    looked" when you are ordering by exposure.
 *
 * 4. EVERY COUNT CARRIES ITS DENOMINATOR AND EVERY LENS CARRIES ITS METHOD. `countLabel`
 *    has no bare-number branch, and each lens publishes the predicate and window it was
 *    decided by, taken FROM the payload rather than restated here.
 *
 * ── VERDICTS ARE NOT RE-DERIVED ───────────────────────────────────────────────────────
 * `gate_verdict`, `stage`, `blocking_reason` and `staleness.status` are read, never
 * recomputed. The one AGGREGATION is `stalenessState`, which rolls a model's several
 * series up into one chip: measured 2026-11-03, "any series past the horizon" reproduces
 * the drift payload's own `models_stale` (19), `models_fresh` (6) and
 * `models_never_evaluated` (109) exactly over 139 series and 134 models. Labels and
 * colours are imported from the onboarding derive rather than restated.
 *
 * Gated by src/tests/test_model_list_derive.test.ts.
 */

import type {
  AwsModelOnboardingResponse,
  GateVerdict,
  OnboardingStage,
} from '../../../api/client';
import type { LoopModel, LoopStage } from '../loop/useModelControlLoop';

// ---------------------------------------------------------------------------
// Strings a reader cannot mistake for a number
// ---------------------------------------------------------------------------

/** Rendered where a value was never measured. Never "0", never blank. */
export const NOT_MEASURED = 'not measured';
/** Rendered where a three-state field is in its unknown arm. */
export const UNKNOWN = 'unknown';

/**
 * Row cap, disclosed whenever it bites.
 *
 * Deliberately ABOVE the live population (134 models, measured 2026-11-03) so real data
 * is never silently truncated — the gate asserts this, so shrinking it below the live
 * population fails rather than quietly hiding models.
 */
export const ROW_CAP = 500;

// ---------------------------------------------------------------------------
// Three-state reads. The provenance flag is a REQUIRED argument on purpose.
// ---------------------------------------------------------------------------

export type TriState = 'yes' | 'no' | 'unknown';

/**
 * Is this model in production?
 *
 * THREE ANSWERS, NOT TWO. `in_use === null` means the invocation read did not answer; it
 * is not `false`. And `measured === false` makes the answer unknown no matter what value
 * the row carries, because a stale `in_use: false` under a dead read is the flattering
 * lie: it publishes "not in production" about a model nobody can see.
 */
export function productionState(model: LoopModel, invocationsMeasured: boolean): TriState {
  if (!invocationsMeasured) return 'unknown';
  const v = model.spine.in_use;
  if (v === true) return 'yes';
  if (v === false) return 'no';
  return 'unknown';
}

/**
 * Does this model carry a recorded approval decision?
 *
 * CORRECTED 2026-11-03 against the live payload: `approved` is `false` on all 134 rows
 * with `approvals_measured: true`, so the honest rendering is "no recorded approval" — a
 * measured absence of a decision. An earlier briefing had it as `null` on all 134 and
 * "unknown everywhere"; that would now be a lie in the other direction. The predicate is
 * on the VALUE and the lens is gated on the FLAG, so either state renders correctly.
 */
export function approvalState(model: LoopModel, approvalsMeasured: boolean): TriState {
  if (!approvalsMeasured) return 'unknown';
  const v = model.spine.approved;
  if (v === true) return 'yes';
  if (v === false) return 'no';
  return 'unknown';
}

export const PRODUCTION_LABEL: Record<TriState, string> = {
  yes: 'In production',
  no: 'Not in production',
  unknown: 'Production use unknown',
};

export const APPROVAL_LABEL: Record<TriState, string> = {
  yes: 'Approved',
  no: 'No recorded approval',
  unknown: 'Approval unknown',
};

// ---------------------------------------------------------------------------
// Staleness: the one aggregation, and it reproduces the backend's own totals
// ---------------------------------------------------------------------------

export type StalenessState = 'stale' | 'fresh' | 'never_evaluated' | 'unknown';

/**
 * Roll a model's drift series up into one staleness chip.
 *
 * `driftMeasured === false` makes this `unknown` BEFORE the series are consulted, because
 * a failed read leaves every list empty and `some(stale)` over an empty list is `false` —
 * which would render as "within horizon" for all 134 models.
 *
 * An empty series list WITH a successful read is also `unknown`, not `fresh` and not
 * `never_evaluated`: the drift population covers all 134 models today, so an absent row
 * means the payload did not speak about this model, and inventing either verdict for it
 * would be fabrication.
 *
 * Order matters: one series past the horizon makes the MODEL stale even if another is
 * fresh. Measured 2026-11-03 this partitions 134 models as 19 stale / 6 fresh / 109 never
 * evaluated, identical to the drift payload's own `totals`.
 */
export function stalenessState(model: LoopModel, driftMeasured: boolean): StalenessState {
  if (!driftMeasured) return 'unknown';
  const series = model.driftSeries;
  if (series.length === 0) return 'unknown';
  if (series.some((s) => s.staleness.status === 'stale')) return 'stale';
  if (series.some((s) => s.staleness.status === 'fresh')) return 'fresh';
  if (series.every((s) => s.staleness.status === 'never_evaluated')) return 'never_evaluated';
  return 'unknown';
}

export const STALENESS_STATE_LABEL: Record<StalenessState, string> = {
  stale: 'Past horizon',
  fresh: 'Within horizon',
  never_evaluated: 'Never evaluated',
  unknown: 'Staleness unknown',
};

/** The POLICY horizon this model was judged against, or null when no series says. */
export function stalenessHorizonDays(model: LoopModel): number | null {
  for (const s of model.driftSeries) {
    if (typeof s.staleness.horizon_days === 'number') return s.staleness.horizon_days;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Dependencies: "we could not look" is not "no dependents"
// ---------------------------------------------------------------------------

export type DependencyState = 'has_dependents' | 'none_measured' | 'unknown';

/**
 * `dependencies === null` is UNKNOWN. For a retirement decision the two are opposite:
 * "no dependents" is a green light and "we could not look" is a stop.
 */
export function dependencyState(
  model: LoopModel,
  dependenciesMeasured: boolean,
): DependencyState {
  if (!dependenciesMeasured) return 'unknown';
  const dep = model.dependencies;
  if (dep === null) return 'unknown';
  if (dep.retirement_signal === 'has_dependents') return 'has_dependents';
  if (dep.retirement_signal === 'no_dependents_measured') return 'none_measured';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Formatting. No numeric fallbacks anywhere.
// ---------------------------------------------------------------------------

/**
 * Invocation count as text. `null` has NO numeric fallback.
 *
 * A measured `0` renders as "0" — a real finding. `null` renders as prose. These two
 * outputs must never be equal, and the gate pins that.
 */
export function formatInvocations(value: number | null | undefined): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  return value.toLocaleString();
}

/** True when a numeric field is a real measurement, including a real 0. */
export function measured(value: number | null | undefined): boolean {
  return value !== null && value !== undefined;
}

/**
 * THE COUNT ALWAYS CARRIES ITS DENOMINATOR. There is no branch that returns a bare
 * number, because "3" and "3 of 134" are very different claims and the first one is the
 * one that gets quoted.
 */
export function countLabel(matched: number, total: number, noun = 'model'): string {
  return `${matched.toLocaleString()} of ${total.toLocaleString()} ${noun}${total === 1 ? '' : 's'}`;
}

/**
 * Disclose the cap, or null when it did not bite. NEVER truncate silently.
 */
export function capDisclosure(matched: number, shown: number): string | null {
  if (shown >= matched) return null;
  return `Showing the first ${shown.toLocaleString()} of ${matched.toLocaleString()} matches, ordered by invocations. ${(matched - shown).toLocaleString()} more are not on screen.`;
}

/**
 * Short form of `blocking_reason`, with an ellipsis whenever anything was dropped so
 * nothing ever LOOKS complete when it is not. The component keeps the full text in a
 * title attribute — this shortens the display, it does not replace the fact.
 */
export function shortBlockingReason(
  reason: string | null | undefined,
  maxChars = 80,
): string | null {
  if (reason === null || reason === undefined) return null;
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  const firstSentence = /^(.*?[.!?])(\s|$)/.exec(trimmed);
  let out = firstSentence ? firstSentence[1] : trimmed;
  const droppedTail = out.length < trimmed.length;
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars - 1).trimEnd()}…`;
  } else if (droppedTail) {
    out = `${out}…`;
  }
  return out;
}

/** LEGACY lifecycle chip, or null when the model is not LEGACY. */
export interface LifecycleChip {
  label: string;
  /**
   * `modelLifecycle.endOfLifeTime` as published, trimmed to a day — the date the model
   * STOPS SERVING. null when none was published.
   *
   * This is the only date a consumer may label "end of life". It is NOT
   * `modelLifecycle.legacyTime`, which arrives on the spine as `legacy_at`, sits 181-185
   * days earlier, and is past by construction for every LEGACY model.
   */
  eolDate: string | null;
  /**
   * True when the published END-OF-LIFE date has already passed, i.e. AWS has stopped
   * serving this model.
   *
   * MEASURED FALSE FOR ALL 8 LEGACY MODELS ON THIS ACCOUNT (2026-11-03). Do not read
   * that as the flag being dead — it is reachable, and the gate crosses it on a fixture
   * because live data cannot. Before the correction below it was `true` for all 8.
   */
  pastEol: boolean;
  /**
   * Whole days from `now` until the model stops serving. NEGATIVE once the date has
   * passed, `null` when no date was published or the published one could not be parsed.
   *
   * NEVER `0` for a missing date: 0 means "stops serving today", which is a finding, and
   * null means "we have no date", which is not.
   *
   * Floored, which is what Python's `(eol - now).days` does — so this reproduces the
   * `days_to_end_of_life` that `/govern/models/continuity` already publishes
   * (`govern_models_service.py:1024`) on all 8 LEGACY models. Two AVA surfaces must not
   * quote different deadlines for the same model, and the gate pins all 8.
   */
  daysUntilEol: number | null;
}

/**
 * `lifecycle` is nullable: 10 of 134 models carry none at all (measured 2026-11-03), and
 * an unknown lifecycle is NOT "ACTIVE". This returns null for both "ACTIVE" and unknown,
 * and the LEGACY lens publishes the unknown count as a floor rather than pretending the
 * 10 were cleared.
 *
 * ── THE DATE THIS READS CHANGED, AND WITH IT EVERY ANSWER ─────────────────────────────
 * CORRECTED 2026-11-03. `spine.eol_date` used to be populated from
 * `modelLifecycle.legacyTime` — the date AWS MARKED the model legacy, which is in the
 * past by construction — so `pastEol` came back `true` for all 8 LEGACY models and this
 * chip rendered eight still-serving models as already withdrawn. A flag that is `true`
 * for the entire population is not a flag. It survived because it failed toward ALARM
 * rather than reassurance, so no reader was tempted to trust it and nobody checked it.
 *
 * `eol_date` now carries `endOfLifeTime` and `legacy_at` carries `legacyTime`. Measured
 * live in both governed regions 2026-11-03: the pair differs by 181-185 days — the eight
 * gaps are {181, 181, 181, 182, 184, 184, 184, 185}, so the "~183 days on all 8" this
 * comment used to claim was true of NONE of them — 0 of
 * 8 LEGACY models lack an `endOfLifeTime`, and 0 of 208 ACTIVE models carry one — so
 * non-null `eol_date` is equivalent to LEGACY today. `pastEol` is consequently `false`
 * for all 8, `eolDate` is a real forward sunset, and the soonest three fall inside 27
 * days — which is why `daysUntilEol` is now worth computing at all.
 *
 * THIS FUNCTION READS `eol_date` ONLY. `legacy_at` is provenance, not a countdown, and
 * substituting it is the exact regression that shipped. The gate pins the rendered day
 * STRING as well as the boolean, because for a model whose sunset has also passed both
 * fields are in the past and the boolean alone cannot tell them apart.
 */
export function lifecycleChip(model: LoopModel, now = new Date()): LifecycleChip | null {
  const lc = model.spine.lifecycle;
  if (lc !== 'LEGACY') return null;
  const raw = model.spine.eol_date;
  const eolDate = raw ? raw.slice(0, 10) : null;
  let pastEol = false;
  let daysUntilEol: number | null = null;
  if (raw) {
    const t = Date.parse(raw);
    if (!Number.isNaN(t)) {
      pastEol = t < now.getTime();
      // Floor, so this agrees with the continuity endpoint on both arms. An unparseable
      // date leaves this null rather than counting days from a value nobody can read.
      daysUntilEol = Math.floor((t - now.getTime()) / 86_400_000);
    }
  }
  return { label: 'LEGACY', eolDate, pastEol, daysUntilEol };
}

// ---------------------------------------------------------------------------
// Ordering: biggest exposure first, and an unmeasured count is not a zero
// ---------------------------------------------------------------------------

/**
 * Invocations descending, with UNMEASURED rows as a distinct class at the bottom.
 *
 * `(b.invocations ?? 0) - (a.invocations ?? 0)` compiles, reads naturally and is wrong:
 * it ties a measured 0 with an unmeasured null and then hands the order to the tie-break,
 * so a model nobody has counted can outrank one that was counted and found idle. Measured
 * live, 125 of 134 rows carry a null here, so that is the common case, not the edge.
 */
export function sortByExposure(models: LoopModel[]): LoopModel[] {
  return [...models].sort((a, b) => {
    const ai = a.spine.invocations;
    const bi = b.spine.invocations;
    const aM = measured(ai);
    const bM = measured(bi);
    if (aM !== bM) return aM ? -1 : 1;
    if (aM && bM && (bi as number) !== (ai as number)) return (bi as number) - (ai as number);
    return a.modelId.localeCompare(b.modelId);
  });
}

// ---------------------------------------------------------------------------
// Which reads answered. A view must consult this before reading a field.
// ---------------------------------------------------------------------------

export interface ReadState {
  spineMeasured: boolean;
  catalogMeasured: boolean;
  evalsMeasured: boolean;
  invocationsMeasured: boolean;
  approvalsMeasured: boolean;
  invocationsTruncated: boolean;
  driftMeasured: boolean;
  dependenciesMeasured: boolean;
}

/**
 * Collapse the hook's provenance plus the spine payload's per-source flags into one
 * object. A missing payload makes EVERY flag false — not true-by-omission.
 */
export function readStateFrom(
  onboarding: AwsModelOnboardingResponse | null,
  driftMeasured: boolean,
  dependenciesMeasured: boolean,
): ReadState {
  if (!onboarding) {
    return {
      spineMeasured: false, catalogMeasured: false, evalsMeasured: false,
      invocationsMeasured: false, approvalsMeasured: false, invocationsTruncated: false,
      driftMeasured: false, dependenciesMeasured: false,
    };
  }
  return {
    spineMeasured: onboarding.live,
    catalogMeasured: onboarding.catalog_measured,
    evalsMeasured: onboarding.evals_measured,
    invocationsMeasured: onboarding.invocations_measured,
    approvalsMeasured: onboarding.approvals_measured,
    invocationsTruncated: onboarding.invocations_truncated,
    driftMeasured,
    dependenciesMeasured,
  };
}

/** The invocation predicate and window, taken FROM the payload. Never restated here. */
export function invocationMethod(data: AwsModelOnboardingResponse | null): string {
  if (!data) return 'the invocation predicate is unpublished';
  const src = data.invocation_source || 'an unpublished predicate';
  const hours = data.invocation_window_hours;
  if (typeof hours !== 'number') return `\`${src}\` over an unpublished window`;
  return `\`${src}\` over ${Math.round(hours / 24)} days`;
}

// ---------------------------------------------------------------------------
// The lenses. Each one is a question somebody actually asks.
// ---------------------------------------------------------------------------

export type LensId =
  | 'none'
  | 'in_production_never_evaluated'
  | 'evaluated_never_invoked'
  | 'in_production_unapproved'
  | 'legacy'
  | 'never_evaluated'
  | 'evaluated'
  | 'stale'
  | 'unapproved';

export const LENS_IDS: LensId[] = [
  'none',
  'in_production_never_evaluated',
  'evaluated_never_invoked',
  'in_production_unapproved',
  'legacy',
  'never_evaluated',
  'evaluated',
  'stale',
  'unapproved',
];

export type ReadKey = 'spine' | 'evals' | 'invocations' | 'approvals' | 'drift';

/** The reads that arrive AFTER the spine, so "not yet" is possible for them. */
export const ENRICHMENT_READS: ReadKey[] = ['drift'];

/**
 * Shown where a read is still in flight. NOT the failure sentence.
 *
 * A request that has not returned is not a request that failed. Collapsing the two tells
 * the customer their drift read is broken for the first seconds of every page load — the
 * same class of lie as a Demo badge over live data, just a different label.
 */
export const STILL_READING =
  'This read is still in flight, so the question has no answer YET. A loading state is not evidence of anything.';

export type ReadArm = 'measured' | 'reading' | 'failed';

/** Three arms, and `measured` wins: an answered read is never "still reading". */
export function readArm(isMeasured: boolean, inFlight: boolean): ReadArm {
  if (isMeasured) return 'measured';
  return inFlight ? 'reading' : 'failed';
}

/**
 * Why a lens is unavailable, named per failed read.
 *
 * Each sentence says what the empty list WOULD have claimed, because that is the thing a
 * reader needs to not believe.
 */
const READ_FAILURE: Record<ReadKey, string> = {
  spine: 'The model population could not be read, so there is nothing to filter and no denominator to publish.',
  evals: 'The evaluation read did not answer, so "never evaluated" cannot be told apart from "never read" — every model would match.',
  invocations: 'The invocation read did not answer, so production use is unknown for every model and this question has no answer rather than an empty one.',
  approvals: 'The approval read did not answer, so an absent approval cannot be told apart from an unread one.',
  drift: 'The drift read did not answer, so every model has an empty evaluation history and NOTHING would come back stale — which would read as "everything is within horizon".',
};

interface LensSpec {
  id: LensId;
  label: string;
  /** The question in plain words. Rendered, not paraphrased. */
  question: string;
  needs: ReadKey[];
  /** True for the two inversions, which get visual priority. */
  inversion: boolean;
  match: (m: LoopModel, reads: ReadState) => boolean;
}

const LENS_SPECS: Record<LensId, LensSpec> = {
  none: {
    id: 'none',
    label: 'No lens',
    question: 'Every model in the population.',
    needs: ['spine'],
    inversion: false,
    match: () => true,
  },
  in_production_never_evaluated: {
    id: 'in_production_never_evaluated',
    label: 'In production, never evaluated',
    question:
      'Which models are serving traffic with nothing measured about their quality or safety?',
    needs: ['spine', 'invocations', 'evals'],
    inversion: true,
    match: (m, r) =>
      productionState(m, r.invocationsMeasured) === 'yes' &&
      m.spine.gate_verdict === 'not_evaluated',
  },
  evaluated_never_invoked: {
    id: 'evaluated_never_invoked',
    label: 'Evaluated, never invoked',
    question: 'Which evaluations were paid for on models that carry no production traffic?',
    needs: ['spine', 'invocations', 'evals'],
    inversion: true,
    match: (m, r) =>
      m.spine.evaluated === true && productionState(m, r.invocationsMeasured) === 'no',
  },
  in_production_unapproved: {
    id: 'in_production_unapproved',
    label: 'In production, no approval',
    question: 'Which models serve traffic with no recorded sign-off?',
    needs: ['spine', 'invocations', 'approvals'],
    inversion: true,
    match: (m, r) =>
      productionState(m, r.invocationsMeasured) === 'yes' &&
      approvalState(m, r.approvalsMeasured) === 'no',
  },
  legacy: {
    id: 'legacy',
    label: 'LEGACY only',
    question: 'Which models has the provider put on a retirement path?',
    needs: ['spine'],
    inversion: false,
    match: (m) => m.spine.lifecycle === 'LEGACY',
  },
  never_evaluated: {
    id: 'never_evaluated',
    label: 'Never evaluated',
    question: 'Which models have no completed evaluation job at all?',
    needs: ['spine', 'evals'],
    inversion: false,
    match: (m) => m.spine.evaluated === false,
  },
  evaluated: {
    id: 'evaluated',
    label: 'Evaluated',
    question:
      'Which models carry at least one completed evaluation job, and therefore a gate verdict?',
    needs: ['spine', 'evals'],
    inversion: false,
    match: (m) => m.spine.evaluated === true,
  },
  stale: {
    id: 'stale',
    label: 'Stale',
    question: 'Which models were last evaluated longer ago than policy allows?',
    needs: ['spine', 'drift'],
    inversion: false,
    match: (m, r) => stalenessState(m, r.driftMeasured) === 'stale',
  },
  unapproved: {
    id: 'unapproved',
    label: 'Unapproved',
    question: 'Which models carry no recorded approval decision?',
    needs: ['spine', 'approvals'],
    inversion: false,
    match: (m, r) => approvalState(m, r.approvalsMeasured) === 'no',
  },
};

export interface LensAvailability {
  id: LensId;
  label: string;
  question: string;
  inversion: boolean;
  enabled: boolean;
  /** Which read blocked it. Non-null exactly when `enabled` is false. */
  blockedBy: ReadKey | null;
  /** Non-null ONLY when `enabled` is false. The reason, naming the failed read. */
  disabledReason: string | null;
  /** A limit that applies even when the lens IS answerable. Carries its denominator. */
  caveat: string | null;
}

function readOk(key: ReadKey, reads: ReadState): boolean {
  switch (key) {
    case 'spine': return reads.spineMeasured;
    case 'evals': return reads.evalsMeasured;
    case 'invocations': return reads.invocationsMeasured;
    case 'approvals': return reads.approvalsMeasured;
    case 'drift': return reads.driftMeasured;
    default: return false;
  }
}

/** The first failed read a lens depends on, or null when all of them answered. */
export function lensBlockedBy(id: LensId, reads: ReadState): ReadKey | null {
  for (const key of LENS_SPECS[id].needs) {
    if (!readOk(key, reads)) return key;
  }
  return null;
}

function lensCaveat(id: LensId, reads: ReadState, models: LoopModel[]): string | null {
  if (id === 'legacy') {
    const unknown = models.filter(
      (m) => m.spine.lifecycle === null || m.spine.lifecycle === undefined,
    ).length;
    if (unknown > 0) {
      return `${unknown} of ${models.length} models publish no lifecycle at all, so this is a floor — an unknown lifecycle is not "ACTIVE".`;
    }
    return null;
  }
  if (
    reads.invocationsTruncated &&
    LENS_SPECS[id].needs.includes('invocations')
  ) {
    return 'The per-model invocation grouping hit its row cap, so a model shown as not in production may simply have fallen off the list.';
  }
  return null;
}

/**
 * Every lens with its availability, so the surface can render a DISABLED control carrying
 * its reason instead of an enabled control that returns nothing.
 */
export function lensAvailability(reads: ReadState, models: LoopModel[]): LensAvailability[] {
  return LENS_IDS.map((id) => {
    const spec = LENS_SPECS[id];
    const blocked = lensBlockedBy(id, reads);
    return {
      id,
      label: spec.label,
      question: spec.question,
      inversion: spec.inversion,
      enabled: blocked === null,
      blockedBy: blocked,
      disabledReason: blocked === null ? null : READ_FAILURE[blocked],
      caveat: blocked === null ? lensCaveat(id, reads, models) : null,
    };
  });
}

/**
 * What to show on a disabled lens control.
 *
 * While an ENRICHMENT read is still in flight the honest text is "not yet", not "it
 * failed". Once it settles without data, the failure sentence is the honest one. The
 * question is unanswerable in both cases — only the explanation differs.
 */
export function lensDisabledText(av: LensAvailability, enriching: boolean): string | null {
  if (av.enabled) return null;
  if (enriching && av.blockedBy !== null && ENRICHMENT_READS.includes(av.blockedBy)) {
    return STILL_READING;
  }
  return av.disabledReason;
}

/** The method behind a lens, assembled from the payload's own provenance. */
export function lensMethod(id: LensId, data: AwsModelOnboardingResponse | null): string {
  const spec = LENS_SPECS[id];
  const parts: string[] = [];
  if (spec.needs.includes('invocations')) {
    parts.push(`production use from ${invocationMethod(data)}`);
  }
  if (spec.needs.includes('evals')) {
    parts.push('evaluation state from completed Bedrock evaluation jobs parsed out of S3');
  }
  if (spec.needs.includes('approvals')) {
    parts.push('approval state from the approval store');
  }
  if (spec.needs.includes('drift')) {
    parts.push('staleness from the drift series, judged against a POLICY horizon');
  }
  if (id === 'legacy') parts.push('lifecycle as published by the Bedrock model catalog');
  if (parts.length === 0) parts.push('the onboarding spine');
  return parts.join('; ');
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export interface ModelListFilters {
  /** 'any' means do not filter on the spine ladder. */
  spineStage: OnboardingStage | 'any';
  verdict: GateVerdict | 'any';
  /** THREE values, not a checkbox. */
  production: TriState | 'any';
  lens: LensId;
  /** Free text over the model id and display name. */
  query: string;
}

export const ALL_FILTERS: ModelListFilters = {
  spineStage: 'any', verdict: 'any', production: 'any', lens: 'none', query: '',
};

export interface FilterResult {
  /** Empty whenever `unanswerable` is set. */
  rows: LoopModel[];
  /** Matches BEFORE the cap. */
  matched: number;
  /** The DENOMINATOR: the whole population. */
  total: number;
  /** Rows actually returned, after the cap. */
  shown: number;
  /** Non-null when the question cannot be answered. An empty list is NOT this. */
  unanswerable: string | null;
  /** Disclosure text when the cap bit, else null. */
  capNote: string | null;
  /** "N of M models", always. */
  label: string;
}

/**
 * Apply the filters, or refuse to.
 *
 * REFUSING IS THE FEATURE. If any active filter depends on a read that did not answer,
 * this returns `rows: []` WITH a non-null `unanswerable`, and the caller renders the
 * reason. Returning the whole population would be worse (it answers a different
 * question); returning a silent empty list would be worse still (it answers this one
 * wrongly, reassuringly).
 */
export function applyFilters(
  models: LoopModel[],
  filters: ModelListFilters,
  reads: ReadState,
  cap: number = ROW_CAP,
): FilterResult {
  const total = models.length;
  const empty = (unanswerable: string): FilterResult => ({
    rows: [], matched: 0, total, shown: 0, unanswerable, capNote: null,
    label: countLabel(0, total),
  });

  if (!reads.spineMeasured) return empty(READ_FAILURE.spine);

  if (filters.lens !== 'none') {
    const blocked = lensBlockedBy(filters.lens, reads);
    if (blocked !== null) return empty(READ_FAILURE[blocked]);
  }
  // 'unknown' stays answerable: with a dead invocation read every model IS unknown, and
  // `productionState` returns 'unknown' for all of them, which is the true answer.
  if ((filters.production === 'yes' || filters.production === 'no') && !reads.invocationsMeasured) {
    return empty(READ_FAILURE.invocations);
  }
  if (filters.verdict !== 'any' && !reads.evalsMeasured) {
    return empty(READ_FAILURE.evals);
  }

  const spec = LENS_SPECS[filters.lens];
  const needle = filters.query.trim().toLowerCase();

  const matchedRows = models.filter((m) => {
    if (filters.spineStage !== 'any' && m.spine.stage !== filters.spineStage) return false;
    if (filters.verdict !== 'any' && m.spine.gate_verdict !== filters.verdict) return false;
    if (
      filters.production !== 'any' &&
      productionState(m, reads.invocationsMeasured) !== filters.production
    ) return false;
    if (!spec.match(m, reads)) return false;
    if (needle.length > 0) {
      const hay = `${m.modelId} ${m.displayName}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  const sorted = sortByExposure(matchedRows);
  const rows = sorted.slice(0, Math.max(0, cap));
  return {
    rows,
    matched: matchedRows.length,
    total,
    shown: rows.length,
    unanswerable: null,
    capNote: capDisclosure(matchedRows.length, rows.length),
    label: countLabel(matchedRows.length, total),
  };
}

/**
 * Count for one lens with every other filter cleared, for the lens chips. `null` when the
 * lens is unanswerable — a chip must never wear a 0 it cannot stand behind.
 */
export function lensCount(
  models: LoopModel[],
  id: LensId,
  reads: ReadState,
): number | null {
  if (!reads.spineMeasured) return null;
  if (lensBlockedBy(id, reads) !== null) return null;
  return models.filter((m) => LENS_SPECS[id].match(m, reads)).length;
}

// ---------------------------------------------------------------------------
// Loop-stage presets: what a stage drills INTO
// ---------------------------------------------------------------------------

export interface StagePreset {
  /** null when the caller passed nothing, or a string this build does not know. */
  stage: LoopStage | null;
  title: string;
  /** What this list is, in plain words. */
  explain: string;
  filters: ModelListFilters;
  /**
   * Non-null when the STAGE ITSELF is not a working control. The list still renders; this
   * is what stops it implying a closed loop.
   */
  gap: string | null;
  /**
   * The `?stage=` token when this build does not recognise it. Null on both normal paths
   * (a known stage, or no stage at all).
   *
   * BROWSER-VERIFIED 2026-11-03: `?tab=pipeline&stage=gated` rendered "All models / Every
   * model in the population" over all 134 rows while the URL kept asserting a filter.
   * `gated` is a real `row.stage` value, so it looks right; the LENS token is `gate`. The
   * two vocabularies differ and nothing said so.
   *
   * Unreachable by clicking -- `selectStage` only emits known tokens -- so this guards the
   * stale bookmark and the future rename, which are precisely the cases where a wrong
   * number is most believable: 134 under a stage URL reads as "134 models are at this
   * stage". Falling back to the full population is the right BEHAVIOUR; doing it silently
   * is the defect.
   */
  unrecognizedStage: string | null;
}

const ALL_PRESET: StagePreset = {
  stage: null,
  title: 'All models',
  explain: 'The whole onboarding population, biggest invocation count first.',
  filters: { ...ALL_FILTERS },
  gap: null,
  unrecognizedStage: null,
};

// `Omit<..., 'unrecognizedStage'>`: that field is a RESULT OF RESOLUTION, not a property of
// a stage. A preset is by definition recognised, so letting each entry declare the field
// would invite one of them to say `unrecognizedStage: 'gate'` and compile. Only
// `presetForStage` sets it, and it sets it in exactly one branch.
const STAGE_PRESETS: Record<LoopStage, Omit<StagePreset, 'unrecognizedStage'>> = {
  schedule: {
    stage: 'schedule',
    title: 'Scheduled for re-evaluation',
    explain:
      'Models past the policy re-evaluation horizon. These are what a cadence would pick up.',
    filters: { ...ALL_FILTERS, lens: 'stale' },
    gap: 'A cadence exists and is DISABLED by design — every firing bills inference — so nothing on this list is scheduled. It is a queue, not a plan.',
  },
  submit: {
    stage: 'submit',
    title: 'Never submitted for evaluation',
    explain:
      'Models with no completed evaluation job. Submitting one is a real action: POST /govern/evals/jobs works and 7 jobs were submitted by hand.',
    filters: { ...ALL_FILTERS, lens: 'never_evaluated' },
    gap: null,
  },
  score: {
    stage: 'score',
    title: 'Scored',
    explain:
      'Models carrying at least one completed evaluation job, with scores parsed from the job output in S3.',
    filters: { ...ALL_FILTERS, lens: 'evaluated' },
    gap: null,
  },
  gate: {
    stage: 'gate',
    title: 'Gate verdicts',
    explain:
      'Every model with a verdict against the policy thresholds. The verdict is four-state: a model can fail, or be impossible to judge — measured 2026-11-03, 3 models scored real results over too few records to clear anything.',
    filters: { ...ALL_FILTERS, lens: 'evaluated' },
    gap: null,
  },
  approve: {
    stage: 'approve',
    title: 'Awaiting approval',
    explain:
      'Models with no recorded approval decision. Policy says model:deploy requires one.',
    filters: { ...ALL_FILTERS, lens: 'unapproved' },
    gap: null,
  },
  operate: {
    stage: 'operate',
    title: 'In production',
    explain: 'Models measured as serving traffic in the invocation window.',
    filters: { ...ALL_FILTERS, production: 'yes' },
    gap: null,
  },
  enforce: {
    stage: 'enforce',
    title: 'Running without governance',
    explain:
      'Models serving traffic with nothing measured about them. This is what enforcement would have stopped.',
    filters: { ...ALL_FILTERS, lens: 'in_production_never_evaluated' },
    gap: 'ENFORCEMENT DOES NOT EXIST. An approval is recorded and nothing stops a denied model being invoked, so this list is a finding and not a backlog — the loop is open here.',
  },
};

/**
 * Preset for a `?stage=` param.
 *
 * AN UNKNOWN STRING FALLS BACK TO "ALL", NEVER TO A STAGE. Falling through to the last
 * entry of a lookup would silently answer a different question than the URL asked, and
 * `enforce` — the one with a published gap — is the last entry.
 */
export function presetForStage(stage: string | null | undefined): StagePreset {
  if (stage === null || stage === undefined) return { ...ALL_PRESET, filters: { ...ALL_FILTERS } };
  const key = stage.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(STAGE_PRESETS, key)) {
    // The full population is the right fallback -- showing nothing would be worse. But the
    // token is carried out so the surface can SAY the filter was not applied, rather than
    // captioning 134 rows "All models" under a URL that claims a stage. See
    // `StagePreset.unrecognizedStage` for the browser-verified case this guards.
    //
    // `stage` is returned raw, not `key`: the reader needs to see what they actually typed
    // or bookmarked, including its original casing.
    return { ...ALL_PRESET, filters: { ...ALL_FILTERS }, unrecognizedStage: stage };
  }
  const found = STAGE_PRESETS[key as LoopStage];
  return { ...found, filters: { ...found.filters }, unrecognizedStage: null };
}

/**
 * Reader-facing sentences for every read that did not answer. Empty means all answered.
 *
 * This is what stops a degraded list from looking complete: with a dead invocation read
 * the table still renders 134 tidy rows and only this says the exposure column is blind.
 */
export function degradedReads(reads: ReadState): string[] {
  const out: string[] = [];
  if (!reads.spineMeasured) {
    out.push('The model population could not be read, so nothing below it can be trusted.');
  }
  if (!reads.catalogMeasured) {
    out.push('The model catalog could not be read, so the population is a floor.');
  }
  if (!reads.evalsMeasured) out.push(READ_FAILURE.evals);
  if (!reads.invocationsMeasured) out.push(READ_FAILURE.invocations);
  else if (reads.invocationsTruncated) {
    out.push(
      'The per-model invocation grouping hit its row cap, so a model shown as not in production may simply have fallen off the list.',
    );
  }
  if (!reads.approvalsMeasured) out.push(READ_FAILURE.approvals);
  if (!reads.driftMeasured) out.push(READ_FAILURE.drift);
  if (!reads.dependenciesMeasured) {
    out.push(
      'The dependency read did not answer, so "no dependents" is unknown rather than clear — do not read this list as a retirement plan.',
    );
  }
  return out;
}
