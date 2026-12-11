/**
 * modelDossierDerive — every derivation behind the per-model dossier (Level 3).
 *
 * ONE model, eight sections, one screen. Each section rests on a DIFFERENT read, so each
 * carries its own `read` state and its own `method`. The component renders; it decides
 * nothing. Everything below is pure and value-assertable, because `tsc` cannot tell a null
 * from a zero — `approved ?? false`, `drift ?? 0`, `deps ?? {}` and `days || '—'` are all
 * perfectly typed and every one of them turns "we could not look" into a reassuring
 * answer. Only a value assertion stops them.
 *
 * Gated by src/tests/test_model_dossier_derive.test.ts.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * THREE CORRECTIONS TO WHAT THIS MODULE WAS BRIEFED TO BUILD. All measured 2026-11-03 by
 * driving the live endpoints on this host (`curl localhost:8000/api/v1/govern/...`). Each
 * one would have shipped a plausible, self-consistent, wrong number.
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * 1. THE SPINE ONCE PUBLISHED `legacyTime` UNDER A FIELD NAMED `eol_date`. FIXED IN THE
 *    SERVICE ON 2026-11-03 — AND THIS SECTION'S WORKAROUND WAS REMOVED THE SAME DAY.
 *
 *    THE BUG, as it stood until 2026-11-03: `govern_model_onboarding_service.py` read
 *    `lc.get("legacyTime")` into `eol_date`. `legacyTime` is the date AWS MARKED the model
 *    LEGACY and is past by construction for every LEGACY model, so a countdown from that
 *    field was negative for the entire LEGACY set — it rendered eight models as already
 *    dead while the earliest real sunset was three weeks away. This module detected that
 *    and deliberately published no sunset date at all.
 *
 *    THE FIX: the service now reads `lc.get("endOfLifeTime")` into `eol_date` and
 *    `lc.get("legacyTime")` into a NEW `legacy_at`. So, on the wire today:
 *
 *        eol_date   = modelLifecycle.endOfLifeTime  — when the model STOPS SERVING.
 *                                                     The only date a countdown may use.
 *        legacy_at  = modelLifecycle.legacyTime     — when AWS MARKED it LEGACY.
 *                                                     Past by construction. Provenance,
 *                                                     never a countdown.
 *
 *    WHICH IS WHY THE WORKAROUND IS NOW ITSELF THE DEFECT, and why this block replaced it
 *    rather than being deleted: an author who reads "publishes no sunset date" and re-adds
 *    the guard would re-break a surface the customer needs. `endOfLifeAt` reads `eol_date`,
 *    `legacyAt` reads `legacy_at`, and neither may be sourced from the other.
 *
 *    THE EVIDENCE, measured 2026-11-03 via `bedrock:ListFoundationModels` in us-east-1 and
 *    us-east-2. 13 LEGACY catalog rows = 8 distinct canonical models; 0 of the 8 lack an
 *    `endOfLifeTime` and 0 of 208 ACTIVE models carry one, so `eol_date !== null` is
 *    equivalent to LEGACY, exactly. All 8 pairs (legacyTime / endOfLifeTime):
 *
 *        ai21.jamba-1-5-large-v1:0              2026-05-26 / 2026-11-26
 *        ai21.jamba-1-5-mini-v1:0               2026-05-26 / 2026-11-26
 *        anthropic.claude-opus-4-1-20250805     2026-07-08 / 2027-01-08
 *        anthropic.claude-sonnet-4-5-20250929   2026-10-08 / 2027-04-08
 *        twelvelabs.marengo-embed-2-7-v1:0      2026-05-29 / 2026-11-30
 *        twelvelabs.pegasus-1-2-v1:0            2026-09-22 / 2027-03-22
 *        writer.palmyra-x4-v1:0                 2026-09-09 / 2027-03-09
 *        writer.palmyra-x5-v1:0                 2026-09-21 / 2027-03-21
 *
 *    The gap is 181-185 days: {181, 181, 181, 182, 184, 184, 184, 185} over the 8 pairs
 *    above, computed with date arithmetic 2026-11-03. It is NOT "exactly six months", and
 *    it is NOT "~183 days" — 183 does not occur in that set at all. Both wordings were in
 *    this repo, each an approximation restated as an identity, and the second was handed to
 *    the agent that wrote this file in its briefing. Do not derive one date from the other
 *    by ANY offset: read the field.
 *
 *    THE REMAINING TRAP, and it is the one a "cleanup" will hit: `daysToEndOfLife` is
 *    `null` whenever `eol_date` is, which is all 208 ACTIVE models. `?? 0` there publishes
 *    "sunsets today" for the entire healthy estate. A NEGATIVE value means genuinely past
 *    end of life and is rendered as such, never clamped.
 *
 * 2. `approved` IS `false` ON ALL 134 MODELS, NOT `null`, AND `false` MEANS "NO RECORDED
 *    APPROVAL" — NEVER "REJECTED", AND NOT "NO DECISION RECORDED" EITHER.
 *
 *    Measured: `approvals_measured: true`, `approval_source: "approval-store"` on all 134,
 *    `approved: false` on all 134 — so the store answered and holds no approval for any
 *    model. The PREDICATE is the part that matters and it is at
 *    `govern_model_onboarding_service.py:329`:
 *    `(row.get("status") or "").lower() == "approved"` over rows filtered to
 *    `resource_kind == "model"`, with `:370` defaulting an absent model to `False`. The
 *    field therefore cannot distinguish "no row exists" from "a row exists and was
 *    declined", and the stronger phrasing — "no DECISION recorded" — excludes the declined
 *    case. That is the flattering direction, so this module does not use it; see
 *    `APPROVAL_AMBIGUITY_NOTE`, which states the limit on screen.
 *
 *    `ApprovalState` has NO `rejected` member: a rejection is not a string this module can
 *    accidentally render, it is a state that does not compile.
 *
 * 3. `invocations === null` MEANS TWO DIFFERENT THINGS AND THE DECIDING FLAG IS ON THE
 *    RESPONSE, NOT THE ROW.
 *
 *    `govern_model_onboarding_service.py:371` reads `usage.get(cid) if usage_measured else
 *    None`. Measured: 7 of the 8 LEGACY models carry `invocations: null` while
 *    `invocations_measured` is `true` — so a row-level `invocations == null ? 'not
 *    measured'` mislabels seven measured answers, and the same expression with the flag
 *    false publishes an unmeasured fleet as clean. `usageView` takes the FLAG, which is
 *    why it takes an object rather than a number.
 *
 * ── THE REST OF THE CONTRACT ──────────────────────────────────────────────────────────
 *
 * A MEASURED ZERO IS A RESULT AND MUST NOT LOOK LIKE A MISSING ONE. Live on this account:
 * `anthropic.claude-3-5-sonnet-20240620-v1:0` has `quality_mean: 0.0` from a real scored
 * job, and six models carry `days_since_last_eval: 0` (evaluated today). `value || 'not
 * measured'` blanks all seven. Only `=== null` / `=== undefined` checks appear below.
 *
 * AN EMPTY `driftSeries` IS AMBIGUOUS AND `driftMeasured` IS THE DISAMBIGUATOR. 109 of 134
 * models genuinely have no evaluation; a failed read looks identical from the row. The
 * `DriftSectionState` union forces the caller to pick an arm.
 *
 * `dependencies === null` IS "WE COULD NOT LOOK", NEVER "NO DEPENDENTS". For a retirement
 * decision the first is unsafe and the second is a green light, and `safeToRetire` below
 * can only ever be true on the measured arm.
 *
 * EVERY THRESHOLD IS POLICY. Nothing in AWS derives a quality floor, a safety ceiling, a
 * record minimum or a re-evaluation cadence; an operator chose 0.95 / 0.01 / 500 / 90d.
 * `thresholds.provenance` is carried verbatim and must be rendered, never paraphrased.
 *
 * `enforce` DOES NOT EXIST. An approval is recorded and nothing stops a denied model being
 * invoked. `ENFORCEMENT_GAP` below is the sentence that says so, and the dossier renders
 * it in the approval section so the loop is never implied to be closed.
 *
 * NO VERDICT IS RE-DERIVED HERE. `gate_verdict`, `gate_reasons`, `drift_status`,
 * `retirement_signal` and `blocking_reason` are rendered AS PUBLISHED. The only locally
 * computed things are (a) presentation TONE, from structured fields never from parsing the
 * backend's prose, and (b) `extraAlerts`, which are ADDITIVE and carry their own
 * provenance string naming the fields they came from — because the backend's
 * `blocking_reason` for the one LEGACY model in production does not mention LEGACY at all.
 */

import type {
  AwsEvalObservation,
  AwsModelDependencyRow,
  AwsModelDriftRow,
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
  AwsOnboardingThresholds,
  GateVerdict,
} from '../../../api/client';
import { lifecycleBucket, lifecycleLabel, type LifecycleBucket } from '../modelLifecycleStatus';
import {
  DRIFT_KIND_CLASS,
  DRIFT_KIND_LABEL,
  NEVER_EVALUATED,
  NO_BASELINE,
  driftDisplay,
  seriesKey,
  stalenessDisplay,
  type DriftKind,
} from '../drift/modelDriftDerive';
import {
  RETIREMENT_CLASS,
  RETIREMENT_LABEL,
  retirementVerdict,
  type RetirementVerdict,
} from '../dependencies/modelDependencyDerive';
import { VERDICT_CLASS, VERDICT_LABEL } from '../onboarding/modelOnboardingDerive';
import type { LoopModel } from '../loop/useModelControlLoop';

// ═══════════════════════════════════════════════════════════════════════════════════════
// Vocabulary. These strings ARE the honesty contract; the tests pin them.
// ═══════════════════════════════════════════════════════════════════════════════════════

/** Rendered wherever a number could not be read. Never "0", never blank. */
export const NOT_MEASURED = 'not measured';
/** Rendered where a field exists but the source published nothing for it. */
export const NOT_PUBLISHED = 'not published';
/** `days === 0` is a real measurement — today — and is NOT falsy. */
export const TODAY = 'today';

/**
 * The loop's missing rung, stated in one sentence and rendered in the approval section.
 *
 * Measured: an approval is a row in a store. Nothing reads it on an invocation path, so a
 * denied model stays invocable. Any surface that shows approve -> operate without this
 * sentence implies a closed loop that does not exist.
 */
export const ENFORCEMENT_GAP =
  'There is no enforcement rung. An approval decision is recorded in a store and nothing ' +
  'reads it on an invocation path, so a model with no approval — or a denied one — is ' +
  'still invocable. Approval here is a record, not a control.';

/**
 * The null arm of the sunset date, stated truthfully. Replaced `EOL_NOT_ON_THIS_READ` on
 * 2026-11-03; see correction 1. The old string asserted that `eol_date` held `legacyTime`
 * and that the real date was only on `/govern/models/continuity`. Both were true of the
 * old service and both are now FALSE, and it was rendered on screen — so it was not a
 * stale comment, it was a wrong statement about the API in front of a customer.
 *
 * This sentence makes a MEASURED-ABSENCE claim, not a failed-read one, and that is the
 * whole reason it is safe: `bedrock:ListFoundationModels` publishes `endOfLifeTime` for
 * exactly the LEGACY models (8 of 8) and for no ACTIVE model (0 of 208), so a null here is
 * AWS saying nothing is scheduled rather than AVA failing to look.
 */
export const NO_EOL_PUBLISHED =
  'AWS has published no end-of-life date for this model. `modelLifecycle.endOfLifeTime` is ' +
  'absent from its catalog row, which is the case for every model AWS has not yet marked ' +
  'LEGACY — measured 2026-11-03, 0 of 208 ACTIVE models carry the field and 8 of 8 LEGACY ' +
  'models do. This is a measured absence, not a failed read, and it is NOT a commitment ' +
  'that the model will keep serving: AWS can mark a model LEGACY at any time, which is ' +
  'when the date first appears.';

/**
 * The measured arm: the sentence that accompanies a real sunset date.
 *
 * A function rather than a const because it names the two fields AND the direction of the
 * count, and the surface must never show one date while describing the other. Exported so
 * the test can pin it and the render site cannot write its own wording.
 */
export function eolPublishedNote(endOfLifeAt: string, daysToEndOfLife: number | null): string {
  const when =
    daysToEndOfLife === null
      ? 'and AVA could not turn it into a day count'
      : daysToEndOfLife < 0
        ? `and it PASSED ${Math.abs(daysToEndOfLife)} day(s) ago — this model has reached ` +
          'end of life'
        : daysToEndOfLife === 0
          ? 'and that is TODAY'
          : `and that is ${daysToEndOfLife} day(s) away`;
  return (
    `AWS publishes \`modelLifecycle.endOfLifeTime\` for this model as ${endOfLifeAt}, ` +
    `${when}. That is the date the model STOPS SERVING, and it is the only date this ` +
    'surface counts from. The separate "marked LEGACY on" row above is ' +
    '`modelLifecycle.legacyTime` — the day AWS announced the deprecation, which is 181-185 ' +
    'days earlier on the 8 LEGACY models measured 2026-11-03. The two are read from two ' +
    'fields and neither is derived from the other.'
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// Read state — three arms, because "in flight" is not "absent"
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * `reading` exists so a panel still in flight cannot borrow either verdict. Collapsing it
 * onto `not_measured` makes a cold dependency load (213s measured) look like a failure;
 * collapsing it onto `measured` publishes an empty list as a finding.
 */
export type ReadState = 'measured' | 'not_measured' | 'reading';

/** Is a Live badge allowed over this section's numbers. Only one arm qualifies. */
export function badgeLive(read: ReadState): boolean {
  return read === 'measured';
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// Resolution — four arms, and three of them are not "empty"
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Why there is or is not a dossier to render.
 *
 * `not_in_population` and `spine_unreadable` must never collapse: the first says the id is
 * wrong (a 404 for this model), the second says the population itself is unknown and
 * nothing could be said about ANY model. A single "no data" state hides which.
 */
export type DossierResolution = 'found' | 'not_in_population' | 'spine_unreadable' | 'loading';

export const RESOLUTION_MESSAGE: Record<Exclude<DossierResolution, 'found'>, string> = {
  loading: 'Reading the model population…',
  spine_unreadable:
    'The model population could not be read, so nothing can be said about this model — ' +
    'including whether it exists. This is a failed read, not an empty result.',
  not_in_population:
    'This model id is not in the onboarding population. The population read SUCCEEDED and ' +
    'does not contain it, so this is a measured absence rather than a failed look.',
};

// ═══════════════════════════════════════════════════════════════════════════════════════
// IDENTITY
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Where this model sits relative to the catalog.
 *
 * Measured on this account: 124 `in_catalog`, 7 `profile_only`, 3 `evaluated_but_delisted`
 * — mutually exclusive and exhaustive TODAY, but the wire type permits all three false, so
 * `unknown` exists rather than defaulting to `in_catalog`. A model AVA cannot place must
 * not read as a catalogued one.
 */
export type CatalogPlacement =
  | 'in_catalog'
  | 'profile_only'
  | 'evaluated_but_delisted'
  | 'unknown';

export const CATALOG_PLACEMENT_LABEL: Record<CatalogPlacement, string> = {
  in_catalog: 'In catalog',
  profile_only: 'Inference profile only',
  evaluated_but_delisted: 'Evaluated but delisted',
  unknown: 'Placement unknown',
};

export const CATALOG_PLACEMENT_MEANING: Record<CatalogPlacement, string> = {
  in_catalog:
    'bedrock:ListFoundationModels returns this model in the configured region, so the ' +
    'catalog is the authority for its lifecycle and provider.',
  profile_only:
    'Reachable only through an inference profile — the region catalog does not list it, ' +
    'so its lifecycle and provider are not published here.',
  evaluated_but_delisted:
    'Real evaluation history exists for this model and the catalog has no row for it. It ' +
    'was measurable once and is no longer listed, so nothing current can be read about it.',
  unknown:
    'None of the three placement flags is set, so AVA cannot say where this model sits. ' +
    'This is not a catalog listing.',
};

export function catalogPlacement(row: AwsModelOnboardingRow): CatalogPlacement {
  // Order matters: `evaluated_but_delisted` is the sharpest and is checked first, so a
  // payload that ever set two flags cannot hide the delisting behind a catalog row.
  if (row.evaluated_but_delisted) return 'evaluated_but_delisted';
  if (row.profile_only) return 'profile_only';
  if (row.in_catalog) return 'in_catalog';
  return 'unknown';
}

export interface IdentityView {
  modelId: string;
  displayName: string;
  /** null when the catalog published no provider. NOT 'Amazon', NOT blank. */
  provider: string | null;
  providerText: string;
  placement: CatalogPlacement;
  placementLabel: string;
  placementMeaning: string;
  read: ReadState;
  method: string;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// LIFECYCLE — and the correction that defines it
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface LifecycleView {
  bucket: LifecycleBucket;
  label: string;
  /**
   * `modelLifecycle.legacyTime` from the spine's `legacy_at` field — the day AWS MARKED
   * this model LEGACY. NEVER `eol_date`: that is the sunset, 181-185 days later.
   * null when AWS published no date (every ACTIVE model).
   */
  legacyAt: string | null;
  legacyAtText: string;
  /**
   * Days SINCE the legacy mark. Positive means it is already in the past — which is true
   * for all 8 LEGACY models on this account. A real `0` means marked LEGACY today.
   * null when there is no date to subtract.
   */
  daysSinceLegacy: number | null;
  daysSinceLegacyText: string;
  /**
   * `modelLifecycle.endOfLifeTime` from the spine's `eol_date` field — the day the model
   * STOPS SERVING. null for every model AWS has not marked LEGACY.
   *
   * Was typed as the literal `null` until 2026-11-03, when the service began publishing
   * the real date; see correction 1. Widening it back to `null` would delete the countdown
   * from the only surface that shows it per model.
   */
  endOfLifeAt: string | null;
  endOfLifeAtText: string;
  /**
   * Days UNTIL the end of life. Three distinct meanings and all three are load-bearing:
   *   `n > 0`  still serving, n days left
   *   `n < 0`  PAST end of life — a live finding, never clamped to 0
   *   `null`   AWS published no date. NOT "sunsets today".
   */
  daysToEndOfLife: number | null;
  daysToEndOfLifeText: string;
  /**
   * True ONLY when a date was published and the INSTANT has passed. A null date can never
   * set this, which is why it is not `(daysToEndOfLife ?? 0) <= 0`; and it is compared on
   * the instant rather than on `daysToEndOfLife < 0` so a model that stopped serving
   * earlier today is not reported as still serving.
   */
  pastEndOfLife: boolean;
  /**
   * The sentence rendered beside the dates — `eolPublishedNote(...)` on the measured arm,
   * `NO_EOL_PUBLISHED` on the null one. Never a claim about a field the code did not read.
   */
  endOfLifeNote: string;
  /** LEGACY and MEASURED in production. The sharpest row in the module: a dated outage. */
  legacyInProduction: boolean;
  /** LEGACY while production use is UNKNOWN. Weaker, and deliberately a separate flag. */
  legacyUsageUnknown: boolean;
  read: ReadState;
  method: string;
}

/**
 * Whole days between two instants, or null.
 *
 * Returns null for an unparseable date rather than NaN or 0: `new Date('nonsense')`
 * yields NaN, and `NaN` formatted with `|| 0` becomes "today".
 */
export function wholeDaysBetween(fromIso: string | null | undefined, nowMs: number): number | null {
  if (fromIso === null || fromIso === undefined || fromIso === '') return null;
  const t = Date.parse(fromIso);
  if (Number.isNaN(t)) return null;
  return Math.floor((nowMs - t) / 86_400_000);
}

/**
 * Elapsed days as text. THREE distinct outputs for three distinct facts.
 *   `0`        -> 'today'        a real measurement, not a blank
 *   `n > 0`    -> 'n days ago'
 *   `null`     -> 'not measured'
 * `days || '—'` collapses the first into the third, which is the bug this kills.
 */
export function formatDaysAgo(days: number | null): string {
  if (days === null) return NOT_MEASURED;
  if (days === 0) return TODAY;
  if (days < 0) return `in ${Math.abs(days)} day(s)`;
  return `${days} day(s) ago`;
}

/**
 * Whole days from now UNTIL an instant, signed, or null. The forward twin of
 * `wholeDaysBetween`, added 2026-11-03 with the real `endOfLifeTime`.
 *
 * NOT `-wholeDaysBetween(...)`, and NOT `Math.floor`. Both of those are wrong on one side
 * of zero and the error is the flattering direction each time:
 *   - negating a floor is a ceil, so a sunset 22h away comes back as 1 FULL day remaining;
 *   - flooring the signed delta rounds a magnitude UP once it is negative, so a model 29d
 *     4h past its end of life reports 30 days past.
 * `Math.trunc` takes whole days in whichever direction the count runs, so neither
 * "remaining" nor "elapsed" is ever rounded up. `-0` is normalised to `0` so a caller's
 * `Object.is` comparison (which is what vitest's `toBe` uses) cannot see two zeroes.
 *
 * DIVERGENCE, KNOWN AND UNRESOLVED as of 2026-11-03. `loop/modelLoopDerive.ts` carries a
 * sibling `daysUntil` that uses `Math.floor`, and a comment there calls the two "the same
 * semantics". They agree for every FUTURE sunset — which is all 8 on this account today —
 * and disagree by exactly one day once a sunset has passed, where floor reports 30 for a
 * model 29d 4h dead. Verified by reading that file, not by running it. If the two are ever
 * merged into a shared util, trunc is the behaviour to keep and that file's comment is the
 * one to correct.
 */
export function wholeDaysUntil(toIso: string | null | undefined, nowMs: number): number | null {
  if (toIso === null || toIso === undefined || toIso === '') return null;
  const t = Date.parse(toIso);
  if (Number.isNaN(t)) return null;
  const days = Math.trunc((t - nowMs) / 86_400_000);
  return days === 0 ? 0 : days;
}

/**
 * Has a published instant already passed. null/unparseable is FALSE — an absent date is
 * never a breach.
 *
 * Separate from `wholeDaysUntil(...) < 0` on purpose: a truncated day count is `0` for
 * anything inside the last 24 hours, so a model that stopped serving this morning would
 * read as not-yet-past. This compares the instants, so the day count can say "today"
 * while the breach flag says it has happened — which is both facts, correctly.
 */
export function instantHasPassed(iso: string | null | undefined, nowMs: number): boolean {
  if (iso === null || iso === undefined || iso === '') return false;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  return t < nowMs;
}

/**
 * Remaining days as text. FOUR distinct outputs for four distinct facts.
 *   `n > 0`  -> 'in n day(s)'
 *   `0`      -> 'today'            a real measurement
 *   `n < 0`  -> 'n day(s) ago'     PAST end of life. Reported, never clamped to 0 or to
 *                                  'today' — a model still serving past its sunset is the
 *                                  sharpest fact this section can carry.
 *   `null`   -> 'not published'    and deliberately NOT `NOT_MEASURED`: AWS answered and
 *                                  published no date (0 of 208 ACTIVE models carry one),
 *                                  so this is a measured absence, not a failed look.
 */
export function formatDaysUntil(days: number | null): string {
  if (days === null) return NOT_PUBLISHED;
  if (days === 0) return TODAY;
  if (days < 0) return `${Math.abs(days)} day(s) ago`;
  return `in ${days} day(s)`;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// EVIDENCE — and the one flag that stops an off-scale score becoming a percentage
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface MeanDisplay {
  /** null = NOT MEASURED. Never 0 — on safety, 0 is the BEST possible value. */
  value: number | null;
  /** What to render. A percentage ONLY when the metric set is on a 0-1 scale. */
  text: string;
  /** False when the scale exceeds unit, so no '%' may ever be appended downstream. */
  isPercent: boolean;
  measured: boolean;
}

/**
 * A quality or safety mean, rendered honestly.
 *
 * TWO RULES, BOTH VALUE-ONLY.
 *
 * 1. `null` has NO numeric fallback. For safety this matters most: a fabricated 0 is the
 *    most flattering possible lie, and it is indistinguishable from a genuinely perfect
 *    score. 112 of 134 models on this account have no mean at all.
 *
 * 2. A measured `0` renders as a number. `anthropic.claude-3-5-sonnet-20240620-v1:0`
 *    carries `quality_mean: 0.0` from a real scored job and it is the reason that model
 *    FAILS the gate. `value || NOT_MEASURED` erases the single worst result on the estate.
 *
 * `scale_exceeds_unit` is the third rule: one of the four metric sets on this account
 * (Accuracy / Robustness / Toxicity, set `fdd1be0bdc3d`) scores Robustness at 14-20, so
 * `value * 100` would publish "1400%". Off-scale values render raw, at 4dp.
 */
export function meanDisplay(
  value: number | null | undefined,
  scaleExceedsUnit: boolean,
): MeanDisplay {
  if (value === null || value === undefined) {
    return { value: null, text: NOT_MEASURED, isPercent: false, measured: false };
  }
  if (scaleExceedsUnit) {
    return { value, text: value.toFixed(4), isPercent: false, measured: true };
  }
  return { value, text: `${(value * 100).toFixed(1)}%`, isPercent: true, measured: true };
}

/** A count that may not have been measured. A real 0 renders as "0". */
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  return String(value);
}

export interface EvidenceView {
  evaluated: boolean;
  jobCount: number;
  /** null when no job was named. NOT a blank cell. */
  bestJobName: string | null;
  bestJobText: string;
  quality: MeanDisplay;
  safety: MeanDisplay;
  recordsScored: number | null;
  recordsText: string;
  metricSetSize: number | null;
  metricSetText: string;
  scaleExceedsUnit: boolean;
  /** Non-null ONLY when the scale is off-unit. The sentence that forbids a percentage. */
  scaleWarning: string | null;
  /**
   * Whether the record count reaches the POLICY minimum, or null when either side is
   * unknown. A boolean here is NOT a gate verdict — the gate publishes its own.
   */
  recordsMeetPolicyMinimum: boolean | null;
  policyMinimumRecords: number | null;
  read: ReadState;
  method: string;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// GATE — four states exist precisely because unexamined is not bad
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface GateView {
  verdict: GateVerdict;
  label: string;
  className: string;
  /** AS PUBLISHED, in the backend's order. Never reworded, never re-ranked. */
  reasons: string[];
  /**
   * True for `fail` ONLY. A measured miss is a finding about the model; `not_evaluated` is
   * a finding about the PROCESS and `undecidable` is a statement about the thresholds.
   * Painting either of those red says "this model is bad" where the truth is "nobody
   * measured it" — which is the whole reason four states exist instead of two.
   */
  isNegativeFinding: boolean;
  /** True for `not_evaluated` and `undecidable`. */
  isUnknown: boolean;
  thresholds: AwsOnboardingThresholds | null;
  /** VERBATIM policy provenance. Rendered, never paraphrased. null when not published. */
  thresholdProvenance: string | null;
  thresholdDescribe: string | null;
  policyNotice: string;
  read: ReadState;
  method: string;
}

export const GATE_POLICY_NOTICE =
  'These are POLICY thresholds an operator chose, not measurements. Nothing in this ' +
  'account derives a quality floor, a safety ceiling or a record minimum.';

export function gateIsNegativeFinding(verdict: GateVerdict): boolean {
  return verdict === 'fail';
}

export function gateIsUnknown(verdict: GateVerdict): boolean {
  return verdict === 'not_evaluated' || verdict === 'undecidable';
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// USAGE — null means two things and the deciding flag is on the RESPONSE
// ═══════════════════════════════════════════════════════════════════════════════════════

export type UsageState = 'in_production' | 'no_traffic_attributed' | 'not_measured';

export interface UsageView {
  state: UsageState;
  /** As published. null is carried through, never coerced. */
  inUse: boolean | null;
  invocations: number | null;
  /** The numerator WITH its window. */
  text: string;
  windowHours: number | null;
  /** WHICH predicate decided this. The repo's two predicates disagree by 4 models. */
  source: string | null;
  read: ReadState;
}

/**
 * Production use, with the response-level flag that makes `null` legible.
 *
 * TAKES AN OBJECT, NOT A NUMBER, ON PURPOSE. `invocations === null` means "measured,
 * nothing attributed" when `invocationsMeasured` is true and "the read did not answer"
 * when it is false. Measured live: 7 of the 8 LEGACY models carry `invocations: null`
 * under `invocations_measured: true`, so a row-only test mislabels seven real answers.
 */
export function usageView(input: {
  inUse: boolean | null | undefined;
  invocations: number | null | undefined;
  invocationsMeasured: boolean;
  invocationsTruncated: boolean;
  windowHours: number | null | undefined;
  source: string | null | undefined;
}): UsageView {
  const windowHours = input.windowHours ?? null;
  const window = windowHours === null ? 'an unstated window' : `the last ${windowHours}h`;
  const source = input.source ?? null;

  if (!input.invocationsMeasured) {
    return {
      state: 'not_measured',
      inUse: input.inUse ?? null,
      invocations: input.invocations ?? null,
      text:
        'The invocation read did not answer, so production use is UNKNOWN for this model. ' +
        'This is not "unused".',
      windowHours,
      source,
      read: 'not_measured',
    };
  }
  if (input.inUse === true) {
    const n = input.invocations;
    const truncated = input.invocationsTruncated
      ? ' The per-model grouping hit its row cap, so this count is a FLOOR.'
      : '';
    return {
      state: 'in_production',
      inUse: true,
      invocations: n ?? null,
      text:
        (n === null || n === undefined
          ? `In production use over ${window}; the invocation count itself was not published.`
          : `${n} invocation(s) over ${window}.`) + truncated,
      windowHours,
      source,
      read: 'measured',
    };
  }
  if (input.inUse === false) {
    return {
      state: 'no_traffic_attributed',
      inUse: false,
      invocations: input.invocations ?? null,
      text:
        `The invocation read answered and attributed no traffic to this model over ${window}. ` +
        'That is a measured zero, not a missing one.',
      windowHours,
      source,
      read: 'measured',
    };
  }
  return {
    state: 'not_measured',
    inUse: null,
    invocations: input.invocations ?? null,
    text:
      'Production use is not published for this model even though the invocation read ' +
      'answered, so it is UNKNOWN rather than unused.',
    windowHours,
    source,
    read: 'not_measured',
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// DRIFT — an empty list is ambiguous and `driftMeasured` is the only disambiguator
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Why the drift section looks the way it does.
 *
 * `read_failed` and `never_evaluated` are the two cases trap 2 of the hook is about: both
 * arrive as an EMPTY `driftSeries`, and only the response-level `driftMeasured` separates
 * "we could not look" from "this model has genuinely never been evaluated" — which is true
 * of 109 of 134 models here. A single empty state would publish a blind read as a clean
 * one 109 times out of 109.
 */
export type DriftSectionState = 'series' | 'never_evaluated' | 'read_failed' | 'reading';

export interface DossierDriftSeries {
  /** React key. The METRIC SET is part of the identity — `nova-pro` holds three series. */
  key: string;
  metricSetKey: string | null;
  metricSetLabel: string;
  metricNames: string[];
  metricCount: number;
  kind: DriftKind;
  label: string;
  className: string;
  observationCount: number;
  /**
   * The at-a-glance sentence. 'No baseline yet' and 'measured, unchanged' are DIFFERENT
   * strings by construction — that distinction is the point of this field.
   */
  summaryText: string;
  qualityText: string;
  safetyText: string;
  qualityDelta: number | null;
  safetyDelta: number | null;
  verdictJudged: boolean;
  qualityRegressed: boolean | null;
  safetyRegressed: boolean | null;
  /** True => deltas are raw, never percentages. One metric set here scores 14-20. */
  scaleExceedsUnit: boolean;
  caveats: string[];
  /** The backend's own sentence about why this series is or is not judgeable. */
  reason: string | null;
  stalenessLabel: string;
  stalenessDays: number | null;
  stalenessDaysText: string;
  horizonDays: number | null;
  lastJob: string | null;
  /** Every scored observation, as published. The chart's only data source. */
  observations: AwsEvalObservation[];
  /**
   * May a line be drawn through these observations.
   *
   * False below `MIN_PLOTTABLE_OBSERVATIONS` readable points. A line through one point is
   * a trend line through no trend — the VISUAL form of the 0.0-drift lie, and one a
   * reader cannot tell from a genuinely flat series. 27 of 139 series on this account hold
   * exactly one observation, so this is the common case, not the edge case.
   */
  chartable: boolean;
}

/** Two points is the minimum that can show a direction. Mirrors MIN_OBSERVATIONS_FOR_DRIFT. */
export const MIN_PLOTTABLE_OBSERVATIONS = 2;

/**
 * How many observations carry a readable quality mean.
 *
 * `=== null` and not truthiness: `anthropic.claude-3-5-sonnet-20240620-v1:0` scored a real
 * `quality_mean: 0.0`, and `filter(o => o.quality_mean)` drops it — which would hide the
 * single worst evaluation on the estate from its own chart.
 */
export function plottableObservations(observations: AwsEvalObservation[]): number {
  return observations.filter((o) => o.quality_mean !== null && o.quality_mean !== undefined)
    .length;
}

export interface DriftSectionView {
  state: DriftSectionState;
  series: DossierDriftSeries[];
  seriesCount: number;
  /** Non-null on every state except `series`. The sentence that names which empty this is. */
  emptyExplanation: string | null;
  read: ReadState;
  method: string;
}

/**
 * One drift series, rendered.
 *
 * The deltas and the verdict come straight from `driftDisplay`, which already refuses to
 * publish a number below two observations. `summaryText` is added here and is the field
 * the dossier leans on: a reader must be able to tell "nobody has a baseline for this" from
 * "we compared it and it did not move" without reading a number, because those two look
 * identical the moment a null becomes a 0.
 */
export function driftSeriesView(row: AwsModelDriftRow): DossierDriftSeries {
  const d = driftDisplay(row);
  const st = stalenessDisplay(row.staleness);
  const comparison = row.drift ?? null;

  let summaryText: string;
  if (d.kind === 'never_evaluated') {
    summaryText = `${NEVER_EVALUATED} — no observation exists, so drift is UNKNOWN.`;
  } else if (d.kind === 'no_baseline') {
    summaryText =
      `${NO_BASELINE} — ${row.observation_count} observation, so drift is UNKNOWN, not zero.`;
  } else if (d.kind === 'undecidable') {
    summaryText =
      `Cannot compare — ${row.observation_count} observations exist but the pair is not ` +
      'comparable, so the deltas below are arithmetic with NO verdict.';
  } else if (d.qualityDelta === 0 && d.safetyDelta === 0) {
    summaryText = 'Measured and unchanged — both deltas are exactly 0.0000 across the pair.';
  } else {
    summaryText = `Measured — quality ${d.qualityText}, safety ${d.safetyText}.`;
  }

  return {
    key: seriesKey(row),
    metricSetKey: row.metric_set_key ?? null,
    // THE JUDGE IS IN THE LABEL BECAUSE IT IS IN THE IDENTITY. The backend splits the
    // drift series on (metric set, judge), so `anthropic.claude-3-7-sonnet-20250219-v1:0`
    // has two live rows sharing `metric_set_key` e8431d3f8f2b. A label naming only the
    // metric set would render them as two identical headings — indistinguishable from a
    // duplicate, which is the reading a user would reasonably take.
    metricSetLabel:
      row.metric_set_key === null || row.metric_set_key === undefined
        ? 'No metric set — this model has never been evaluated'
        : row.judge_models && row.judge_models.length > 0
          ? `Metric set ${row.metric_set_key}, judged by ${row.judge_models.join(', ')}`
          : row.judge_key === '0:'
            ? `Metric set ${row.metric_set_key}, no LLM judge`
            : `Metric set ${row.metric_set_key}`,
    metricNames: row.metric_names,
    metricCount: row.metric_names.length,
    kind: d.kind,
    label: DRIFT_KIND_LABEL[d.kind],
    className: DRIFT_KIND_CLASS[d.kind],
    observationCount: row.observation_count,
    summaryText,
    qualityText: d.qualityText,
    safetyText: d.safetyText,
    qualityDelta: d.qualityDelta,
    safetyDelta: d.safetyDelta,
    verdictJudged: d.verdictJudged,
    qualityRegressed: d.qualityRegressed,
    safetyRegressed: d.safetyRegressed,
    scaleExceedsUnit: comparison?.scale_exceeds_unit === true,
    caveats: comparison?.caveats ?? [],
    reason: d.reason,
    stalenessLabel: st.label,
    stalenessDays: st.days,
    stalenessDaysText: st.daysText,
    horizonDays: st.horizonDays,
    lastJob: st.lastJob,
    observations: row.observations,
    chartable: plottableObservations(row.observations) >= MIN_PLOTTABLE_OBSERVATIONS,
  };
}

export function driftSection(input: {
  series: AwsModelDriftRow[];
  driftMeasured: boolean;
  enriching: boolean;
  method: string;
}): DriftSectionView {
  const views = input.series.map(driftSeriesView);

  // A series handed over by a source that disclaims itself is NOT evidence, so it must not
  // badge Live. Unreachable through `useModelControlLoop`, which nulls non-live rows before
  // grouping — but the dependency half of this module needs the identical check for a
  // reachable case, and an asymmetry here is how the next refactor loses it. Checked BEFORE
  // the non-empty arm, so rows cannot arrive under a measured badge.
  if (!input.driftMeasured && views.length > 0) {
    return {
      state: 'read_failed',
      series: [],
      seriesCount: 0,
      emptyExplanation:
        'The drift source returned series while reporting itself NOT live, so they are not ' +
        'evidence and are withheld. Treated as a failed read, never as "unchanged".',
      read: 'not_measured',
      method: input.method,
    };
  }

  if (views.length > 0) {
    return {
      state: 'series',
      series: views,
      seriesCount: views.length,
      emptyExplanation: null,
      read: 'measured',
      method: input.method,
    };
  }
  // Empty. Three different reasons, and they must not share a rendering.
  if (input.driftMeasured) {
    return {
      state: 'never_evaluated',
      series: [],
      seriesCount: 0,
      emptyExplanation:
        'The drift read ANSWERED and holds no series for this model, so it has never been ' +
        'evaluated. Drift is unknown because there is nothing to compare, not because the ' +
        'look failed. 109 of 134 models on this account are in this state.',
      read: 'measured',
      method: input.method,
    };
  }
  if (input.enriching) {
    return {
      state: 'reading',
      series: [],
      seriesCount: 0,
      emptyExplanation: 'The drift read is still in flight. There is no verdict yet, either way.',
      read: 'reading',
      method: input.method,
    };
  }
  return {
    state: 'read_failed',
    series: [],
    seriesCount: 0,
    emptyExplanation:
      'The drift read did NOT answer, so this blank is a failed look and not an absence of ' +
      'evaluations. Nothing here may be read as "unchanged".',
    read: 'not_measured',
    method: input.method,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// DEPENDENCIES — null is "could not look", and a retirement decision rests on it
// ═══════════════════════════════════════════════════════════════════════════════════════

export type DependencySectionState = 'measured' | 'could_not_look' | 'reading';

export interface DependencySectionView {
  state: DependencySectionState;
  row: AwsModelDependencyRow | null;
  /** null on every non-measured arm. NEVER 0 — zero dependents is a green light. */
  declaredCount: number | null;
  observedCount: number | null;
  agentsUnique: number | null;
  agentsAmbiguous: number | null;
  observedInvocations: number | null;
  observedInvocationsText: string;
  /** The backend's published signal and guidance, as-is. null when we could not look. */
  retirement: RetirementVerdict | null;
  retirementLabel: string;
  retirementClassName: string;
  /**
   * True ONLY on the measured arm with a measured `no_dependents` signal. This is the one
   * boolean a retirement action may read, and it is computed in exactly one place so it
   * cannot drift between a badge, a filter and a button.
   */
  safeToRetire: boolean;
  /** The section headline. On `could_not_look` this is the WARNING. */
  statement: string;
  /** Ambiguity preserved: edges that could be any of several agents. */
  ambiguousEdgeCount: number | null;
  windowHours: number | null;
  read: ReadState;
  method: string;
}

export function dependencySection(input: {
  row: AwsModelDependencyRow | null;
  dependenciesMeasured: boolean;
  enriching: boolean;
  method: string;
}): DependencySectionView {
  const unknown = (
    state: DependencySectionState,
    read: ReadState,
    statement: string,
  ): DependencySectionView => ({
    state,
    row: null,
    declaredCount: null,
    observedCount: null,
    agentsUnique: null,
    agentsAmbiguous: null,
    observedInvocations: null,
    observedInvocationsText: NOT_MEASURED,
    retirement: null,
    retirementLabel: RETIREMENT_LABEL.unknown,
    retirementClassName: RETIREMENT_CLASS.unknown,
    // Hard false on every arm but the measured one. The whole section exists for this line.
    safeToRetire: false,
    statement,
    ambiguousEdgeCount: null,
    windowHours: null,
    read,
    method: input.method,
  });

  if (input.row === null) {
    if (input.enriching) {
      return unknown(
        'reading',
        'reading',
        'The dependency read is still in flight — measured at 213s cold and 0.02s warm, so a ' +
          'first load genuinely takes this long. No dependency claim can be made yet, in ' +
          'either direction.',
      );
    }
    return unknown(
      'could_not_look',
      'not_measured',
      'WE COULD NOT LOOK. No dependency row came back for this model, which is NOT "no ' +
        'dependents". Retiring on this evidence is unsafe: the reassuring answer and the ' +
        'broken answer are the same blank.',
    );
  }
  if (!input.dependenciesMeasured) {
    // A row arrived but the source declared itself not live. The row is not evidence.
    return unknown(
      'could_not_look',
      'not_measured',
      'The dependency source returned a row while reporting itself NOT live, so its edges ' +
        'are not evidence. Treated as "we could not look".',
    );
  }

  const row = input.row;
  const verdict = retirementVerdict(row);
  const edges = [...row.declared_edges, ...row.observed_edges];
  const windowHours = edges.find((e) => e.window_hours !== null && e.window_hours !== undefined)
    ?.window_hours ?? null;
  const observedInvocations = row.observed_invocations ?? null;

  return {
    state: 'measured',
    row,
    declaredCount: row.declared_count,
    observedCount: row.observed_count,
    agentsUnique: row.agents_unique,
    agentsAmbiguous: row.agents_ambiguous,
    observedInvocations,
    observedInvocationsText: formatCount(row.observed_invocations),
    retirement: verdict,
    retirementLabel: verdict.label,
    retirementClassName: verdict.className,
    safeToRetire: verdict.safeToRetire,
    statement: verdict.reason,
    ambiguousEdgeCount: edges.filter((e) => e.ambiguous).length,
    windowHours: windowHours ?? null,
    read: 'measured',
    method: input.method,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// APPROVAL — there is no `rejected` state, by construction
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * The three approval states. NOTE WHAT IS ABSENT: there is no `rejected` member.
 *
 * ── WHAT `approved: false` ACTUALLY MEANS, READ OFF THE BACKEND RATHER THAN INFERRED ───
 *
 * `govern_model_onboarding_service.py:329` computes it as
 * `(row.get("status") or "").lower() == "approved"` over DynamoDB rows filtered to
 * `resource_kind == "model"`, and `:370` defaults a model with no row at all to `False`.
 * So the wire field answers exactly ONE question: **does an APPROVED row exist for this
 * model**. It CANNOT distinguish "no decision was ever recorded" from "a decision was
 * recorded and it was not an approval".
 *
 * That is why this state is `no_approval_recorded` and not `no_decision_recorded`. The
 * first name is what the field measures; the second overclaims — and it overclaims in the
 * FLATTERING direction, because "nobody has looked at this yet" is a far softer finding
 * than "somebody looked and declined". An earlier draft of this module used the second
 * name on the strength of the backend's prose ("Cleared the gate but has no recorded
 * approval decision", 17 rows) rather than its predicate. The prose happens to be true of
 * this account today and is not a statement the field can support in general.
 *
 * Measured 2026-11-03: all 134 models carry `approved: false` with
 * `approvals_measured: true` and `approval_source: "approval-store"`, i.e. the DynamoDB
 * scan succeeded and returned no `resource_kind == "model"` row with an approved status.
 * So on this account the arm genuinely is "no decision at all" — but the UI says only what
 * the field proves, and `ambiguityNote` below states the limit on screen.
 *
 * Making `rejected` absent from the union rather than merely unused is deliberate, and it
 * is the same device as `CoreModuleId` elsewhere in Govern: a rejection is not a string a
 * future author can accidentally render, it is a state that does not compile.
 */
export type ApprovalState = 'approved' | 'no_approval_recorded' | 'unknown';

export const APPROVAL_LABEL: Record<ApprovalState, string> = {
  approved: 'Approved',
  // "No recorded approval" — the absence of an approval, which is what the field measures.
  // NOT "no decision recorded", which the field cannot prove, and NOT "rejected".
  no_approval_recorded: 'No recorded approval',
  unknown: 'Unknown — the approval read did not answer',
};

/**
 * Colour per approval state.
 *
 * `no_approval_recorded` is AMBER, never red: red reads as "this model was turned down",
 * and the field cannot support that claim about any model. `unknown` gets the dashed slate
 * every other unmeasured thing in Govern wears, so it can never be mistaken for a decision.
 */
export const APPROVAL_CLASS: Record<ApprovalState, string> = {
  approved: 'bg-emerald-50 text-emerald-700 border-emerald-200/70',
  no_approval_recorded: 'bg-amber-50 text-amber-700 border-amber-200/70',
  unknown: 'bg-slate-100 text-slate-600 border-slate-300/70 border-dashed',
};

export const APPROVAL_REASON: Record<ApprovalState, string> = {
  approved:
    'The approval store holds a row for this model whose status is "approved". Note the ' +
    'backend rule: any approval wins over a later pending or denied row for the same ' +
    'model, because the question the field answers is whether an approval exists.',
  no_approval_recorded:
    'The approval store ANSWERED and holds no approved row for this model, so there is no ' +
    'sign-off. This is NOT a rejection — nothing here says anyone declined it.',
  unknown:
    'The approval read did not answer, so approval state is UNKNOWN. It is neither approved ' +
    'nor unapproved, and must not be rendered as either.',
};

/**
 * The limit of the measurement, rendered beside the `no_approval_recorded` arm.
 *
 * Without this the label is read as "nobody has looked yet", which the field does not say.
 */
export const APPROVAL_AMBIGUITY_NOTE =
  'What this measures, exactly: a DynamoDB scan of the approval store for a row with ' +
  'resource_kind="model" and status="approved". A model with NO row and a model with a ' +
  'row that was declined both land here, and the payload cannot tell them apart. Measured ' +
  '2026-11-03 the store holds no model rows at all, so today this arm is the first case — ' +
  'but read it as "no approval on file", never as "no decision taken".';

export function approvalState(input: {
  approved: boolean | null | undefined;
  approvalsMeasured: boolean;
}): ApprovalState {
  if (!input.approvalsMeasured) return 'unknown';
  if (input.approved === true) return 'approved';
  if (input.approved === false) return 'no_approval_recorded';
  return 'unknown';
}

export interface ApprovalView {
  state: ApprovalState;
  label: string;
  className: string;
  reason: string;
  /** As published. null is carried, never coerced to false. */
  approved: boolean | null;
  /** WHICH store answered. null when not published. */
  source: string | null;
  /**
   * A model in production with no recorded sign-off. A finding about the PROCESS, stated
   * as such — never a finding about the model's quality.
   */
  processGap: boolean;
  /**
   * The estate line, straight off the backend funnel: numerator and denominator, no ratio.
   * null when the funnel was not published. A percentage is deliberately NOT computed —
   * "0%" over a store that holds no decisions is a fabricated pipeline statistic.
   */
  estateLine: string | null;
  /**
   * Non-null ONLY on the `no_approval_recorded` arm: the sentence stating what the field
   * can and cannot distinguish. The other two arms have no such ambiguity.
   */
  ambiguityNote: string | null;
  /** The loop's missing rung. Rendered here so approval is never read as a control. */
  enforcementGap: string;
  read: ReadState;
  method: string;
}

export function approvalEstateLine(funnel: AwsOnboardingFunnel | null | undefined): string | null {
  if (!funnel) return null;
  // THE ONE `?? 0` IN THIS FILE, and it is deliberate. `by_stage` is a
  // `Partial<Record<OnboardingStage, number>>`: the backend omits a stage with no members,
  // and the buckets partition a `total` that is published separately. So an absent key is a
  // MEASURED zero, exactly as `modelOnboardingDerive.stageCounts` already treats it. The
  // unmeasured case is a missing FUNNEL, which returns null on the line above — which is
  // why that guard comes first and is not a convenience.
  const approved = funnel.by_stage?.approved ?? 0;
  // "carry an approval" and not "carry an approval DECISION": the funnel's `approved` stage
  // counts models with an approved row, for the same reason the row-level state does.
  return `${approved} of ${funnel.total} model(s) in this population carry a recorded approval.`;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// BLOCKER — the backend's sentence, verbatim; only the colour is ours
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Presentation tone. NOT a verdict.
 *
 * Derived from STRUCTURED fields (`in_use`, `gate_verdict`, `lifecycle`) and never by
 * parsing the backend's prose, because a regex over a sentence is a second implementation
 * of the backend's severity order and would silently drift the day the wording changes.
 * The sentence itself is always rendered verbatim.
 */
export type BlockerTone = 'critical' | 'warning' | 'neutral' | 'unknown';

export interface BlockerView {
  /** VERBATIM from `blocking_reason`. Never reworded. null when none was published. */
  reason: string | null;
  /** What to render. On the unpublished arm this says so — it does NOT say "all clear". */
  text: string;
  published: boolean;
  /** Colour and ordering ONLY. */
  tone: BlockerTone;
  provenance: string;
  read: ReadState;
}

export const BLOCKER_PROVENANCE =
  'Computed by the backend in severity order and published as `blocking_reason`. Rendered ' +
  'verbatim — AVA does not re-rank or re-word it.';

export function blockerTone(input: {
  blockingReason: string | null | undefined;
  inUse: boolean | null | undefined;
  gateVerdict: GateVerdict;
  lifecycle: string | null | undefined;
}): BlockerTone {
  if (input.blockingReason === null || input.blockingReason === undefined) return 'unknown';
  const serving = input.inUse === true;
  if (serving && input.gateVerdict === 'not_evaluated') return 'critical';
  if (input.gateVerdict === 'fail') return 'critical';
  if (serving && lifecycleBucket(input.lifecycle) === 'LEGACY') return 'critical';
  return 'warning';
}

export function blockerView(input: {
  blockingReason: string | null | undefined;
  inUse: boolean | null | undefined;
  gateVerdict: GateVerdict;
  lifecycle: string | null | undefined;
  spineMeasured: boolean;
}): BlockerView {
  const tone = blockerTone(input);
  const reason = input.blockingReason ?? null;
  if (reason === null) {
    return {
      reason: null,
      // NOT "nothing is wrong". The backend computed no reason; that is a different fact.
      text:
        'The backend published no blocking reason for this model. That is not a statement ' +
        'that nothing is wrong — no reason was computed, so there is nothing to report ' +
        'either way.',
      published: false,
      tone: 'unknown',
      provenance: BLOCKER_PROVENANCE,
      read: 'not_measured',
    };
  }
  return {
    reason,
    text: reason,
    published: true,
    tone,
    provenance: BLOCKER_PROVENANCE,
    read: input.spineMeasured ? 'measured' : 'not_measured',
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// ADDITIVE ALERTS — things the backend's blocking_reason does not say
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * An AVA-computed alert, kept strictly separate from `BlockerView` so it is never mistaken
 * for a backend verdict. Each one carries the fields it was computed from.
 *
 * WHY THIS EXISTS AT ALL, given the rule against re-deriving verdicts: the backend's
 * `blocking_reason` for `anthropic.claude-sonnet-4-5-20250929-v1:0` — the one LEGACY model
 * in production on this account — is "In production use without a recorded approval
 * decision." It does not mention LEGACY. The deprecation is the sharper fact and nothing
 * on the wire says it, so this is ADDITIVE information rather than a second opinion.
 */
export interface DossierAlert {
  id: string;
  title: string;
  detail: string;
  tone: 'critical' | 'warning';
  /** WHICH fields this came from. Rendered, so it cannot pass as a published verdict. */
  provenance: string;
}

export function extraAlerts(input: {
  lifecycle: LifecycleView;
  drift: DriftSectionView;
  evidence: EvidenceView;
}): DossierAlert[] {
  const out: DossierAlert[] = [];

  if (input.lifecycle.legacyInProduction) {
    out.push({
      id: 'legacy-in-production',
      title: input.lifecycle.pastEndOfLife
        ? 'Model serving production traffic PAST its end of life'
        : 'Deprecated model serving production traffic',
      detail:
        `AWS marked this model LEGACY ${input.lifecycle.daysSinceLegacyText} and the ` +
        'invocation read attributes production traffic to it. This is a dated outage, not ' +
        'a style issue. ' +
        input.lifecycle.endOfLifeNote,
      // A published sunset that has already passed is still only `critical` — the tone
      // scale has no rung above it, so the escalation is carried by the TITLE instead of
      // being lost.
      tone: 'critical',
      provenance:
        'AVA, from spine.lifecycle === LEGACY, spine.in_use === true and spine.eol_date ' +
        '(modelLifecycle.endOfLifeTime) against the injected clock.',
    });
  } else if (input.lifecycle.legacyUsageUnknown) {
    out.push({
      id: 'legacy-usage-unknown',
      title: 'Deprecated model, production use unknown',
      detail:
        'AWS marked this model LEGACY and the invocation read did not say whether it is ' +
        'serving traffic. This cannot be read as "not in use".',
      tone: 'warning',
      provenance: 'AVA, from spine.lifecycle === LEGACY and an unmeasured in_use.',
    });
  }

  const offScaleSeries = input.drift.series.filter((s) => s.scaleExceedsUnit);
  if (input.evidence.scaleExceedsUnit || offScaleSeries.length > 0) {
    out.push({
      id: 'off-scale-metrics',
      title: 'Evidence is not on a 0-1 scale',
      detail:
        'At least one metric set for this model carries a mean above 1.0, so its scores are ' +
        'NOT percentages and must be read raw. One of the four metric sets on this account ' +
        'scores Robustness at 14-20.',
      tone: 'warning',
      provenance:
        'Published flag `scale_exceeds_unit`, on the spine row and/or on a drift comparison.',
    });
  }

  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// DEGRADED READS — so a blind dossier cannot look like a clean one
// ═══════════════════════════════════════════════════════════════════════════════════════

export function dossierDegradedReads(input: {
  onboarding: AwsModelOnboardingResponse | null;
  spineMeasured: boolean;
  driftMeasured: boolean;
  dependenciesMeasured: boolean;
  enriching: boolean;
}): string[] {
  const out: string[] = [];
  if (!input.spineMeasured) {
    out.push(
      'The model population read is not live, so the identity, lifecycle, gate and approval ' +
        'sections below are UNKNOWN rather than as-shown.',
    );
  }
  const o = input.onboarding;
  if (o) {
    if (!o.catalog_measured) {
      out.push('The model catalog could not be read, so provider and lifecycle are unknown.');
    }
    if (!o.evals_measured) {
      out.push(
        'The evaluation read failed, so this model reads as not-evaluated for want of a READ ' +
          'rather than for want of an evaluation.',
      );
    }
    if (!o.invocations_measured) {
      out.push(
        'The invocation read did not answer, so production use is unknown. A model shown ' +
          'without traffic here may simply be unseen.',
      );
    } else if (o.invocations_truncated) {
      out.push(
        'The per-model invocation grouping hit its row cap, so a zero here may be a model ' +
          'that fell off the list rather than one with no traffic.',
      );
    }
    if (!o.approvals_measured) {
      // The second sentence is the one that matters, and it is a BACKEND behaviour this
      // surface cannot fix: `govern_model_onboarding_service.py:402` calls
      // `blocking_reason(approved=approved is True, ...)`, so a null approval is passed as
      // False and the published blocking reason can read "has no recorded approval
      // decision" when the store was merely unreadable. The blocker banner renders that
      // line verbatim, as it must — so this is where the two are reconciled for the reader
      // instead of leaving them to contradict each other on screen.
      out.push(
        'The approval store did not answer, so approval is unknown rather than absent. Note ' +
          'that the blocking reason above is computed with an unreadable approval treated as ' +
          'absent, so if it names a missing approval that claim is NOT measured here.',
      );
    }
  }
  if (!input.driftMeasured && !input.enriching) {
    out.push(
      'The drift read did not answer, so every blank in the drift section is a failed look.',
    );
  }
  if (!input.dependenciesMeasured && !input.enriching) {
    out.push(
      'The dependency read did not answer, so this model has NO retirement signal. An empty ' +
        'dependency list here means "we could not look", never "nothing depends on it".',
    );
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// THE DOSSIER
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface DossierInput {
  modelId: string;
  models: LoopModel[];
  onboarding: AwsModelOnboardingResponse | null;
  spineMeasured: boolean;
  driftMeasured: boolean;
  dependenciesMeasured: boolean;
  loading: boolean;
  enriching: boolean;
  error: string | null;
  /**
   * Epoch ms. INJECTED rather than read from `Date.now()` inside, so the lifecycle
   * arithmetic is deterministic and its gate cannot quietly stop crossing a boundary as
   * the wall clock moves.
   */
  nowMs: number;
}

export interface DossierView {
  resolution: DossierResolution;
  /** Non-null only when `resolution === 'found'`. */
  message: string | null;
  modelId: string;
  spine: AwsModelOnboardingRow | null;
  identity: IdentityView | null;
  lifecycle: LifecycleView | null;
  evidence: EvidenceView | null;
  gate: GateView | null;
  usage: UsageView | null;
  drift: DriftSectionView | null;
  dependencies: DependencySectionView | null;
  approval: ApprovalView | null;
  blocker: BlockerView | null;
  /** ADDITIVE, AVA-computed, each carrying its own provenance. Never a backend verdict. */
  alerts: DossierAlert[];
  degraded: string[];
  /** True while any enrichment is still arriving. */
  enriching: boolean;
}

const EMPTY_VIEW: Omit<DossierView, 'resolution' | 'message' | 'modelId' | 'enriching'> = {
  spine: null,
  identity: null,
  lifecycle: null,
  evidence: null,
  gate: null,
  usage: null,
  drift: null,
  dependencies: null,
  approval: null,
  blocker: null,
  alerts: [],
  degraded: [],
};

/**
 * The whole dossier, derived once.
 *
 * Returns a view whose every section can say "we could not look". There is no `?? 0`,
 * no `|| false` and no `?? {}` anywhere in this function: a missing source produces a
 * `null` field and a sentence, not a default.
 */
export function deriveDossier(input: DossierInput): DossierView {
  const method = {
    identity:
      'GET /govern/models/onboarding — bedrock:ListFoundationModels for the catalog, and ' +
      'bedrock:ListInferenceProfiles walked over BOTH typeEquals=SYSTEM_DEFINED and ' +
      'typeEquals=APPLICATION for profile-only models (omitting typeEquals hides the ' +
      'APPLICATION profiles entirely), joined on the canonical model id.',
    lifecycle:
      'GET /govern/models/onboarding — `modelLifecycle.status`, `modelLifecycle.legacyTime` ' +
      '(the row `legacy_at`) and `modelLifecycle.endOfLifeTime` (the row `eol_date`), all ' +
      'three from bedrock:ListFoundationModels. The countdown is from `endOfLifeTime` ' +
      'only; `legacyTime` is the announcement date and is never counted from.',
    evidence:
      'GET /govern/models/onboarding — completed bedrock evaluation jobs with their scores ' +
      'parsed from the S3 output objects.',
    gate:
      'GET /govern/models/onboarding — the four-state verdict computed against POLICY ' +
      'thresholds, published with its own provenance.',
    drift:
      'GET /govern/model-drift — one series per (model_id, metric_set_key), compared pairwise ' +
      'between scored jobs of the SAME metric set.',
    dependencies:
      'GET /govern/model-dependencies — declared edges from bedrock-agent:GetAgent and ' +
      'knowledge-base config, observed edges from CloudWatch Logs Insights over ' +
      '/aws/bedrock/model-invocations grouped by modelId x identity.arn.',
    approval: 'GET /govern/models/onboarding — the approval store, read per model.',
  };

  if (input.error !== null || (!input.loading && input.onboarding === null)) {
    return {
      ...EMPTY_VIEW,
      resolution: 'spine_unreadable',
      message: input.error ?? RESOLUTION_MESSAGE.spine_unreadable,
      modelId: input.modelId,
      enriching: input.enriching,
    };
  }
  if (input.loading) {
    return {
      ...EMPTY_VIEW,
      resolution: 'loading',
      message: RESOLUTION_MESSAGE.loading,
      modelId: input.modelId,
      enriching: input.enriching,
    };
  }

  const model = input.models.find((m) => m.modelId === input.modelId) ?? null;
  if (model === null) {
    return {
      ...EMPTY_VIEW,
      resolution: 'not_in_population',
      message: RESOLUTION_MESSAGE.not_in_population,
      modelId: input.modelId,
      degraded: dossierDegradedReads(input),
      enriching: input.enriching,
    };
  }

  const row = model.spine;
  const o = input.onboarding;
  const spineRead: ReadState = input.spineMeasured ? 'measured' : 'not_measured';

  // ── IDENTITY ──
  const placement = catalogPlacement(row);
  const identity: IdentityView = {
    modelId: row.model_id,
    displayName: model.displayName,
    provider: row.provider ?? null,
    providerText: row.provider ?? NOT_PUBLISHED,
    placement,
    placementLabel: CATALOG_PLACEMENT_LABEL[placement],
    placementMeaning: CATALOG_PLACEMENT_MEANING[placement],
    read: spineRead,
    method: method.identity,
  };

  // ── LIFECYCLE (see correction 1) ──
  // The two dates come from TWO fields. `legacy_at` is the announcement, `eol_date` is the
  // sunset, and sourcing either from the other is the bug that was fixed on 2026-11-03.
  const bucket = lifecycleBucket(row.lifecycle);
  const legacyAt = row.legacy_at ?? null;
  const daysSinceLegacy = wholeDaysBetween(legacyAt, input.nowMs);
  const endOfLifeAt = row.eol_date ?? null;
  const daysToEndOfLife = wholeDaysUntil(endOfLifeAt, input.nowMs);
  const lifecycle: LifecycleView = {
    bucket,
    label: lifecycleLabel(row.lifecycle),
    legacyAt,
    legacyAtText: legacyAt ?? NOT_PUBLISHED,
    daysSinceLegacy,
    daysSinceLegacyText: formatDaysAgo(daysSinceLegacy),
    endOfLifeAt,
    endOfLifeAtText: endOfLifeAt ?? NOT_PUBLISHED,
    daysToEndOfLife,
    daysToEndOfLifeText: formatDaysUntil(daysToEndOfLife),
    // From the INSTANT, not from `(daysToEndOfLife ?? 0) <= 0` — which would flag all 208
    // models with no published date as sunset — and not from `daysToEndOfLife < 0`, which
    // misses the first 24 hours after a sunset.
    pastEndOfLife: instantHasPassed(endOfLifeAt, input.nowMs),
    endOfLifeNote:
      endOfLifeAt === null ? NO_EOL_PUBLISHED : eolPublishedNote(endOfLifeAt, daysToEndOfLife),
    legacyInProduction: bucket === 'LEGACY' && row.in_use === true,
    legacyUsageUnknown:
      bucket === 'LEGACY' && (row.in_use === null || row.in_use === undefined),
    read: spineRead,
    method: method.lifecycle,
  };

  // ── EVIDENCE ──
  const minRecords = o?.thresholds?.min_records ?? null;
  const records = row.records_scored ?? null;
  const evidence: EvidenceView = {
    evaluated: row.evaluated,
    jobCount: row.eval_job_count,
    bestJobName: row.best_job_name ?? null,
    bestJobText: row.best_job_name ?? (row.evaluated ? NOT_PUBLISHED : 'no completed job'),
    quality: meanDisplay(row.quality_mean, row.scale_exceeds_unit),
    safety: meanDisplay(row.safety_mean, row.scale_exceeds_unit),
    recordsScored: records,
    recordsText: formatCount(row.records_scored),
    metricSetSize: row.metric_set_size ?? null,
    metricSetText: formatCount(row.metric_set_size),
    scaleExceedsUnit: row.scale_exceeds_unit,
    scaleWarning: row.scale_exceeds_unit
      ? 'This metric set is NOT on a 0-1 scale — at least one mean exceeds 1.0. These are ' +
        'raw scores and must not be rendered as percentages.'
      : null,
    // null when either side is unknown. A `false` here would be a fabricated shortfall.
    recordsMeetPolicyMinimum:
      records === null || minRecords === null ? null : records >= minRecords,
    policyMinimumRecords: minRecords,
    read: row.evaluated ? spineRead : 'not_measured',
    method: method.evidence,
  };

  // ── GATE ──
  const gate: GateView = {
    verdict: row.gate_verdict,
    label: VERDICT_LABEL[row.gate_verdict],
    className: VERDICT_CLASS[row.gate_verdict],
    reasons: row.gate_reasons,
    isNegativeFinding: gateIsNegativeFinding(row.gate_verdict),
    isUnknown: gateIsUnknown(row.gate_verdict),
    thresholds: o?.thresholds ?? null,
    thresholdProvenance: o?.thresholds?.provenance ?? null,
    thresholdDescribe: o?.thresholds?.describe ?? null,
    policyNotice: GATE_POLICY_NOTICE,
    read: spineRead,
    method: method.gate,
  };

  // ── USAGE (see correction 3) ──
  const usage = usageView({
    inUse: row.in_use,
    invocations: row.invocations,
    invocationsMeasured: o?.invocations_measured === true,
    invocationsTruncated: o?.invocations_truncated === true,
    windowHours: o?.invocation_window_hours,
    source: o?.invocation_source,
  });

  // ── DRIFT (hook traps 1 and 2) ──
  const drift = driftSection({
    series: model.driftSeries,
    driftMeasured: input.driftMeasured,
    enriching: input.enriching,
    method: method.drift,
  });

  // ── DEPENDENCIES (hook trap 3) ──
  const dependencies = dependencySection({
    row: model.dependencies,
    dependenciesMeasured: input.dependenciesMeasured,
    enriching: input.enriching,
    method: method.dependencies,
  });

  // ── APPROVAL (see correction 2) ──
  const aState = approvalState({
    approved: row.approved,
    approvalsMeasured: o?.approvals_measured === true,
  });
  const approval: ApprovalView = {
    state: aState,
    label: APPROVAL_LABEL[aState],
    className: APPROVAL_CLASS[aState],
    reason: APPROVAL_REASON[aState],
    approved: row.approved ?? null,
    source: row.approval_source ?? null,
    // `row.in_use === true` and not a truthiness test: a null in_use must not manufacture
    // "in production without a sign-off" out of a failed invocation read. A surviving
    // mutation found this gap in the fixtures, not in the code.
    processGap: aState === 'no_approval_recorded' && row.in_use === true,
    estateLine: approvalEstateLine(o?.funnel),
    ambiguityNote: aState === 'no_approval_recorded' ? APPROVAL_AMBIGUITY_NOTE : null,
    enforcementGap: ENFORCEMENT_GAP,
    read: aState === 'unknown' ? 'not_measured' : 'measured',
    method: method.approval,
  };

  // ── BLOCKER ──
  const blocker = blockerView({
    blockingReason: row.blocking_reason,
    inUse: row.in_use,
    gateVerdict: row.gate_verdict,
    lifecycle: row.lifecycle,
    spineMeasured: input.spineMeasured,
  });

  return {
    resolution: 'found',
    message: null,
    modelId: row.model_id,
    spine: row,
    identity,
    lifecycle,
    evidence,
    gate,
    usage,
    drift,
    dependencies,
    approval,
    blocker,
    alerts: extraAlerts({ lifecycle, drift, evidence }),
    degraded: dossierDegradedReads(input),
    enriching: input.enriching,
  };
}
