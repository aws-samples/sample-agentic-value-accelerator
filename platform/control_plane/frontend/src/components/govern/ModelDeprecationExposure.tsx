/**
 * ModelDeprecationExposure — what AWS has deprecated, joined to what we actually invoke.
 *
 * WHY THIS SITS BESIDE THE LIFECYCLE HISTOGRAM RATHER THAN REPLACING IT. The histogram
 * answers "what has AWS deprecated" (8 LEGACY of 124 in us-east-1 on 2026-10-31). On its
 * own that number has no operational meaning: eight deprecated models nobody calls is a
 * non-event, while one deprecated model the fleet depends on is an outage with a date on
 * it. This card answers the second question, and it is the one worth paging someone over.
 *
 * THE FAILURE MODE IT EXISTS FOR HAS HAPPENED IN THIS ACCOUNT TWICE. Thirteen AgentCore
 * runtimes were killed by an MMDSv2 deprecation, and the fleet once silently returned
 * canned guidance instead of reasoning because it pointed at an end-of-life model. Both
 * times AWS had published the change; nothing joined that publication to what we ran.
 *
 * DO NOT EXPECT ZERO HERE ANY MORE. This docblock said "EXPECT ZERO HERE, AND THAT IS THE
 * POINT. Measured 2026-10-31: 0 of 5 invoked models are deprecated", and it is superseded.
 * Re-measured 2026-11-05 by driving the plan endpoint: **1 of 8** invoked models is marked
 * non-ACTIVE by AWS — `us.anthropic.claude-sonnet-4-5-20250929-v1:0`, end of life
 * 2027-04-08 — against 7 further deprecated models available but not invoked, over a
 * catalog of 124. The old reading was not a measurement error at the time; the exposure
 * predicate CHANGED underneath it, from `cloudwatch:ListMetrics` (a ~14-day horizon applied
 * to a question about deprecation) to the invocation log group. The 0 was a false all-clear
 * produced by the narrower predicate.
 *
 * A zero is still rendered with both denominators beside it so it reads as "checked,
 * nothing exposed" and not as "not checked" - and when the catalog read fails the card
 * shows NOT ASSESSED rather than a zero, because an exposure of 0 over a catalog of 0 is a
 * fabrication.
 *
 * THE UNKNOWN BUCKET IS SHOWN SEPARATELY. A model whose dimension did not resolve, or for
 * which AWS published no lifecycle, is neither safe nor deprecated. Folding either into
 * "active" is the defect this whole area was built to remove - see `modelLifecycleStatus.ts`.
 *
 * THE ACT LIVES IN `alarms/EolAlarmPlanPanel.tsx` SINCE 2026-11-05. This card used to hold
 * a dry-run-only block: it called the alarm planner with `apply: false` and said "Creating
 * alarms is a separate admin action" — which was true, and that action existed nowhere.
 * The panel below is it, with the plan, the per-alarm limitation, the confirm step and the
 * outcome.
 *
 * ── 2026-11-20: A PERFECT LIVENESS GATE AND A FALSE ALL-CLEAR, ON THE SAME CARD ─────────
 * This file was audited 9/9 on the `live` axis and STILL OVERSTATED, which is the whole
 * point of the defect class. `live` means the READ SUCCEEDED; it says nothing about whether
 * the read was COMPLETE. The backend has published `usage_truncated` since
 * `models/govern_models.py:825` was written, in its own words: "True when the usage query
 * hit its row cap, which makes `invoked_total` and every per-row count a FLOOR - and
 * therefore makes `exposure_count` a floor too, because a deprecated model could sit in the
 * rows that were dropped."
 *
 * `AwsLifecycleExposureResponse` in `src/api/client.ts` did not DECLARE that field until
 * 2026-11-20, so this card — which consumes the canonical type — could not read it, and at
 * the old `:171-175` it rendered, under `live: true` over a TRUNCATED read:
 *
 *     "Nothing exposed. Checked {invoked_total} invoked model(s) against {catalog_total}
 *      in the catalog."
 *
 * That is a false all-clear on deprecated-model exposure built entirely out of a floor, in
 * EMERALD, unreachable by any amount of liveness work. The zero branch is reachable: the
 * live measured exposure is 1 of 8, so it was one dropped row away.
 *
 * `ModelLifecycle.tsx` had been working around the missing declaration by re-declaring the
 * five `usage_*` fields locally — so the caveat was readable on ONE screen and invisible on
 * this one, and the two screens disagreed about whether truncation was disclosable at all.
 * The local copy is deleted and both now read the canonical type. The three floor chips
 * below are WORD-FOR-WORD the ones that screen renders, and
 * `test_floor_disclosure_agrees.test.ts` pins that: a gate on one screen that leaves the
 * other unguarded is exactly how this spread in the first place.
 *
 * TWO MORE THINGS THE BADGE WAS SAYING THAT WERE NOT TRUE. Its `source` was hardcoded
 * `"bedrock:ListFoundationModels + cloudwatch:ListMetrics"`, naming the predicate this
 * card's own docblock records as RETIRED nine paragraphs up — the usage side is the
 * invocation log group now. And `note` was rendered only on the NOT-ASSESSED arm, so a
 * degrade note on a live response (cache stamp, partial region) reached nobody. Both now
 * come from the response: `usage_source` / `usage_predicate` verbatim, with an explicit
 * not-published arm rather than a plausible-sounding default.
 */

import { useEffect, useState } from 'react';

import {
  governModelsApi,
  type AwsLifecycleExposureResponse,
} from '../../api/client';
import EolAlarmPlanPanel from './alarms/EolAlarmPlanPanel';
import { LiveDataBadge, PendingDataBadge } from './DataSourceIndicator';
import { Icon } from './icons';

/** Tailwind classes per bucket. Unknown is slate, never emerald - see the header. */
const BUCKET_STYLES = {
  exposed: 'bg-rose-50 text-rose-700 border-rose-200',
  deprecated: 'bg-amber-50 text-amber-700 border-amber-200',
  active: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  unknown: 'bg-slate-50 text-slate-600 border-slate-200',
} as const;

/** Chip chrome, shared by the floor disclosures so none of them can be styled quieter. */
const CHIP = 'inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border';

/**
 * The floor facts behind `exposure_count`, or `null` when the read did not answer.
 *
 * A FUNCTION, NOT A CONDITION IN THE JSX, for the reason `invokedLifecycleView` in
 * `ModelLifecycle.tsx` records: a guard living in the renderer can be defended by nothing
 * better than a source-text gate, and a source-text gate is satisfied by the comment
 * describing the line. As a function the rule is assertable BY VALUE, which is what
 * `test_floor_disclosure_agrees.test.ts` does against that file's equivalent.
 *
 * `?? null`, never `?? false` and never `?? 0`. Those two substitutions publish "the query
 * stayed inside its row cap" and "every call carried a model id" on a read that said
 * neither, which is the exact shape of overclaim this card was overstating by. The backend
 * documents a path that forwards none of them (the cross-region merge in
 * `api/routes/govern_models.py` rebuilt the response without them once), so absent is a
 * REACHABLE state and not a defensive hypothetical.
 */
export type ExposureFloorFacts = {
  /** `null` = the read did not say whether the usage query hit its row cap. Never coerced. */
  truncated: boolean | null;
  /** `null` = not measured, never 0. Calls in no bucket make the buckets a floor too. */
  unattributed: number | null;
  /** `null` = no window published, so no "over the last N days" may be claimed. */
  windowHours: number | null;
  /**
   * Whether `exposure_count === 0` licenses an ALL-CLEAR.
   *
   * Only a read that positively stated it stayed inside its row cap does. `truncated` true
   * means a deprecated model could be in the dropped rows; `truncated` null means nobody
   * said, and "nobody said" is not "it was complete".
   */
  allClear: boolean;
};

export function exposureFloorFacts(
  data: AwsLifecycleExposureResponse | null,
): ExposureFloorFacts | null {
  /**
   * TWO REFUSALS, NOT ONE, AND THE SECOND ONE IS WHY THE TWO SCREENS USED TO DISAGREE.
   *
   * `live !== true` is the obvious one. `catalog_total <= 0` is the one the backend's own
   * field description asks for — "ZERO means the read failed, and `live` is then false - an
   * exposure of 0 over a catalog of 0 is not a clean bill of health"
   * (`models/govern_models.py:780-784`). This card's docblock has claimed since it was
   * written that it "shows NOT ASSESSED rather than a zero" in that case, but the only
   * guard it had was `live`, so the claim rested entirely on the backend keeping those two
   * fields coupled. `invokedLifecycleView` in `ModelLifecycle.tsx` refuses INDEPENDENTLY
   * and says so in as many words; this one inherited the coupling as an assumption. Same
   * endpoint, two different refusal rules, and the weaker one produced the four
   * well-formed zero buckets that are the single most flattering output this card can emit.
   * The rules are byte-identical now and `test_floor_disclosure_agrees.test.ts` asserts
   * that the two functions refuse on exactly the same payloads.
   */
  if (!data || data.live !== true) return null;
  if (data.catalog_total <= 0) return null;
  const truncated = data.usage_truncated ?? null;
  return {
    truncated,
    unattributed: data.unattributed_invocations ?? null,
    windowHours: data.usage_window_hours ?? null,
    allClear: data.exposure_count === 0 && truncated === false,
  };
}

function Tile({
  label,
  value,
  tone,
  hint,
}: {
  label: string;
  value: number | string;
  tone: keyof typeof BUCKET_STYLES;
  hint: string;
}) {
  return (
    <div
      className={`rounded-lg border px-3 py-2 ${BUCKET_STYLES[tone]}`}
      title={hint}
    >
      <div className="text-xl font-semibold tabular-nums">{value}</div>
      <div className="text-[10px] uppercase tracking-wide font-medium opacity-80">{label}</div>
    </div>
  );
}

export default function ModelDeprecationExposure() {
  const [data, setData] = useState<AwsLifecycleExposureResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    governModelsApi
      .lifecycleExposure()
      .then(r => {
        if (!cancelled) setData(r);
      })
      .catch(() => {
        // Leave `data` null; the render below reports NOT ASSESSED rather than a zero.
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const unknownCount =
    (data?.unresolved_in_use.length ?? 0) + (data?.lifecycle_unreported_in_use.length ?? 0);
  /**
   * THE RENDER GATE IS THE FUNCTION, not a second copy of its condition. This was
   * `const measured = !!data?.live`, which is one of the function's two refusals — so a
   * catalog read that returned nothing still reached the buckets, and the card's own
   * docblock was false about it. Deriving the gate from the same function the chips read
   * means the refusal cannot drift away from the disclosure it guards.
   */
  const floor = exposureFloorFacts(data);
  const measured = floor !== null;
  const windowLabel =
    floor && floor.windowHours != null ? `${Math.round(floor.windowHours / 24)} days` : null;

  /**
   * The method statement, from the response rather than from a literal in this file. A `||`
   * on a LABEL and never on a measured quantity: this chooses wording, not a number.
   */
  const usageMethod = [
    data?.usage_predicate
      ? `Predicate: ${data.usage_predicate}`
      : 'The usage predicate was not published by this read.',
    data?.usage_source ? `Usage source: ${data.usage_source}` : null,
    data?.note ?? null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500" />
            Deprecated-model exposure
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            AWS&apos;s <code className="text-[11px]">modelLifecycle</code> status joined to the
            models this account actually invokes.
          </p>
        </div>
        {loading ? (
          <PendingDataBadge api="govern/models/lifecycle-exposure" />
        ) : (
          <LiveDataBadge
            live={measured}
            /* The usage half of this join is the invocation log group, NOT
               `cloudwatch:ListMetrics` — this prop named the retired predicate until
               2026-11-20. Taken from the response's own `usage_source` so it cannot go
               stale again behind a predicate change, with a named not-published arm. */
            source={
              data?.usage_source
                ? `bedrock:ListFoundationModels + ${data.usage_source}`
                : 'bedrock:ListFoundationModels + a usage read that did not publish its source'
            }
            detail={usageMethod || undefined}
          />
        )}
      </div>

      {!loading && !measured ? (
        /* NOT ASSESSED, not zero. An exposure of 0 over a catalog of 0 is a fabrication.
           WHICH refusal fired is stated, because the two have different remedies and a
           response that is `live: true` with an empty catalog would otherwise be described
           by its own success note. */
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <span className="font-medium text-slate-700">Not assessed.</span>{' '}
          {data?.live === true && data.catalog_total <= 0
            ? 'The lifecycle read returned no catalog models, so there is nothing to join the invoked models against. An exposure of 0 over a catalog of 0 is a fabrication, not a clean bill of health.'
            : (data?.note ??
              'The model lifecycle read did not return, so deprecated-model exposure is unknown — it is not zero.')}
        </div>
      ) : null}

      {!loading && measured ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Tile
              label="Deprecated & in use"
              value={data!.exposure_count}
              /* EMERALD ONLY ON AN ALL-CLEAR THE READ EARNED. A 0 over a truncated or
                 unstated-completeness usage read is a floor, so it gets the UNKNOWN slate
                 rather than the ACTIVE emerald: withholding the colour is the half of this
                 fix that works for a reader who never hovers a tooltip. */
              tone={
                data!.exposure_count > 0 ? 'exposed' : floor?.allClear ? 'active' : 'unknown'
              }
              hint={
                floor?.truncated === true
                  ? `A FLOOR. Models AWS marked non-ACTIVE that this account still invokes, out of ${data!.invoked_total} invoked — and the usage query hit its row cap, so both numbers are lower bounds.`
                  : `Models AWS marked non-ACTIVE that this account still invokes, out of ${data!.invoked_total} invoked.`
              }
            />
            <Tile
              label="Deprecated, unused"
              value={data!.at_risk_available.length}
              tone="deprecated"
              hint="Deprecated in the catalog but not observed being invoked. Context, not exposure."
            />
            <Tile
              label="Active & in use"
              value={data!.active_in_use.length}
              tone="active"
              hint="Invoked and confirmed ACTIVE by AWS."
            />
            <Tile
              label="Unknown lifecycle"
              value={unknownCount}
              tone="unknown"
              hint="Invoked, but the dimension did not resolve or AWS published no lifecycle. Neither safe nor deprecated."
            />
          </div>

          <p className="text-[11px] text-slate-500 mt-2">
            {data!.exposure_count === 0 ? (
              floor?.allClear ? (
                <>
                  <span className="font-medium text-slate-700">Nothing exposed.</span> Checked{' '}
                  {data!.invoked_total} invoked model(s) against {data!.catalog_total} in the
                  catalog.
                </>
              ) : (
                /* THE FIGURE IS PUBLISHED, LABELLED AS A FLOOR, AND THE ALL-CLEAR IS NOT.
                   Suppressing a real measurement is the opposite error, so the two
                   denominators stay on screen; what is withheld is the word that turns them
                   into a clean bill of health. */
                <>
                  <span className="font-medium text-slate-700">
                    No deprecated model in the rows this read returned
                  </span>{' '}
                  — a FLOOR, not an all-clear.{' '}
                  {floor?.truncated === true
                    ? 'The usage query hit its row cap, so a deprecated model could sit in the rows that were dropped.'
                    : 'This read did not say whether the usage query hit its row cap, so whether the list of called models is complete is unknown.'}{' '}
                  Checked {data!.invoked_total} invoked model(s) against {data!.catalog_total} in
                  the catalog.
                </>
              )
            ) : (
              <>
                <span className="font-medium text-rose-700">
                  {data!.exposure_count} deprecated model(s) in use
                </span>{' '}
                of {data!.invoked_total} invoked, against {data!.catalog_total} in the catalog.
              </>
            )}
          </p>

          {/* ── THE FLOOR FACTS, EACH WITH AN EXPLICIT NOT-PUBLISHED ARM ──────────────────
              WORD-FOR-WORD the chips `ModelLifecycle.tsx` renders for the same three fields
              off the same response, and pinned to stay that way. The two screens read one
              endpoint; a reader who sees "the called model list is a floor" on one and an
              unqualified "Nothing exposed" on the other has been told two different things
              about one measurement, which is precisely what happened here until 2026-11-20.
              Three tri-states, and the third arm of each is the point: a `?? false` on the
              truncation flag publishes "stayed inside its row cap" on a read that said
              nothing, and a `?? 0` on the unattributed count publishes "every call carried a
              model id" on the same evidence. */}
          <div className="flex flex-wrap items-center gap-1.5 mt-2">
            {floor?.truncated === true && (
              <span
                className={`${CHIP} bg-amber-50 text-amber-800 border-amber-300/70 cursor-help font-semibold`}
                title="The usage query hit its row cap, so the list of called models is short and every count above is a FLOOR. A deprecated model could sit in the rows that were dropped."
              >
                the called model list is a floor: the usage query hit its row cap
              </span>
            )}
            {floor?.truncated === false && (
              <span
                className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help`}
                title="The usage query returned inside its row cap, so the list of called models is complete for the window it covers."
              >
                usage query stayed inside its row cap
              </span>
            )}
            {floor?.truncated == null && (
              <span
                className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                title="This read did not publish whether the usage query hit its row cap, so whether the counts above are complete or a floor is unknown."
              >
                row cap not published
              </span>
            )}
            {floor?.unattributed == null && (
              <span
                className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                title="Whether any invocation in the window carried no model id was not measured by this read. That is not a finding that none did."
              >
                unattributed calls not measured
              </span>
            )}
            {floor != null && floor.unattributed != null && floor.unattributed > 0 && (
              <span
                className={`${CHIP} bg-amber-50 text-amber-800 border-amber-300/70 cursor-help tabular-nums font-semibold`}
                title="These invocations carried no usable modelId in the log record, so they sit in NO bucket above. Their lifecycle is unknowable, not ACTIVE, which makes the buckets a floor over the calls as well as over the models."
              >
                {floor.unattributed.toLocaleString()} call(s) carried no model id and are in no
                bucket
              </span>
            )}
            {floor?.unattributed === 0 && (
              <span
                className={`${CHIP} bg-emerald-50 text-emerald-700 border-emerald-200/70 cursor-help`}
                title="Every invocation the usage query returned carried a usable modelId, so no call is left out of the buckets above. A measured zero, not an absent measurement."
              >
                every call carried a model id
              </span>
            )}
            {windowLabel && (
              <span
                className={`${CHIP} bg-slate-50 text-slate-600 border-slate-200/70 cursor-help`}
                title="The trailing window the usage predicate looked over. Nothing above says anything about traffic before it."
              >
                over the last {windowLabel}
              </span>
            )}
            {windowLabel == null && (
              <span
                className={`${CHIP} bg-slate-100 text-slate-600 border-slate-200/70 cursor-help`}
                title="This read published no usage window, so no trailing period can be claimed for the counts above."
              >
                usage window not published
              </span>
            )}
          </div>

          {data!.at_risk_in_use.length > 0 ? (
            <table className="w-full text-xs mt-3">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wide text-slate-400">
                  <th className="pb-1 pr-2 font-medium">Model (metric dimension)</th>
                  <th className="pb-1 pr-2 font-medium">Status</th>
                  <th className="pb-1 font-medium">End of life</th>
                </tr>
              </thead>
              <tbody>
                {data!.at_risk_in_use.map(r => (
                  <tr key={r.metric_model_id} className="border-t border-slate-100">
                    <td className="py-1.5 pr-2 font-mono text-[11px] text-slate-700">
                      {r.metric_model_id}
                    </td>
                    <td className="py-1.5 pr-2">
                      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-700 border border-amber-200">
                        {r.status ?? 'Not reported'}
                      </span>
                    </td>
                    <td className="py-1.5 text-slate-600">
                      {r.end_of_life_date ?? (
                        <span className="text-slate-400 italic">no date published</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}

          {/* THE ACT. Plan, per-alarm limitation, confirm, apply, outcome - all of it in
              one panel so this card stays a read. It owns its own request; this card does
              not pre-fetch a plan on its behalf, because a plan is only worth building when
              somebody intends to look at it. */}
          <div className="mt-3 pt-3 border-t border-slate-100">
            <EolAlarmPlanPanel />
          </div>
        </>
      ) : null}
    </div>
  );
}
