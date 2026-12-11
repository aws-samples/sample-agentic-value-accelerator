/**
 * ModelLifecycle — where every governed model sits on the AWS-published lifecycle, and
 * which deprecating models are measurably still in use.
 *
 * Rendered as the `lifecycle` sub-tab of the **Evidence** tab in the CORE `models` module
 * (`ModelManagement.tsx`, `subTab === 'lifecycle'`). It is a core surface, which is why
 * the fabrication below mattered.
 *
 * It was the "Compliance > Lifecycle" sub-tab until 2026-11-03, when the module's tabs
 * were reordered to follow the control loop and `compliance` + `explainability` merged
 * into `evidence`. The old `?tab=compliance&sub=lifecycle` url still resolves here
 * through `TAB_ALIASES`. No line number is cited: the previous version of this comment
 * pointed at `ModelManagement.tsx:1285`, which had already drifted.
 *
 * ── WHAT THIS FILE USED TO BE ──────────────────────────────────────────────────────────
 * A 190-line `LIFECYCLE_DATA` const: 8 hand-written models, 38 use-case rows carrying
 * invented owner names and business units, 3 migration paths with invented deadlines, and
 * invented sunset dates. A single `MockDataBadge` covered the pipeline card; the Use Cases
 * table, the Migration Paths list and the Upcoming Sunsets table carried NO provenance
 * marker. The worst row recommended `sonnet-4-5` as the migration target for `sonnet-4-0`,
 * and AWS marked `anthropic.claude-sonnet-4-5-20250929-v1:0` LEGACY on 2026-10-08 — the
 * shipped migration target was itself deprecated, under no badge.
 *
 * It is all deleted rather than badged. Badging an invented owner name only makes the
 * fabrication honest, not useful, and the real lifecycle data is on the wire:
 *
 *   `GET /govern/models/continuity`  → `substitutability`: 126 catalog models, 108 ACTIVE,
 *                                      18 LEGACY, 0 lifecycle-unreported, and the 18 real
 *                                      `endOfLifeTime` dates with `legacy_at` beside them.
 *                                      (Re-measured in us-east-1 on 2026-11-16; this read
 *                                      124 / 116 / 8 / 8 until then, dated 2026-11-02, so
 *                                      the catalog grew by two and the LEGACY set more than
 *                                      doubled in a fortnight — re-derive it, do not quote
 *                                      it. Single-region — a two-region sweep sees more
 *                                      ACTIVE, so read the RegionCoverageBadge before
 *                                      comparing denominators.)
 *   `GET /govern/models/onboarding`  → per-model `invocations` / `in_use`, and the
 *                                      ACTIVE/LEGACY status of every successor candidate.
 *
 * ── TWO TRAPS, BOTH LOAD-BEARING ───────────────────────────────────────────────────────
 * 1. AWS publishes TWO lifecycle dates and only one of them is a deadline. `legacyTime` is
 *    when AWS MARKED the model legacy — past by construction, a provenance fact. The
 *    deadline is `endOfLifeTime`, 181 to 185 days later (measured across all 8 LEGACY
 *    models, 2026-11-03; it is NOT a fixed six-month interval, so never derive one from
 *    the other). Until 2026-11-03 the onboarding spine's `eol_date` field was populated
 *    from `legacyTime`, so a countdown on it read OVERDUE with months of runway left; this
 *    surface was written to read continuity to route around that. FIXED 2026-11-03 — the
 *    spine now publishes `eol_date` and `legacy_at` separately and the two endpoints
 *    AGREE. This surface still reads `continuity.substitutability.at_risk[]` for a reason
 *    that survives the fix: only continuity carries the at-risk set, both dates, AND a
 *    server-computed `days_to_end_of_life`. One source per claim — see `modelSunsetPlan.ts`.
 * 2. `row.invocations == null` means two different things and the row cannot tell you
 *    which. The deciding flag, `invocations_measured`, is on the RESPONSE. See
 *    `modelSunsetPlan.ts`, which is where both rules live so they cannot drift.
 *
 * ── WHAT IS AN INFERENCE AND WHAT IS MEASURED ──────────────────────────────────────────
 * AWS publishes no successor field — `FoundationModelLifecycle` has five members and none
 * concerns replacement (all 910 bedrock service-model shapes scanned). The Successor
 * column is therefore AVA's inference, labelled as one at the render site, with its
 * heuristic printed beside it, and hard-guarded by `isConfirmedActive` so it can never
 * again offer a LEGACY model. Everything else on this surface is a measurement with its
 * denominator published.
 *
 * ── WHERE THE SENTENCES LIVE, AFTER THE 2026-11-09 PROSE PASS ──────────────────────────
 * This surface rendered FOUR paragraphs of method above its three cards and its table. All
 * four were RELOCATED, none deleted, and every count they carried still renders:
 *
 *   the ACTIVE/LEGACY/UNKNOWN bucket rule  -> `title=` on the "AWS Lifecycle Posture"
 *                                            heading. The three buckets and their shared
 *                                            denominator still render as the tiles, so the
 *                                            sum-to-total property is visible; what is on
 *                                            hover is why ABSENT gets its own bucket.
 *   "`n` of `total` carry an end-of-life
 *   date", and its three conditional arms  -> four chips, same conditional. The
 *                                            no-ACTIVE-model finding and the
 *                                            not-derivable-from-this-payload arm keep their
 *                                            own words, because each is a FINDING and not
 *                                            reference material; only their method moved to
 *                                            a `title=`.
 *   the three exposure buckets             -> `title=` on the "Sunset Exposure" heading.
 *   the FLOOR caveat                       -> a visible amber chip that keeps the WORD on
 *                                            screen, with the `modelId` predicate on hover.
 *                                            It is the one statement here that stops a small
 *                                            number reading as a complete one.
 *   the table's date / window / inference
 *   provenance                             -> `title=` on the section heading WHOLE, and
 *                                            each half also on the column it qualifies:
 *                                            `legacyTime` on Marked legacy, `endOfLifeTime`
 *                                            on End of life, the log group and window on
 *                                            Usage, `SUCCESSOR_HEURISTIC` on Successor.
 *
 * Nothing here sits above a write control, so nothing claimed the `div`-instead-of-`p`
 * exception that `alarms/EolAlarmPlanPanel.tsx` makes for a `limitation` string. The
 * `NotMeasured` cell and the "what this does not establish" list were already `div`s and
 * `li`s and are untouched.
 *
 * ── THE 2026-11-10 LIVE PASS: WHAT WAS ACTUALLY WRONG ──────────────────────────────────
 * The brief for this pass said six `MockDataBadge`s render seeded data that needs wiring to
 * live endpoints. MEASURED by curl against the running backend on 2026-11-10, that premise
 * was false in a specific and more interesting way: all six are the DEGRADE ARM of a
 * ternary over a read that is `live: true` today, so none of them renders seeded data at
 * all. Every endpoint this file already called answered live:
 *
 *   /govern/models/catalog              live, bedrock-list-foundation-models, 126 / 118 active
 *   /govern/models/runtime-metrics      live, cloudwatch-aws-bedrock, 7716 invocations / 9 models
 *   /govern/sagemaker/model-registry    live, sagemaker-list-model-packages, 0 packages
 *   /govern/models/continuity           live, substitutability measured, 126 / 118 / 8 LEGACY
 *   /govern/models/onboarding           live, invocations_measured true, 136 rows
 *
 * THE SAGEMAKER ONE IS THE ONE WORTH RECORDING. The brief said "no endpoint serves this,
 * leave the mock badge". An endpoint does serve it - `/govern/sagemaker/model-registry`,
 * which this file has always called - and it is live with `total: 0`. So the tile is a
 * MEASURED ZERO over a live read, not demo data and not an unwired integration. Both
 * badges stay exactly as they are: the Live arm is correct today and the Demo arm is the
 * honest fallback if `sagemaker:ListModelPackages` ever stops answering. Nothing was
 * substituted for it - Bedrock catalog rows are a different set of things from SageMaker
 * model packages, and swapping them would be a wrong number rather than a wiring fix.
 *
 * So the real defect was the arm that was MISSING, not either arm that was present:
 *
 * 1. IN FLIGHT RENDERED AS DEMO. All six badges were `live ? Live : Mock`, and every
 *    `live` flag is false before its response exists. On every mount this surface showed
 *    six amber "Demo" pills and six "was not measured" bodies - for 1.4s warm on the
 *    continuity read alone, longer cold, and permanently on any read that never settles.
 *    "Not yet read" is not "not connected" and a loading state is evidence of nothing.
 *    Fixed by the third arm `DataSourceIndicator.ProvenanceBadge` was written for, and by
 *    giving `NotMeasured` a reading arm so the BODY stops claiming it either.
 * 2. EACH BADGE DISCARDED ITS OWN RESPONSE'S `note`. The cache age ("Cached 221s ago"),
 *    the error-series disclosure on the metrics read, and the floor sentence on the usage
 *    read were all on the wire and on none of the tooltips. They are `detail=` now.
 *    The hand-written `source=` strings are KEPT on purpose: they name the exact AWS field
 *    each number came from, where the response's own `source` names every API the whole
 *    payload touched. The posture badge is the sharp case - `continuity.source` lists
 *    list-inference-profiles and list-prompt-routers beside list-foundation-models, and
 *    neither produced a lifecycle status. Its `detail` is `substitutability.note`, the note
 *    belonging to the limb that produced the number, not `continuity.note`, which is about
 *    inference-profile fan-out and would attach a caveat to a claim it does not qualify.
 * 3. ONE DENOMINATOR WAS MISSING ENTIRELY, and it is the one a reader of a model-risk
 *    surface asks for first. Everything here was denominated by the CATALOG (8 sunsetting
 *    of 126) or by the sunsetting list (1 invoked of 8). Nothing said what share of the
 *    traffic we actually send is going to a model AWS has deprecated. `GET
 *    /govern/models/lifecycle-exposure` is the server-side join that answers it and this
 *    file did not read it: 1 of 9 called models is marked non-ACTIVE.
 *
 *    IT IS NOT A SECOND, DISAGREEING ANSWER - CHECKED BEFORE IT WAS RENDERED. The client
 *    join already on this surface (continuity `at_risk` x onboarding rows) and the server
 *    join agree exactly on the live payloads: the same single model, the same 151
 *    invocations, 1 in use and 7 available of 8. What the server join adds is the
 *    `invoked_total` denominator, the `unattributed_invocations` count that turns the floor
 *    caveat from a bare claim into a measured one, `usage_truncated`, the two UNKNOWN
 *    buckets (resolved-to-nothing and lifecycle-not-published, neither of which is a
 *    finding of ACTIVE), and `observed_forms` - the verbatim called ids, which is what an
 *    alarm or a deny rule has to name because CloudWatch matches a dimension value
 *    exactly. The catalog id in the table below is NOT alarmable.
 *
 *    IT RENDERS NO DATE AND NO COUNTDOWN, deliberately. The two AWS dates stay owned by
 *    one place (continuity, via `modelSunsetPlan`), so the conflation this module has
 *    already shipped once cannot be reintroduced from a second source. The gate asserts
 *    the absence, not just the ordering of the table's two date columns.
 *
 * ── 2026-11-16: `endOfLifeTime` IS PUBLISHED. THE AWS CLI CANNOT SEE IT. ───────────────
 * READ THIS BEFORE ACTING ON ANY BRIEF THAT SAYS THE EOL FIELD IS EMPTY. Measured by me
 * on 2026-11-16 against us-east-1, two instruments, same API, same region, same account:
 *
 *   boto3 1.43.118          `modelLifecycle` carries status + startOfLifeTime +
 *                           endOfLifeTime + legacyTime + publicExtendedAccessTime.
 *                           **18 of 126 models carry `endOfLifeTime`** (and 18 `legacyTime`),
 *                           which is exactly the 18 AWS marks LEGACY. 108 ACTIVE.
 *   aws-cli 2.31.13         `modelLifecycle` carries **`status` and nothing else**.
 *                           `endOfLifeTime` present on **0 of 126**.
 *
 * The CLI is wrong, and it is wrong SILENTLY. botocore discards response members its
 * bundled service model does not declare, and the CLI's bundled model predates these four
 * — `c.meta.service_model.shape_for('FoundationModelLifecycle').members` lists all five
 * under boto3 and the CLI emits one. Both runs returned 126 models and the identical
 * 108/18 status split, so the data is the same and only the PARSE differs.
 *
 * WHY IT MATTERS MORE THAN A TOOLING QUIRK: the brief for this pass measured "0 of 126,
 * AWS does not populate this field, for any model" and concluded the Upcoming Sunsets
 * block should be DELETED or replaced with a statement that AWS publishes no EOL date.
 * Acting on it would have deleted a live, correctly-badged table of **18 real deadlines,
 * the soonest 9 days out** (`ai21.jamba-1-5-large-v1:0` and `-mini`, 2026-11-26), and
 * replaced it with a rendered sentence that is the opposite of true. The absence looked
 * exactly like the un-populated field it was mistaken for — a plausible result, not a
 * crash, which is the dangerous shape this repo already records for the IAM template read.
 * The service's own docstring (`_continuity_substitutability`) had recorded the same trap
 * from the other side: "the catalog parse kept only `status`, so the dated signal was being
 * dropped at the parse rather than being unavailable."
 *
 * So: verify a "field is empty" claim with boto3, never with the CLI, and carry the CLIENT
 * with the number the way this repo already carries the predicate with a count.
 *
 * ── WHAT THE SIX BADGES ACTUALLY WERE, RE-MEASURED 2026-11-16 ──────────────────────────
 * All six reads answered `live: true` again, so all six badges render their LIVE arm and
 * all six `MockDataBadge`s remain the unreached degrade arm. Nothing here needed wiring
 * and nothing needed deleting; the counts below are the only drift since 2026-11-10:
 *
 *   /govern/models/catalog            126 total / 108 active / 0 lifecycle_unreported
 *   /govern/models/runtime-metrics    13,041 invocations / 15 models
 *   /govern/sagemaker/model-registry  total 0 (measured empty, see the card)
 *   /govern/models/continuity         models_total 126 / 108 ACTIVE / 18 LEGACY / 18 dated
 *   /govern/models/onboarding         invocations_measured true, 135 rows, 720h window
 *   /govern/models/lifecycle-exposure 4 non-ACTIVE of 15 called, 1 unattributed call
 *
 * NOTE the exposure number moved from 1 of 9 to **4 of 15 called models**, and the routes
 * are all under the `/api/v1` prefix — a bare `/govern/...` curl 404s, which is how a
 * healthy backend reads as a dead one.
 *
 * TWO REAL DEFECTS WERE FOUND AND FIXED, both the "derived number under a Live badge" kind:
 *
 * 1. THE CATALOG CARD FOLDED UNKNOWN INTO LEGACY. It rendered
 *    `Math.max(catalog.total - catalog.active, 0)` labelled "legacy". That quantity is
 *    `legacy + unreported`, and the service refuses that exact fold one layer down
 *    ("silence is not health"). `lifecycle_unreported` was already on the wire and read by
 *    nobody. It was RIGHT BY LUCK — the field is 0 today — and would have mislabelled every
 *    un-vouched-for model as a model with a known deprecation state the moment AWS omitted
 *    a block. Now `catalogLifecycleBuckets`, which publishes NO legacy count when the
 *    unreported count is absent rather than substituting a subtraction.
 * 2. THE SAGEMAKER CARD DROPPED ITS DENOMINATOR. `total` was on the wire and rendered
 *    nowhere, so an account with no model packages showed `0 approved / 0 pending /
 *    0 rejected` — indistinguishable from a registry whose approvals are all missing. It
 *    is a live EMPTY STATE now, naming what was looked for. The badge did not change: a
 *    measured zero over a real call was never the problem.
 *
 * ── TWO CONSTRAINTS THIS PASS COULD NOT SATISFY FROM INSIDE THIS FILE ──────────────────
 * SUPERSEDED IN HALF, 2026-11-20. This read: *"`src/api/client.ts` is not owned by this
 * pass, and its `AwsLifecycleExposureResponse` is five response fields and two row fields
 * behind the wire … They are declared locally below until the shared type catches up."*
 * The shared type HAS caught up on the five RESPONSE fields (`usage_predicate`,
 * `usage_window_hours`, `usage_source`, `usage_truncated`, `unattributed_invocations`), so
 * the local re-declaration of them is deleted — see the type below for why that workaround
 * was itself the defect rather than a harmless stopgap. Only `observed_forms` and
 * `invocations_in_window` are still ROW fields absent from `AwsLifecycleExposureRow`, and
 * only those are still declared locally.
 *
 * And `test_model_lifecycle_surface.test.ts` pins `<NotMeasured` at exactly six tags with
 * six named `what=` strings. A seventh independent read needs a seventh not-measured arm,
 * so this one is written inline rather than reusing the shared helper. Renaming the helper
 * to slip past the count would be hiding, which is the opposite of what the pin is for.
 */

import { useState, useEffect } from 'react';
import {
  governModelsApi,
  governModelContinuityApi,
  governModelOnboardingApi,
  governSageMakerApi,
  type AwsFoundationModelCatalog,
  type AwsModelMetricsResponse,
  type AwsModelRegistryResponse,
  type AwsModelContinuityResponse,
  type AwsModelOnboardingResponse,
  type AwsLifecycleExposureResponse,
  type AwsLifecycleExposureRow,
} from '../../api/client';
import {
  LiveDataBadge,
  MockDataBadge,
  PendingDataBadge,
  ProvenanceBadge,
} from './DataSourceIndicator';
import { RegionCoverageBadge } from './RegionCoverageBadge';
import { Icon } from './icons';
import {
  BUCKET_LABEL,
  SUCCESSOR_HEURISTIC,
  USAGE_VERDICT_CLASS,
  USAGE_VERDICT_LABEL,
  daysLeftClass,
  daysLeftLabel,
  formatIsoDay,
  lifecyclePosture,
  measuredExposure,
  noActiveModelPublishesEol,
  sunsetPlan,
} from './modelSunsetPlan';

/**
 * The house chip. A sentence relocated off this surface lands in the `title=` of one of
 * these, which keeps its NUMBER on screen and its METHOD one hover away — the same shape
 * `drift/ModelDriftPanel.tsx` and `dossier/ModelList.tsx` use.
 */
const CHIP = 'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]';

/**
 * Shared "this was not read" cell, so an absent measurement never renders as a count.
 *
 * `loading` IS A THIRD STATE AND IT USED TO BE COLLAPSED ONTO "NOT MEASURED". Before a
 * response exists this cell asserted, in as many words, that the read had been attempted
 * and had not answered. It had not been attempted yet. The badge above it had the same
 * bug and the same fix; both arms have to move together or the pill and the body disagree.
 */
function NotMeasured({ what, loading }: { what: string; loading?: boolean }) {
  if (loading) {
    return (
      <div className="text-sm text-slate-500">
        {what}: still being read. No verdict yet, so nothing is claimed either way.
      </div>
    );
  }
  return (
    <div className="text-sm text-slate-500">
      {what} was not measured. That is not a finding of zero — nothing is claimed either way.
    </div>
  );
}

/**
 * ── THE TWO ROW FIELDS `src/api/client.ts` STILL DOES NOT DECLARE ──────────────────────
 *
 * Measured against the running backend on 2026-11-10 and cross-checked against
 * `backend/src/models/govern_models.py` `LifecycleExposureResponse` / `LifecycleExposureRow`,
 * where all seven are `Field(...)` declarations carrying descriptions. They are contract.
 * They are optional HERE rather than required because the backend itself documents a path
 * that does not forward them: the cross-region merge in `api/routes/govern_models.py`
 * rebuilt the response without them once, which is why `usage_truncated` is read as a
 * THREE-state value below. `false` means "the query stayed inside its row cap" and is a
 * measurement; absent means nobody said, and publishing that as `false` is precisely the
 * substitution the route's own comment calls worse than null.
 *
 * ── 2026-11-20: THE FIVE RESPONSE-LEVEL FIELDS ARE NOW CANONICAL, SO THE LOCAL COPY OF
 *    THEM IS DELETED ────────────────────────────────────────────────────────────────────
 * `usage_predicate`, `usage_window_hours`, `usage_source`, `usage_truncated` and
 * `unattributed_invocations` were re-declared on `InvokedLifecycleRead` below while
 * `AwsLifecycleExposureResponse` lacked them. THAT WORKAROUND WAS THE DEFECT, not the fix:
 * it made the caveat readable on THIS screen only, and
 * `ModelDeprecationExposure.tsx` — which consumes the canonical type — had no way to learn
 * that a usage read was truncated. Measured 2026-11-20 by reading its `:171-175`: with
 * `live: true` and `usage_truncated: true` it rendered "Nothing exposed. Checked N invoked
 * model(s)…", a false all-clear on deprecated-model exposure assembled out of a FLOOR, on
 * a surface that is otherwise correct about liveness. A privately-typed caveat is a caveat
 * only its author can see. They are inherited from the canonical response now, so the two
 * screens cannot diverge again by one of them simply not declaring the field.
 *
 * `observed_forms` and `invocations_in_window` are ROW fields and are still absent from
 * `AwsLifecycleExposureRow`, so `ExposureRow` stays.
 */
type ExposureRow = AwsLifecycleExposureRow & {
  /** The verbatim called ids. What an alarm must name; the catalog id is not alarmable. */
  observed_forms?: string[];
  /** Null when the predicate identifies models without counting calls. NOT a zero. */
  invocations_in_window?: number | null;
};

export type InvokedLifecycleRead = Omit<AwsLifecycleExposureResponse, 'at_risk_in_use'> & {
  at_risk_in_use: ExposureRow[];
};

/** The four lifecycle buckets over the models actually being called, plus the floor facts. */
export type InvokedLifecycleView = {
  /** The denominator, counted over the RESPONSE rather than over the catalog. */
  invokedTotal: number;
  nonActiveInUse: number;
  activeInUse: number;
  /** Called under an id that matched no catalog row. UNKNOWN, which is not ACTIVE. */
  unresolvedInUse: number;
  /** Matched a row on which AWS omitted the lifecycle block. Also not ACTIVE. */
  unreportedInUse: number;
  /** Calls whose log record carried no model id. `null` = not published, never 0. */
  unattributed: number | null;
  /** `null` = the read did not say whether it hit its row cap. Never coerced to false. */
  truncated: boolean | null;
  /** `null` = the read published no window, so no "over the last N days" may be claimed. */
  windowHours: number | null;
  atRisk: ExposureRow[];
};

/**
 * The view, or `null` when the read did not answer.
 *
 * A FUNCTION RATHER THAN A CONDITION IN THE JSX, for the reason `measuredExposure` in
 * `modelSunsetPlan.ts` records as measured rather than anticipated: a guard that lives in
 * the renderer can be defended by nothing better than a source-text gate, and a mutation
 * replacing such a condition with `true` survived exactly that kind of gate on this
 * surface's first mutation pass. As a function the rule is assertable by VALUE.
 *
 * TWO REFUSALS, NOT ONE. `live !== true` is the obvious one. `catalog_total <= 0` is the
 * one the backend's own field description asks for: a lifecycle read that returned no
 * catalog rows produces four perfectly well-formed zero buckets and an exposure of 0,
 * which is the single most flattering output this section can emit and is assembled
 * entirely out of a failed read.
 */
export function invokedLifecycleView(
  read: InvokedLifecycleRead | null,
): InvokedLifecycleView | null {
  if (!read || read.live !== true) return null;
  if (read.catalog_total <= 0) return null;
  return {
    invokedTotal: read.invoked_total,
    nonActiveInUse: read.exposure_count,
    activeInUse: read.active_in_use.length,
    unresolvedInUse: read.unresolved_in_use.length,
    unreportedInUse: read.lifecycle_unreported_in_use.length,
    // `?? null`, never `?? 0` and never `?? false`: an absent field is an absent
    // measurement, and both of those substitutions publish a reassuring number nobody
    // measured. The rendered arms branch on the null explicitly.
    unattributed: read.unattributed_invocations ?? null,
    truncated: read.usage_truncated ?? null,
    windowHours: read.usage_window_hours ?? null,
    atRisk: read.at_risk_in_use,
  };
}

/** The catalog read's own lifecycle buckets, which must sum to its own denominator. */
export type CatalogLifecycleBuckets = {
  total: number;
  active: number;
  /**
   * `null` when the read published no unreported count, because LEGACY is then NOT
   * DERIVABLE from this payload — not zero, and not `total - active`.
   */
  legacy: number | null;
  /** `null` = the read did not say how many models AWS stayed silent about. Never 0. */
  unreported: number | null;
};

/**
 * The catalog card's three buckets, or `null` when the catalog read did not answer.
 *
 * WHY THIS IS A FUNCTION AND NOT A SUBTRACTION IN THE JSX. The card rendered
 * `Math.max(catalog.total - catalog.active, 0)` under the label "legacy" and under a
 * `LiveDataBadge`. That quantity is `legacy + unreported`: the service buckets every model
 * into exactly one of ACTIVE / LEGACY / unreported, and it refuses to fold the third into
 * either ("AWS said nothing. Not folded into `active` — silence is not health", measured
 * in `govern_models_service.py::_continuity_substitutability`). Subtracting only `active`
 * on the client undoes that refusal and republishes UNKNOWN as LEGACY — a derived number
 * under a Live badge, which is the one thing this surface may never do.
 *
 * It was RIGHT BY LUCK and the luck is measured: `lifecycle_unreported` is 0 of 126 in
 * us-east-1 today (2026-11-16), so the old subtraction returned the true 18. It becomes
 * wrong, silently and in the flattering direction, the first time AWS omits a block — the
 * models nobody can vouch for would appear as models with a known deprecation state.
 *
 * `unreported == null` therefore refuses to publish a legacy count at all, rather than
 * treating an absent field as a zero. That is the "no code path from null to false" rule
 * applied to a denominator: an older backend, or the cross-region merge path that has
 * already dropped response fields once, must read as NOT PUBLISHED.
 */
export function catalogLifecycleBuckets(
  catalog: { total: number; active: number; lifecycle_unreported?: number | null } | null,
  live: boolean,
): CatalogLifecycleBuckets | null {
  if (!catalog || !live) return null;
  const unreported = catalog.lifecycle_unreported ?? null;
  const legacy = unreported == null
    ? null
    : Math.max(catalog.total - catalog.active - unreported, 0);
  return { total: catalog.total, active: catalog.active, legacy, unreported };
}

export default function ModelLifecycle() {
  const [catalog, setCatalog] = useState<AwsFoundationModelCatalog | null>(null);
  const [metrics, setMetrics] = useState<AwsModelMetricsResponse | null>(null);
  const [registry, setRegistry] = useState<AwsModelRegistryResponse | null>(null);
  const [continuity, setContinuity] = useState<AwsModelContinuityResponse | null>(null);
  const [onboarding, setOnboarding] = useState<AwsModelOnboardingResponse | null>(null);
  const [invoked, setInvoked] = useState<InvokedLifecycleRead | null>(null);
  /**
   * TRUE UNTIL THE READS SETTLE, and the initial value is the whole point: starting it
   * `false` restores the defect this flag exists to fix, with every other assertion on
   * this surface still passing. A single flag is correct here because all six reads land
   * in ONE `allSettled` batch, so a per-read `reading && data == null` would be the same
   * boolean; it flips once and never returns to true, so no established verdict is ever
   * retracted by a later request.
   */
  const [reading, setReading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      governModelsApi.catalog(),
      governModelsApi.runtimeMetrics(7),
      governSageMakerApi.modelRegistry(),
      governModelContinuityApi.continuity(),
      governModelOnboardingApi.get(),
      governModelsApi.lifecycleExposure(),
    ]).then(([c, m, r, k, o, x]) => {
      if (cancelled) return;
      if (c.status === 'fulfilled') setCatalog(c.value);
      if (m.status === 'fulfilled') setMetrics(m.value);
      if (r.status === 'fulfilled') setRegistry(r.value);
      if (k.status === 'fulfilled') setContinuity(k.value);
      if (o.status === 'fulfilled') setOnboarding(o.value);
      if (x.status === 'fulfilled') setInvoked(x.value);
      setReading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const catalogLive = !!catalog?.live;
  const metricsLive = !!metrics?.live;
  const registryLive = !!registry?.live;
  // NULL when the catalog read did not answer, and its `legacy` is independently null when
  // the read published no unreported count. See `catalogLifecycleBuckets`.
  const catalogBuckets = catalogLifecycleBuckets(catalog, catalogLive);

  // The posture is null unless every count came back measured, so the three buckets below
  // are either all real or all absent. There is no partially-fabricated arm.
  const posture = lifecyclePosture(continuity?.substitutability);
  const atRisk = continuity?.substitutability.at_risk ?? [];
  // `null` spine, not `[]`: an empty array would read as "the catalog holds no candidates",
  // which is a measurement. See POOL_NOT_READ.
  const spine = onboarding?.rows ?? null;
  const rows = sunsetPlan(atRisk, spine, !!onboarding?.invocations_measured);
  // NULL when the catalog read did not answer, because the denominator comes from THAT
  // read while the buckets come from the usage read. See `measuredExposure`.
  const exposure = measuredExposure(posture, rows);
  const noEolOnActive = noActiveModelPublishesEol(posture, rows);
  const windowHours = onboarding?.invocation_window_hours ?? null;
  // One label, two render sites (the section heading and the Usage column header), so the
  // window a reader is told about cannot differ between them.
  const usageWindowLabel = windowHours != null
    ? `${Math.round(windowHours / 24)} days`
    : 'configured window';

  // NULL when the lifecycle-exposure read did not answer. Its own window, not the one the
  // onboarding read published: the two happen to agree today, and borrowing either label
  // for the other's numbers is how a window silently becomes wrong.
  const invokedView = invokedLifecycleView(invoked);
  const invokedWindowLabel = invokedView && invokedView.windowHours != null
    ? `${Math.round(invokedView.windowHours / 24)} days`
    : null;
  /**
   * The method statement for the heading. `usage_predicate` is the server's own sentence
   * about WHICH predicate decided "in use", published precisely so a reader never has to
   * infer it - two exist in this repo and they disagree by a factor of two. A `||` on a
   * LABEL, not on a measured quantity: this chooses wording, never a number.
   */
  const INVOKED_API = 'Bedrock ListFoundationModels joined to CloudWatch Logs Insights /aws/bedrock/model-invocations';
  const invokedMethod = invokedView
    ? [
      `Every model the usage read saw being called in ${invokedWindowLabel ?? 'the window it published'}, bucketed by the modelLifecycle.status AWS publishes for it.`,
      invoked?.usage_predicate ? `Predicate: ${invoked.usage_predicate}` : 'The usage predicate was not published by this read.',
      invoked?.usage_source ? `Usage source: ${invoked.usage_source}` : null,
    ].filter(Boolean).join(' ')
    : `Reads ${INVOKED_API}.`;

  return (
    <div className="space-y-6">
      {/* Live AWS model signals — real Bedrock catalog / SageMaker registry / CloudWatch runtime */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {/* Bedrock foundation-model lifecycle (ACTIVE vs LEGACY) */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="flex items-center justify-between mb-2">
            <div className="text-[10px] font-medium text-slate-500 uppercase">Bedrock Foundation Models</div>
            <div className="flex items-center gap-1.5">
              {/* THREE ARMS. The ternary below used to have two, and `catalog?.live` is
                  false before the response exists, so the first arm of the old pair was
                  unreachable until the read landed and the Demo pill claimed seeded data
                  over a read that had not been attempted. `detail` carries the response's
                  OWN note, which is where the cache age lives. */}
              {reading
                ? <PendingDataBadge api="Bedrock ListFoundationModels" />
                : catalogLive
                  ? <LiveDataBadge source="Bedrock ListFoundationModels" live={catalog?.live === true} detail={catalog?.note ?? undefined} />
                  : <MockDataBadge integration="Bedrock ListFoundationModels" />}
              {/* active / legacy / total are all catalog counts, so a missing region moves
                  all three at once. */}
              {catalogLive && <RegionCoverageBadge regions={catalog?.regions} noun="Model counts" />}
            </div>
          </div>
          {/* FOUR NUMBERS, NOT THREE, AND THE FOURTH IS WHY. "Status not reported" is its
              own bucket here for the same reason it is one on the posture card below: the
              old `total - active` subtraction published it AS legacy. The three buckets sum
              to the total, so the reader can see that nothing is double-counted. */}
          {catalogBuckets ? (
            <div className="flex items-end gap-5">
              <div><div className="text-2xl font-bold text-emerald-600">{catalogBuckets.active}</div><div className="text-[11px] text-slate-400">active</div></div>
              <div>
                <div className="text-2xl font-bold text-slate-500">
                  {catalogBuckets.legacy ?? '—'}
                </div>
                <div
                  className="text-[11px] text-slate-400 cursor-help"
                  title={catalogBuckets.legacy == null
                    ? 'This read published no count of models whose lifecycle AWS omitted, so LEGACY cannot be separated from UNKNOWN and no legacy number is claimed.'
                    : 'AWS-marked LEGACY only. Models on which AWS published no lifecycle block are counted separately, not here.'}
                >
                  legacy
                </div>
              </div>
              <div>
                <div className="text-2xl font-bold text-slate-600">
                  {catalogBuckets.unreported ?? '—'}
                </div>
                <div
                  className="text-[11px] text-slate-400 cursor-help"
                  title="AWS omitted the modelLifecycle block for these models. Neither healthy nor at risk — and never folded into legacy, which is what the old subtraction did."
                >
                  status not reported
                </div>
              </div>
              <div><div className="text-2xl font-bold text-slate-900">{catalogBuckets.total}</div><div className="text-[11px] text-slate-400">total</div></div>
            </div>
          ) : (
            <NotMeasured what="The Bedrock catalog" loading={reading} />
          )}
        </div>

        {/* SageMaker model registry approval status */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="flex items-center justify-between mb-2">
            <div className="text-[10px] font-medium text-slate-500 uppercase">SageMaker Registry Approvals</div>
            {/* BOTH ARMS STAY. Measured 2026-11-10: `/govern/sagemaker/model-registry` is
                live with `total: 0`, so the tile below is a MEASURED ZERO over a real
                `sagemaker:ListModelPackages` call - not demo data, and not an integration
                that needs building. The Demo arm is the honest fallback if the call stops
                answering. No Bedrock number is substituted here: catalog models and
                SageMaker model packages are different sets of things. */}
            {reading
              ? <PendingDataBadge api="SageMaker ListModelPackages" />
              : registryLive
                ? <LiveDataBadge source="SageMaker ListModelPackages" live={registry?.live === true} detail={registry?.note ?? undefined} />
                : <MockDataBadge integration="SageMaker ListModelPackages" />}
          </div>
          {/* ── THREE ARMS, BECAUSE A MEASURED-EMPTY REGISTRY IS NOT 0-OF-SOMETHING ────
              `total` was on the wire and rendered nowhere, so an account holding NO model
              packages rendered as `0 approved / 0 pending / 0 rejected` — three zeros that
              read as "we have a registry and none of it is approved". Measured 2026-11-16:
              `sagemaker:ListModelPackages` returns 0 packages in this account (one empty
              package GROUP, `ava-govern-fraud-classifier`), and `ListModelCards` returns 0
              as well. So the honest reading is "there is nothing to approve", which is a
              different statement and the one an auditor needs.

              The badge above is untouched and stays LIVE: this is a measured zero over a
              real API call, not an unwired integration and not a fixture. A customer WITH
              packages sees the counted arm, denominated by the same `total`. */}
          {registryLive && registry ? (
            registry.total === 0 ? (
              <div>
                <div className="text-2xl font-bold text-slate-400">0</div>
                <div
                  className="text-[11px] text-slate-500 cursor-help"
                  title="sagemaker:ListModelPackages answered and returned no model packages at all, so there is no approval state to report. A measured zero over a live read — not an unread integration, and not a finding that approvals are missing."
                >
                  model packages in this account — nothing to approve
                </div>
              </div>
            ) : (
              <div className="flex items-end gap-5">
                <div>
                  <div className="text-2xl font-bold text-emerald-600">{registry.approved}</div>
                  <div className="text-[11px] text-slate-400">approved of {registry.total}</div>
                </div>
                <div>
                  <div className="text-2xl font-bold text-amber-600">{registry.pending_approval}</div>
                  <div className="text-[11px] text-slate-400">pending of {registry.total}</div>
                </div>
                <div>
                  <div className="text-2xl font-bold text-rose-600">{registry.rejected}</div>
                  <div className="text-[11px] text-slate-400">rejected of {registry.total}</div>
                </div>
              </div>
            )
          ) : (
            <NotMeasured what="The SageMaker model registry" loading={reading} />
          )}
        </div>

        {/* CloudWatch runtime invocations across the fleet */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
          <div className="flex items-center justify-between mb-2">
            <div className="text-[10px] font-medium text-slate-500 uppercase">Runtime Invocations ({metrics?.window_days ?? 7}d)</div>
            {/* `detail` matters most on this read. Its note carries the error-series
                disclosure ("0 of 20 InvocationClientErrors reads returned a datapoint"),
                which is the reason this tile shows invocations and model count and NOT an
                error rate: `fleet_error_rate_pct` comes back null and a null error rate is
                not 0% errors. */}
            {reading
              ? <PendingDataBadge api="CloudWatch AWS/Bedrock" />
              : metricsLive
                ? <LiveDataBadge source="CloudWatch AWS/Bedrock" live={metrics?.live === true} detail={metrics?.note ?? undefined} />
                : <MockDataBadge integration="CloudWatch AWS/Bedrock" />}
          </div>
          {metricsLive && metrics ? (
            <div className="flex items-end gap-5">
              <div><div className="text-2xl font-bold text-slate-900">{metrics.total_invocations.toLocaleString()}</div><div className="text-[11px] text-slate-400">invocations</div></div>
              <div><div className="text-2xl font-bold text-slate-600">{metrics.by_model.length}</div><div className="text-[11px] text-slate-400">models tracked</div></div>
            </div>
          ) : (
            <NotMeasured what="CloudWatch runtime metrics" loading={reading} />
          )}
        </div>
      </div>

      {/* ── Lifecycle posture: the three AWS-published buckets, which sum to the total ── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
        {/* The bucket method moved off the page and onto the heading it qualifies. The
            three buckets themselves still render below with their shared denominator, so
            the sum-to-total property is visible; what is on hover is WHY absent is its
            own bucket. */}
        <div className="flex items-center gap-2 mb-4">
          <h3
            className="text-sm font-semibold text-slate-900 cursor-help"
            title="AWS publishes modelLifecycle.status as ACTIVE or LEGACY, and sometimes omits the block. Absent is UNKNOWN, counted in its own bucket rather than folded into either — the three buckets sum to the total."
          >
            AWS Lifecycle Posture
          </h3>
          {/* `detail` is `substitutability.note`, NOT `continuity.note`. The response-level
              note is about inference-profile fan-out, which did not produce any number on
              this card; attaching it here would qualify a claim it has nothing to do with.
              Same reason the hand-written `source=` is kept over `continuity.source`, which
              lists list-inference-profiles and list-prompt-routers beside the catalog read. */}
          {reading
            ? <PendingDataBadge api="Bedrock ListFoundationModels modelLifecycle.status" />
            : posture
              ? <LiveDataBadge source="Bedrock ListFoundationModels modelLifecycle.status" live={continuity?.substitutability.measured === true} detail={continuity?.substitutability.note ?? undefined} />
              : <MockDataBadge integration="Bedrock ListFoundationModels modelLifecycle.status" />}
        </div>
        {posture ? (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-emerald-50 rounded-lg p-3">
                <div className="text-[10px] text-emerald-600 uppercase">Active</div>
                <div className="text-2xl font-bold text-emerald-700">{posture.active}</div>
                <div className="text-[11px] text-emerald-600/70">of {posture.total} catalog models</div>
              </div>
              <div className="bg-amber-50 rounded-lg p-3">
                <div className="text-[10px] text-amber-600 uppercase">Legacy</div>
                <div className="text-2xl font-bold text-amber-700">{posture.legacy}</div>
                <div className="text-[11px] text-amber-600/70">of {posture.total} catalog models</div>
              </div>
              <div className="bg-slate-100 rounded-lg p-3">
                <div className="text-[10px] text-slate-500 uppercase">Status not reported</div>
                <div className="text-2xl font-bold text-slate-600">{posture.unreported}</div>
                <div className="text-[11px] text-slate-500">neither healthy nor at risk</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3">
                <div className="text-[10px] text-slate-500 uppercase">With an EOL date</div>
                <div className="text-2xl font-bold text-slate-900">
                  {posture.withEndOfLifeDate}
                  <span className="text-sm font-medium text-slate-400"> / {posture.legacy}</span>
                </div>
                <div className="text-[11px] text-slate-500">legacy models carrying a date</div>
              </div>
            </div>
            {/* THE THREE ARMS STAY ON SCREEN, as chips rather than one long sentence.
                Each keeps its own number and denominator visible and puts only the method
                on hover; the "no ACTIVE model publishes one" arm and the "not derivable"
                arm are FINDINGS, so they keep their own words rather than becoming a
                tooltip on something else. All three arms are unchanged — this is the same
                conditional, rendered as chips. */}
            <div className="flex flex-wrap items-center gap-1.5 mt-3">
              <span
                className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help tabular-nums`}
                title="Counted from the AWS-published modelLifecycle.endOfLifeTime field on the catalog read."
              >
                {posture.withEndOfLifeDate} of {posture.total} catalog models carry an
                end-of-life date
              </span>
              {noEolOnActive === true && (
                <span
                  className={`${CHIP} bg-amber-50 text-amber-800 border-amber-300/70 cursor-help font-semibold`}
                  title={`All ${posture.withEndOfLifeDate} catalog models that carry an end-of-life date are LEGACY, so the LEGACY transition is the only lead-time signal that exists.`}
                >
                  no ACTIVE model publishes an end-of-life date
                </span>
              )}
              {noEolOnActive === null && (
                <span
                  className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                  title="Whether any ACTIVE model publishes an end-of-life date is not derivable from this payload."
                >
                  not derivable for ACTIVE models
                </span>
              )}
              {posture.soonestEndOfLifeAt && (
                <span
                  className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help tabular-nums`}
                  title="The soonest AWS-published end of life across the catalog read."
                >
                  soonest {formatIsoDay(posture.soonestEndOfLifeAt)}
                </span>
              )}
            </div>
          </>
        ) : (
          <NotMeasured what="The catalog lifecycle posture" loading={reading} />
        )}
      </div>

      {/* ── Exposure: of the models AWS is sunsetting, which are measurably still used ── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
        <div className="flex items-center gap-2 mb-3 flex-wrap">
          {/* The bucket enumeration qualifies this heading; the three counts and their
              shared denominator still render as the tiles below. */}
          <h3
            className="text-sm font-semibold text-slate-900 cursor-help"
            title="Three buckets over the sunsetting models: invoked, measured with no invocation attributed, and not measured."
          >
            Sunset Exposure
          </h3>
          {/* THE FLOOR CAVEAT KEEPS ITS WORD ON SCREEN. It is the one statement here that
              stops a small number reading as a complete one, so it is a visible chip with
              the predicate on hover, not a tooltip on something else. */}
          {exposure && (
            <span
              className={`${CHIP} bg-amber-50 text-amber-800 border-amber-300/70 cursor-help`}
              title="Per-model usage is a FLOOR — an invocation whose log record carries no modelId is attributed to no model."
            >
              per-model usage is a floor
            </span>
          )}
          {/* NOT FLATTENED INTO ONE THREE-ARM TERNARY LIKE THE OTHER FIVE, on purpose.
              `test_model_lifecycle_surface.test.ts` pins the literal
              `{exposure && onboarding?.invocations_measured` as the proof that this
              section's badge is chosen from BOTH the denominator read and the usage read
              rather than from one of them. Flattening moved the `{` off the front of that
              expression and took the pin with it, which is a gate broken by a refactor
              that changed no behaviour. The pending arm is a sibling instead, so the
              pinned expression survives byte for byte. */}
          {reading ? (
            <PendingDataBadge api="CloudWatch Logs Insights /aws/bedrock/model-invocations" />
          ) : (
            <>
              {exposure && onboarding?.invocations_measured
                ? <LiveDataBadge source={onboarding.invocation_source ?? 'CloudWatch Logs Insights'} live={onboarding.invocations_measured === true} detail={onboarding.note ?? undefined} />
                : <MockDataBadge integration="CloudWatch Logs Insights /aws/bedrock/model-invocations" />}
            </>
          )}
        </div>
        {/* `exposure` is NULL, not a zero-filled object, when the denominator was not
            measured — so the whole section degrades, not just the badge. The guard is a
            function rather than a condition here on purpose: a JSX-only guard can be
            defended by nothing better than a source-text gate, and a `true ?` mutation
            survived exactly such a gate on the first mutation pass. */}
        {exposure ? (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-amber-50 rounded-lg p-3">
                <div className="text-[10px] text-amber-600 uppercase">In use</div>
                <div className="text-2xl font-bold text-amber-700">{exposure.invoked}</div>
                <div className="text-[11px] text-amber-600/70">of {exposure.total} sunsetting</div>
              </div>
              <div className="bg-emerald-50 rounded-lg p-3">
                <div className="text-[10px] text-emerald-600 uppercase">No invocation attributed</div>
                <div className="text-2xl font-bold text-emerald-700">{exposure.noInvocationAttributed}</div>
                <div className="text-[11px] text-emerald-600/70">of {exposure.total} sunsetting</div>
              </div>
              <div className="bg-slate-100 rounded-lg p-3">
                <div className="text-[10px] text-slate-500 uppercase">Not measured</div>
                <div className="text-2xl font-bold text-slate-600">{exposure.notMeasured}</div>
                <div className="text-[11px] text-slate-500">of {exposure.total} sunsetting</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3">
                <div className="text-[10px] text-slate-500 uppercase">No ACTIVE target inferable</div>
                <div className="text-2xl font-bold text-slate-900">
                  {exposure.withoutInferredSuccessor ?? '—'}
                  <span className="text-sm font-medium text-slate-400"> / {exposure.total}</span>
                </div>
                <div className="text-[11px] text-slate-500">
                  {exposure.withoutInferredSuccessor == null
                    ? 'candidate pool not read'
                    : 'inference, not AWS guidance'}
                </div>
              </div>
            </div>
          </>
        ) : (
          <NotMeasured what="Which models are being sunset, so exposure over them," loading={reading} />
        )}
      </div>

      {/* ── The other denominator: of the models we actually CALL, what is at risk ──────
          The card above is denominated by the sunsetting list ("n of the sunsetting models
          are in use"). This one inverts it ("n of the models we CALL are non-ACTIVE" —
          4 of 15 when measured on 2026-11-16, 1 of 9 on 2026-11-10, which is why the
          shape and not the pair of numbers is what this comment states),
          which is the question a reader of a model-risk surface asks first and which no
          read on this surface could answer before. Same numerator, measured independently
          by the SERVER-side join, and the two agree on the live payloads.

          It renders NO date and NO countdown. The two AWS lifecycle dates stay owned by
          continuity through `modelSunsetPlan`, so a second source cannot reintroduce the
          legacyTime-for-endOfLifeTime conflation this module has already shipped once. ── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
        <div className="flex items-center gap-2 mb-3 flex-wrap">
          <h3 className="text-sm font-semibold text-slate-900 cursor-help" title={invokedMethod}>
            Lifecycle of Models in Use
          </h3>
          {/* The three-arm badge rather than a hand-rolled ternary, and `live` reads the
              response's own flag. A literal here would claim measurement on a failed read. */}
          <ProvenanceBadge
            loading={reading}
            live={invoked?.live === true}
            source={invoked?.source || INVOKED_API}
            integration={INVOKED_API}
            detail={invoked?.note}
          />
          {invokedView && <RegionCoverageBadge regions={invoked?.regions} noun="Called-model counts" />}
        </div>
        {invokedView ? (
          <>
            {/* FOUR BUCKETS, EVERY ONE OVER THE SAME PUBLISHED DENOMINATOR. The two
                UNKNOWN buckets are kept apart from each other and from ACTIVE because they
                fail differently: one id matched no catalog row at all, the other matched a
                row on which AWS published no lifecycle block. Neither is a finding of
                ACTIVE, and folding either into the healthy count is the lie this shape
                exists to prevent. */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-rose-50 rounded-lg p-3">
                <div
                  className="text-[10px] text-rose-600 uppercase cursor-help"
                  title="Called in the usage window AND marked non-ACTIVE by AWS modelLifecycle.status. This is the exposure."
                >
                  Non-ACTIVE and in use
                </div>
                <div className="text-2xl font-bold text-rose-700">{invokedView.nonActiveInUse}</div>
                <div className="text-[11px] text-rose-600/70">of {invokedView.invokedTotal} models called</div>
              </div>
              <div className="bg-emerald-50 rounded-lg p-3">
                <div
                  className="text-[10px] text-emerald-600 uppercase cursor-help"
                  title="Called, resolved to a catalog row, and that row says ACTIVE. The only bucket here that is good news."
                >
                  Confirmed ACTIVE
                </div>
                <div className="text-2xl font-bold text-emerald-700">{invokedView.activeInUse}</div>
                <div className="text-[11px] text-emerald-600/70">of {invokedView.invokedTotal} models called</div>
              </div>
              <div className="bg-slate-100 rounded-lg p-3">
                <div
                  className="text-[10px] text-slate-500 uppercase cursor-help"
                  title="Called under an id that matched no catalog row, so AWS published no lifecycle for it. Unknown is not a finding of ACTIVE and is not safe."
                >
                  Lifecycle unresolved
                </div>
                <div className="text-2xl font-bold text-slate-600">{invokedView.unresolvedInUse}</div>
                <div className="text-[11px] text-slate-500">of {invokedView.invokedTotal} models called</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3">
                <div
                  className="text-[10px] text-slate-500 uppercase cursor-help"
                  title="Resolved to a catalog row on which AWS omitted the modelLifecycle block. Neither healthy nor at risk, and counted on its own rather than folded into either."
                >
                  Status not reported
                </div>
                <div className="text-2xl font-bold text-slate-900">
                  {invokedView.unreportedInUse}
                  <span className="text-sm font-medium text-slate-400"> / {invokedView.invokedTotal}</span>
                </div>
                <div className="text-[11px] text-slate-500">models called</div>
              </div>
            </div>

            {/* ── THE FLOOR FACTS, EACH WITH AN EXPLICIT NOT-PUBLISHED ARM ──────────────
                Three tri-state disclosures, and the third arm of each is the point. A
                `?? false` on the truncation flag would publish "stayed inside its row cap"
                on a read that said nothing, and a `?? 0` on the unattributed count would
                publish "every call carried a model id" on the same evidence. Both are
                reassuring sentences nobody measured. */}
            <div className="flex flex-wrap items-center gap-1.5 mt-3">
              {invokedView.truncated === true && (
                <span
                  className={`${CHIP} bg-amber-50 text-amber-800 border-amber-300/70 cursor-help font-semibold`}
                  title="The usage query hit its row cap, so the list of called models is short and every count above is a FLOOR. A deprecated model could sit in the rows that were dropped."
                >
                  the called model list is a floor: the usage query hit its row cap
                </span>
              )}
              {invokedView.truncated === false && (
                <span
                  className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help`}
                  title="The usage query returned inside its row cap, so the list of called models is complete for the window it covers."
                >
                  usage query stayed inside its row cap
                </span>
              )}
              {invokedView.truncated == null && (
                <span
                  className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                  title="This read did not publish whether the usage query hit its row cap, so whether the counts above are complete or a floor is unknown."
                >
                  row cap not published
                </span>
              )}
              {invokedView.unattributed == null && (
                <span
                  className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                  title="Whether any invocation in the window carried no model id was not measured by this read. That is not a finding that none did."
                >
                  unattributed calls not measured
                </span>
              )}
              {invokedView.unattributed != null && invokedView.unattributed > 0 && (
                <span
                  className={`${CHIP} bg-amber-50 text-amber-800 border-amber-300/70 cursor-help tabular-nums font-semibold`}
                  title="These invocations carried no usable modelId in the log record, so they sit in NO bucket above. Their lifecycle is unknowable, not ACTIVE, which makes the buckets a floor over the calls as well as over the models."
                >
                  {invokedView.unattributed.toLocaleString()} call(s) carried no model id and are in no bucket
                </span>
              )}
              {invokedView.unattributed === 0 && (
                <span
                  className={`${CHIP} bg-emerald-50 text-emerald-700 border-emerald-200/70 cursor-help`}
                  title="Every invocation the usage query returned carried a usable modelId, so no call is left out of the buckets above. A measured zero, not an absent measurement."
                >
                  every call carried a model id
                </span>
              )}
              {invokedWindowLabel && (
                <span
                  className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help`}
                  title="The trailing window the usage predicate looked over. Nothing above says anything about traffic before it."
                >
                  over the last {invokedWindowLabel}
                </span>
              )}
              {invokedWindowLabel == null && (
                <span
                  className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                  title="This read published no usage window, so no trailing period can be claimed for the counts above."
                >
                  usage window not published
                </span>
              )}
            </div>

            {/* ── THE CALLED IDS, WHICH ARE NOT THE CATALOG IDS ─────────────────────────
                `observed_forms` is the only place on this module where the VERBATIM ids
                the log records carried are visible. It matters because CloudWatch matches
                a dimension value exactly: an alarm or a deny rule has to name one of
                these, and the catalog id in the table below is not alarmable. Live today
                the single at-risk model is called under a cross-region `us.` prefix its
                catalog row does not carry, so the two genuinely differ. ── */}
            {invokedView.atRisk.length > 0 && (
              <div className="mt-4 space-y-2">
                {/* COUNTS THE ROWS IT HEADS, not the tile's `exposure_count`. The two are
                    equal by construction - `exposure_count` is a derived property,
                    `len(at_risk_in_use)`, on BOTH backend paths (the service and the
                    cross-region merge, both read 2026-11-10) - so this is not a
                    disagreement waiting to happen. It is simply the honest number for a
                    heading over a list: if the two ever did diverge, a heading that
                    counted something other than its own rows would be the wrong one. */}
                <div className="text-[11px] font-medium text-slate-500 uppercase">
                  Called under these ids ({invokedView.atRisk.length} of {invokedView.invokedTotal} models called)
                </div>
                {invokedView.atRisk.map(row => (
                  <div key={row.metric_model_id} className="rounded-lg border border-rose-200/60 bg-rose-50/40 p-2.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-rose-500 flex-shrink-0" />
                      <span className="text-sm font-medium text-slate-900 break-all">
                        {row.catalog_model_id ?? row.metric_model_id}
                      </span>
                      <span className={`${CHIP} bg-amber-50 text-amber-800 border-amber-300/70`}>
                        {row.status ?? 'status not published'}
                      </span>
                      <span
                        className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help`}
                        title="How the called id was matched to a catalog row. Anything other than an exact match is a join this surface performed, not a fact AWS published."
                      >
                        matched {row.resolution}
                      </span>
                      {row.invocations_in_window != null && (
                        <span
                          className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help tabular-nums`}
                          title="Calls attributed to this model by the usage predicate. A FLOOR, because a call whose log record carries no model id is attributed to no model."
                        >
                          {row.invocations_in_window.toLocaleString()} calls attributed (floor)
                        </span>
                      )}
                      {row.invocations_in_window == null && (
                        <span
                          className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                          title="The usage predicate identified this model without counting calls, so there is no count. That is not a measured zero."
                        >
                          call count not measured
                        </span>
                      )}
                    </div>
                    {row.observed_forms && row.observed_forms.length > 0 ? (
                      <div
                        className="text-[10px] text-slate-500 mt-1.5 cursor-help"
                        title="The verbatim ids the log records carried. CloudWatch matches a dimension value exactly, so an alarm or a deny rule must name one of THESE, not the catalog id beside them."
                      >
                        called as <span className="font-mono text-slate-700 break-all">{row.observed_forms.join(', ')}</span>
                      </div>
                    ) : (
                      <div
                        className="text-[10px] text-slate-500 mt-1.5 cursor-help"
                        title="This read did not publish the verbatim called ids for this model, so the string an alarm would have to name is not established here."
                      >
                        the verbatim called ids were not published for this model
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          /* INLINE, NOT THE SHARED `NotMeasured` HELPER, and the reason is recorded in the
             file docblock: `test_model_lifecycle_surface.test.ts` pins that component at
             exactly six tags with six named `what=` strings, and this is a seventh
             independent read. Renaming the helper to slip past a cardinality pin would be
             hiding; an inline arm with the same semantics is visible in a diff. */
          <div className="text-sm text-slate-500">
            The lifecycle of the models actually being called was not measured. That is not a
            finding of zero, and in particular not a finding that nothing deprecated is in use.
          </div>
        )}
      </div>

      {/* ── Upcoming sunsets: AWS-published dates, measured usage, inferred target ── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
        {/* The table's provenance statement moved onto this heading WHOLE, and each half of
            it also onto the column it actually qualifies: the two dates onto the two date
            columns, the window onto Usage, the inference onto Successor. The column header
            is where a reader asks the question, so that is where the answer now lives. */}
        <div className="flex items-center gap-2 mb-4">
          <h3
            className="text-sm font-semibold text-slate-900 cursor-help"
            title={`Every date below is AWS-published modelLifecycle: LEGACY from legacyTime, sunset from endOfLifeTime. Usage is over the last ${usageWindowLabel} of /aws/bedrock/model-invocations. The Successor column is an INFERENCE — ${SUCCESSOR_HEURISTIC}`}
          >
            Upcoming Sunsets
          </h3>
          {reading
            ? <PendingDataBadge api="Bedrock ListFoundationModels modelLifecycle.endOfLifeTime" />
            : posture
              ? <LiveDataBadge source="Bedrock ListFoundationModels modelLifecycle.endOfLifeTime" live={continuity?.substitutability.measured === true} detail={continuity?.substitutability.note ?? undefined} />
              : <MockDataBadge integration="Bedrock ListFoundationModels modelLifecycle.endOfLifeTime" />}
        </div>
        {rows.length === 0 ? (
          posture
            ? <div className="text-sm text-slate-500">AWS has marked no catalog model LEGACY in the governed region. Measured over {posture.total} models.</div>
            : <NotMeasured what="The at-risk model list" loading={reading} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                  <th scope="col" className="text-left py-2 px-3 font-medium">Model</th>
                  <th
                    scope="col"
                    className="text-left py-2 px-3 font-medium cursor-help"
                    title="AWS-published modelLifecycle.legacyTime — when AWS marked the model LEGACY."
                  >
                    Marked legacy
                  </th>
                  <th
                    scope="col"
                    className="text-left py-2 px-3 font-medium cursor-help"
                    title="AWS-published modelLifecycle.endOfLifeTime — the sunset date."
                  >
                    End of life
                  </th>
                  <th scope="col" className="text-center py-2 px-3 font-medium">Days left</th>
                  <th
                    scope="col"
                    className="text-center py-2 px-3 font-medium cursor-help"
                    title={`Usage is over the last ${usageWindowLabel} of /aws/bedrock/model-invocations.`}
                  >
                    Usage in window
                  </th>
                  <th
                    scope="col"
                    className="text-left py-2 px-3 font-medium cursor-help"
                    title={`The Successor column is an INFERENCE — ${SUCCESSOR_HEURISTIC}`}
                  >
                    Successor (inferred)
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.modelId} className="border-t border-slate-100 hover:bg-slate-50/60 align-top">
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-slate-900 break-all">{row.modelId}</div>
                      <div className="text-[10px] text-slate-400">
                        {row.provider} · {BUCKET_LABEL[row.lifecycleBucket]}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{formatIsoDay(row.legacyAt)}</td>
                    <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{formatIsoDay(row.endOfLifeAt)}</td>
                    <td className={`py-2.5 px-3 text-center font-semibold whitespace-nowrap ${daysLeftClass(row.daysToEndOfLife)}`}>
                      {daysLeftLabel(row.daysToEndOfLife)}
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${USAGE_VERDICT_CLASS[row.usage]}`}>
                        {USAGE_VERDICT_LABEL[row.usage]}
                      </span>
                      {row.invocations != null && (
                        <div className="text-[10px] text-slate-500 mt-1 tabular-nums">
                          {row.invocations.toLocaleString()} attributed (floor)
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      {row.successor.successor ? (
                        <div className="flex items-start gap-1.5">
                          <Icon name="arrow-right" className="w-3.5 h-3.5 text-slate-400 mt-0.5 flex-shrink-0" />
                          <div>
                            <div className="text-blue-600 font-medium break-all">{row.successor.successor}</div>
                            <div className="text-[10px] text-slate-400">{row.successor.reason}</div>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <div className="text-slate-500">No ACTIVE target inferable</div>
                          <div className="text-[10px] text-slate-400">{row.successor.reason}</div>
                          {row.providerActive && row.providerActive.active === 0 && (
                            <div className="text-[10px] text-rose-600 mt-0.5">
                              {row.provider} has no ACTIVE catalog model at all (0 of {row.providerActive.total}).
                            </div>
                          )}
                        </div>
                      )}
                      {row.successor.rejected.length > 0 && (
                        <div className="text-[10px] text-amber-700 mt-1">
                          Skipped as not-confirmed-ACTIVE: {row.successor.rejected.join(', ')}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── What this surface does not establish ── */}
      {continuity?.does_not_establish?.length ? (
        <div className="bg-slate-50 rounded-xl border border-slate-200/60 p-5">
          <h3 className="text-sm font-semibold text-slate-900 mb-2">What this does not establish</h3>
          <ul className="space-y-1.5">
            {continuity.does_not_establish.map((claim, i) => (
              <li key={i} className="text-[11px] text-slate-600 flex gap-2">
                <span className="text-slate-400 flex-shrink-0">·</span>
                <span>{claim}</span>
              </li>
            ))}
            <li className="text-[11px] text-slate-600 flex gap-2">
              <span className="text-slate-400 flex-shrink-0">·</span>
              <span>
                NOT an AWS-endorsed migration path. AWS publishes no successor field, so every
                Successor cell above is AVA's inference from model ids and live lifecycle status.
              </span>
            </li>
            <li className="text-[11px] text-slate-600 flex gap-2">
              <span className="text-slate-400 flex-shrink-0">·</span>
              <span>
                NOT a use-case or owner inventory. Nothing writes a use-case tag against a model
                invocation, so no owner, business unit or per-use-case migration status is
                measurable here and none is shown.
              </span>
            </li>
          </ul>
        </div>
      ) : null}
    </div>
  );
}
